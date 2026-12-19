from __future__ import annotations

import http.client
import json
import os
import socket
import stat
import tempfile
import threading
import time
import unittest
from typing import Any
from unittest.mock import patch

from curl_cffi import CurlHttpVersion, CurlOpt

from curl_cffi_fetcher import daemon, fetch as fetch_mod


class FakeResponse:
    def __init__(
        self,
        status_code: int,
        headers: dict[str, str] | None = None,
        body: bytes = b"<html>ok</html>",
        encoding: str = "utf-8",
    ) -> None:
        self.status_code = status_code
        self.headers = headers or {"content-type": "text/html; charset=utf-8"}
        self._body = body
        self.encoding = encoding
        self.closed = False

    def iter_content(self, chunk_size: int = 65536):
        yield self._body

    def close(self) -> None:
        self.closed = True


class FakeSession:
    def __init__(self, handler) -> None:
        self._handler = handler
        self.curl_options: dict[Any, Any] = {}
        self.calls: list[dict[str, Any]] = []
        self.cookies: dict[str, str] = {}

    def __enter__(self) -> FakeSession:
        return self

    def __exit__(self, *_args: Any) -> bool:
        return False

    def get(
        self,
        url: str,
        timeout: float = 20.0,
        allow_redirects: bool = False,
        stream: bool = True,
        headers: dict[str, str] | None = None,
        http_version: Any = None,
    ) -> FakeResponse:
        call = {
            "url": url,
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            "stream": stream,
            "headers": headers,
            "http_version": http_version,
            "curl_options": dict(self.curl_options),
        }
        self.calls.append(call)
        return self._handler(self, call)


class FakeHttp2Error(Exception):
    def __init__(self, msg: str, code: int = 92) -> None:
        super().__init__(msg)
        self.code = code


class TestAssertPublicIpAndResolve(unittest.TestCase):
    def test_rejects_private_loopback_cgnat_and_v4_mapped(self) -> None:
        for bad in ["127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "::1", "::ffff:127.0.0.1"]:
            with self.assertRaises(PermissionError):
                fetch_mod.assert_public_ip(f"https://{bad}/")

    def test_public_ip_literal_returns_none(self) -> None:
        self.assertIsNone(fetch_mod.assert_public_ip("https://93.184.216.34/"))

    def test_allow_private_ip_env_bypass_returns_none(self) -> None:
        with patch.dict(os.environ, {"SUMMALY_ALLOW_PRIVATE_IP": "true"}):
            self.assertIsNone(fetch_mod.assert_public_ip("https://127.0.0.1/"))

    def test_dns_with_any_private_ip_is_rejected(self) -> None:
        infos = [
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", 0)),
        ]
        with patch.object(socket, "getaddrinfo", return_value=infos):
            with self.assertRaises(PermissionError):
                fetch_mod.assert_public_ip("https://evil.example/")

    def test_dns_returns_deduplicated_public_ips(self) -> None:
        infos = [
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("2606:2800:220:1:248:1893:25c8:1946", 0, 0, 0)),
        ]
        with patch.object(socket, "getaddrinfo", return_value=infos):
            ips = fetch_mod.assert_public_ip("https://example.com/")
        self.assertEqual(ips, ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"])
        self.assertEqual(
            fetch_mod.format_resolve_entry("example.com", 443, ips or []),
            "example.com:443:93.184.216.34,[2606:2800:220:1:248:1893:25c8:1946]",
        )

    def test_fetch_pins_resolve_per_hop_and_reuses_session_cookie(self) -> None:
        sessions_created: list[FakeSession] = []

        def fake_getaddrinfo(host: str, _port: Any):
            if host == "start.example":
                return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.10", 0))]
            if host == "next.example":
                return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.20", 0))]
            raise AssertionError(f"unexpected host: {host}")

        def handler(session: FakeSession, call: dict[str, Any]) -> FakeResponse:
            if call["url"] == "https://start.example/a":
                session.cookies["sid"] = "abc"
                return FakeResponse(302, headers={"location": "https://next.example:8443/b"})
            self.assertEqual(session.cookies.get("sid"), "abc")
            return FakeResponse(200, body=b"<html>done</html>")

        def make_session(**_kwargs: Any) -> FakeSession:
            s = FakeSession(handler)
            sessions_created.append(s)
            return s

        with (
            patch.object(socket, "getaddrinfo", side_effect=fake_getaddrinfo),
            patch.object(fetch_mod.requests, "Session", side_effect=make_session),
        ):
            res = fetch_mod.fetch("https://start.example/a", "chrome", 10.0, 1024 * 1024)

        self.assertEqual(res["status"], 200)
        self.assertEqual(res["final_url"], "https://next.example:8443/b")
        self.assertEqual(len(sessions_created), 1)
        calls = sessions_created[0].calls
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["curl_options"][CurlOpt.RESOLVE], ["start.example:443:93.184.216.10"])
        self.assertEqual(calls[1]["curl_options"][CurlOpt.RESOLVE], ["next.example:8443:93.184.216.20"])


