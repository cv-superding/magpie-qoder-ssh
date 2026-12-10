"""Framing regression fixtures; no SSH, external sockets, credentials or deployment."""
import contextlib
import importlib.util
import io
import os
from pathlib import Path
import socket
import struct
import sys
import threading
import types
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "lib" / "gateway_bridge.py"
with patch.dict(sys.modules, {"paramiko": types.SimpleNamespace()}), patch.dict(os.environ, {
    "QODER_SSH_HOST": "fixture.invalid", "QODER_SSH_PORT": "2222",
    "QODER_SSH_USER": "fixture", "QODER_SSH_PASS": "fixture-only",
}):
    spec = importlib.util.spec_from_file_location("gateway_bridge_fixture", SOURCE)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)

HDR = struct.Struct("!BQI")

def frame(typ, cid, payload=b""):
    return HDR.pack(ord(typ), cid, len(payload)) + payload


class Fragmented(io.BytesIO):
    def read(self, n=-1):
        return super().read(min(n, 3) if n >= 0 else 3)


class Conn:
    def __init__(self):
        self.sent = []
        self.closed = False

    def sendall(self, data):
        self.sent.append(data)

    def close(self):
        self.closed = True


class Chan:
    def __init__(self, stream):
        self.stream = stream
        self.closed = False
        self.sent = []

    def makefile(self, *_args):
        return self.stream

    def sendall(self, data):
        self.sent.append(data)

    def close(self):
        self.closed = True


class EndAgent(Exception):
    pass


class FrameTests(unittest.TestCase):
    def make_bridge(self, stream):
        br = bridge.Bridge(types.SimpleNamespace(get_transport=lambda: None))
        br.chan = Chan(stream)
        return br

    def read_bridge(self, br):
        with contextlib.redirect_stdout(io.StringIO()):
            br._reader()

    def test_fragmented_header_and_payload_deliver_exact_frame(self):
        br = self.make_bridge(Fragmented(frame("D", 7, b"abcdef")))
        conn = Conn()
        br.conns[7] = conn
        self.read_bridge(br)
        self.assertEqual(conn.sent, [b"abcdef"])
        self.assertTrue(conn.closed)
        self.assertEqual(br.conns, {})

    def test_truncated_payload_is_not_delivered(self):
        br = self.make_bridge(io.BytesIO(HDR.pack(ord("D"), 7, 10) + b"short"))
        conn = Conn()
        br.conns[7] = conn
        self.read_bridge(br)
        self.assertEqual(conn.sent, [])
        self.assertTrue(conn.closed)
        self.assertFalse(br.ready.is_set())

    def test_truncated_ready_frame_never_sets_ready(self):
        br = self.make_bridge(io.BytesIO(HDR.pack(ord("R"), 0, 5) + b"RE"))
        calls = []
        br.ready = types.SimpleNamespace(set=lambda: calls.append("set"), clear=lambda: calls.append("clear"))
        self.read_bridge(br)
        self.assertNotIn("set", calls)

    def test_stream_exception_clears_ready_and_closes_connections(self):
        class Broken:
            def read(self, _size):
                raise OSError("fixture read failure")
        br = self.make_bridge(Broken())
        br.ready.set()
        conn = Conn()
        br.conns[7] = conn
        self.read_bridge(br)
        self.assertFalse(br.ready.is_set())
        self.assertTrue(conn.closed)
        self.assertTrue(br.chan.closed)

    def test_oversized_frame_is_rejected_without_body_read(self):
        class Large:
            def __init__(self):
                self.reads = 0
            def read(self, size):
                self.reads += 1
                if self.reads == 1:
                    return HDR.pack(ord("D"), 7, 0xFFFFFFFF)
                raise AssertionError("oversized body was read")
        stream = Large()
        br = self.make_bridge(stream)
        self.read_bridge(br)
        self.assertEqual(stream.reads, 1)
        self.assertTrue(br.chan.closed)

    def test_close_clears_readiness(self):
        br = self.make_bridge(io.BytesIO())
        br.ready.set()
        br.close()
        self.assertFalse(br.ready.is_set())

    def run_agent(self, data):
        def exit_fixture(_code):
            raise EndAgent()
        # Only replace imports to inject inert stdio and exit; retain production protocol code.
        code = (bridge.AGENT_SRC % {"port": 23426, "log": "fixture.log"}).replace(
            "import os, socket, struct, sys, threading, time", "")
        fake_sys = types.SimpleNamespace(stdin=types.SimpleNamespace(buffer=Fragmented(data)),
                                         stdout=types.SimpleNamespace(buffer=io.BytesIO()))
        env = {"__name__": "fixture", "os": types.SimpleNamespace(_exit=exit_fixture),
               "sys": fake_sys, "socket": socket, "struct": struct,
               "threading": threading, "time": types.SimpleNamespace()}
        exec(compile(code, "<agent-fixture>", "exec"), env)
        conn = Conn()
        env["SOCKS"][7] = conn
        with self.assertRaises(EndAgent):
            env["stdin_loop"]()
        return conn

    def test_remote_agent_accepts_fragmented_frame(self):
        conn = self.run_agent(frame("D", 7, b"abcdef"))
        self.assertEqual(conn.sent, [b"abcdef"])

    def test_remote_agent_drops_truncated_payload(self):
        conn = self.run_agent(HDR.pack(ord("D"), 7, 10) + b"short")
        self.assertEqual(conn.sent, [])


if __name__ == "__main__":
    unittest.main()
