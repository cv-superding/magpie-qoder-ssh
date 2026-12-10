#!/usr/bin/env python3
"""
gateway_image_strip
===================
在网关桥接进程内起一个只监听 127.0.0.1 的 HTTP 前置代理, 把请求体里
「历史图片」替换成一行占位文本, 只保留最新 N 张, 从而把上行体积从
十几 MB 降到 system+tools 级别。

为什么放在桥接进程里
--------------------
桥接的进程归属判定 (lib/bridge.mjs 的 isManagedBridgeProc) 只认
`python .../gateway_bridge.py` 这一条命令行; 另起一个代理子进程会被
当成遗留桥接杀掉。所以代理必须是同进程内的线程。

为什么只改请求、不改响应
------------------------
响应 (含 SSE) 一律按原始字节转发, 不做分块重组, 也不碰
Content-Length/Transfer-Encoding —— 改响应头是这类代理最常见的
「SSE 卡住/被截断」来源。

瞬时失败重试
------------
上游偶发 503/429/500/502/504 时, Qoder 会把整轮判成失败并停下等人工
「继续」。这里在**尚未向客户端写出任何字节**的前提下重发同一请求体:
状态码落在 TRANSIENT_STATUS 内、且 response_bytes==0 才重试, 一旦有
字节交给客户端就绝不重放 (否则会把两个回答拼在一起)。

支持的请求形状
--------------
  /v1/chat/completions   {"type":"image_url","image_url":{...}}
  /v1/responses          {"type":"input_image","image_url":"..."}
  /v1/messages (Anthropic) {"type":"image","source":{...}}
任何无法解析、被压缩、或非 JSON 的请求都原样透传, 并在统计里记一笔。
"""

from __future__ import annotations

import json
import os
import socket
import threading
import time

PLACEHOLDER = "[历史图片已省略：仅保留最新图片以减小上行体积]"
MAX_HEAD = 64 * 1024
CHUNK = 65536

# 上游明确表示「这次没算数」的状态码。重试只在这些情况下发生。
TRANSIENT_STATUS = frozenset({408, 425, 429, 500, 502, 503, 504})
RETRY_ATTEMPTS = max(1, int(os.environ.get("QODER_RETRY_ATTEMPTS") or 8))
RETRY_BASE_WAIT = float(os.environ.get("QODER_RETRY_BASE_WAIT") or 1.0)
RETRY_MAX_WAIT = float(os.environ.get("QODER_RETRY_MAX_WAIT") or 12.0)
# 整段重试的总时长上限。Qoder 自己的首包超时是 120s (FI=120000),
# 所以整段重试必须收在它之内, 否则重试还没结束客户端已经判死。
RETRY_BUDGET = float(os.environ.get("QODER_RETRY_BUDGET") or 100.0)
# 只收到响应头、迟迟没有第一个响应体字节的等待上限 (上游静默过载)。
FIRST_PAYLOAD = float(os.environ.get("QODER_FIRST_PAYLOAD") or 20.0)
# 读客户端请求体的空闲上限。Qoder 的附件请求可以到 16MB, 慢链路上 120s 会
# 在传输中途抛 TimeoutError, 客户端只看到 400/502。给足时间并允许覆盖。
REQUEST_TIMEOUT = float(os.environ.get("QODER_REQUEST_TIMEOUT") or 600.0)
# 上行请求体发送上限: 16MB 走 SSH 隧道可能要几十秒, 给足余量。
UPLOAD_TIMEOUT = float(os.environ.get("QODER_UPLOAD_TIMEOUT") or 180.0)
# 等响应头不能无限期阻塞, 否则上游静默挂起会变成「卡住不动」。
# 必须远小于 Qoder 客户端自己的首包超时 (120s), 否则一次等待就把重试窗口吃光:
# 45s + 退避 + 45s ≈ 92s, 仍在客户端判死之前。
HEAD_TIMEOUT = float(os.environ.get("QODER_HEAD_TIMEOUT") or 45.0)
# 流中途长时间无字节: 与其让客户端永久挂住, 不如主动断开让它报错重来。
# Qoder 自己的流静默超时是 300s (ph=300000), 这里留出余量。
STREAM_IDLE = float(os.environ.get("QODER_STREAM_IDLE") or 280.0)
# 流式转发的轮询粒度: 每这么多秒醒一次检查上游是否已静默超过 STREAM_IDLE。
# 不向流里插任何字节 (响应体是分块编码的原始字节, 插入会破坏帧)。
KEEPALIVE = float(os.environ.get("QODER_STREAM_KEEPALIVE") or 15.0)


