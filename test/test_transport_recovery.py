"""Offline fault injection. No SSH, user configuration, credentials or deployment."""
import contextlib
import io
import json
import socket
import threading
import types
import unittest
from unittest.mock import patch
from test_gateway_image_strip import strip, chat_body
from test_gateway_bridge_frames import bridge, HDR, frame, Conn, Chan


class RecoveryTests(unittest.TestCase):
    def handle(self, upstreams, body=None):
        body = chat_body(1) if body is None else body
        left, right = socket.socketpair()
        left.settimeout(3)
        request = (b"POST /v1/chat/completions HTTP/1.1\r\n"
                   b"Content-Type: application/json\r\nContent-Length: " +
                   str(len(body)).encode() + b"\r\n\r\n" + body)
        left.sendall(request)
        logs = []
        proxy = strip.StripProxy("127.0.0.1", 1, 1, logs.append)
        with patch.object(strip.socket, "create_connection", side_effect=upstreams) as connect:
            proxy._handle(right)
        result = b""
        while True:
            chunk = left.recv(65536)
            if not chunk:
                break
            result += chunk
        left.close()
        return result, connect.call_count, logs, proxy

    def upstream(self, responses):
        class Up:
            def __init__(self):
                self.sent = []
                self.responses = iter(responses)
            def settimeout(self, value): pass
            def sendall(self, data): self.sent.append(data)
            def recv(self, size):
                item = next(self.responses)
                if isinstance(item, Exception): raise item
                return item
            def close(self): pass
        return Up()

    def test_connect_failure_retries_without_replaying_post(self):
        up = self.upstream([b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK", b""])
        response, calls, logs, proxy = self.handle([ConnectionRefusedError(), up])
        self.assertTrue(response.endswith(b"OK"))
        self.assertEqual(calls, 2)
        self.assertEqual(len(up.sent), 1)
        self.assertTrue(any("strip-retry" in line for line in logs))

    def test_reset_before_response_is_retried_then_becomes_explicit_502(self):
        # 契约: 客户端一个字节都没收到时, 上游 reset 视为传输抖动 → 退避重发;
        # 重试预算耗尽后才回显式 502, 且每次重发都是完整同一请求体(不是断点续传)。
        ups = [self.upstream([ConnectionResetError("private token fixture")])
               for _ in range(strip.RETRY_ATTEMPTS)]
        response, calls, logs, proxy = self.handle(ups)
        self.assertIn(b"502 Bad Gateway", response)
        self.assertEqual(calls, strip.RETRY_ATTEMPTS)
        self.assertEqual([len(u.sent) for u in ups], [1] * strip.RETRY_ATTEMPTS)
        self.assertTrue(any("strip-retry" in line for line in logs))
        self.assertNotIn("private token fixture", "\n".join(logs))

    def test_partial_stream_is_never_replayed_or_appended_with_http_error(self):
        partial = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: partial"
        up = self.upstream([partial, ConnectionResetError()])
        response, calls, logs, proxy = self.handle([up])
        self.assertEqual(response, partial)
        self.assertEqual(calls, 1)
        self.assertEqual(proxy.stats["errors"], 1)

    def test_empty_response_returns_502_after_retry_budget(self):
        ups = [self.upstream([b""]) for _ in range(strip.RETRY_ATTEMPTS)]
        response, calls, logs, proxy = self.handle(ups)
        self.assertIn(b"502 Bad Gateway", response)
        self.assertEqual(calls, strip.RETRY_ATTEMPTS)

    def test_local_expect_continue_no_deadlock(self):
        left, right = socket.socketpair()
        proxy = strip.StripProxy("127.0.0.1", 1, 1)
        up = self.upstream([b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK", b""])
        left.settimeout(3)
        with patch.object(strip.socket, "create_connection", return_value=up):
            worker = threading.Thread(target=proxy._handle, args=(right,))
            worker.start()
            left.sendall(b"POST /v1/chat/completions HTTP/1.1\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n")
            self.assertEqual(left.recv(4096), b"HTTP/1.1 100 Continue\r\n\r\n")
            left.sendall(b"{}")
            result = b""
            while True:
                data = left.recv(4096)
                if not data: break
                result += data
            worker.join(3)
            self.assertFalse(worker.is_alive())
            self.assertTrue(result.endswith(b"OK"))
        left.close()

    def test_truncated_request_not_submitted(self):
        left, right = socket.socketpair()
        left.sendall(b"POST / HTTP/1.1\r\nContent-Length: 10\r\n\r\nx")
        left.shutdown(socket.SHUT_WR)
        proxy = strip.StripProxy("127.0.0.1", 1, 1)
        with patch.object(strip.socket, "create_connection") as connect:
            proxy._handle(right)
        self.assertIn(b"400 Bad Request", left.recv(4096))
        connect.assert_not_called()
        left.close()

    def test_remote_half_close_keeps_response_socket_owned(self):
        code = bridge.AGENT_SRC % {"port": 23426, "log": "fixture.log"}
        env = {"__name__": "fixture"}
        exec(compile(code, "<fixture>", "exec"), env)
        left, right = socket.socketpair()
        sent = []
        env["send"] = lambda *args: sent.append(args)
        env["SOCKS"][7] = right
        left.shutdown(socket.SHUT_WR)
        env["reader"](7, right)
        self.assertEqual(sent, [(ord("H"), 7)])
        self.assertIs(env["SOCKS"][7], right)
        right.sendall(b"response")
        self.assertEqual(left.recv(8), b"response")
        left.close()
        right.close()

    def test_local_half_close_shuts_only_write_direction(self):
        class Half(Conn):
            def shutdown(self, direction): self.direction = direction
        br = bridge.Bridge(types.SimpleNamespace(get_transport=lambda: None))
        br.chan = Chan(io.BytesIO(frame("H", 7)))
        conn = Half()
        br.conns[7] = conn
        with contextlib.redirect_stdout(io.StringIO()):
            br._reader()
        self.assertEqual(conn.direction, socket.SHUT_WR)

    def test_failed_client_write_does_not_append_second_http_response(self):
        class Client:
            def __init__(self): self.writes = 0
            def settimeout(self, value): pass
            def recv(self, size):
                return b"POST / HTTP/1.1\r\nContent-Length: 0\r\n\r\n"
            def sendall(self, data):
                self.writes += 1
                raise BrokenPipeError()
            def close(self): pass
        client = Client()
        up = self.upstream([b"HTTP/1.1 200 OK\r\n\r\npartial"])
        proxy = strip.StripProxy("127.0.0.1", 1, 1)
        with patch.object(strip.socket, "create_connection", return_value=up):
            proxy._handle(client)
        self.assertEqual(client.writes, 1)

    def test_invalid_chunks_are_not_forwarded_as_valid_body(self):
        for data in [b"zz\r\n", b"-1\r\n", b"2\r\nx", b"1\r\nx!!"]:
            left, right = socket.socketpair()
            left.sendall(data)
            left.shutdown(socket.SHUT_WR)
            with self.assertRaises((ValueError, EOFError)):
                strip._dechunk(right)
            left.close()
            right.close()

    def test_stop_interrupts_active_request(self):
        proxy = strip.StripProxy("127.0.0.1", 1, 1)
        left, right = socket.socketpair()
        with proxy._lock:
            proxy._clients.add(right)
        proxy.stop()
        self.assertEqual(left.recv(1), b"")
        self.assertEqual(right.fileno(), -1)
        left.close()

    def test_gateway_missing_target_not_ready(self):
        result = types.SimpleNamespace(read=lambda: json.dumps({"data": [{"id": "other"}]}).encode())
        with patch.object(bridge.urllib.request, "urlopen", return_value=result):
            ok, message = bridge.gw_ok()
        self.assertFalse(ok)
        self.assertIn("目标存在=False", message)

    def test_gateway_startup_waits_before_ssh(self):
        with patch.object(bridge, "validate_ssh_config"), patch.object(bridge, "acquire_single_instance", return_value=True), \
             patch.object(bridge, "gw_ok", side_effect=[(False, "warming"), (True, "ready")]), \
             patch.object(bridge.time, "sleep") as sleep, \
             patch.object(bridge, "ssh_connect", side_effect=KeyboardInterrupt) as ssh, \
             contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(bridge.do_run(), 0)
        sleep.assert_called_once_with(3)
        ssh.assert_called_once()


if __name__ == "__main__":
    unittest.main()
