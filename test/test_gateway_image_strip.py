"""Image-strip proxy regressions: local loopback only, no SSH, no credentials, no deployment."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import threading
import time
import unittest
from unittest import mock

SOURCE = Path(__file__).resolve().parents[1] / "lib" / "gateway_image_strip.py"
spec = importlib.util.spec_from_file_location("gateway_image_strip_fixture", SOURCE)
strip = importlib.util.module_from_spec(spec)
spec.loader.exec_module(strip)


def img_b64(tag, size=2000):
    return "data:image/png;base64," + (tag * size)


def chat_body(count, tag="A"):
    content = [{"type": "text", "text": "look"}]
    for i in range(count):
        content.append({"type": "image_url",
                        "image_url": {"url": img_b64(f"{tag}{i}")}})
    return json.dumps({"model": "m", "messages": [{"role": "user", "content": content}]}).encode()


def count_images(node):
    return len(strip.collect_images(node, []))


class StripImagesTests(unittest.TestCase):
    def test_remote_prepare_filters_before_transport_and_preserves_latest(self):
        left, right = socket.socketpair()
        body = chat_body(11)
        request = (b"POST /v1/chat/completions HTTP/1.1\r\n"
                   b"Content-Type: application/json\r\nAuthorization: Bearer fixture\r\n"
                   + ("Content-Length: %d\r\n\r\n" % len(body)).encode() + body)
        sender = threading.Thread(target=lambda: left.sendall(request), daemon=True)
        sender.start()
        try:
            result = strip.prepare_request(right, 1)
            header, _, payload = result.partition(b"\r\n\r\n")
            self.assertIn(b"Authorization: Bearer fixture", header)
            self.assertIn(("Content-Length: %d" % len(payload)).encode(), header)
            obj = json.loads(payload)
            self.assertEqual(count_images(obj), 1)
            self.assertEqual(obj["messages"][0]["content"][-1]["image_url"]["url"],
                             json.loads(body)["messages"][0]["content"][-1]["image_url"]["url"])
            self.assertLess(len(result), len(request) / 3)
        finally:
            left.close()
            right.close()
            sender.join(timeout=2)


    def test_keeps_latest_and_replaces_older(self):
        body = chat_body(4)
        out, info = strip.strip_images(body, 1)
        obj = json.loads(out)
        content = obj["messages"][0]["content"]
        self.assertEqual(info["images"], 4)
        self.assertEqual(info["dropped"], 3)
        self.assertTrue(info["rewritten"])
        self.assertLess(len(out), len(body))
        self.assertEqual(count_images(obj), 1)
        # 最新那张仍在, 前三张变成占位文本
        self.assertEqual(content[-1]["type"], "image_url")
        for node in content[1:4]:
            self.assertEqual(node["type"], "text")
            self.assertEqual(node["text"], strip.PLACEHOLDER)

    def test_keep_zero_drops_all_images(self):
        body = chat_body(2)
        out, info = strip.strip_images(body, 0)
        self.assertEqual(info["dropped"], 2)
        self.assertEqual(count_images(json.loads(out)), 0)

    def test_keep_at_or_above_count_is_noop(self):
        body = chat_body(2)
        for keep in (2, 5, -1):
            out, info = strip.strip_images(body, keep)
            self.assertEqual(out, body)
            self.assertFalse(info["rewritten"])

    def test_non_json_and_compressed_bodies_pass_through(self):
        for body in (b"not json at all", b"", b"\x1f\x8b\x08garbage"):
            out, info = strip.strip_images(body, 0)
            self.assertEqual(out, body)
            self.assertFalse(info["rewritten"])
            self.assertEqual(info["images"], 0)

    def test_responses_api_input_image_shape(self):
        body = json.dumps({"model": "m", "input": [
            {"role": "user", "content": [
                {"type": "input_text", "text": "hi"},
                {"type": "input_image", "image_url": img_b64("X")},
                {"type": "input_image", "image_url": img_b64("Y")},
            ]}]}).encode()
        out, info = strip.strip_images(body, 1)
        obj = json.loads(out)
        self.assertEqual(info["dropped"], 1)
        self.assertEqual(count_images(obj), 1)
        # 保留的是后出现的那张
        kept = strip.collect_images(obj, [])[0][0]
        self.assertTrue(kept["image_url"].endswith("Y" * 8) or "Y" in kept["image_url"])

    def test_anthropic_source_shape(self):
        body = json.dumps({"model": "m", "messages": [{"role": "user", "content": [
            {"type": "text", "text": "hi"},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                         "data": "Q" * 4000}},
            {"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                         "data": "R" * 4000}},
        ]}]}).encode()
        out, info = strip.strip_images(body, 1)
        obj = json.loads(out)
        self.assertEqual(info["dropped"], 1)
        kept = strip.collect_images(obj, [])[0][0]
        self.assertEqual(kept["source"]["data"], "R" * 4000)

    def test_tiny_request_is_not_rewritten_when_placeholder_is_bigger(self):
        body = json.dumps({"messages": [{"content": [
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA"}}]}]}).encode()
        out, info = strip.strip_images(body, 0)
        self.assertEqual(out, body)
        self.assertFalse(info["rewritten"])


class FakeUpstream:
    """记录收到的原始请求字节, 并回一段 SSE 响应。"""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(4)
        self.sock.settimeout(5)
        self.port = self.sock.getsockname()[1]
        self.requests = []
        self.sse = (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                    b"Transfer-Encoding: chunked\r\n\r\n"
                    b"1e\r\ndata: {\"choices\":[{\"delta\":{}}]}\n\n\r\n0\r\n\r\n")
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            try:
                conn.settimeout(5)
                data = b""
                while b"\r\n\r\n" not in data:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                head, _, rest = data.partition(b"\r\n\r\n")
                length = 0
                for line in head.decode("iso-8859-1").split("\r\n"):
                    if line.lower().startswith("content-length:"):
                        length = int(line.split(":", 1)[1].strip())
                while len(rest) < length:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    rest += chunk
                self.requests.append({"head": head, "body": rest[:length]})
                conn.sendall(self.sse)
            except Exception:
                pass
            finally:
                try:
                    conn.close()
                except Exception:
                    pass

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


class ScriptedUpstream:
    """按脚本依次返回响应, 用于验证瞬时失败重发。"""

    def __init__(self, script):
        self.script = list(script)
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.sock.settimeout(10)
        self.port = self.sock.getsockname()[1]
        self.requests = []
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            try:
                conn.settimeout(5)
                data = b""
                while b"\r\n\r\n" not in data:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                head, _, rest = data.partition(b"\r\n\r\n")
                length = 0
                for line in head.decode("iso-8859-1").split("\r\n"):
                    if line.lower().startswith("content-length:"):
                        length = int(line.split(":", 1)[1].strip())
                while len(rest) < length:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    rest += chunk
                self.requests.append({"head": head, "body": rest[:length]})
                step = self.script.pop(0) if self.script else b""
                hold = 0.0
                keep_open = False
                if isinstance(step, bytes):
                    data = step
                elif step:  # (bytes, hold_seconds[, keep_open]) —— 发完挂住, 模拟上游静默
                    data, hold = step[0], step[1]
                    keep_open = len(step) > 2 and bool(step[2])
                else:
                    data = b""
                if data:
                    conn.sendall(data)
                if hold:
                    time.sleep(hold)
                if keep_open:
                    # 保持连接不关: 模拟「上游在排队但没断」, 用来验证流式首包
                    # 慢不会被误判成失败重发。
                    conn.settimeout(5)
                    try:
                        while conn.recv(65536):
                            pass
                    except OSError:
                        pass
            except Exception:
                pass
            finally:
                try:
                    conn.close()
                except Exception:
                    pass

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass


OK_SSE = (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
          b"Transfer-Encoding: chunked\r\n\r\n"
          b"1e\r\ndata: {\"choices\":[{\"delta\":{}}]}\n\n\r\n0\r\n\r\n")
BUSY_503_BODY = (b'{"error":{"code":"no_capacity","type":"agent_router_upstream_busy",'
                 b'"message":"busy"}}')
BUSY_503 = (b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n"
            + b"Content-Length: " + str(len(BUSY_503_BODY)).encode() + b"\r\n\r\n"
            + BUSY_503_BODY)
BUSY_200_BODY = b'{"error":{"code":"overloaded_error","message":"pending requests"}}'
BUSY_200 = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
            + b"Content-Length: " + str(len(BUSY_200_BODY)).encode() + b"\r\n\r\n"
            + BUSY_200_BODY)


class TransientRetryTests(unittest.TestCase):
    def setUp(self):
        self._wait = strip.RETRY_BASE_WAIT
        self._first = strip.FIRST_PAYLOAD
        strip.RETRY_BASE_WAIT = 0.01
        strip.FIRST_PAYLOAD = 0.15

    def tearDown(self):
        strip.RETRY_BASE_WAIT = self._wait
        strip.FIRST_PAYLOAD = self._first

    def _run(self, script, body=None):
        up = ScriptedUpstream(script)
        proxy = strip.StripProxy("127.0.0.1", up.port, 1)
        port = proxy.start()
        try:
            resp = send_via(port, body or chat_body(2, "R"))
        finally:
            proxy.stop()
            up.close()
        return resp, up.requests

    def test_503_is_retried_and_client_only_sees_success(self):
        resp, reqs = self._run([BUSY_503, OK_SSE])
        self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
        self.assertIn(b"data:", resp)
        self.assertNotIn(b"no_capacity", resp)
        self.assertEqual(len(reqs), 2)
        # 重发必须是同一个请求体, 且仍是裁剪后的版本
        self.assertEqual(reqs[0]["body"], reqs[1]["body"])
        self.assertEqual(count_images(json.loads(reqs[1]["body"])), 1)

    def test_200_error_body_is_retried(self):
        resp, reqs = self._run([BUSY_200, OK_SSE])
        self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
        self.assertIn(b"data:", resp)
        self.assertEqual(len(reqs), 2)

    def test_exhausted_retries_surface_last_upstream_response(self):
        resp, reqs = self._run([BUSY_503] * 8)
        self.assertTrue(resp.startswith(b"HTTP/1.1 503"))
        self.assertIn(b"no_capacity", resp)
        self.assertEqual(len(reqs), strip.RETRY_ATTEMPTS)

    def test_partial_stream_is_never_replayed(self):
        half = (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                b"Transfer-Encoding: chunked\r\n\r\n"
                b"20\r\ndata: {\"choices\":[{\"delta\":{\"c\":\"x\"}}]}\n\n\r\n")
        resp, reqs = self._run([half, OK_SSE])
        self.assertIn(b'"c":"x"', resp)
        self.assertNotIn(b"data: {\"choices\":[{\"delta\":{}}]}", resp)
        self.assertEqual(len(reqs), 1)

    def test_retry_after_header_is_honoured_and_clamped(self):
        self.assertEqual(strip._retry_after(
            b"HTTP/1.1 429 Too Many\r\nRetry-After: 1\r\n\r\n", 5.0), 1.0)
        self.assertEqual(strip._retry_after(
            b"HTTP/1.1 429 Too Many\r\nRetry-After: 9999\r\n\r\n", 5.0),
            strip.RETRY_MAX_WAIT)
        self.assertEqual(strip._retry_after(
            b"HTTP/1.1 429 Too Many\r\nRetry-After: soon\r\n\r\n", 5.0), 5.0)
        self.assertEqual(strip._retry_after(b"HTTP/1.1 503 X\r\n\r\n", 2.0), 2.0)

    def test_silent_headers_only_non_stream_is_retried(self):
        headers_only = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        b"Content-Length: 40\r\n\r\n")
        resp, reqs = self._run([(headers_only, 0.3), OK_SSE])
        self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
        self.assertIn(b"data:", resp)
        self.assertEqual(len(reqs), 2)

    def test_slow_first_chunk_on_sse_is_not_treated_as_failure(self):
        # 长思考模型首包慢: 流式响应必须原样等, 不能重发。
        slow = (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n"
                b"Transfer-Encoding: chunked\r\n\r\n")
        resp, reqs = self._run([(slow, 0.4)])
        self.assertEqual(len(reqs), 1)
        self.assertTrue(resp.startswith(b"HTTP/1.1 200"))

    def test_real_answer_that_mentions_error_is_not_treated_as_failure(self):
        ok = (b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
              b"Content-Length: 58\r\n\r\n"
              b'{"error":{"message":"x"},"choices":[{"message":{"c":""}}]}')
        resp, reqs = self._run([ok])
        self.assertIn(b"choices", resp)
        self.assertEqual(len(reqs), 1)

    def test_upstream_close_without_any_byte_is_retried(self):
        # 隧道刚重启时上游会「连上就断」: 客户端一个字节都没收到, 必须重发而不是 502。
        resp, reqs = self._run([b"", OK_SSE])
        self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
        self.assertIn(b"data:", resp)
        self.assertEqual(len(reqs), 2)

    def test_upstream_reset_during_send_is_retried(self):
        # sendall/首次 recv 抛 ConnectionReset 时同样重发, 不把传输层抖动暴露给用户。
        up = ScriptedUpstream([BUSY_503, OK_SSE])
        proxy = strip.StripProxy("127.0.0.1", up.port, 1)
        port = proxy.start()
        original = socket.socket.sendall
        calls = {"n": 0}

        def flaky_sendall(self_sock, data):
            # 只打断「代理→上游」那条连接的首次写, 客户端那条照常。
            try:
                peer = self_sock.getpeername()
            except OSError:
                peer = None
            if peer and peer[1] == up.port and calls["n"] == 0:
                calls["n"] += 1
                raise ConnectionResetError(10054, "reset by peer")
            return original(self_sock, data)

        try:
            with mock.patch.object(socket.socket, "sendall", flaky_sendall):
                resp = send_via(port, chat_body(2, "E"))
        finally:
            proxy.stop()
            up.close()
        self.assertTrue(resp.startswith(b"HTTP/1.1 200"))
        self.assertIn(b"data:", resp)
        self.assertGreaterEqual(len(up.requests), 1)

    def test_retry_budget_stops_endless_reconnect(self):
        # 上游一直连上就断时, 重试次数必须收敛, 不能无限循环。
        resp, reqs = self._run([b""] * (strip.RETRY_ATTEMPTS + 2))
        self.assertEqual(len(reqs), strip.RETRY_ATTEMPTS)
        self.assertTrue(resp.startswith(b"HTTP/1.1 502") or resp == b"")


def send_via(port, body, path="/v1/chat/completions", ctype="application/json"):
    sock = socket.create_connection(("127.0.0.1", port), timeout=10)
    try:
        head = (f"POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                f"Content-Type: {ctype}\r\nContent-Length: {len(body)}\r\n"
                "Connection: close\r\n\r\n").encode()
        sock.sendall(head + body)
        out = b""
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            out += chunk
        return out
    finally:
        sock.close()


class ProxyRoundTripTests(unittest.TestCase):
    def setUp(self):
        self.up = FakeUpstream()
        self.proxy = strip.StripProxy("127.0.0.1", self.up.port, 1)
        self.port = self.proxy.start()

    def tearDown(self):
        self.proxy.stop()
        self.up.close()

    def test_upstream_receives_only_latest_image_with_matching_length(self):
        body = chat_body(3, "Z")
        resp = send_via(self.port, body)
        self.assertIn(b"text/event-stream", resp)
        self.assertIn(b"data:", resp)
        deadline = time.time() + 5
        while not self.up.requests and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(len(self.up.requests), 1)
        got = self.up.requests[0]
        self.assertLess(len(got["body"]), len(body))
        declared = None
        for line in got["head"].decode("iso-8859-1").split("\r\n"):
            if line.lower().startswith("content-length:"):
                declared = int(line.split(":", 1)[1].strip())
        self.assertEqual(declared, len(got["body"]))
        obj = json.loads(got["body"])
        self.assertEqual(count_images(obj), 1)
        self.assertEqual(self.proxy.stats["dropped"], 2)

    def test_sse_response_bytes_are_passed_through_unmodified(self):
        resp = send_via(self.port, chat_body(1, "S"))
        self.assertTrue(resp.endswith(b"0\r\n\r\n"))
        self.assertIn(b"Transfer-Encoding: chunked", resp)

    def test_non_json_request_passes_through_byte_exact(self):
        body = b"--boundary\r\nraw multipart\r\n"
        send_via(self.port, body, ctype="multipart/form-data; boundary=boundary")
        deadline = time.time() + 5
        while not self.up.requests and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(self.up.requests[0]["body"], body)
        self.assertEqual(self.proxy.stats["passed"], 1)

    def test_chunked_request_body_is_reassembled_then_stripped(self):
        body = chat_body(2, "C")
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=10)
        try:
            head = ("POST /v1/chat/completions HTTP/1.1\r\n"
                    f"Host: 127.0.0.1:{self.port}\r\nContent-Type: application/json\r\n"
                    "Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n").encode()
            chunked = b""
            for i in range(0, len(body), 512):
                piece = body[i:i + 512]
                chunked += f"{len(piece):x}\r\n".encode() + piece + b"\r\n"
            sock.sendall(head + chunked + b"0\r\n\r\n")
            while sock.recv(65536):
                pass
        finally:
            sock.close()
        deadline = time.time() + 5
        while not self.up.requests and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(count_images(json.loads(self.up.requests[0]["body"])), 1)
        self.assertEqual(self.proxy.stats["dropped"], 1)

    def test_proxy_stop_releases_port(self):
        port = self.proxy.port
        self.proxy.stop()
        probe = socket.socket()
        probe.settimeout(2)
        try:
            with self.assertRaises(OSError):
                probe.connect(("127.0.0.1", port))
        finally:
            probe.close()


if __name__ == "__main__":
    unittest.main()