def _image_kind(node):
    """返回该 dict 是否为图片分片, 以及它的形状名。"""
    if not isinstance(node, dict):
        return None
    typ = node.get("type")
    if typ == "image_url" and "image_url" in node:
        return "image_url"
    if typ == "input_image":
        return "input_image"
    if typ == "image":
        if isinstance(node.get("source"), dict):
            return "source"
        if "image_url" in node:
            return "image_url"
    return None


def collect_images(node, out):
    """按出现顺序收集图片分片 (即对话顺序)。"""
    if isinstance(node, dict):
        kind = _image_kind(node)
        if kind:
            out.append((node, kind))
            return out
        for value in node.values():
            collect_images(value, out)
    elif isinstance(node, list):
        for value in node:
            collect_images(value, out)
    return out


def _replace_with_text(node):
    node.clear()
    node["type"] = "text"
    node["text"] = PLACEHOLDER


def strip_images(payload, keep):
    """把除最新 keep 张之外的图片换成占位文本。

    返回 (新字节, 统计)。payload 不是可改写的 JSON 时原样返回。
    """
    stats = {"images": 0, "dropped": 0, "saved": 0, "rewritten": False}
    if not isinstance(payload, (bytes, bytearray)) or not payload:
        return payload, stats
    try:
        obj = json.loads(payload)
    except Exception:
        return payload, stats
    if not isinstance(obj, (dict, list)):
        return payload, stats
    images = collect_images(obj, [])
    stats["images"] = len(images)
    if keep is None or keep < 0 or len(images) <= keep:
        return payload, stats
    drop = images[: len(images) - keep]
    for node, _kind in drop:
        try:
            stats["saved"] += len(json.dumps(node, separators=(",", ":")))
        except Exception:
            pass
        _replace_with_text(node)
    try:
        out = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    except Exception:
        return payload, {"images": len(images), "dropped": 0, "saved": 0, "rewritten": False}
    stats["dropped"] = len(drop)
    stats["rewritten"] = True
    if len(out) >= len(payload):
        # 极小请求里占位文本可能比原图还长, 不值得改写。
        return payload, {"images": len(images), "dropped": 0, "saved": 0, "rewritten": False}
    return out, stats


def _read_head(sock):
    buf = bytearray()
    while b"\r\n\r\n" not in buf:
        try:
            chunk = sock.recv(4096)
        except OSError:
            return None
        if not chunk:
            return None
        buf += chunk
        if len(buf) > MAX_HEAD:
            return None
    return bytes(buf)


def _status_code(head):
    """从响应头第一行取状态码; 取不到返回 None。"""
    if not head:
        return None
    try:
        line = head.split(b"\r\n", 1)[0].decode("iso-8859-1")
        parts = line.split(" ")
        if len(parts) < 2:
            return None
        return int(parts[1])
    except (ValueError, UnicodeDecodeError):
        return None


def _retry_after(head, default):
    """上游给了 Retry-After 就按它等, 否则用退避。"""
    if not head:
        return default
    try:
        text = head.decode("iso-8859-1")
    except UnicodeDecodeError:
        return default
    for line in text.split("\r\n")[1:]:
        name, _, value = line.partition(":")
        if name.strip().lower() == "retry-after":
            value = value.strip()
            try:
                return max(0.0, min(RETRY_MAX_WAIT, float(value)))
            except ValueError:
                return default
    return default


def _is_stream(head):
    """响应头是不是 SSE / 流式 —— 流式允许长时间没有首包, 不能按静默超时重发。"""
    try:
        text = head.decode("iso-8859-1").lower()
    except UnicodeDecodeError:
        return True
    return "text/event-stream" in text or "transfer-encoding: chunked" in text


def _complete_body(first):
    """第一个 recv 里是否已经带着完整响应体 (无流式输出)。"""
    head, sep, rest = first.partition(b"\r\n\r\n")
    if not sep:
        return None
    text = head.decode("iso-8859-1", "replace")
    for line in text.split("\r\n")[1:]:
        name, _, value = line.partition(":")
        if name.strip().lower() != "content-length":
            continue
        try:
            need = int(value.strip())
        except ValueError:
            return None
        return rest if len(rest) >= need else None
    return None


