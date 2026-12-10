import base64
import copy
from contextlib import contextmanager, nullcontext
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid


MARKER = "__QODER_MODELS__"
MAX_BYTES = 8 * 1024 * 1024
ERRORS = {
    "invalid_request": "模型管理请求格式无效",
    "invalid_settings": "远端 settings.json 格式或结构无效，未覆盖原文件",
    "unsafe_path": "配置路径包含符号链接或非普通文件，已拒绝操作",
    "config_io": "无法安全读写远端配置文件",
    "provider_missing": "远端尚未配置 magpie provider，请先配置 qoderclicn",
    "revision_required": "应用前必须重新读取配置版本",
    "revision_conflict": "远端配置已更改，请重新读取后再应用",
    "locked": "远端模型配置正被另一任务修改，请稍后重新读取",
    "catalog_url": "网关地址无效或包含不支持的凭据参数",
    "catalog_http": "网关目录请求失败，请检查网关与认证配置",
    "catalog_unavailable": "无法读取网关模型目录，请检查远端到网关的连接",
    "catalog_invalid": "网关模型目录为空或格式无效，未修改配置",
    "unknown_model": "选择包含重复、无效或未知模型，请重新读取目录",
    "default_required": "删除原默认模型时必须明确选择有效的替代模型",
    "global_default_confirmation": "需明确确认全局默认模型的替代模型后再应用",
    "empty_confirmation": "清空模型需要显式确认",
    "backup_failed": "无法完整保存原配置备份，未修改配置",
    "internal_error": "模型管理操作失败，未返回敏感诊断信息",
}
SECRET_KEYS = {"apikey", "gatewaykey", "deploykey", "password", "passwd", "authorization",
               "accesstoken", "refreshtoken", "token", "secret", "credentials", "credential",
               "headers", "settings", "rawsettings", "raw"}


class ModelsError(Exception):
    def __init__(self, code):
        self.code = code
        super().__init__(ERRORS[code])


def _fail(code):
    return {"ok": False, "error": ERRORS[code], "code": code}


def _id(value):
    return (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_@-][A-Za-z0-9_@./:+~-]{0,255}", value) is not None
            and all(part not in ("", ".", "..") for part in value.split("/")))


def _object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate")
        result[key] = value
    return result


def _json(raw):
    def invalid_constant(_value):
        raise ValueError("constant")
    return json.loads(raw, object_pairs_hook=_object_pairs, parse_constant=invalid_constant)


def _validate_structure(data):
    if not isinstance(data, dict):
        raise ModelsError("invalid_settings")
    providers = data.get("providers", {})
    model = data.get("model", {})
    if not isinstance(providers, dict) or not isinstance(model, dict):
        raise ModelsError("invalid_settings")
    if "name" in model and not isinstance(model["name"], str):
        raise ModelsError("invalid_settings")
    if "preferences" in model and not isinstance(model["preferences"], dict):
        raise ModelsError("invalid_settings")
    if "magpie" not in providers:
        return
    provider = providers["magpie"]
    if not isinstance(provider, dict):
        raise ModelsError("invalid_settings")
    for field in ("baseUrl", "apiKey", "model"):
        if field in provider and not isinstance(provider[field], str):
            raise ModelsError("invalid_settings")
    models = provider.get("models", [])
    if not isinstance(models, list):
        raise ModelsError("invalid_settings")
    seen = set()
    for item in models:
        if not isinstance(item, dict) or not _id(item.get("model")) or item["model"] in seen:
            raise ModelsError("invalid_settings")
        seen.add(item["model"])
        if "capabilities" in item and not isinstance(item["capabilities"], dict):
            raise ModelsError("invalid_settings")


def _validate_path(path):
    for part in reversed(path.parents):
        try:
            info = part.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise ModelsError("unsafe_path")
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise ModelsError("unsafe_path")


def _snapshot(path):
    _validate_path(path)
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except FileNotFoundError:
        return {"data": {}, "raw": None, "revision": "missing", "mode": 0o600}
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ModelsError("unsafe_path")
        linked = path.lstat()
        if stat.S_ISLNK(linked.st_mode) or (linked.st_dev, linked.st_ino) != (info.st_dev, info.st_ino):
            raise ModelsError("unsafe_path")
        raw = source.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ModelsError("invalid_settings")
    try:
        data = _json(raw.decode("utf-8-sig"))
    except (UnicodeError, ValueError, RecursionError):
        raise ModelsError("invalid_settings") from None
    _validate_structure(data)
    return {"data": data, "raw": raw, "revision": hashlib.sha256(raw).hexdigest(),
            "mode": stat.S_IMODE(info.st_mode)}


