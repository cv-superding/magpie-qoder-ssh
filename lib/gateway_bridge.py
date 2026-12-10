#!/usr/bin/env python3
"""
qoder-gateway-bridge
====================
把本地 Win11 的模型网关 (0.0.0.0:3425) 通过 SSH 隧道暴露到远程服务器,
让远端的 qoderclicn / 任何 CLI 工具用上你的自定义模型。

为什么必须用隧道
---------------
你的网关地址是 192.168.x.x:3425 (局域网), 服务器在公网另一台机器,
两者不在同一网络, 服务器无法直连。SSH 隧道是唯一通路。

架构
----
  远端进程 --> 127.0.0.1:PORT (远端本地口)
                  |  SSH 通道 (direct-tcpip)
                  v
             本地 Win11 127.0.0.1:3425 (真实网关)

实现方式
-------
paramiko 的 `forwarded-tcpip` 在这台远端不可用(远端->本地数据不投递),
所以不用 ssh -R。改为: 远端跑一个极简 TCP 中继, 它把收到的字节写入
SSH session 的 stdin, 从 stdout 读回写客户端 —— 全程走 session 通道。

用法
----
  python gateway_bridge.py --check     # 自检
  python gateway_bridge.py             # 常驻
  python gateway_bridge.py --log-file bridge.log  # 独立运行时同时写 UTF-8 日志
  python gateway_bridge.py --stop      # 清理
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import socket
import struct
import sys
import threading
import time
import urllib.request
import uuid

import paramiko

try:
    from gateway_image_strip import StripProxy
except ImportError:  # 以包形式导入时（测试夹具）走同目录相对路径
    import sys as _sys
    from pathlib import Path as _Path

    _sys.path.insert(0, str(_Path(__file__).resolve().parent))
    from gateway_image_strip import StripProxy

HOST = os.environ.get("QODER_SSH_HOST", "")
PORT = int(os.environ.get("QODER_SSH_PORT", "58222"))
USER = os.environ.get("QODER_SSH_USER", "")
PASSWORD = os.environ.get("QODER_SSH_PASS", "")

GATEWAY_HOST = os.environ.get("QODER_GATEWAY_HOST", "127.0.0.1")
GATEWAY_PORT = int(os.environ.get("QODER_GATEWAY_PORT", "3425"))
REMOTE_PORT = int(os.environ.get("QODER_REMOTE_PORT", "23425"))

API_KEY = os.environ.get("QODER_API_KEY", "magpie")
MODEL = os.environ.get("QODER_MODEL", "group/trae-deepseekv4.1flash")

# 上行图片裁剪: 只保留最新 N 张图, 其余替换为占位文本。0/off 关闭。
_STRIP_RAW = os.environ.get("QODER_STRIP_IMAGES", "1").strip().lower()
STRIP_IMAGES = _STRIP_RAW not in ("0", "off", "false", "no", "disabled", "")
try:
    STRIP_KEEP = max(0, int(os.environ.get("QODER_STRIP_KEEP", "1")))
except ValueError:
    STRIP_KEEP = 1

# 本地单实例锁端口；远端归属另由同用户、同端口的接管锁保护。
LOCK_PORT = int(os.environ.get("QODER_LOCK_PORT", "34255"))
_lock_sock = None


def acquire_single_instance() -> bool:
    """绑定本地端口作为进程锁；已被占用说明已有实例在跑。"""
    global _lock_sock
    s = socket.socket()
    # Windows 上不设 SO_REUSEADDR，第二个 bind 会直接 WSAEADDRINUSE
    try:
        s.bind(("127.0.0.1", LOCK_PORT))
        s.listen(1)
    except OSError:
        try:
            s.close()
        except Exception:
            pass
        return False
    _lock_sock = s
    return True

AGENT_SRC = r'''#!/usr/bin/env python3
"""远端 TCP 中继: 监听本地端口, 数据经 stdin/stdout 帧协议回传本地。"""
import os, socket, struct, sys, threading, time

LISTEN_PORT = %(port)d
HDR = struct.Struct("!BQI")
OUT = threading.Lock()
SOCKS = {}
LOCK = threading.Lock()
MAX_FRAME = 16 * 1024 * 1024
AGENT_DIR = "/tmp"
HEARTBEAT_TIMEOUT = 30.0
LAST_HEARTBEAT = 0.0
REMOTE_FILTER = None
REMOTE_KEEP = 1
# REMOTE_FILTER_BOOTSTRAP


def listener_inodes():
    """Only IPv4 loopback LISTEN sockets on this agent's configured port."""
    address = f"0100007F:{LISTEN_PORT:04X}"
    with open("/proc/net/tcp") as f:
        return {parts[9] for line in f if len(parts := line.split()) > 9
                and parts[1] == address and parts[3] == "0A"}