def _immediate_error(first):
    """200 但第一帧就是 JSON 错误体 (上游拒收/过载), 且没有内容输出。

    只有整段响应体已到齐、能解析成带 error 的 JSON、并且不含任何回答内容时
    才判定为可重试 —— 这样不会把「已经开始的回答」当成失败重放。
    """
    if _status_code(first) != 200:
        return None
    body = _complete_body(first)
    if not body:
        return None
    try:
        obj = json.loads(body)
    except Exception:
        return None
    if not isinstance(obj, dict) or not obj.get("error"):
        return None
    if any(key in obj for key in ("choices", "output", "content", "data")):
        return None
    err = obj["error"]
    detail = err if isinstance(err, str) else (err.get("message") or err.get("type") or err.get("code") or "")
    return str(detail)[:160]


def _split_head(head):
    text = head.decode("iso-8859-1")
    lines = text.split("\r\n")
    request_line = lines[0]
    headers = []
    for line in lines[1:]:
        if not line:
            continue
        name, _, value = line.partition(":")
        headers.append((name.strip(), value.strip()))
    return request_line, headers


def _header(headers, name):
    low = name.lower()
    for k, v in headers:
        if k.lower() == low:
            return v
    return None


def _dechunk(sock, initial=b""):
    """读取 chunked 请求体并还原成裸字节。

    分块上传的块可以小到 1KB, 16MB 就是一万多个块。用 bytes 拼接会变成
    平方级拷贝 (实测 1KB 分块 50s), 所以整段用 bytearray 追加 + 读游标,
    只在真正取走数据时做一次切片。
    """
    body = bytearray()
    buf = bytearray(initial)
    pos = 0  # 已消费到的位置, 避免反复切片搬移
    while True:
        while True:
            end = buf.find(b"\r\n", pos)
            if end >= 0:
                break
            chunk = sock.recv(65536)
            if not chunk:
                raise EOFError("incomplete chunk header")
            if pos:
                del buf[:pos]
                pos = 0
            buf += chunk
        line = bytes(buf[pos:end])
        pos = end + 2
        try:
            size = int(line.split(b";")[0].strip(), 16)
        except ValueError:
            raise ValueError("invalid chunk size")
        if size < 0:
            raise ValueError("negative chunk size")
        if size == 0:
            return bytes(body)
        while len(buf) - pos < size + 2:
            chunk = sock.recv(65536)
            if not chunk:
                raise EOFError("incomplete chunk body")
            if pos:
                del buf[:pos]
                pos = 0
            buf += chunk
        if buf[pos + size:pos + size + 2] != b"\r\n":
            raise ValueError("invalid chunk delimiter")
        body += buf[pos:pos + size]
        pos += size + 2


def _read_body(sock, headers, initial=b""):
    encoding = (_header(headers, "Transfer-Encoding") or "").lower()
    if "chunked" in encoding:
        return _dechunk(sock, initial)
    length = _header(headers, "Content-Length")
    if not length:
        return b""
    try:
        need = int(length)
    except ValueError:
        return b""
    body = bytearray(initial)
    while len(body) < need:
        chunk = sock.recv(min(CHUNK, need - len(body)))
        if not chunk:
            break
        body += chunk
    return bytes(body)


def prepare_request(client, keep, log=None):
    """Filter on the remote host BEFORE SSH; return one close-delimited request."""
    head = _read_head(client)
    if head is None:
        raise EOFError("incomplete HTTP header")
    raw_head, _, rest = head.partition(b"\r\n\r\n")
    request_line, headers = _split_head(raw_head)
    if (_header(headers, "Expect") or "").lower() == "100-continue":
        client.sendall(b"HTTP/1.1 100 Continue\r\n\r\n")
    body = _read_body(client, headers, rest)
    length = _header(headers, "Content-Length")
    if length is not None and len(body) != int(length):
        raise EOFError("incomplete HTTP body")
    path = request_line.split(" ")[1]
    new_body = body
    if (body and (_header(headers, "Content-Encoding") or "identity").lower() in ("identity", "")
            and "json" in (_header(headers, "Content-Type") or "").lower()
            and path.split("?")[0].startswith("/v1/")):
        new_body, info = strip_images(body, keep)
        if log:
            log("remote-filter bytes=%d->%d images=%d dropped=%d" %
                (len(body), len(new_body), info["images"], info["dropped"]))
    out = [request_line]
    out.extend(name + ": " + value for name, value in headers
               if name.lower() not in ("content-length", "transfer-encoding", "connection", "expect"))
    out.extend(["Content-Length: " + str(len(new_body)), "Connection: close"])
    return ("\r\n".join(out) + "\r\n\r\n").encode("iso-8859-1") + new_body