class TestHttp1Fallback(unittest.TestCase):
    def test_retries_once_with_http1_on_http2_internal_error(self) -> None:
        calls_seen: list[Any] = []

        def handler(_session: FakeSession, call: dict[str, Any]) -> FakeResponse:
            calls_seen.append(call["http_version"])
            if len(calls_seen) == 1:
                raise FakeHttp2Error("curl: (92) HTTP/2 stream 1 was not closed cleanly: INTERNAL_ERROR", code=92)
            return FakeResponse(200, body=b"<html>h1-ok</html>")

        with (
            patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]),
            patch.object(fetch_mod.requests, "Session", side_effect=lambda **_kw: FakeSession(handler)),
        ):
            res = fetch_mod.fetch("https://example.com/", "chrome", 10.0, 1024 * 1024)

        self.assertEqual(res["status"], 200)
        self.assertEqual(res["body"], "<html>h1-ok</html>")
        self.assertEqual(calls_seen, [None, CurlHttpVersion.V1_1])

    def test_does_not_retry_more_than_once_or_on_non_http2_error(self) -> None:
        calls_seen: list[Any] = []

        def handler_always_h2(_session: FakeSession, call: dict[str, Any]) -> FakeResponse:
            calls_seen.append(call["http_version"])
            raise FakeHttp2Error("INTERNAL_ERROR", code=92)

        with (
            patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]),
            patch.object(fetch_mod.requests, "Session", side_effect=lambda **_kw: FakeSession(handler_always_h2)),
        ):
            with self.assertRaises(FakeHttp2Error):
                fetch_mod.fetch("https://example.com/", "chrome", 10.0, 1024 * 1024)
        self.assertEqual(len(calls_seen), 2)

        other_calls = 0

        def handler_other(_session: FakeSession, _call: dict[str, Any]) -> FakeResponse:
            nonlocal other_calls
            other_calls += 1
            raise RuntimeError("boom")

        with (
            patch.object(socket, "getaddrinfo", return_value=[(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]),
            patch.object(fetch_mod.requests, "Session", side_effect=lambda **_kw: FakeSession(handler_other)),
        ):
            with self.assertRaises(RuntimeError):
                fetch_mod.fetch("https://example.com/", "chrome", 10.0, 1024 * 1024)
        self.assertEqual(other_calls, 1)


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: str) -> None:
        super().__init__("localhost")
        self._socket_path = socket_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.connect(self._socket_path)
        self.sock = sock