def owned_listener(pid, inodes):
    """Read untrusted process/script data; never execute it or match a shell substring."""
    import ast, re, stat
    root = f"/proc/{pid}"
    try:
        if os.stat(root).st_uid != os.getuid():
            return None
        with open(root + "/cmdline", "rb") as f:
            argv = f.read(4096).rstrip(b"\0").decode().split("\0")
        if (len(argv) != 3 or argv[1] != "-u"
                or not re.fullmatch(r"python(?:\d+(?:\.\d+)*)?", os.path.basename(argv[0]))
                or os.path.dirname(argv[2]) != AGENT_DIR
                or not re.fullmatch(r"qoder_gw_agent_(?:\d+|[0-9a-f]{32})\.py", os.path.basename(argv[2]))):
            return None
        # Match the pre-ownership version too, but require its exact module marker,
        # frame signature and literal port in an owned regular file, not just its name.
        fd = os.open(argv[2], os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            info = os.fstat(f.fileno())
            if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode) or info.st_size > 65536:
                return None
            source = f.read(65537)
        tree = ast.parse(source)
        if (ast.get_docstring(tree) != "远端 TCP 中继: 监听本地端口, 数据经 stdin/stdout 帧协议回传本地。"
                or 'HDR = struct.Struct("!BQI")' not in source
                or not {"serve", "stdin_loop", "send"}.issubset(
                    {node.name for node in tree.body if isinstance(node, ast.FunctionDef)})
                or not any(isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant)
                           and type(node.value.value) is int and node.value.value == LISTEN_PORT
                           and any(isinstance(target, ast.Name) and target.id == "LISTEN_PORT"
                                   for target in node.targets) for node in tree.body)):
            return None
        targets = {f"socket:[{inode}]" for inode in inodes}
        if not any(os.readlink(root + "/fd/" + name) in targets for name in os.listdir(root + "/fd")):
            return None
        with open(root + "/stat") as f:
            started = f.read().rsplit(")", 1)[1].split()[19]
        return started, tuple(argv)
    except (OSError, ValueError, SyntaxError, UnicodeError, IndexError):
        return None


def reap_listeners():
    """Replace verified same-port agents, including multiple legacy shared listeners."""
    import signal
    inodes = listener_inodes()
    if not inodes:
        return
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        identity = owned_listener(pid, inodes)
        if identity is None:
            continue
        pidfd = None
        try:
            # Pin the process when the kernel supports pidfds; /proc start time is
            # rechecked before every signal on older Linux/Python combinations.
            if hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"):
                try:
                    pidfd = os.pidfd_open(pid)
                except OSError:
                    pass
            for sig in (signal.SIGTERM, signal.SIGKILL):
                if owned_listener(pid, listener_inodes()) != identity:
                    break
                if pidfd is not None:
                    signal.pidfd_send_signal(pidfd, sig)
                else:
                    os.kill(pid, sig)
                deadline = time.monotonic() + 1.0
                while time.monotonic() < deadline:
                    if owned_listener(pid, listener_inodes()) != identity:
                        break
                    time.sleep(0.05)
        except ProcessLookupError:
            pass
        finally:
            if pidfd is not None:
                os.close(pidfd)