class StripProxy:
    """只监听回环的 HTTP 前置代理; 请求体裁图, 响应字节原样透传。"""

    def __init__(self, target_host, target_port, keep, log=None):
        self.target = (target_host, int(target_port))
        self.keep = int(keep)
        self._log = log or (lambda _m: None)
        self._sock = None
        self._thread = None
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self.stats = {"requests": 0, "rewritten": 0, "images": 0, "dropped": 0,
                      "saved": 0, "errors": 0, "passed": 0}
        self.port = 0
        self._clients = set()

    # -- lifecycle ---------------------------------------------------------
    def start(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", 0))
        sock.listen(64)
        sock.settimeout(0.5)
        self._sock = sock
        self.port = sock.getsockname()[1]
        self._stop.clear()
        self._thread = threading.Thread(target=self._accept_loop, name="strip-accept", daemon=True)
        self._thread.start()
        self._log(f"  [strip] 已启用: 127.0.0.1:{self.port} -> {self.target[0]}:{self.target[1]} 保留最新 {self.keep} 张图")
        return self.port

    def stop(self):
        self._stop.set()
        sock, self._sock = self._sock, None
        if sock:
            try:
                sock.close()
            except Exception:
                pass
        with self._lock:
            clients = list(self._clients)
        for client in clients:
            try:
                client.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            finally:
                client.close()
        thread, self._thread = self._thread, None
        if thread and thread is not threading.current_thread():
            thread.join(timeout=2.0)

    def alive(self):
        return self._sock is not None and not self._stop.is_set()

    def _discard_upstream(self, sock):
        """关掉一条已放弃的上游连接, 并把它从存活集合里摘掉。"""
        if sock is None:
            return
        with self._lock:
            self._clients.discard(sock)
        try:
            sock.close()
        except Exception:
            pass

    # -- serving -----------------------------------------------------------
    def _accept_loop(self):
        while not self._stop.is_set():
            sock = self._sock
            if sock is None:
                return
            try:
                client, _addr = sock.accept()
            except socket.timeout:
                continue
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client):
        upstream = None
        response_bytes = 0
        response_started = False
        phase = "request"
        with self._lock:
            self._clients.add(client)
        try:
            client.settimeout(REQUEST_TIMEOUT)
            head = _read_head(client)
            if head is None:
                return
            raw_head, _, rest = head.partition(b"\r\n\r\n")
            request_line, headers = _split_head(raw_head)
            if (_header(headers, "Expect") or "").lower() == "100-continue":
                client.sendall(b"HTTP/1.1 100 Continue\r\n\r\n")
            body = _read_body(client, headers, rest)
            length = _header(headers, "Content-Length")
            if length is not None and len(body) != int(length):
                raise EOFError("incomplete HTTP body")
            path = request_line.split(" ")[1] if " " in request_line else ""
            encoding = (_header(headers, "Content-Encoding") or "identity").lower()
            ctype = (_header(headers, "Content-Type") or "").lower()
            new_body = body
            with self._lock:
                self.stats["requests"] += 1
            if (body and encoding in ("identity", "") and "json" in ctype
                    and path.split("?")[0].startswith("/v1/")):
                new_body, info = strip_images(body, self.keep)
                with self._lock:
                    self.stats["images"] += info["images"]
                    self.stats["dropped"] += info["dropped"]
                    self.stats["saved"] += info["saved"]
                    if info["rewritten"]:
                        self.stats["rewritten"] += 1
                if info["rewritten"]:
                    self._log(f"  [strip] {path.split('?')[0]} 图片 {info['images']} -> "
                              f"{info['images'] - info['dropped']} 省 {info['saved'] // 1024}KB")
            else:
                with self._lock:
                    self.stats["passed"] += 1

            out = [request_line]
            for name, value in headers:
                low = name.lower()
                if low in ("content-length", "transfer-encoding", "connection", "expect"):
                    continue
                out.append(f"{name}: {value}")
            out.append(f"Content-Length: {len(new_body)}")
            out.append("Connection: close")
            payload = ("\r\n".join(out) + "\r\n\r\n").encode("iso-8859-1") + new_body

            phase = "connect"
            attempt = 0
            retry_deadline = time.monotonic() + RETRY_BUDGET
            while True:
                attempt += 1
                if self._stop.is_set():
                    return
                # Only failed TCP connects are retried here. A submitted POST is
                # never replayed blindly; see the transient-status branch below.
                # 连接被拒多半是桥接/隧道刚重启还没开始监听, 退避窗口要够长
                # (总约 29s), 否则客户端会在 1 秒内就收到 ECONNREFUSED。
                upstream = None
                conn_waits = (0.5, 1.0, 2.0, 3.0, 5.0, 8.0, 10.0)
                for conn_try in range(len(conn_waits) + 1):
                    try:
                        upstream = socket.create_connection(self.target, timeout=10)
                        break
                    except OSError:
                        budget = retry_deadline - time.monotonic()
                        if conn_try >= len(conn_waits) or budget <= 0:
                            raise
                        wait = min(conn_waits[conn_try], budget)
                        self._log(f"  [strip-retry] phase=connect attempt={conn_try + 1} wait={wait:.1f}s")
                        if self._stop.wait(wait):
                            return
                with self._lock:
                    self._clients.add(upstream)
                # 上行必须阻塞式写完: 16MB 附件在隧道里可能要几十秒, 45s 的头超时
                # 不能拿来卡传输。超时只约束「等响应头」; 上行单独给一个宽松上限,
                # 避免对端彻底失联时永久卡住线程。
                upstream.settimeout(UPLOAD_TIMEOUT)
                phase = "send-request"
                client.settimeout(None)
                try:
                    upstream.sendall(payload)
                    phase = "read-response"
                    upstream.settimeout(HEAD_TIMEOUT)
                    first = upstream.recv(CHUNK)
                except socket.timeout:
                    # 连响应头都没等到, 客户端一个字节都没收到: 可以安全重发。
                    self._discard_upstream(upstream)
                    upstream = None
                    if attempt < RETRY_ATTEMPTS and not response_bytes:
                        wait = min(RETRY_MAX_WAIT, RETRY_BASE_WAIT * attempt)
                        self._log(f"  [strip-retry] phase=read-response type=head-timeout "
                                  f"idle={HEAD_TIMEOUT:.0f}s attempt={attempt}/{RETRY_ATTEMPTS} "
                                  f"wait={wait:.1f}s")
                        if self._stop.wait(wait):
                            return
                        continue
                    raise
                except OSError as exc:
                    # 隧道刚重启/对端被掐时, sendall 或首次 recv 会抛 ConnectionReset/
                    # BrokenPipe/ConnectionAborted。客户端此刻还没拿到任何响应字节,
                    # 请求体也完整在手, 重发是安全的; 直接 502 才是真正的「莫名其妙失败」。
                    self._discard_upstream(upstream)
                    upstream = None
                    if attempt < RETRY_ATTEMPTS and not response_bytes:
                        wait = min(RETRY_MAX_WAIT, RETRY_BASE_WAIT * attempt)
                        self._log(f"  [strip-retry] phase={phase} type={type(exc).__name__} "
                                  f"attempt={attempt}/{RETRY_ATTEMPTS} wait={wait:.1f}s")
                        if self._stop.wait(wait):
                            return
                        continue
                    raise
                upstream.settimeout(None)
                if not first:
                    # 上游连响应头都没给就关了连接 (对端重启/网关侧断流)。客户端还
                    # 一个字节都没收到, 重发是安全的; 直接 502 只会让用户看到「莫名其妙失败」。
                    self._discard_upstream(upstream)
                    upstream = None
                    if attempt < RETRY_ATTEMPTS and not response_bytes:
                        wait = min(RETRY_MAX_WAIT, RETRY_BASE_WAIT * attempt)
                        self._log(f"  [strip-retry] phase=read-response type=empty-response "
                                  f"attempt={attempt}/{RETRY_ATTEMPTS} wait={wait:.1f}s")
                        if self._stop.wait(wait):
                            return
                        continue
                    raise EOFError("empty upstream response")
                status = _status_code(first)
                retry_reason = None
                if status in TRANSIENT_STATUS:
                    retry_reason = f"status={status}"
                else:
                    err = _immediate_error(first)
                    if err:
                        retry_reason = f"status=200 error-body={err}"
                    elif (b"\r\n\r\n" in first and not first.partition(b"\r\n\r\n")[2]
                          and not _is_stream(first)):
                        # 非流式响应只有头、没有体: 上游在静默排队。客户端还没收到
                        # 任何字节, 等一小段拿不到就整段重发。
                        # 流式响应**绝不**走这条: 上游一旦开始处理 agent 轮次,
                        # 重放同一请求体可能让工具调用被执行两次; 长思考模型的
                        # 合法首包延迟也不该被当成失败。流式只靠 STREAM_IDLE 收尾。
                        upstream.settimeout(FIRST_PAYLOAD)
                        try:
                            more = upstream.recv(CHUNK)
                        except socket.timeout:
                            more = b""
                        upstream.settimeout(None)
                        if more:
                            first += more
                        else:
                            retry_reason = "status=200 first-payload-timeout"
                budget_left = retry_deadline - time.monotonic()
                if retry_reason and attempt < RETRY_ATTEMPTS and not response_bytes and budget_left > 0:
                    # 上游明确拒了这一次且未产生任何输出, 可以安全重发同一请求体。
                    self._discard_upstream(upstream)
                    upstream = None
                    wait = _retry_after(first, min(RETRY_MAX_WAIT, RETRY_BASE_WAIT * attempt))
                    wait = min(wait, max(0.0, budget_left))
                    self._log(f"  [strip-retry] phase=upstream {retry_reason} "
                              f"attempt={attempt}/{RETRY_ATTEMPTS} wait={wait:.1f}s")
                    if self._stop.wait(wait):
                        return
                    continue
                phase = "send-response"
                response_started = True  # sendall can fail after writing a partial buffer
                client.sendall(first)
                response_bytes += len(first)
                phase = "read-response"
                # 绝不向流里插入任何字节: 上游多半是 Transfer-Encoding: chunked,
                # 我们转发的是含分块长度行的原始字节流, 插一行 "注释" 会直接破坏
                # 分块帧, 客户端解析器就崩了。这里只做读超时的分级 —— 每
                # KEEPALIVE 秒醒一次看上游是否已静默超过 STREAM_IDLE, 超了就主动
                # 收尾, 让客户端拿到明确的流结束而不是无限等待。
                last_data = time.monotonic()
                while True:
                    upstream.settimeout(KEEPALIVE)
                    try:
                        data = upstream.recv(CHUNK)
                    except socket.timeout:
                        idle = time.monotonic() - last_data
                        if idle >= STREAM_IDLE:
                            # 上游静默挂起: 断开连接, 让客户端看到明确的流结束
                            # 而不是无限等待。
                            self._log(f"  [strip-error] phase=read-response type=stream-idle "
                                      f"idle={idle:.0f}s response_bytes={response_bytes}")
                            break
                        continue
                    if not data:
                        break
                    last_data = time.monotonic()
                    phase = "send-response"
                    client.sendall(data)
                    response_bytes += len(data)
                    phase = "read-response"
                upstream.settimeout(None)
                if retry_reason:
                    self._log(f"  [strip-retry] phase=upstream {retry_reason} "
                              f"attempt={attempt}/{RETRY_ATTEMPTS} exhausted")
                break
        except Exception as exc:
            with self._lock:
                self.stats["errors"] += 1
            # Log type/stage only; exceptions may embed URLs or credentials.
            self._log(f"  [strip-error] phase={phase} type={type(exc).__name__} response_bytes={response_bytes}")
            if not response_started and not self._stop.is_set():
                status = b"400 Bad Request" if phase == "request" else b"502 Bad Gateway"
                body = b'{"error":{"type":"bridge_transport_error","message":"Bridge transport failed; see stage diagnostics."}}'
                try:
                    client.sendall(b"HTTP/1.1 " + status + b"\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body)
                except OSError:
                    pass
        finally:
            with self._lock:
                self._clients.discard(client)
                self._clients.discard(upstream)
            for sock in (upstream, client):
                if sock is not None:
                    try:
                        sock.close()
                    except Exception:
                        pass