def _safe_url(value):
    try:
        parts = urllib.parse.urlsplit(value)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return ""
        host = parts.hostname
        if ":" in host:
            host = "[" + host + "]"
        if parts.port is not None:
            host += ":" + str(parts.port)
        return urllib.parse.urlunsplit((parts.scheme, host, parts.path, "", ""))
    except (ValueError, TypeError):
        return ""


def _gateway_base(value):
    if not isinstance(value, str) or not value or any(ord(char) < 33 for char in value):
        raise ModelsError("catalog_url")
    safe = _safe_url(value)
    try:
        parts = urllib.parse.urlsplit(value)
        invalid = parts.username is not None or parts.password is not None or parts.query or parts.fragment
    except ValueError:
        raise ModelsError("catalog_url") from None
    if not safe or invalid:
        raise ModelsError("catalog_url")
    base = safe.rstrip("/")
    return base if base.endswith("/v1") else base + "/v1"


def _connection(data, req, initialize=False):
    provider = data.get("providers", {}).get("magpie", {})
    base = (req.get("gatewayUrl") or provider.get("baseUrl", "")) if initialize else (provider.get("baseUrl") or req.get("gatewayUrl", ""))
    key = (req.get("gatewayKey") or provider.get("apiKey", "")) if initialize else (provider.get("apiKey") or req.get("gatewayKey", ""))
    if not isinstance(base, str) or not isinstance(key, str):
        raise ModelsError("invalid_request")
    return base, key


QODER_EFFORT_LEVELS = {"low", "medium", "high", "xhigh", "max"}


def _normalize_model(model):
    result = copy.deepcopy(model)
    thinking = result.get("capabilities", {}).get("thinking")
    if isinstance(thinking, dict) and "supportedEffortLevels" in thinking:
        levels = thinking["supportedEffortLevels"]
        if not isinstance(levels, list) or not all(isinstance(level, str) for level in levels):
            raise ModelsError("catalog_invalid")
        thinking["supportedEffortLevels"] = list(dict.fromkeys(
            level for level in levels if level in QODER_EFFORT_LEVELS))
        if not thinking["supportedEffortLevels"]:
            thinking["supportsEffort"] = False
    return result