def port_lock():
    """Keep the lock inode across restarts: unlinking it would split concurrent owners."""
    import contextlib, fcntl, stat

    @contextlib.contextmanager
    def locked():
        path = f"{AGENT_DIR}/qoder_gw_{os.getuid()}_{LISTEN_PORT}.lock"
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or not stat.S_ISREG(info.st_mode):
                raise RuntimeError("invalid gateway port lock owner")
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            os.close(fd)
    return locked()


def heartbeat_watchdog():
    while True:
        time.sleep(min(1.0, HEARTBEAT_TIMEOUT / 2))
        if time.monotonic() - LAST_HEARTBEAT > HEARTBEAT_TIMEOUT:
            log("bridge heartbeat expired")
            os._exit(0)


def read_exact(stream, length):
    data = bytearray()
    while len(data) < length:
        chunk = stream.read(length - len(data))
        if not chunk:
            raise EOFError("incomplete frame")
        data.extend(chunk)
    return bytes(data)


def log(m):
    try:
        open(%(log)r, "a").write(m + "\n")
    except Exception:
        pass


def send(typ, cid, payload=b""):
    with OUT:
        try:
            sys.stdout.buffer.write(HDR.pack(typ, cid, len(payload)) + payload)
            sys.stdout.buffer.flush()
        except Exception:
            os._exit(0)


def drop(cid):
    with LOCK:
        s = SOCKS.pop(cid, None)
    if s:
        try:
            s.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            s.close()
        except Exception:
            pass


def reader(cid, s):
    try:
        if REMOTE_FILTER is not None:
            s.settimeout(120)
            payload = REMOTE_FILTER["prepare_request"](s, REMOTE_KEEP, log)
            s.settimeout(None)
            for offset in range(0, len(payload), 65536):
                send(ord("D"), cid, payload[offset:offset + 65536])
        while True:
            d = s.recv(65536)
            if not d:
                # EOF is a request half-close, not cancellation of the response.
                send(ord("H"), cid)
                return
            send(ord("D"), cid, d)
    except Exception as exc:
        log("reader-error cid=%%d type=%%s" %% (cid, type(exc).__name__))
        try:
            send(ord("C"), cid)
        finally:
            drop(cid)


def stdin_loop():
    global LAST_HEARTBEAT
    f = sys.stdin.buffer
    while True:
        try:
            h = read_exact(f, HDR.size)
            typ, cid, ln = HDR.unpack(h)
            if (ln > MAX_FRAME or typ not in (ord("D"), ord("C"), ord("Q"), ord("P"))
                    or (typ != ord("D") and ln) or (typ == ord("P") and cid != 0)):
                os._exit(0)
            p = read_exact(f, ln)
        except (EOFError, OSError, struct.error):
            os._exit(0)
        if typ == ord("D"): 
            with LOCK:
                s = SOCKS.get(cid)
            if s:
                try:
                    s.sendall(p)
                except Exception:
                    drop(cid)
        elif typ == ord("C"):
            drop(cid)
        elif typ == ord("Q"):
            os._exit(0)
        elif typ == ord("P"):
            LAST_HEARTBEAT = time.monotonic()


def serve():
    global LAST_HEARTBEAT
    LAST_HEARTBEAT = time.monotonic()
    threading.Thread(target=heartbeat_watchdog, daemon=True).start()
    # The lock covers inspection, replacement and bind/listen as one operation.
    # Only the newest starter owns this port; an unknown listener makes bind fail.
    with port_lock():
        reap_listeners()
        srv = socket.socket()
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", LISTEN_PORT))
        srv.listen(128)
    log("listen %%d" %% LISTEN_PORT)
    send(ord("R"), 0, ("READY " + os.path.basename(__file__)).encode())
    n = 0
    while True:
        c, a = srv.accept()
        n += 1
        with LOCK:
            SOCKS[n] = c
        log("accept %%s cid=%%d" %% (a, n))
        send(ord("O"), n, ("%%s:%%s" %% a).encode())
        threading.Thread(target=reader, args=(n, c), daemon=True).start()


if __name__ == "__main__":
    if sys.argv[1:] == ["--stop"]:
        with port_lock():
            reap_listeners()
        print("DONE")
    else:
        threading.Thread(target=stdin_loop, daemon=True).start()
        serve()