class TestDaemon(unittest.TestCase):
    def test_tcp_health_hmac_replay_and_concurrency(self) -> None:
        secret = "test-daemon-secret"
        now_ms = int(time.time() * 1000)
        gate = threading.Event()
        entered = threading.Event()

        def fake_fetcher(**kwargs: Any) -> tuple[dict[str, Any], int]:
            if kwargs["url"] == "https://slow.example/":
                entered.set()
                gate.wait(timeout=2.0)
            return {
                "status": 200,
                "final_url": kwargs["url"],
                "content_type": "text/html",
                "headers": {},
                "body": "<html>ok</html>",
            }, 0

        server = daemon.create_daemon_server(
            host="127.0.0.1",
            port=0,
            max_concurrency=1,
            secret=secret,
            fetcher=fake_fetcher,
            now_ms=lambda: now_ms,
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            def send(method: str, path: str, body: bytes = b"", headers: dict[str, str] | None = None):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request(method, path, body=body, headers=headers or {})
                    resp = conn.getresponse()
                    return resp.status, json.loads(resp.read().decode("utf-8"))
                finally:
                    conn.close()

            def signed_headers(body: bytes, nonce: str, ts: int | None = None) -> dict[str, str]:
                ts_str = str(now_ms if ts is None else ts)
                sig = daemon.compute_v2_signature(secret, "POST", "/fetch", ts_str, nonce, body)
                return {
                    "Content-Type": "application/json",
                    "X-Summaly-Ts": ts_str,
                    "X-Summaly-Nonce": nonce,
                    "X-Summaly-Sig": sig,
                }

            status, body = send("GET", "/health")
            self.assertEqual(status, 200)
            self.assertTrue(body["ok"])

            req_body = json.dumps({"url": "https://example.com/"}).encode("utf-8")
            # 署名なし
            status, _ = send("POST", "/fetch", req_body, {"Content-Type": "application/json"})
            self.assertEqual(status, 403)

            # 正常署名
            status, body = send("POST", "/fetch", req_body, signed_headers(req_body, "nonce-1"))
            self.assertEqual(status, 200)
            self.assertEqual(body["status"], 200)

            # nonce 再送
            status, _ = send("POST", "/fetch", req_body, signed_headers(req_body, "nonce-1"))
            self.assertEqual(status, 403)

            # body 改ざん
            tampered = json.dumps({"url": "https://evil.example/"}).encode("utf-8")
            status, _ = send("POST", "/fetch", tampered, signed_headers(req_body, "nonce-2"))
            self.assertEqual(status, 403)

            # タイムスタンプ期限切れ
            status, _ = send("POST", "/fetch", req_body, signed_headers(req_body, "nonce-3", ts=now_ms - 600_000))
            self.assertEqual(status, 403)

            # 同時実行数上限超過 → 503
            slow_body = json.dumps({"url": "https://slow.example/"}).encode("utf-8")
            t_slow = threading.Thread(
                target=lambda: send("POST", "/fetch", slow_body, signed_headers(slow_body, "nonce-slow")),
                daemon=True,
            )
            t_slow.start()
            self.assertTrue(entered.wait(timeout=2.0))
            status, body = send("POST", "/fetch", req_body, signed_headers(req_body, "nonce-busy"))
            self.assertEqual(status, 503)
            self.assertEqual(body["category"], "overloaded")
            gate.set()
            t_slow.join(timeout=2.0)
        finally:
            server.shutdown()
            server.server_close()

    def test_unix_socket_mode_600_and_health(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cf-") as tmpdir:
            sock_path = os.path.join(tmpdir, "d.sock")
            server = daemon.create_daemon_server(unix_socket=sock_path)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                mode = stat.S_IMODE(os.stat(sock_path).st_mode)
                self.assertEqual(mode, 0o600)
                conn = _UnixHTTPConnection(sock_path)
                try:
                    conn.request("GET", "/health")
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 200)
                    data = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(data["ok"])
                finally:
                    conn.close()
            finally:
                server.shutdown()
                server.server_close()
            self.assertFalse(os.path.exists(sock_path))


if __name__ == "__main__":
    unittest.main()