def _to_qoder(item):
    ident = item.get("id")
    if not _id(ident):
        raise ModelsError("catalog_invalid")
    context = item.get("contextWindow", item.get("context_window", item.get("context_length", 128000)))
    if type(context) is not int or context < 1 or context > 2 ** 53 - 1:
        raise ModelsError("catalog_invalid")
    display = item.get("magpie_label") or item.get("display_name") or item.get("displayName") or item.get("name") or ident
    if not isinstance(display, str):
        raise ModelsError("catalog_invalid")
    caps = item.get("capabilities", {})
    if not isinstance(caps, dict):
        raise ModelsError("catalog_invalid")
    caps = copy.deepcopy(caps)
    if not isinstance(caps.get("thinking"), dict):
        levels = item.get("reasoning_levels", [])
        if not levels and "supported_reasoning_levels" in item:
            supported = item["supported_reasoning_levels"]
            if not isinstance(supported, list) or not all(isinstance(level, dict) for level in supported):
                raise ModelsError("catalog_invalid")
            levels = [level.get("effort") for level in supported]
        if not isinstance(levels, list) or not all(isinstance(level, str) and level for level in levels):
            raise ModelsError("catalog_invalid")
        reasoning = bool(caps.get("thinking", item.get("reasoning")))
        caps["thinking"] = {"modes": ["enabled"] if reasoning else [], "requiresBudgetForEnabled": False,
                            "supportedEffortLevels": list(dict.fromkeys(levels)), "supportsEffort": bool(reasoning and levels)}
    tool_call = caps.pop("toolCall", item.get("tool_call"))
    caps.setdefault("tools", bool(tool_call))
    if "vision" not in caps:
        modalities = item.get("modalities", {})
        if not isinstance(modalities, dict) or not isinstance(modalities.get("input", []), list):
            raise ModelsError("catalog_invalid")
        caps["vision"] = "image" in modalities.get("input", [])
    return _normalize_model({"model": ident, "displayName": display, "contextWindow": context, "capabilities": caps})


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _catalog(base, key):
    url = _gateway_base(base) + "/models"
    if "\r" in key or "\n" in key:
        raise ModelsError("catalog_http")
    headers = {"Accept": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    request = urllib.request.Request(url, headers=headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(request, timeout=20) as response:
            if response.status != 200:
                raise ModelsError("catalog_http")
            content_type = response.headers.get_content_type()
            if content_type != "application/json" and not content_type.endswith("+json"):
                raise ModelsError("catalog_invalid")
            raw = response.read(MAX_BYTES + 1)
        if len(raw) > MAX_BYTES:
            raise ModelsError("catalog_invalid")
        document = _json(raw.decode("utf-8-sig"))
    except urllib.error.HTTPError:
        raise ModelsError("catalog_http") from None
    except (urllib.error.URLError, OSError, TimeoutError):
        raise ModelsError("catalog_unavailable") from None
    except (ValueError, UnicodeError, RecursionError):
        raise ModelsError("catalog_invalid") from None
    if not isinstance(document, dict) or not isinstance(document.get("data"), list) or not document["data"]:
        raise ModelsError("catalog_invalid")
    result, seen = [], set()
    for item in document["data"]:
        if not isinstance(item, dict):
            raise ModelsError("catalog_invalid")
        model = _to_qoder(item)
        if model["model"] not in seen:
            result.append(model)
            seen.add(model["model"])
    return result


def _default(data):
    provider = data.get("providers", {}).get("magpie", {})
    if provider.get("model"):
        return provider["model"]
    name = data.get("model", {}).get("name", "")
    if name.startswith("magpie/"):
        return name[len("magpie/"):]
    configured = provider.get("models", [])
    return configured[0]["model"] if configured else ""


def _secret_key(key):
    return re.sub(r"[^a-z]", "", key.lower()) in SECRET_KEYS


def _secrets(value):
    result = []
    if isinstance(value, dict):
        for key, item in value.items():
            if _secret_key(key) and isinstance(item, str) and item:
                result.append(item)
            elif not _secret_key(key):
                result.extend(_secrets(item))
    elif isinstance(value, list):
        for item in value:
            result.extend(_secrets(item))
    return result


def _clean(value, secrets):
    if isinstance(value, dict):
        return {key: _clean(item, secrets) for key, item in value.items() if not _secret_key(key)}
    if isinstance(value, list):
        return [_clean(item, secrets) for item in value]
    if isinstance(value, str):
        if value.startswith(("http://", "https://")):
            value = _safe_url(value)
        for secret in secrets:
            if value == secret:
                value = "[REDACTED]"
            elif len(secret) >= 4:
                value = value.replace(secret, "[REDACTED]")
    return value


def _result(data, revision, base, available, catalog_error, req):
    secrets = _secrets(data) + _secrets(req)
    provider = data.get("providers", {}).get("magpie", {})
    # 模型名字段不做密钥子串脱敏：默认 apiKey 是 "magpie"，会把 magpie/xxx
    # 模型名误伤成 [REDACTED]/xxx。这些字段只做 URL 安全化，不含凭据。
    no_secrets = []
    return {"ok": True, "revision": revision,
            "configured": _clean(provider.get("models", []), no_secrets), "available": _clean(available, no_secrets),
            "defaultModel": _clean(_default(data), no_secrets), "globalDefault": _clean(data.get("model", {}).get("name", ""), no_secrets),
            "providerExists": "magpie" in data.get("providers", {}), "catalogOk": not bool(catalog_error),
            "catalogError": catalog_error, "baseUrl": _safe_url(base)}


def _update_defaults(data, selected, chosen, removed, update_name=True):
    model = data.get("model")
    if model is None:
        if not chosen:
            return
        model = data.setdefault("model", {})
    name = model.get("name", "")
    if update_name and chosen and (not name or name.startswith("magpie/")):
        model["name"] = "magpie/" + chosen
    elif update_name and not chosen and name.startswith("magpie/"):
        del model["name"]
    preferences = model.get("preferences", {})
    for ident in removed:
        preferences.pop("magpie/" + ident, None)


def _apply(data, req, available):
    if "magpie" not in data.get("providers", {}):
        raise ModelsError("provider_missing")
    ids = req.get("selectedIds")
    if (not isinstance(ids, list) or not all(_id(ident) for ident in ids)
            or len(set(ids)) != len(ids)):
        raise ModelsError("unknown_model")
    for field in ("allowEmpty", "allowGlobalDefaultChange"):
        if field in req and type(req[field]) is not bool:
            raise ModelsError("invalid_request")
    if not ids and req.get("allowEmpty") is not True:
        raise ModelsError("empty_confirmation")
    provider = data["providers"]["magpie"]
    old = {item["model"]: item for item in provider.get("models", [])}
    catalog = {item["model"]: item for item in available}
    if any(ident not in old and ident not in catalog for ident in ids):
        raise ModelsError("unknown_model")
    previous = _default(data)
    chosen = req.get("defaultModel", "")
    if not isinstance(chosen, str):
        raise ModelsError("default_required")
    if ids:
        chosen = chosen or (_default(data) if _default(data) in ids else "")
        if chosen not in ids:
            raise ModelsError("default_required")
    elif chosen:
        raise ModelsError("default_required")
    model_name = data.get("model", {}).get("name", "")
    if (ids and model_name.startswith("magpie/") and model_name[len("magpie/"):] not in ids
            and req.get("allowGlobalDefaultChange") is not True):
        raise ModelsError("global_default_confirmation")
    added = [ident for ident in ids if ident not in old]
    removed = [ident for ident in old if ident not in ids]
    provider["models"] = [_normalize_model(old[ident] if ident in old else catalog[ident]) for ident in ids]
    provider["model"] = chosen
    update_name = chosen != previous or not ids or (model_name.startswith("magpie/") and model_name[len("magpie/"):] not in ids)
    _update_defaults(data, ids, chosen, removed, update_name)
    return added, removed


def _initialize(data, req, available, base, key):
    providers = data.setdefault("providers", {})
    exists = "magpie" in providers
    provider = providers.setdefault("magpie", {})
    if not exists:
        provider.update({"type": "openai-compatible", "protocol": "openai", "authType": "bearer",
                         "displayName": "magpie", "models": copy.deepcopy(available)})
    provider["baseUrl"], provider["apiKey"] = _gateway_base(base), key
    configured = [_normalize_model(item) for item in provider.get("models", [])]
    provider["models"] = configured
    ids = [item["model"] for item in configured]
    chosen = _default(data)
    if chosen not in ids:
        chosen = ids[0] if ids else ""
    provider["model"] = chosen
    model_name = data.get("model", {}).get("name", "")
    update_name = not model_name or (model_name.startswith("magpie/") and model_name[len("magpie/"):] not in ids)
    _update_defaults(data, ids, chosen, [], update_name)
    if not exists and chosen:
        chosen_model = next(item for item in configured if item["model"] == chosen)
        preference = {"contextWindow": chosen_model["contextWindow"]}
        thinking = chosen_model.get("capabilities", {}).get("thinking", {})
        if isinstance(thinking, dict) and thinking.get("supportsEffort") and thinking.get("supportedEffortLevels"):
            preference["reasoning"] = {"enabled": True, "effort": thinking["supportedEffortLevels"][-1]}
        data.setdefault("model", {}).setdefault("preferences", {}).setdefault("magpie/" + chosen, preference)
    return ([] if exists else ids), []


def _verify_revision(path, revision):
    current = _snapshot(path)
    if current["revision"] != revision:
        raise ModelsError("revision_conflict")


def _mode(fd, path, mode):
    if hasattr(os, "fchmod"):
        os.fchmod(fd, mode)
    else:
        os.chmod(path, mode)


def _write_file(fd, path, raw, mode):
    with os.fdopen(fd, "wb") as target:
        _mode(target.fileno(), path, mode)
        target.write(raw)
        target.flush()
        os.fsync(target.fileno())


def _atomic_write(path, snapshot, raw):
    _verify_revision(path, snapshot["revision"])
    backup, temporary = "", None
    try:
        if snapshot["raw"] is not None:
            backup = str(path) + "." + uuid.uuid4().hex + ".bak"
            try:
                fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
                _write_file(fd, backup, snapshot["raw"], snapshot["mode"])
            except OSError:
                raise ModelsError("backup_failed") from None
        fd, temporary = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=path.parent)
        _write_file(fd, temporary, raw, snapshot["mode"])
        _verify_revision(path, snapshot["revision"])
        os.replace(temporary, path)
        temporary = None
        if os.name != "nt":
            try:
                fd = os.open(path.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            except OSError:
                pass
        return backup
    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except OSError:
                pass


@contextmanager
def _settings_lock(path):
    # 独立锁名：qoder-cli 自身把 settings.json.lock 当目录锁（mkdir/rmdir），
    # 若插件也用同名普通文件做 flock，CLI 保存设置时会报 ENOTDIR。
    lock_path = Path(str(path) + ".qoder-ssh.lock")
    _validate_path(lock_path)
    try:
        fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
                     | getattr(os, "O_NONBLOCK", 0), 0o600)
    except OSError:
        _validate_path(lock_path)
        raise
    try:
        info = os.fstat(fd)
        linked = lock_path.lstat()
        if (not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(linked.st_mode)
                or (linked.st_dev, linked.st_ino) != (info.st_dev, info.st_ino)):
            raise ModelsError("unsafe_path")
        try:
            if os.name == "nt":
                import msvcrt
                if info.st_size == 0:
                    os.write(fd, b"\0")
                os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise ModelsError("locked") from None
            raise
        _validate_path(lock_path)
        linked = lock_path.lstat()
        if (linked.st_dev, linked.st_ino) != (info.st_dev, info.st_ino):
            raise ModelsError("unsafe_path")
        yield
    finally:
        # 保留锁文件及其 inode，关闭句柄即由 OS 自动释放锁。
        os.close(fd)


def process(path, req):
    try:
        if not isinstance(req, dict) or req.get("action") not in ("read", "apply", "initialize"):
            raise ModelsError("invalid_request")
        action = req["action"]
        path = Path(os.path.abspath(path))
        _validate_path(path)
        if action != "read":
            if not path.parent.exists():
                if action != "initialize":
                    raise ModelsError("provider_missing")
                path.parent.mkdir(mode=0o700, parents=True)
                _validate_path(path)
        with _settings_lock(path) if action != "read" else nullcontext():
            snapshot = _snapshot(path)
            data = snapshot["data"]
            if action == "apply":
                if not isinstance(req.get("expectedRevision"), str) or not req["expectedRevision"]:
                    raise ModelsError("revision_required")
                if req["expectedRevision"] != snapshot["revision"]:
                    raise ModelsError("revision_conflict")
            base, key = _connection(data, req, action == "initialize")
            try:
                available = _catalog(base, key)
            except ModelsError as error:
                if action == "read":
                    return _result(data, snapshot["revision"], base, [], ERRORS[error.code], req)
                raise
            if action == "read":
                return _result(data, snapshot["revision"], base, available, "", req)
            updated = copy.deepcopy(data)
            if action == "apply":
                added, removed = _apply(updated, req, available)
            else:
                added, removed = _initialize(updated, req, available, base, key)
            changed = updated != data
            backup = ""
            revision = snapshot["revision"]
            if changed:
                raw = (json.dumps(updated, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")
                backup = _atomic_write(path, snapshot, raw)
                revision = hashlib.sha256(raw).hexdigest()
            result_base = updated.get("providers", {}).get("magpie", {}).get("baseUrl") or base
            result = _result(updated, revision, result_base, available, "", req)
            result.update({"changed": changed, "backup": backup, "path": str(path), "added": added, "removed": removed})
            return result
    except ModelsError as error:
        return _fail(error.code)
    except OSError:
        return _fail("config_io")
    except Exception:
        return _fail("internal_error")


def main():
    try:
        request = _json(base64.b64decode(sys.argv[1], validate=True).decode("utf-8"))
        result = process(os.path.expanduser("~/.qoder-cn/settings.json"), request)
    except Exception:
        result = _fail("invalid_request")
    print(MARKER + json.dumps(result, ensure_ascii=True, separators=(",", ":"), allow_nan=False))


if __name__ == "__main__":
    main()
