"""Local ownership regressions: fake SSH plus Linux loopback/proc fixtures only."""
import contextlib
import importlib.util
import io
import os
from pathlib import Path
import select
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "lib" / "gateway_bridge.py"
WORKSPACE = SOURCE.parents[2]
FIXTURE_ROOT = WORKSPACE / "outputs" / "sse-setup-20261208"
FIXTURE_ENV = {"QODER_SSH_HOST": "fixture.invalid", "QODER_SSH_PORT": "2222",
               "QODER_SSH_USER": "fixture", "QODER_SSH_PASS": "fixture-only"}


def load_bridge():
    with patch.dict(sys.modules, {"paramiko": types.SimpleNamespace()}), patch.dict(os.environ, FIXTURE_ENV):
        spec = importlib.util.spec_from_file_location("bridge_ownership_fixture", SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module


bridge = load_bridge()
HDR = struct.Struct("!BQI")

# Frozen old-agent behavior: numeric local-PID filename, shared listener, retained
# session stdin. Its fixed protocol/script markers match the shipped 3.2.6 agent.
LEGACY_AGENT = '''#!/usr/bin/env python3
"""远端 TCP 中继: 监听本地端口, 数据经 stdin/stdout 帧协议回传本地。"""
import os, socket, struct, sys, threading, time
LISTEN_PORT = {port}
HDR = struct.Struct("!BQI")
SOCKS = {{}}
def send(typ, cid, payload=b""):
    sys.stdout.buffer.write(HDR.pack(typ, cid, len(payload)) + payload)
    sys.stdout.buffer.flush()
def stdin_loop():
    while sys.stdin.buffer.read(1):
        pass
    os._exit(0)
def serve():
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
    srv.bind(("127.0.0.1", LISTEN_PORT))
    srv.listen(128)
    send(ord("R"), 0, b"READY")
    while True:
        c, _ = srv.accept()
        c.close()
threading.Thread(target=stdin_loop, daemon=True).start()
serve()
'''


class FakeChannel:
    def __init__(self, data=b""):
        self.data = io.BytesIO(data)
        self.closed = False
        self.commands = []
        self.sent = []

    def makefile(self, *_):
        return self.data

    def exec_command(self, command):
        self.commands.append(command)

    def sendall(self, value):
        self.sent.append(value)

    def close(self):
        self.closed = True

    def exit_status_ready(self):
        return self.closed


class OwnershipUnitTests(unittest.TestCase):
    def test_deployed_agent_embeds_remote_filter_before_ssh_reader(self):
        with patch.object(bridge, "STRIP_IMAGES", True), patch.object(bridge, "STRIP_KEEP", 1):
            code = bridge.build_agent_source(23425, "/tmp/fixture.log")
        self.assertLess(len(code.encode()), 65536)
        namespace = {"__name__": "fixture", "__file__": "/tmp/fixture.py"}
        exec(compile(code, "<agent-fixture>", "exec"), namespace)
        self.assertTrue(callable(namespace["REMOTE_FILTER"]["prepare_request"]))
        self.assertEqual(namespace["REMOTE_KEEP"], 1)
        with patch.object(bridge, "STRIP_IMAGES", False):
            plain = bridge.build_agent_source(23425, "/tmp/fixture.log")
        self.assertNotIn("exec(", plain)


    def test_same_local_pid_on_two_hosts_does_not_share_agent_paths(self):
        with patch.object(os, "getpid", return_value=12345):
            first, second = load_bridge(), load_bridge()
            a = first.Bridge(types.SimpleNamespace(get_transport=lambda: None))
            b = second.Bridge(types.SimpleNamespace(get_transport=lambda: None))
        self.assertNotEqual(getattr(a, "agent", first.AGENT if hasattr(first, "AGENT") else None),
                            getattr(b, "agent", second.AGENT if hasattr(second, "AGENT") else None))

    def test_reconnect_uses_fresh_agent_path(self):
        cli = types.SimpleNamespace(get_transport=lambda: None)
        a, b = bridge.Bridge(cli), bridge.Bridge(cli)
        self.assertTrue(hasattr(a, "agent"), "each Bridge needs its own remote instance path")
        self.assertNotEqual(a.agent, b.agent)

    def test_start_does_not_execute_pid_pattern_kill(self):
        channel = FakeChannel()
        cli = types.SimpleNamespace(get_transport=lambda: types.SimpleNamespace(open_session=lambda **_: channel))
        br = bridge.Bridge(cli)
        commands = []

        def run(_cli, command, _timeout=60):
            commands.append(command)
            return 0, "PUSHED"

        with patch.object(bridge, "run", side_effect=run), contextlib.redirect_stdout(io.StringIO()):
            br.start(wait=0)
        self.assertTrue(commands)
        self.assertFalse(any("pkill" in command for command in commands))
        self.assertTrue(channel.closed, "failed start must close its session")

    def test_plain_ready_from_another_instance_is_rejected(self):
        br = bridge.Bridge(types.SimpleNamespace(get_transport=lambda: None))
        br.chan = FakeChannel(HDR.pack(ord("R"), 0, 5) + b"READY")
        events = []
        br.ready = types.SimpleNamespace(set=lambda: events.append("set"), clear=lambda: events.append("clear"))
        with contextlib.redirect_stdout(io.StringIO()):
            br._reader()
        self.assertNotIn("set", events)

    def test_matching_ready_sets_readiness(self):
        br = bridge.Bridge(types.SimpleNamespace(get_transport=lambda: None))
        self.assertTrue(hasattr(br, "agent"), "agent identity must be available for readiness verification")
        payload = ("READY " + br.agent.rsplit("/", 1)[-1]).encode()
        br.chan = FakeChannel(HDR.pack(ord("R"), 0, len(payload)) + payload)
        events = []
        br.ready = types.SimpleNamespace(set=lambda: events.append("set"), clear=lambda: events.append("clear"))
        with contextlib.redirect_stdout(io.StringIO()):
            br._reader()
        self.assertIn("set", events)

    def test_agent_never_enables_shared_listener(self):
        self.assertNotIn("SO_REUSEPORT", bridge.AGENT_SRC)

    def test_credentials_have_no_embedded_ssh_defaults(self):
        with patch.dict(os.environ, {}, clear=True), patch.dict(sys.modules, {"paramiko": types.SimpleNamespace()}):
            spec = importlib.util.spec_from_file_location("bridge_no_credentials_fixture", SOURCE)
            empty = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(empty)
        self.assertTrue(not empty.HOST and not empty.USER and not empty.PASSWORD,
                        "SSH identity must come from explicit environment configuration")
        with patch.object(empty, "acquire_single_instance", side_effect=AssertionError("bound socket")), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(empty.do_run(), 1)

    def test_credentials_key_is_redacted_in_startup_log(self):
        cli = types.SimpleNamespace(close=lambda: None)
        running = types.SimpleNamespace(start=lambda: True, close=lambda: None)
        output = io.StringIO()
        with patch.object(bridge, "acquire_single_instance", return_value=True), \
                patch.object(bridge, "gw_ok", return_value=(True, "fixture")), \
                patch.object(bridge, "ssh_connect", return_value=cli), \
                patch.object(bridge, "Bridge", return_value=running), \
                patch.object(bridge, "API_KEY", "fixture-secret-api-key"), \
                patch.object(bridge.time, "sleep", side_effect=KeyboardInterrupt), \
                contextlib.redirect_stdout(output):
            self.assertEqual(bridge.do_run(), 0)
        self.assertNotIn("fixture-secret-api-key", output.getvalue())

    def test_local_heartbeat_sends_a_zero_length_control_frame(self):
        br = bridge.Bridge(types.SimpleNamespace(get_transport=lambda: None))
        br.chan = FakeChannel()
        br.stopped = types.SimpleNamespace(is_set=lambda: False, wait=lambda _: True)
        br._heartbeat()
        self.assertEqual(br.chan.sent, [HDR.pack(ord("P"), 0, 0)])


@unittest.skipUnless(sys.platform.startswith("linux"), "Linux /proc ownership integration fixtures")
class LinuxOwnershipTests(unittest.TestCase):
    def setUp(self):
        FIXTURE_ROOT.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(prefix="ownership-fixture-", dir=FIXTURE_ROOT)
        self.root = Path(self.temp.name)
        self.children = []
        self.port = self.free_port()

    def tearDown(self):
        for process in self.children:
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=2)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream:
                    stream.close()
        self.temp.cleanup()

    @staticmethod
    def free_port():
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            return sock.getsockname()[1]

    def spawn(self, name, source):
        path = self.root / name
        path.write_text(source, encoding="utf-8")
        process = subprocess.Popen([sys.executable, "-u", str(path)], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        self.children.append(process)
        return process

    def new_agent(self, name, port=None, lease=30.0):
        code = bridge.AGENT_SRC % {"port": port or self.port, "log": str(self.root / (name + ".log"))}
        # Only relocate the remote filesystem fixture and shorten its real timeout.
        code = code.replace('AGENT_DIR = "/tmp"', f"AGENT_DIR = {str(self.root)!r}")
        code = code.replace("HEARTBEAT_TIMEOUT = 30.0", f"HEARTBEAT_TIMEOUT = {lease!r}")
        return self.spawn(name, code)

    def legacy(self, name, port=None, source=None):
        return self.spawn(name, source or LEGACY_AGENT.format(port=port or self.port))

    def read_frame(self, process, timeout=3):
        deadline = time.monotonic() + timeout
        data = bytearray()
        needed = HDR.size
        while len(data) < needed:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([process.stdout], [], [], max(0, remaining))[0]:
                return None
            chunk = os.read(process.stdout.fileno(), needed - len(data))
            if not chunk:
                return None
            data.extend(chunk)
            if len(data) == HDR.size:
                _, _, size = HDR.unpack(data)
                needed += size
        typ, cid, size = HDR.unpack(data[:HDR.size])
        return chr(typ), cid, bytes(data[HDR.size:])

    def ready(self, process):
        result = self.read_frame(process)
        self.assertIsNotNone(result, "agent failed to report readiness")
        self.assertEqual(result[:2], ("R", 0))
        return result[2]

    def assert_exits(self, process, timeout=3):
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.fail("superseded or expired agent retained its listener")

    def test_takeover_reaps_both_legacy_listeners_only_on_same_port(self):
        old1 = self.legacy("qoder_gw_agent_11111.py")
        self.ready(old1)
        old2 = self.legacy("qoder_gw_agent_22222.py")
        self.ready(old2)
        other = self.legacy("qoder_gw_agent_33333.py", self.free_port())
        self.ready(other)
        new = self.new_agent("qoder_gw_agent_" + "a" * 32 + ".py")
        self.ready(new)
        self.assert_exits(old1)
        self.assert_exits(old2)
        self.assertIsNone(other.poll(), "other-port plugin agent was terminated")
        self.assertIsNone(new.poll())
        with socket.create_connection(("127.0.0.1", self.port), timeout=1):
            opened = self.read_frame(new)
            self.assertEqual(opened[0], "O")

    def test_unknown_listener_with_agent_like_filename_is_preserved(self):
        source = LEGACY_AGENT.format(port=self.port).replace(
            "远端 TCP 中继: 监听本地端口, 数据经 stdin/stdout 帧协议回传本地。", "unrelated fixture server")
        unknown = self.legacy("qoder_gw_agent_44444.py", source=source)
        self.ready(unknown)
        new = self.new_agent("qoder_gw_agent_" + "b" * 32 + ".py")
        self.assertIsNone(self.read_frame(new, timeout=1), "unknown listener must block startup, not share its port")
        self.assertIsNone(unknown.poll(), "unknown listener was terminated")

    def test_plugin_source_without_matching_argv_is_preserved(self):
        unknown = self.legacy("unrelated.py")
        self.ready(unknown)
        new = self.new_agent("qoder_gw_agent_" + "c" * 32 + ".py")
        self.assertIsNone(self.read_frame(new, timeout=1))
        self.assertIsNone(unknown.poll())

    def test_symlink_agent_path_is_not_treated_as_verified_ownership(self):
        target = self.root / "unrelated-target.py"
        target.write_text(LEGACY_AGENT.format(port=self.port), encoding="utf-8")
        link = self.root / "qoder_gw_agent_55555.py"
        link.symlink_to(target)
        unknown = subprocess.Popen([sys.executable, "-u", str(link)], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
        self.children.append(unknown)
        self.ready(unknown)
        new = self.new_agent("qoder_gw_agent_" + "4" * 32 + ".py")
        self.assertIsNone(self.read_frame(new, timeout=1))
        self.assertIsNone(unknown.poll(), "a symlink candidate was terminated")

    def test_explicit_stop_preserves_unknown_and_other_port_listeners(self):
        owned = self.legacy("qoder_gw_agent_66666.py")
        self.ready(owned)
        other = self.legacy("qoder_gw_agent_77777.py", self.free_port())
        self.ready(other)
        source = LEGACY_AGENT.format(port=self.port).replace(
            "远端 TCP 中继: 监听本地端口, 数据经 stdin/stdout 帧协议回传本地。", "unrelated fixture server")
        unknown = self.legacy("qoder_gw_agent_88888.py", source=source)
        self.ready(unknown)
        code = bridge.AGENT_SRC % {"port": self.port, "log": "/dev/null"}
        code = code.replace('AGENT_DIR = "/tmp"', f"AGENT_DIR = {str(self.root)!r}")
        stop = subprocess.Popen([sys.executable, "-c", code, "--stop"], stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.children.append(stop)
        out, err = stop.communicate(timeout=4)
        self.assertEqual(stop.returncode, 0, err.decode(errors="replace"))
        self.assertEqual(out.strip(), b"DONE")
        self.assert_exits(owned)
        self.assertIsNone(other.poll(), "stop terminated an agent on another port")
        self.assertIsNone(unknown.poll(), "stop terminated an unknown same-port listener")

    def test_overlapping_starts_leave_one_listener(self):
        a = self.new_agent("qoder_gw_agent_" + "d" * 32 + ".py")
        b = self.new_agent("qoder_gw_agent_" + "e" * 32 + ".py")
        # Either one can win the remote lock; both may briefly send READY before
        # the later startup replaces the earlier one. At most one remains live.
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            if sum(p.poll() is None for p in (a, b)) == 1:
                break
            time.sleep(0.05)
        self.assertEqual(sum(p.poll() is None for p in (a, b)), 1)
        winner = next(p for p in (a, b) if p.poll() is None)
        self.ready(winner)
        with socket.create_connection(("127.0.0.1", self.port), timeout=1):
            self.assertEqual(self.read_frame(winner)[0], "O")

    def test_retained_session_expires_without_heartbeat(self):
        new = self.new_agent("qoder_gw_agent_" + "f" * 32 + ".py", lease=0.6)
        self.ready(new)
        # stdin remains open, emulating the SSH broker keeping an orphan session.
        self.assert_exits(new, timeout=2)
        recovered = self.new_agent("qoder_gw_agent_" + "1" * 32 + ".py")
        self.ready(recovered)

    def test_heartbeat_keeps_agent_alive_then_eof_releases_port(self):
        new = self.new_agent("qoder_gw_agent_" + "2" * 32 + ".py", lease=0.6)
        self.ready(new)
        for _ in range(6):
            new.stdin.write(HDR.pack(ord("P"), 0, 0))
            new.stdin.flush()
            time.sleep(0.2)
        self.assertIsNone(new.poll())
        new.stdin.close()
        self.assert_exits(new, timeout=2)
        recovered = self.new_agent("qoder_gw_agent_" + "3" * 32 + ".py")
        self.ready(recovered)


if __name__ == "__main__":
    unittest.main()
