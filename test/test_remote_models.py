import base64
from contextlib import contextmanager
import hashlib
import http.server
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).parents[1] / "lib" / "remote-models.py"
SPEC = importlib.util.spec_from_file_location("remote_models", MODULE_PATH)
remote_models = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(remote_models)


class CatalogHandler(http.server.BaseHTTPRequestHandler):
    payload = {"data": [{"id": "alpha", "name": "Alpha", "contextWindow": 8192,
                         "capabilities": {"thinking": True, "toolCall": True}}]}
    status = 200
    requests = []
    on_request = None
    raw_body = None
    content_type = "application/json"

    def do_GET(self):
        handler = type(self)
        handler.requests.append((self.path, self.headers.get("Authorization")))
        if handler.on_request:
            handler.on_request()
        body = handler.raw_body if handler.raw_body is not None else json.dumps(handler.payload).encode("utf-8")
        self.send_response(handler.status)
        self.send_header("Content-Type", handler.content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args):
        pass


class RemoteModelsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        self.settings = self.root / "settings.json"
        CatalogHandler.status = 200
        CatalogHandler.on_request = None
        CatalogHandler.raw_body = None
        CatalogHandler.content_type = "application/json"
        CatalogHandler.payload = {"data": [{"id": "alpha", "name": "Alpha", "contextWindow": 8192,
                                              "capabilities": {"thinking": True, "toolCall": True}},
                                             {"id": "beta", "name": "Beta", "contextWindow": 16384,
                                              "capabilities": {"toolCall": True}}]}
        CatalogHandler.requests = []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), CatalogHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = "http://127.0.0.1:%d" % self.server.server_port
        self.connection = {"gatewayUrl": self.url, "gatewayKey": "gateway-secret"}

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temp.cleanup()

    def write_settings(self, value, mode=0o640):
        data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.settings.write_bytes(data)
        os.chmod(self.settings, mode)
        return data

    def call(self, action, **fields):
        return remote_models.process(str(self.settings), {"action": action, **self.connection, **fields})

    @contextmanager
    def hold_settings_lock(self, settings=None):
        lock = pathlib.Path(str(settings or self.settings) + ".qoder-ssh.lock")
        script = """
import os
import sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
if os.name == "nt":
    import msvcrt
    if os.fstat(fd).st_size == 0:
        os.write(fd, b"\\0")
    os.lseek(fd, 0, os.SEEK_SET)
    msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
else:
    import fcntl
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
print("locked", flush=True)
sys.stdin.read()
os.close(fd)
"""
        child = subprocess.Popen([sys.executable, "-B", "-c", script, str(lock)],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 text=True)
        ready, output = threading.Event(), []
        def read_ready():
            output.append(child.stdout.readline())
            ready.set()
        reader = threading.Thread(target=read_ready, daemon=True)
        reader.start()
        try:
            self.assertTrue(ready.wait(timeout=5), "子进程未及时获得锁")
            self.assertEqual(output, ["locked\n"])
            yield child, lock
        finally:
            if child.poll() is None:
                child.kill()
            child.communicate(timeout=5)
            reader.join(timeout=5)

    def test_catalog_boolean_capabilities_normalize_thinking_tools_and_vision(self):
        for enabled in (True, False):
            with self.subTest(enabled=enabled):
                CatalogHandler.payload = {"data": [{"id": "alpha", "capabilities": {
                    "thinking": enabled, "toolCall": enabled, "vision": enabled, "custom": {"keep": [1]}}}]}
                result = self.call("initialize")
                self.assertTrue(result["ok"], result)
                expected = {"thinking": {"modes": ["enabled"] if enabled else [],
                                          "requiresBudgetForEnabled": False,
                                          "supportedEffortLevels": [], "supportsEffort": False},
                            "tools": enabled, "vision": enabled, "custom": {"keep": [1]}}
                self.assertEqual(result["available"][0]["capabilities"], expected)
                saved = json.loads(self.settings.read_text(encoding="utf-8"))
                self.assertEqual(saved["providers"]["magpie"]["models"][0]["capabilities"], expected)
                self.settings.unlink()

    def test_catalog_qoder_capabilities_keep_custom_thinking_effort_and_modes(self):
        capabilities = {"thinking": {"modes": ["enabled", "disabled"], "requiresBudgetForEnabled": True,
                                     "supportedEffortLevels": ["medium", "high"], "supportsEffort": True,
                                     "effort": "medium", "custom": {"budget": 2048}},
                        "tools": False, "vision": False, "custom": [1, {"keep": True}]}
        CatalogHandler.payload = {"data": [{"id": "alpha", "capabilities": capabilities,
                                            "reasoning": False, "reasoning_levels": ["low"],
                                            "tool_call": True, "modalities": {"input": ["image"]}}]}
        result = self.call("initialize")
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["available"][0]["capabilities"], capabilities)
        saved = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(saved["providers"]["magpie"]["models"][0]["capabilities"], capabilities)
        self.assertEqual(saved["model"]["preferences"]["magpie/alpha"]["reasoning"],
                         {"enabled": True, "effort": "high"})

    def test_catalog_filters_unsupported_effort_without_mutating_input(self):
        for capabilities in (
            {"thinking": True},
            {"thinking": {"modes": ["enabled"], "supportsEffort": True,
                          "supportedEffortLevels": ["low", "max", "ultra", "max"]}},
        ):
            item = {"id": "alpha", "capabilities": capabilities,
                    "reasoning_levels": ["low", "max", "ultra", "max"]}
            original = json.dumps(item)
            result = remote_models._to_qoder(item)
            self.assertEqual(result["capabilities"]["thinking"]["supportedEffortLevels"], ["low", "max"])
            self.assertEqual(json.dumps(item), original)
        result = remote_models._to_qoder({"id": "alpha", "reasoning": True,
                                         "reasoning_levels": ["ultra"]})
        self.assertFalse(result["capabilities"]["thinking"]["supportsEffort"])

    def test_apply_and_initialize_repair_existing_unsupported_effort(self):
        for action in ("apply", "initialize"):
            with self.subTest(action=action):
                self.call("initialize")
                data = json.loads(self.settings.read_text())
                model = data["providers"]["magpie"]["models"][0]
                model["capabilities"]["thinking"]["supportedEffortLevels"] = ["max", "ultra"]
                model["capabilities"]["thinking"]["supportsEffort"] = True
                self.write_settings(data)
                revision = self.call("read")["revision"]
                result = self.call(action, expectedRevision=revision,
                                   selectedIds=["alpha", "beta"], defaultModel="alpha")
                self.assertTrue(result["ok"], result)
                saved = json.loads(self.settings.read_text())
                thinking = saved["providers"]["magpie"]["models"][0]["capabilities"]["thinking"]
                self.assertEqual(thinking["supportedEffortLevels"], ["max"])
                self.settings.unlink()

    def test_catalog_boolean_capabilities_use_raw_reasoning_effort_and_modalities(self):
        CatalogHandler.payload = {"data": [{"id": "alpha", "capabilities": {"thinking": True, "toolCall": True},
                                            "reasoning_levels": ["low", "high", "low"],
                                            "modalities": {"input": ["text", "image"]}}]}
        result = self.call("initialize")
        self.assertTrue(result["ok"], result)
        expected = {"thinking": {"modes": ["enabled"], "requiresBudgetForEnabled": False,
                                  "supportedEffortLevels": ["low", "high"], "supportsEffort": True},
                    "tools": True, "vision": True}
        self.assertEqual(result["available"][0]["capabilities"], expected)
        saved = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(saved["providers"]["magpie"]["models"][0]["capabilities"], expected)
        self.assertEqual(saved["model"]["preferences"]["magpie/alpha"]["reasoning"],
                         {"enabled": True, "effort": "high"})

    def test_read_fetches_authenticated_catalog_and_emits_only_safe_model_data(self):
        result = self.call("read")
        self.assertTrue(result["ok"])
        self.assertTrue(result["catalogOk"])
        self.assertEqual([item["model"] for item in result["available"]], ["alpha", "beta"])
        self.assertEqual(result["available"][0]["contextWindow"], 8192)
        self.assertEqual(result["available"][0]["capabilities"], {
            "thinking": {"modes": ["enabled"], "requiresBudgetForEnabled": False,
                         "supportedEffortLevels": [], "supportsEffort": False},
            "tools": True, "vision": False})
        self.assertEqual(CatalogHandler.requests, [("/v1/models", "Bearer gateway-secret")])
        self.assertNotIn("apiKey", json.dumps(result))
        self.assertNotIn("gateway-secret", json.dumps(result))
        self.assertEqual(result["revision"], "missing")

    def test_model_names_are_not_redacted_when_api_key_is_magpie(self):
        data = {
            "model": {"name": "magpie/group/trae-deepseekv4.1flash"},
            "providers": {"magpie": {
                "baseUrl": self.url + "/v1", "apiKey": "magpie",
                "model": "group/trae-deepseekv4.1flash",
                "models": [{"model": "group/trae-deepseekv4.1flash", "displayName": "magpie/group/trae-deepseekv4.1flash"}],
            }},
        }
        snapshot = {"data": data, "revision": "r"}
        result = remote_models._result(data, "r", self.url + "/v1", [], "", {})
        self.assertEqual(result["globalDefault"], "magpie/group/trae-deepseekv4.1flash")
        self.assertEqual(result["defaultModel"], "group/trae-deepseekv4.1flash")
        self.assertEqual(result["configured"][0]["displayName"], "magpie/group/trae-deepseekv4.1flash")
        self.assertNotIn("[REDACTED]", json.dumps(result))

    def test_read_prefers_configured_gateway_and_retains_unavailable_configured_model(self):
        old_url = self.url + "/v1"
        raw = self.write_settings({
            "providers": {"magpie": {"baseUrl": old_url, "apiKey": "stored-secret", "model": "legacy",
                                       "models": [{"model": "legacy", "displayName": "Legacy",
                                                   "capabilities": {"custom": [1, 2]}}]}},
            "model": {"name": "magpie/legacy"},
        })
        result = self.call("read")
        self.assertTrue(result["ok"])
        self.assertEqual(result["revision"], hashlib.sha256(raw).hexdigest())
        self.assertEqual(result["baseUrl"], old_url)
        self.assertEqual([m["model"] for m in result["configured"]], ["legacy"])
        self.assertEqual(result["configured"][0]["capabilities"], {"custom": [1, 2]})
        self.assertEqual(result["defaultModel"], "legacy")
        self.assertEqual(result["globalDefault"], "magpie/legacy")
        self.assertEqual(CatalogHandler.requests[-1], ("/v1/models", "Bearer stored-secret"))
        self.assertNotIn("stored-secret", json.dumps(result))

    def test_read_keeps_configured_models_when_catalog_is_unavailable(self):
        self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "stored-secret",
                                                         "model": "legacy", "models": [{"model": "legacy"}]}}})
        CatalogHandler.status = 401
        result = self.call("read")
        self.assertTrue(result["ok"])
        self.assertFalse(result["catalogOk"])
        self.assertEqual([m["model"] for m in result["configured"]], ["legacy"])
        self.assertNotEqual(result["catalogError"], "")

    def test_apply_preserves_other_provider_preferences_and_model_capabilities(self):
        before = self.write_settings({
            "providers": {"magpie": {"type": "openai-compatible", "baseUrl": self.url + "/v1",
                                       "apiKey": "stored-secret", "model": "alpha",
                                       "models": [{"model": "alpha", "displayName": "My Alpha",
                                                   "capabilities": {"custom": "keep", "thinking": True}}]},
                          "other": {"baseUrl": "https://other.invalid", "apiKey": "other-secret"}},
            "model": {"name": "magpie/alpha", "preferences": {"magpie/alpha": {"temperature": 0.2},
                                                                    "other/model": {"topP": 0.7}}},
            "custom": {"keep": True},
        })
        result = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                           expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["added"], ["beta"])
        saved = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(saved["providers"]["magpie"]["models"][0],
                         json.loads(before)["providers"]["magpie"]["models"][0])
        self.assertEqual(saved["providers"]["magpie"]["models"][0]["capabilities"],
                         {"custom": "keep", "thinking": True})
        self.assertEqual(saved["providers"]["magpie"]["models"][1]["contextWindow"], 16384)
        self.assertEqual(saved["providers"]["magpie"]["apiKey"], "stored-secret")
        self.assertEqual(saved["providers"]["other"], {"baseUrl": "https://other.invalid", "apiKey": "other-secret"})
        self.assertEqual(saved["model"]["preferences"], {"magpie/alpha": {"temperature": 0.2},
                                                            "other/model": {"topP": 0.7}})
        self.assertEqual(saved["custom"], {"keep": True})
        backup = pathlib.Path(result["backup"])
        self.assertEqual(backup.read_bytes(), before)
        self.assertEqual(os.stat(self.settings).st_mode & 0o777, os.stat(backup).st_mode & 0o777)
        if os.name != "nt":
            self.assertEqual(os.stat(self.settings).st_mode & 0o777, 0o640)

    def test_apply_refuses_deleting_current_default_without_valid_replacement(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}, {"model": "beta"}]}},
                                     "model": {"name": "magpie/alpha"}})
        result = self.call("apply", selectedIds=["beta"], defaultModel="", expectedRevision=hashlib.sha256(before).hexdigest(),
                           allowEmpty=False)
        self.assertFalse(result["ok"])
        self.assertEqual(self.settings.read_bytes(), before)
        self.assertFalse(list(self.root.glob("settings.json.*.bak")))

    def test_apply_accepts_explicit_replacement_and_only_removes_magpie_preferences(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}, {"model": "beta"}]}},
                                     "model": {"name": "magpie/alpha", "preferences": {"magpie/alpha": {"temperature": 0.1},
                                                                                         "magpie/beta": {"temperature": 0.2},
                                                                                         "other/x": {"temperature": 0.3}}}})
        result = self.call("apply", selectedIds=["beta"], defaultModel="beta", expectedRevision=hashlib.sha256(before).hexdigest(),
                           allowEmpty=False, allowGlobalDefaultChange=True)
        self.assertTrue(result["ok"], result)
        saved = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(saved["providers"]["magpie"]["model"], "beta")
        self.assertEqual(saved["model"]["name"], "magpie/beta")
        self.assertEqual(saved["model"]["preferences"], {"magpie/beta": {"temperature": 0.2}, "other/x": {"temperature": 0.3}})

    def test_empty_selection_requires_explicit_confirmation_and_clears_only_magpie_default(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}},
                                     "model": {"name": "magpie/alpha", "preferences": {"magpie/alpha": {"x": 1},
                                                                                         "other/x": {"x": 2}}}})
        refused = self.call("apply", selectedIds=[], defaultModel="", expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertFalse(refused["ok"])
        self.assertEqual(self.settings.read_bytes(), before)
        confirmed = self.call("apply", selectedIds=[], defaultModel="", expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=True)
        self.assertTrue(confirmed["ok"], confirmed)
        saved = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(saved["providers"]["magpie"]["model"], "")
        self.assertNotIn("name", saved["model"])
        self.assertEqual(saved["model"]["preferences"], {"other/x": {"x": 2}})

    def test_initialize_creates_first_provider_but_does_not_overwrite_existing_choices(self):
        initial = self.call("initialize")
        self.assertTrue(initial["ok"], initial)
        created = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(created["providers"]["magpie"]["apiKey"], "gateway-secret")
        self.assertEqual(created["providers"]["magpie"]["model"], "alpha")
        created["providers"]["magpie"]["models"][0]["capabilities"]["custom"] = True
        created["providers"]["magpie"]["model"] = "beta"
        created["model"] = {"name": "other/model", "preferences": {"other/model": {"x": 1}}}
        raw = json.dumps(created, separators=(",", ":")).encode()
        self.settings.write_bytes(raw)
        second = self.call("initialize")
        self.assertTrue(second["ok"], second)
        updated = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(updated["providers"]["magpie"]["model"], "beta")
        self.assertTrue(updated["providers"]["magpie"]["models"][0]["capabilities"]["custom"])
        self.assertEqual(updated["model"]["name"], "other/model")
        self.assertEqual(updated["model"]["preferences"], {"other/model": {"x": 1}})

    def test_invalid_json_catalog_unknown_id_and_revision_conflict_never_change_bytes(self):
        for kind in ("invalid-json", "empty-catalog", "unknown-id", "conflict"):
            with self.subTest(kind=kind):
                if kind == "invalid-json":
                    before = b"{broken"
                    self.settings.write_bytes(before)
                    result = self.call("apply", selectedIds=["alpha"], defaultModel="alpha", expectedRevision="whatever", allowEmpty=False)
                else:
                    before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                             "models": [{"model": "alpha"}]}}})
                    CatalogHandler.payload = {"data": [{"id": "alpha"}, {"id": "beta"}]}
                    if kind == "empty-catalog":
                        CatalogHandler.payload = {"data": []}
                    if kind == "unknown-id":
                        result = self.call("apply", selectedIds=["not-returned"], defaultModel="not-returned",
                                           expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
                    else:
                        expected = "stale" if kind == "conflict" else hashlib.sha256(before).hexdigest()
                        result = self.call("apply", selectedIds=["alpha"], defaultModel="alpha", expectedRevision=expected,
                                           allowEmpty=False)
                self.assertFalse(result["ok"])
                self.assertEqual(self.settings.read_bytes(), before)

    def test_apply_rejects_real_child_lock_but_read_and_another_server_still_work(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}},
                                     "model": {"name": "magpie/alpha"}})
        with self.hold_settings_lock() as (_child, lock):
            identity = lock.stat().st_ino
            blocked = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                                expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
            self.assertFalse(blocked["ok"], blocked)
            self.assertEqual(blocked["code"], "locked")
            self.assertEqual(self.settings.read_bytes(), before)
            self.assertFalse(list(self.root.glob("*.bak")))
            self.assertEqual(lock.stat().st_ino, identity)
            read = self.call("read")
            self.assertTrue(read["ok"], read)
            other_path = self.root / "other-server" / "settings.json"
            other = remote_models.process(other_path, {"action": "initialize", **self.connection})
            self.assertTrue(other["ok"], other)
            self.assertEqual(self.settings.read_bytes(), before)
            self.assertEqual(lock.stat().st_ino, identity)

    def test_apply_reuses_legacy_empty_lock_and_keeps_same_lock_file(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}},
                                     "model": {"name": "magpie/alpha"}})
        lock = pathlib.Path(str(self.settings) + ".qoder-ssh.lock")
        lock.touch()
        identity = (lock.stat().st_dev, lock.stat().st_ino)
        result = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                           expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertTrue(result["ok"], result)
        self.assertTrue(lock.is_file())
        self.assertEqual((lock.stat().st_dev, lock.stat().st_ino), identity)
        self.assertEqual(pathlib.Path(result["backup"]).read_bytes(), before)
        after = self.settings.read_bytes()
        stale = self.call("apply", selectedIds=["alpha"], defaultModel="alpha",
                          expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertEqual(stale["code"], "revision_conflict")
        self.assertEqual(self.settings.read_bytes(), after)
        self.assertEqual((lock.stat().st_dev, lock.stat().st_ino), identity)
        noop = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                         expectedRevision=result["revision"], allowEmpty=False)
        self.assertTrue(noop["ok"], noop)
        self.assertFalse(noop["changed"])
        self.assertEqual(self.settings.read_bytes(), after)
        self.assertEqual((lock.stat().st_dev, lock.stat().st_ino), identity)

    def test_killed_child_releases_lock_and_apply_preserves_backup_and_revision_checks(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}},
                                     "model": {"name": "magpie/alpha"}})
        with self.hold_settings_lock() as (child, lock):
            identity = (lock.stat().st_dev, lock.stat().st_ino)
            child.kill()
            child.wait(timeout=5)
            self.assertEqual(self.settings.read_bytes(), before)
            self.assertTrue(lock.is_file())
            stale = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                              expectedRevision="stale", allowEmpty=False)
            self.assertEqual(stale["code"], "revision_conflict")
            self.assertEqual(self.settings.read_bytes(), before)
            self.assertFalse(list(self.root.glob("*.bak")))
            result = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                               expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
            self.assertTrue(result["ok"], result)
            self.assertEqual(pathlib.Path(result["backup"]).read_bytes(), before)
            self.assertEqual(result["revision"], hashlib.sha256(self.settings.read_bytes()).hexdigest())
            self.assertEqual((lock.stat().st_dev, lock.stat().st_ino), identity)

    def test_apply_rejects_symlink_without_touching_target(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        target = self.root / "target.json"
        target.write_bytes(before)
        self.settings.unlink()
        try:
            self.settings.symlink_to(target)
        except OSError as error:
            self.skipTest("当前环境无法创建真实符号链接：%s" % error)
        if not self.settings.is_symlink():
            self.skipTest("当前环境将符号链接模拟为普通文件")
        linked = self.call("apply", selectedIds=["alpha"], defaultModel="alpha", expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertFalse(linked["ok"])
        self.assertEqual(target.read_bytes(), before)

    def test_apply_rejects_symlink_and_directory_lock_paths(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        target = self.root / "lock-target"
        target.write_bytes(b"keep")
        lock = pathlib.Path(str(self.settings) + ".qoder-ssh.lock")
        for kind in ("symlink", "directory"):
            with self.subTest(kind=kind):
                if kind == "symlink":
                    try:
                        lock.symlink_to(target)
                    except OSError as error:
                        self.skipTest("当前环境无法创建真实符号链接：%s" % error)
                else:
                    lock.mkdir()
                try:
                    if kind == "symlink" and not lock.is_symlink():
                        self.skipTest("当前环境将符号链接模拟为普通文件")
                    result = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                                       expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
                    self.assertEqual(result["code"], "unsafe_path")
                    self.assertEqual(self.settings.read_bytes(), before)
                    self.assertEqual(target.read_bytes(), b"keep")
                    self.assertFalse(list(self.root.glob("*.bak")))
                finally:
                    if kind == "symlink":
                        lock.unlink()
                    else:
                        lock.rmdir()

    @unittest.skipUnless(hasattr(os, "mkfifo"), "仅 POSIX 支持 FIFO")
    def test_apply_rejects_special_lock_file(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        lock = pathlib.Path(str(self.settings) + ".qoder-ssh.lock")
        os.mkfifo(lock)
        result = self.call("apply", selectedIds=["alpha"], defaultModel="alpha",
                           expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertEqual(result["code"], "unsafe_path")
        self.assertEqual(self.settings.read_bytes(), before)

    def test_apply_rejects_lock_descriptor_pointing_to_different_file(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        lock = pathlib.Path(str(self.settings) + ".qoder-ssh.lock")
        lock.touch()
        target = self.root / "different-lock"
        target.write_bytes(b"keep")
        real_open = os.open
        def substitute_lock(path, *args, **kwargs):
            return real_open(target if pathlib.Path(path) == lock else path, *args, **kwargs)
        with mock.patch.object(os, "open", side_effect=substitute_lock):
            result = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                               expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertEqual(result["code"], "unsafe_path")
        self.assertEqual(self.settings.read_bytes(), before)
        self.assertEqual(target.read_bytes(), b"keep")
        self.assertEqual(lock.read_bytes(), b"")


    def test_raw_catalog_maps_thinking_tools_vision_and_deduplicates(self):
        CatalogHandler.payload = {"data": [{"id": "group/reasoner", "magpie_label": "Reasoner",
                                             "context_window": 200000, "reasoning": True,
                                             "reasoning_levels": ["low", "high"], "tool_call": True,
                                             "modalities": {"input": ["text", "image"]}},
                                            {"id": "group/reasoner"}]}
        result = self.call("read")
        self.assertTrue(result["ok"])
        self.assertEqual(result["available"], [{"model": "group/reasoner", "displayName": "Reasoner",
                                               "contextWindow": 200000, "capabilities": {
                                                   "thinking": {"modes": ["enabled"], "requiresBudgetForEnabled": False,
                                                                "supportedEffortLevels": ["low", "high"], "supportsEffort": True},
                                                   "tools": True, "vision": True}}])

    def test_noop_preserves_original_bytes_and_creates_no_backup(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha", "custom": {"kept": [1]}}]}},
                                     "model": {"name": "other/x"}})
        result = self.call("apply", selectedIds=["alpha"], defaultModel="alpha",
                           expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["changed"])
        self.assertEqual(result["backup"], "")
        self.assertEqual(self.settings.read_bytes(), before)
        self.assertFalse(list(self.root.glob("*.bak")))

    def test_unavailable_configured_model_can_be_retained_and_other_global_is_preserved_when_cleared(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "legacy",
                                                                 "models": [{"model": "legacy", "extra": {"x": "kept"}}]}},
                                     "model": {"name": "other/x", "preferences": {"other/x": {"custom": True}}}})
        kept = self.call("apply", selectedIds=["legacy", "beta"], defaultModel="legacy",
                         expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertTrue(kept["ok"], kept)
        self.assertEqual(kept["configured"][0], {"model": "legacy", "extra": {"x": "kept"}})
        cleared = self.call("apply", selectedIds=[], defaultModel="", expectedRevision=kept["revision"], allowEmpty=True)
        self.assertTrue(cleared["ok"], cleared)
        self.assertEqual(cleared["globalDefault"], "other/x")

    def test_structural_errors_duplicate_selection_and_missing_revision_refuse_without_writes(self):
        cases = [
            ({"providers": []}, {}),
            ({"providers": {"magpie": []}}, {}),
            ({"providers": {"magpie": {"models": {}}}}, {}),
            ({"model": "magpie/alpha"}, {}),
            ({"model": {"preferences": []}}, {}),
        ]
        for document, extra in cases:
            with self.subTest(document=document):
                before = self.write_settings(document)
                result = self.call("apply", selectedIds=["alpha"], defaultModel="alpha",
                                   expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False, **extra)
                self.assertFalse(result["ok"])
                self.assertEqual(self.settings.read_bytes(), before)
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        for fields in ({"selectedIds": ["alpha", "alpha"], "expectedRevision": hashlib.sha256(before).hexdigest()},
                       {"selectedIds": ["alpha"]}):
            result = self.call("apply", defaultModel="alpha", allowEmpty=False, **fields)
            self.assertFalse(result["ok"])
            self.assertEqual(self.settings.read_bytes(), before)

    def test_catalog_http_empty_html_malformed_and_illegal_ids_block_all_writes(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        for status, payload in [(401, {"data": [{"id": "alpha"}]}), (200, {"data": []}),
                                (200, "<html>login</html>"), (200, {"data": "wrong"}),
                                (200, {"data": [{"id": "bad\nmodel"}]})]:
            with self.subTest(status=status, payload=payload):
                CatalogHandler.status, CatalogHandler.payload = status, payload
                result = self.call("apply", selectedIds=[], defaultModel="",
                                   expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=True)
                self.assertFalse(result["ok"])
                self.assertEqual(self.settings.read_bytes(), before)


    def test_apply_detects_revision_change_after_catalog_before_atomic_replace(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        changed = b'{"external":true}'
        expected = hashlib.sha256(before).hexdigest()
        CatalogHandler.on_request = lambda: self.settings.write_bytes(changed)
        result = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                           expectedRevision=expected, allowEmpty=False)
        self.assertFalse(result["ok"])
        self.assertEqual(self.settings.read_bytes(), changed)
        self.assertFalse(list(self.root.glob("settings.json.*.bak")))

    def test_backup_failure_returns_error_and_preserves_original_bytes(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        real_open = os.open
        def fail_backup(path, *args, **kwargs):
            if str(path).endswith(".bak"):
                raise PermissionError("模拟备份目录不可写")
            return real_open(path, *args, **kwargs)
        with mock.patch.object(os, "open", side_effect=fail_backup):
            result = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                               expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertFalse(result["ok"])
        self.assertEqual(result["code"], "backup_failed")
        self.assertEqual(self.settings.read_bytes(), before)
        self.assertFalse(list(self.root.glob("settings.json.*.bak")))

    def test_second_apply_is_rejected_while_first_holds_lock(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}}})
        requested = threading.Event()
        release = threading.Event()
        def block_catalog():
            requested.set()
            release.wait(timeout=3)
        CatalogHandler.on_request = block_catalog
        first = {}
        def run_first():
            first["result"] = self.call("apply", selectedIds=["alpha", "beta"], defaultModel="alpha",
                                         expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        thread = threading.Thread(target=run_first)
        thread.start()
        self.assertTrue(requested.wait(timeout=3))
        second = self.call("apply", selectedIds=["alpha"], defaultModel="alpha",
                           expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=False)
        self.assertFalse(second["ok"])
        self.assertEqual(second["code"], "locked")
        release.set()
        thread.join(timeout=3)
        self.assertTrue(first["result"]["ok"], first)

    def test_read_invalid_gateway_url_keeps_existing_models(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": "http://[invalid", "apiKey": "private-key",
                                                                 "models": [{"model": "legacy"}], "model": "legacy"}}})
        result = self.call("read")
        self.assertTrue(result["ok"], result)
        self.assertFalse(result["catalogOk"])
        self.assertEqual(result["configured"], [{"model": "legacy"}])
        self.assertEqual(self.settings.read_bytes(), before)
        self.assertEqual(CatalogHandler.requests, [])

    def test_unchanged_provider_default_preserves_valid_different_global_default(self):
        for action in ("initialize", "apply"):
            with self.subTest(action=action):
                before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url + "/v1", "apiKey": "gateway-secret",
                                                                         "models": [{"model": "alpha"}, {"model": "beta"}],
                                                                         "model": "alpha"}}, "model": {"name": "magpie/beta"}})
                fields = {} if action == "initialize" else {"selectedIds": ["alpha", "beta"], "defaultModel": "alpha",
                                                              "expectedRevision": hashlib.sha256(before).hexdigest()}
                result = self.call(action, **fields)
                self.assertTrue(result["ok"], result)
                self.assertEqual(result["globalDefault"], "magpie/beta")
                self.assertFalse(result["changed"])
                self.assertEqual(self.settings.read_bytes(), before)

    def test_deleting_global_magpie_model_retargets_global_to_kept_provider_default(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}, {"model": "beta"}]}},
                                     "model": {"name": "magpie/beta"}})
        fields = {"selectedIds": ["alpha"], "defaultModel": "alpha",
                  "expectedRevision": hashlib.sha256(before).hexdigest(), "allowEmpty": False}
        for confirmation in ({}, {"allowGlobalDefaultChange": False}):
            with self.subTest(confirmation=confirmation):
                refused = self.call("apply", **fields, **confirmation)
                self.assertFalse(refused["ok"], refused)
                self.assertEqual(refused["code"], "global_default_confirmation")
                self.assertRegex(refused["error"], "确认.*全局默认.*替代")
                self.assertEqual(self.settings.read_bytes(), before)
                self.assertFalse(list(self.root.glob("*.bak")))
        result = self.call("apply", **fields, allowGlobalDefaultChange=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["globalDefault"], "magpie/alpha")
        self.assertEqual(result["defaultModel"], "alpha")
        saved = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(saved["model"]["name"], "magpie/alpha")
        self.assertEqual(pathlib.Path(result["backup"]).read_bytes(), before)

    def test_global_default_confirmation_requires_strict_boolean_even_without_removal(self):
        before = self.write_settings({"providers": {"magpie": {"baseUrl": self.url, "apiKey": "k", "model": "alpha",
                                                                 "models": [{"model": "alpha"}]}},
                                     "model": {"name": "magpie/alpha"}})
        for value in (None, 0, 1, "true", "false", [], {}):
            for selected in (["alpha"], []):
                with self.subTest(value=value, selected=selected):
                    result = self.call("apply", selectedIds=selected, defaultModel="alpha" if selected else "",
                                       expectedRevision=hashlib.sha256(before).hexdigest(), allowEmpty=True,
                                       allowGlobalDefaultChange=value)
                    self.assertFalse(result["ok"], result)
                    self.assertEqual(result["code"], "invalid_request")
                    self.assertEqual(self.settings.read_bytes(), before)
                    self.assertFalse(list(self.root.glob("*.bak")))

    def test_process_isolates_settings_per_server_path(self):
        first_path = self.root / "server-one" / "settings.json"
        second_path = self.root / "server-two" / "settings.json"
        first_request = {"action": "initialize", **self.connection}
        first = remote_models.process(str(first_path), first_request)
        second_request = {"action": "initialize", **{**self.connection, "gatewayKey": "second-key"}}
        second = remote_models.process(str(second_path), second_request)
        self.assertTrue(first["ok"])
        self.assertTrue(second["ok"])
        first_settings = json.loads(first_path.read_text(encoding="utf-8"))
        second_settings = json.loads(second_path.read_text(encoding="utf-8"))
        self.assertEqual(first_settings["providers"]["magpie"]["apiKey"], "gateway-secret")
        self.assertEqual(second_settings["providers"]["magpie"]["apiKey"], "second-key")
        self.assertNotEqual(first["path"], second["path"])

    def test_main_uses_fixed_qoder_cn_path_and_marked_output(self):
        home = pathlib.Path(tempfile.mkdtemp())
        try:
            alternative = self.root / "ignored-request-path.json"
            request = {"action": "initialize", "gatewayUrl": self.url, "gatewayKey": "private-key",
                       "path": str(alternative), "settingsPath": str(alternative)}
            encoded = base64.b64encode(json.dumps(request).encode()).decode()
            env = {**os.environ, "HOME": str(home), "USERPROFILE": str(home)}
            completed = subprocess.run([sys.executable, str(MODULE_PATH), encoded], env=env,
                                       capture_output=True, text=True, timeout=10)
            self.assertEqual(completed.returncode, 0)
            self.assertTrue(completed.stdout.startswith("__QODER_MODELS__"))
            self.assertEqual(len(completed.stdout.strip().splitlines()), 1)
            result = json.loads(completed.stdout[len("__QODER_MODELS__"):])
            self.assertTrue(result["ok"], result)
            self.assertTrue((home / ".qoder-cn" / "settings.json").is_file())
            self.assertFalse(alternative.exists())
            self.assertNotIn("private-key", completed.stdout)
        finally:
            import shutil
            shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