'''


MAX_FRAME = 16 * 1024 * 1024


def read_exact(stream, length):
    data = bytearray()
    while len(data) < length:
        chunk = stream.read(length - len(data))
        if not chunk:
            raise EOFError("incomplete frame")
        data.extend(chunk)
    return bytes(data)


def validate_ssh_config():
    missing = [name for name, value in (("QODER_SSH_HOST", HOST), ("QODER_SSH_USER", USER),
                                        ("QODER_SSH_PASS", PASSWORD)) if not value]
    if missing:
        raise ValueError("缺少 SSH 配置: " + ", ".join(missing))


def ssh_connect() -> paramiko.SSHClient:
    validate_ssh_config()
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(
        HOST, port=PORT, username=USER, password=PASSWORD, timeout=30,
        banner_timeout=40, auth_timeout=40, look_for_keys=False, allow_agent=False,
    )
    if c.get_transport():
        c.get_transport().set_keepalive(15)
    return c


def run(cli, cmd, timeout=60.0):
    _, o, e = cli.exec_command(cmd, timeout=timeout)
    try:
        rc = o.channel.recv_exit_status()
    except Exception:
        rc = -1
    return rc, (o.read() + e.read()).decode("utf-8", "replace")


class Bridge:
    HDR = struct.Struct("!BQI")

    def __init__(self, cli):
        self.cli = cli
        self.tr = cli.get_transport()
        self.chan = None
        self.conns = {}
        self.lock = threading.Lock()
        self.wlock = threading.Lock()
        self.ready = threading.Event()
        self.stopped = threading.Event()
        # A local PID is not unique across machines or reconnect attempts.
        self.agent = f"/tmp/qoder_gw_agent_{uuid.uuid4().hex}.py"
        self.agent_log = self.agent[:-3] + ".log"
        self.stats = {"n": 0, "up": 0, "down": 0}
        self.strip = None

    def _target(self):
        """上行裁剪开启时, 先经过同进程内的回环 HTTP 代理。"""
        if not STRIP_IMAGES:
            return GATEWAY_HOST, GATEWAY_PORT
        with self.lock:
            proxy = self.strip
            if proxy is not None and proxy.alive():
                return "127.0.0.1", proxy.port
            proxy = StripProxy(GATEWAY_HOST, GATEWAY_PORT, STRIP_KEEP,
                               log=lambda m: print(m, flush=True))
            try:
                port = proxy.start()
            except Exception as e:
                print(f"  [warn] 图片裁剪代理启动失败, 直连网关: {e}", flush=True)
                self.strip = None
                return GATEWAY_HOST, GATEWAY_PORT
            self.strip = proxy
            return "127.0.0.1", port

    def _send(self, typ, cid, payload=b""):
        with self.wlock:
            self.chan.sendall(self.HDR.pack(typ, cid, len(payload)) + payload)

    def _upstream(self, cid, origin):
        host, port = self._target()
        try:
            s = socket.create_connection((host, port), timeout=10)
            s.settimeout(None)
        except Exception as e:
            print(f"  [conn {cid}] 网关连接失败: {e}", flush=True)
            self._send(ord("C"), cid)
            return
        with self.lock:
            self.conns[cid] = s
            self.stats["n"] += 1
        print(f"  [open] cid={cid} <- {origin}", flush=True)

        def pump():
            try:
                while True:
                    d = s.recv(65536)
                    if not d:
                        break
                    self._send(ord("D"), cid, d)
                    with self.lock:
                        self.stats["down"] += len(d)
            except Exception as exc:
                print(f"  [conn-error] cid={cid} phase=read-response type={type(exc).__name__}", flush=True)
            finally:
                try:
                    self._send(ord("C"), cid)
                except Exception:
                    pass
                with self.lock:
                    self.conns.pop(cid, None)
                try:
                    s.close()
                except Exception:
                    pass

        threading.Thread(target=pump, daemon=True).start()

    def _reader(self):
        f = self.chan.makefile("rb", 0)
        try:
            while True:
                try:
                    h = read_exact(f, self.HDR.size)
                except EOFError:
                    print("  [warn] 通道关闭", flush=True)
                    break
                typ, cid, ln = self.HDR.unpack(h)
                if ln > MAX_FRAME or typ not in (ord("R"), ord("O"), ord("D"), ord("C"), ord("H")):
                    print("  [warn] 无效桥接帧", flush=True)
                    break
                try:
                    p = read_exact(f, ln)
                except EOFError:
                    print("  [warn] 不完整桥接帧", flush=True)
                    break
                if typ == ord("R"):
                    if cid != 0 or p != ("READY " + self.agent.rsplit("/", 1)[-1]).encode():
                        print("  [warn] agent readiness 帧无效", flush=True)
                        break
                    print(f"  [ok] agent 就绪 {p.decode(errors='replace')}", flush=True)
                    self.ready.set()
                elif typ == ord("O"):
                    self._upstream(cid, p.decode(errors="replace"))
                elif typ == ord("D"):
                    with self.lock:
                        s = self.conns.get(cid)
                    if s:
                        try:
                            s.sendall(p)
                            with self.lock:
                                self.stats["up"] += len(p)
                        except Exception as exc:
                            print(f"  [conn-error] cid={cid} phase=send-request type={type(exc).__name__}", flush=True)
                            with self.lock:
                                self.conns.pop(cid, None)
                            try:
                                s.shutdown(socket.SHUT_RDWR)
                            except OSError:
                                pass
                            s.close()
                            self._send(ord("C"), cid)
                elif typ == ord("H"):
                    with self.lock:
                        s = self.conns.get(cid)
                    if s:
                        try:
                            s.shutdown(socket.SHUT_WR)
                        except OSError:
                            pass
                elif typ == ord("C"):
                    with self.lock:
                        s = self.conns.pop(cid, None)
                    if s:
                        try:
                            s.close()
                        except Exception:
                            pass
        except (OSError, EOFError, struct.error, ValueError) as e:
            print(f"  [warn] 桥接读取异常: {e}", flush=True)
        finally:
            self.stopped.set()
            self.ready.clear()
            print("  [bridge-state] disconnected", flush=True)
            with self.lock:
                conns = list(self.conns.values())
                self.conns.clear()
            for s in conns:
                try:
                    s.close()
                except Exception:
                    pass
            try:
                self.chan.close()
            except Exception:
                pass

    def _heartbeat(self):
        while not self.stopped.is_set():
            try:
                self._send(ord("P"), 0)
            except Exception:
                self.close()
                return
            if self.stopped.wait(5.0):
                return

    def start(self, wait=25.0):
        code = build_agent_source(REMOTE_PORT, self.agent_log)
        b64 = base64.b64encode(code.encode()).decode()
        cmd = (
            f"python3 -c \"import base64;open('{self.agent}','xb')"
            f".write(base64.b64decode('{b64}'))\" && echo PUSHED"
        )
        rc, out = run(self.cli, cmd, 40)
        if rc != 0 or "PUSHED" not in out:
            print(f"  [err] 推送失败: {out}", flush=True)
            return False
        print(f"  [ok] agent 就位 {self.agent}", flush=True)

        self.chan = self.tr.open_session(timeout=25)
        self.chan.exec_command(f"python3 -u {self.agent} 2>>{self.agent_log}")
        threading.Thread(target=self._reader, daemon=True).start()

        dl = time.monotonic() + wait
        while time.monotonic() < dl and not self.stopped.is_set():
            if self.ready.is_set():
                threading.Thread(target=self._heartbeat, daemon=True).start()
                return True
            self.stopped.wait(0.2)
        self.close()
        _, tail = run(self.cli, f"tail -15 {self.agent_log} 2>/dev/null", 15)
        print(f"  [err] 未就绪:\n{tail}", flush=True)
        return False

    def close(self):
        self.stopped.set()
        self.ready.clear()
        try:
            self._send(ord("Q"), 0)
        except Exception:
            pass
        with self.lock:
            for s in self.conns.values():
                try:
                    s.close()
                except Exception:
                    pass
            self.conns.clear()
        if self.chan:
            try:
                self.chan.close()
            except Exception:
                pass
        with self.lock:
            proxy, self.strip = self.strip, None
        if proxy is not None:
            try:
                proxy.stop()
            except Exception:
                pass


def gw_ok():
    try:
        r = urllib.request.urlopen(
            urllib.request.Request(
                f"http://{GATEWAY_HOST}:{GATEWAY_PORT}/v1/models",
                headers={"Authorization": f"Bearer {API_KEY}"},
            ),
            timeout=10,
        )
        d = json.loads(r.read())
        ids = [m.get("id") for m in d.get("data", [])]
        return MODEL in ids, f"{len(ids)} 个模型, 目标存在={MODEL in ids}"
    except Exception as e:
        return False, repr(e)


def do_check():
    print("=" * 64)
    print(f"本地网关  http://{GATEWAY_HOST}:{GATEWAY_PORT}")
    print(f"远端口    127.0.0.1:{REMOTE_PORT}")
    print("=" * 64)
    ok, msg = gw_ok()
    print(f"[1/3] 本地网关 {'OK' if ok else 'FAIL'}  {msg}")
    if not ok:
        return 1

    cli = ssh_connect()
    print("[2/3] SSH 已连接")
    br = Bridge(cli)
    try:
        if not br.start():
            return 1
        print("[3/3] 远端实测")
        probe = (
            "import json,urllib.request\n"
            "try:\n"
            f"    r=urllib.request.urlopen(urllib.request.Request("
            f"'http://127.0.0.1:{REMOTE_PORT}/v1/models',"
            f"headers={{'Authorization':'Bearer {API_KEY}'}}),timeout=25)\n"
            "    d=json.loads(r.read())\n"
            f"    ids=[m['id'] for m in d['data']]\n"
            "    print('REMOTE_OK n=%d target=%s' % (len(ids), "
            f"{MODEL!r} in ids))\n"
            "except Exception as e:\n"
            "    print('REMOTE_FAIL', repr(e))\n"
        )
        b64 = base64.b64encode(probe.encode()).decode()
        rc, out = run(
            cli,
            f"python3 -c \"import base64;exec(base64.b64decode('{b64}'))\" 2>&1",
            60,
        )
        print(f"      rc={rc}")
        print("      " + out.strip())
        with br.lock:
            print(f"      统计 {br.stats}")
        return 0 if rc == 0 and "REMOTE_OK" in out and "target=True" in out else 1
    finally:
        br.close()
        cli.close()


class Tee:
    """独立 CLI 的控制台/文件双输出；插件托管时由父进程捕获管道并写日志。"""

    def __init__(self, *streams):
        self.streams = streams

    def write(self, s):
        n = 0
        for st in self.streams:
            try:
                n = st.write(s)
                st.flush()
            except Exception:
                pass
        return n

    def flush(self):
        for st in self.streams:
            try:
                st.flush()
            except Exception:
                pass


def install_tee(path):
    """装 Tee；失败不影响主流程。"""
    try:
        f = open(path, "a", encoding="utf-8", errors="replace")
        sys.stdout = Tee(sys.__stdout__, f)
        sys.stderr = Tee(sys.__stderr__, f)
        return True
    except Exception:
        return False


def do_run(log_file=None):
    if log_file:
        install_tee(log_file)
    try:
        validate_ssh_config()
    except ValueError as e:
        print(f"[err] {e}", flush=True)
        return 1
    if not acquire_single_instance():
        print(
            f"[err] 已有 gateway_bridge 实例在运行 (锁端口 127.0.0.1:{LOCK_PORT})。\n"
            "      本实例直接退出，避免两个进程互相杀掉对方的远端 agent。\n"
            "      如需重启，请先关闭之前那个窗口，或用 --stop 清理。",
            flush=True,
        )
        return 2
    # Host/plugin startup is asynchronous; wait before attempting SSH.
    for attempt in range(20):
        ok, msg = gw_ok()
        if ok:
            break
        print(f"[wait] 本地网关/目标模型尚未就绪 attempt={attempt + 1}", flush=True)
        try:
            time.sleep(3)
        except KeyboardInterrupt:
            return 0
    if not ok:
        print(f"[err] 本地网关/目标模型不可用: {msg}")
        return 1
    print(f"[ok] 本地网关 {msg}")
    if STRIP_IMAGES:
        print(f"[ok] 上行图片裁剪: 保留最新 {STRIP_KEEP} 张，其余替换为占位文本", flush=True)
    else:
        print("[ok] 上行图片裁剪: 关闭", flush=True)

    backoff = 3
    while True:
        print(f"[{time.strftime('%H:%M:%S')}] 建立隧道", flush=True)
        cli = br = None
        t0 = time.time()
        try:
            cli = ssh_connect()
            br = Bridge(cli)
            if not br.start():
                raise RuntimeError("agent 未就绪")
            print(
                f"  [up] 远端可用: http://127.0.0.1:{REMOTE_PORT}/v1\n"
                f"       在远端终端执行:\n"
                f'       export OPENAI_BASE_URL="http://127.0.0.1:{REMOTE_PORT}/v1"\n'
                '       export OPENAI_API_KEY="<configured-api-key>"\n'
                f'       export OPENAI_MODEL="{MODEL}"',
                flush=True,
            )
            backoff = 3
            last = 0
            while True:
                time.sleep(2)
                if not br.tr or not br.tr.is_active():
                    print("  [warn] SSH 断开", flush=True)
                    break
                if not br.ready.is_set() or (br.chan and (br.chan.closed or br.chan.exit_status_ready())):
                    print("  [warn] agent 退出", flush=True)
                    break
                up = int(time.time() - t0)
                if up and up // 60 != last:
                    last = up // 60
                    with br.lock:
                        st = dict(br.stats)
                    print(
                        f"  [alive] {last}min 连接={st['n']} "
                        f"下行={st['down'] // 1024}KB 上行={st['up'] // 1024}KB",
                        flush=True,
                    )
        except KeyboardInterrupt:
            print("\n[stop] 关闭中", flush=True)
            if br:
                br.close()
            if cli:
                cli.close()
            return 0
        except Exception as e:
            print(f"  [err] {e!r}", flush=True)
        finally:
            if br:
                try:
                    br.close()
                except Exception:
                    pass
            if cli:
                try:
                    cli.close()
                except Exception:
                    pass
        print(f"  {backoff}s 后重连", flush=True)
        try:
            time.sleep(backoff)
        except KeyboardInterrupt:
            return 0
        backoff = min(60, backoff * 2)


def build_agent_source(port, log_path):
    code = AGENT_SRC % {"port": port, "log": log_path}
    if STRIP_IMAGES:
        from pathlib import Path
        source = Path(__file__).with_name("gateway_image_strip.py").read_text(encoding="utf-8")
        bootstrap = ("REMOTE_FILTER = {}\nexec(" + repr(source) +
                     ", REMOTE_FILTER)\nREMOTE_KEEP = " + str(STRIP_KEEP))
        code = code.replace("# REMOTE_FILTER_BOOTSTRAP", bootstrap)
    return code


def do_stop():
    cli = ssh_connect()
    try:
        # Use the same verified port-scoped cleanup as startup; retain diagnostics.
        code = AGENT_SRC % {"port": REMOTE_PORT, "log": "/dev/null"}
        b64 = base64.b64encode(code.encode()).decode()
        rc, out = run(
            cli,
            f"python3 -c \"import base64;exec(base64.b64decode('{b64}'))\" --stop",
            25,
        )
        print(out.strip())
        return 0 if rc == 0 else 1
    finally:
        cli.close()
    return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--stop", action="store_true")
    ap.add_argument("--log-file", default=None,
                    help="独立运行时同时把日志写进 UTF-8 文件；插件托管时由父进程写入")
    a = ap.parse_args()
    if a.stop:
        return do_stop()
    return do_check() if a.check else do_run(a.log_file)


if __name__ == "__main__":
    sys.exit(main())
