from __future__ import annotations

import http.client
import io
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

        session_kwargs: list[dict[str, Any]] = []

        def make_session(**kwargs: Any) -> FakeSession:
            session_kwargs.append(kwargs)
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
        self.assertIs(session_kwargs[0].get("trust_env"), False)
        calls = sessions_created[0].calls
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0]["curl_options"][CurlOpt.PROXY], "")
        self.assertEqual(calls[0]["curl_options"][CurlOpt.NOPROXY], "*")
        self.assertEqual(calls[0]["curl_options"][CurlOpt.RESOLVE], ["start.example:443:93.184.216.10"])
        self.assertEqual(calls[1]["curl_options"][CurlOpt.PROXY], "")
        self.assertEqual(calls[1]["curl_options"][CurlOpt.NOPROXY], "*")
        self.assertEqual(calls[1]["curl_options"][CurlOpt.RESOLVE], ["next.example:8443:93.184.216.20"])

    def test_fetch_disables_proxy_even_for_ip_literal(self) -> None:
        sessions_created: list[FakeSession] = []
        session_kwargs: list[dict[str, Any]] = []

        def make_session(**kwargs: Any) -> FakeSession:
            session_kwargs.append(kwargs)
            s = FakeSession(lambda _s, _c: FakeResponse(200, body=b"<html>ok</html>"))
            sessions_created.append(s)
            return s

        with patch.object(fetch_mod.requests, "Session", side_effect=make_session):
            res = fetch_mod.fetch("https://93.184.216.34/", "chrome", 10.0, 1024 * 1024)

        self.assertEqual(res["status"], 200)
        self.assertIs(session_kwargs[0].get("trust_env"), False)
        opts = sessions_created[0].calls[0]["curl_options"]
        self.assertEqual(opts[CurlOpt.PROXY], "")
        self.assertEqual(opts[CurlOpt.NOPROXY], "*")
        self.assertNotIn(CurlOpt.RESOLVE, opts)

    def test_idn_hostname_normalized_to_punycode_for_dns_and_resolve(self) -> None:
        seen_hosts: list[str] = []
        sessions_created: list[FakeSession] = []

        def fake_getaddrinfo(host: str, _port: Any):
            seen_hosts.append(host)
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]

        def make_session(**kwargs: Any) -> FakeSession:
            self.assertIs(kwargs.get("trust_env"), False)
            s = FakeSession(lambda _s, _c: FakeResponse(200, body=b"<html>idn</html>"))
            sessions_created.append(s)
            return s

        with (
            patch.object(socket, "getaddrinfo", side_effect=fake_getaddrinfo),
            patch.object(fetch_mod.requests, "Session", side_effect=make_session),
        ):
            res = fetch_mod.fetch("https://例え.jp/path", "chrome", 10.0, 1024 * 1024)

        self.assertEqual(res["status"], 200)
        self.assertEqual(seen_hosts, ["xn--r8jz45g.jp"])
        self.assertEqual(
            sessions_created[0].calls[0]["curl_options"][CurlOpt.RESOLVE],
            ["xn--r8jz45g.jp:443:93.184.216.34"],
        )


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

            # Content-Type 不正 / 欠落 → 415、application/json; charset=utf-8 は許可
            status, _ = send("POST", "/fetch", req_body, {"Content-Type": "text/plain"})
            self.assertEqual(status, 415)
            status, _ = send("POST", "/fetch", req_body, {})
            self.assertEqual(status, 415)
            hdrs_charset = signed_headers(req_body, "nonce-charset")
            hdrs_charset["Content-Type"] = "application/json; charset=utf-8"
            status, _ = send("POST", "/fetch", req_body, hdrs_charset)
            self.assertEqual(status, 200)

            # 非 ASCII 署名は TypeError ではなく 403
            auth = daemon.DaemonAuthenticator(secret=secret, now_ms=lambda: now_ms)
            ok, _reason = auth.verify(
                "POST",
                "/fetch",
                {"X-Summaly-Ts": str(now_ms), "X-Summaly-Nonce": "non-ascii", "X-Summaly-Sig": "あ" * 64},
                req_body,
            )
            self.assertFalse(ok)
            bad_sig_hdrs = {
                "Content-Type": "application/json",
                "X-Summaly-Ts": str(now_ms),
                "X-Summaly-Nonce": "non-ascii-http",
                "X-Summaly-Sig": "\xe9" * 64,
            }
            status, _ = send("POST", "/fetch", req_body, bad_sig_hdrs)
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

    def test_auth_policy_non_loopback_and_loopback_warning(self) -> None:
        for host in ["0.0.0.0", "192.168.1.10"]:
            with self.assertRaises(ValueError):
                daemon.create_daemon_server(host=host, port=0, secret=None)

        # secret があれば非 loopback の検証を通過する（bind はテスト環境で失敗し得るので mock）
        with patch.object(daemon, "_DaemonTCPServer") as mock_tcp:
            daemon.create_daemon_server(host="0.0.0.0", port=8788, secret="real-secret")
            mock_tcp.assert_called_once()

        stderr_buf = io.StringIO()
        with patch("sys.stderr", stderr_buf):
            server = daemon.create_daemon_server(host="127.0.0.1", port=0, secret=None)
            server.server_close()
        self.assertIn("WARNING", stderr_buf.getvalue())
        self.assertIn("SUMMALY_DAEMON_SECRET", stderr_buf.getvalue())

    def test_max_bytes_clamped_to_10_mib(self) -> None:
        seen_max_bytes: list[int] = []

        def fake_fetcher(**kwargs: Any) -> tuple[dict[str, Any], int]:
            seen_max_bytes.append(kwargs["max_bytes"])
            return {"status": 200, "final_url": kwargs["url"], "content_type": "text/html", "headers": {}, "body": "ok"}, 0

        server = daemon.create_daemon_server(host="127.0.0.1", port=0, secret="s", fetcher=fake_fetcher)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            now_ms = int(time.time() * 1000)
            body = json.dumps({"url": "https://example.com/", "max_bytes": 20 * 1024 * 1024}).encode("utf-8")
            ts = str(now_ms)
            sig = daemon.compute_v2_signature("s", "POST", "/fetch", ts, "n1", body)
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request(
                    "POST",
                    "/fetch",
                    body=body,
                    headers={
                        "Content-Type": "application/json",
                        "X-Summaly-Ts": ts,
                        "X-Summaly-Nonce": "n1",
                        "X-Summaly-Sig": sig,
                    },
                )
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 200)
            finally:
                conn.close()
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(seen_max_bytes, [10 * 1024 * 1024])

    def test_request_timeout_closes_stalled_connection(self) -> None:
        server = daemon.create_daemon_server(host="127.0.0.1", port=0, secret="s", request_timeout=0.15)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            sock = socket.create_connection(("127.0.0.1", port), timeout=2.0)
            sock.settimeout(1.5)
            try:
                sock.sendall(
                    b"POST /fetch HTTP/1.1\r\n"
                    b"Host: 127.0.0.1\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Content-Length: 100\r\n\r\n"
                )
                start = time.monotonic()
                data = sock.recv(1024)
                elapsed = time.monotonic() - start
                self.assertEqual(data, b"")
                self.assertLess(elapsed, 1.0)
            finally:
                sock.close()
        finally:
            server.shutdown()
            server.server_close()

    def test_connection_cap_rejects_excess_connections_without_blocking(self) -> None:
        server = daemon.create_daemon_server(
            host="127.0.0.1",
            port=0,
            max_concurrency=1,
            max_connections=2,
            request_timeout=2.0,
            secret="s",
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        holders: list[socket.socket] = []
        try:
            for _ in range(2):
                s = socket.create_connection(("127.0.0.1", port), timeout=2.0)
                s.sendall(
                    b"POST /fetch HTTP/1.1\r\n"
                    b"Host: 127.0.0.1\r\n"
                    b"Content-Type: application/json\r\n"
                    b"Content-Length: 100\r\n\r\n"
                )
                holders.append(s)
            time.sleep(0.05)

            excess = socket.create_connection(("127.0.0.1", port), timeout=2.0)
            excess.settimeout(1.0)
            try:
                excess.sendall(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                resp = excess.recv(1024)
                self.assertIn(b"503 Service Unavailable", resp)
            finally:
                excess.close()

            for s in holders:
                s.close()
            holders.clear()
            time.sleep(0.05)

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("GET", "/health")
                self.assertEqual(conn.getresponse().status, 200)
            finally:
                conn.close()
        finally:
            for s in holders:
                s.close()
            server.shutdown()
            server.server_close()

    def test_client_disconnect_discards_response_and_releases_slot(self) -> None:
        entered = threading.Event()
        gate = threading.Event()
        calls = 0

        def slow_fetcher(**kwargs: Any) -> tuple[dict[str, Any], int]:
            nonlocal calls
            calls += 1
            if calls == 1:
                entered.set()
                gate.wait(timeout=2.0)
            return {"status": 200, "final_url": kwargs["url"], "content_type": "text/html", "headers": {}, "body": "ok"}, 0

        server = daemon.create_daemon_server(
            host="127.0.0.1",
            port=0,
            max_concurrency=1,
            secret="s",
            fetcher=slow_fetcher,
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            now_ms = int(time.time() * 1000)
            body = json.dumps({"url": "https://example.com/"}).encode("utf-8")
            ts = str(now_ms)
            sig = daemon.compute_v2_signature("s", "POST", "/fetch", ts, "n-disc", body)
            raw_req = (
                f"POST /fetch HTTP/1.1\r\n"
                f"Host: 127.0.0.1\r\n"
                f"Content-Type: application/json\r\n"
                f"Content-Length: {len(body)}\r\n"
                f"X-Summaly-Ts: {ts}\r\n"
                f"X-Summaly-Nonce: n-disc\r\n"
                f"X-Summaly-Sig: {sig}\r\n\r\n"
            ).encode("utf-8") + body

            sock = socket.create_connection(("127.0.0.1", port), timeout=2.0)
            sock.sendall(raw_req)
            self.assertTrue(entered.wait(timeout=2.0))
            sock.close()
            gate.set()
            time.sleep(0.1)

            # 切断後もスロットが解放され、次のリクエストが正常に通る
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                sig2 = daemon.compute_v2_signature("s", "POST", "/fetch", ts, "n-after", body)
                conn.request(
                    "POST",
                    "/fetch",
                    body=body,
                    headers={
                        "Content-Type": "application/json",
                        "X-Summaly-Ts": ts,
                        "X-Summaly-Nonce": "n-after",
                        "X-Summaly-Sig": sig2,
                    },
                )
                self.assertEqual(conn.getresponse().status, 200)
            finally:
                conn.close()
            self.assertEqual(calls, 2)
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

    def test_unix_socket_hardening(self) -> None:
        with tempfile.TemporaryDirectory(prefix="cf-") as tmpdir:
            # group/world writable な親ディレクトリは拒否
            for bad_mode in (0o775, 0o777):
                bad_dir = os.path.join(tmpdir, f"dir-{oct(bad_mode)}")
                os.mkdir(bad_dir)
                os.chmod(bad_dir, bad_mode)
                with self.assertRaises(PermissionError):
                    daemon.create_daemon_server(unix_socket=os.path.join(bad_dir, "d.sock"))

            # 別ユーザー所有の親ディレクトリは拒否
            owned_dir = os.path.join(tmpdir, "other-owner")
            os.mkdir(owned_dir, 0o700)
            with patch.object(os, "geteuid", return_value=os.geteuid() + 1):
                with self.assertRaises(PermissionError):
                    daemon.create_daemon_server(unix_socket=os.path.join(owned_dir, "d.sock"))

            # 稼働中のソケットは上書きせずエラー
            active_sock = os.path.join(owned_dir, "active.sock")
            server = daemon.create_daemon_server(unix_socket=active_sock)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with self.assertRaises(RuntimeError):
                    daemon.create_daemon_server(unix_socket=active_sock)
                conn = _UnixHTTPConnection(active_sock)
                try:
                    conn.request("GET", "/health")
                    self.assertEqual(conn.getresponse().status, 200)
                finally:
                    conn.close()
            finally:
                server.shutdown()
                server.server_close()

            # 孤立した stale ソケットは削除して 0600 で再作成できる
            stale_sock = os.path.join(owned_dir, "stale.sock")
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.bind(stale_sock)
            s.close()
            self.assertTrue(os.path.exists(stale_sock))
            server2 = daemon.create_daemon_server(unix_socket=stale_sock)
            try:
                self.assertEqual(stat.S_IMODE(os.stat(stale_sock).st_mode), 0o600)
            finally:
                server2.server_close()
            self.assertFalse(os.path.exists(stale_sock))


class TestHomeRelayGuards(unittest.TestCase):
    def test_strict_public_ip_ignores_allow_private_env(self) -> None:
        with patch.dict(os.environ, {"SUMMALY_ALLOW_PRIVATE_IP": "true"}):
            with self.assertRaises(PermissionError):
                fetch_mod.assert_public_ip("https://127.0.0.1/", strict_public_ip=True)
            infos = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("192.168.1.1", 0))]
            with patch.object(socket, "getaddrinfo", return_value=infos):
                with self.assertRaises(PermissionError):
                    fetch_mod.assert_public_ip("https://router.example/", strict_public_ip=True)

    def test_static_deny_cidrs_blocks_v4_v6_and_v4_mapped(self) -> None:
        deny = daemon.parse_deny_cidrs("93.184.216.0/24, 2606:2800:220::/48")
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip("https://93.184.216.42/", deny_networks=deny)
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip("https://[2606:2800:220:1::9]/", deny_networks=deny)
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip("https://[::ffff:93.184.216.7]/", deny_networks=deny)

        # 一致しない public IP は通過する
        self.assertIsNone(fetch_mod.assert_public_ip("https://1.1.1.1/", deny_networks=deny))

        infos = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.99", 0))]
        with patch.object(socket, "getaddrinfo", return_value=infos):
            payload, exit_code = fetch_mod.execute_fetch("https://hairpin.example/", deny_networks=deny)
        self.assertEqual(exit_code, 5)
        self.assertEqual(payload["category"], "ssrf_blocked")
        self.assertIn("denied network rejected", payload["error"])

    def test_home_network_deny_list_local_nic_ipv6_prefix_and_rotation(self) -> None:
        now = [100.0]
        nic_ips = [["2606:2800:220:1::10"]]

        deny_list = daemon.HomeNetworkDenyList(
            detect_local_nic=True,
            ipv6_prefix_len=64,
            local_nic_refresh_sec=15.0,
            local_ip_provider=lambda: nic_ips[0],
            monotonic=lambda: now[0],
            async_refresh=False,
        )

        # 同一 /64 プレフィックス内の別機器は拒否、別プレフィックスは許可
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip(
                "https://[2606:2800:220:1::99]/",
                strict_public_ip=True,
                deny_networks=deny_list.get_networks(),
            )
        self.assertIsNone(
            fetch_mod.assert_public_ip(
                "https://[2606:4700:4700::1111]/",
                strict_public_ip=True,
                deny_networks=deny_list.get_networks(),
            )
        )

        # プレフィックス変化後、リフレッシュ間隔経過で新しい /64 を即座に拒否
        nic_ips[0] = ["2606:2800:aaaa:bbbb::1"]
        now[0] = 116.0
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip(
                "https://[2606:2800:aaaa:bbbb::42]/",
                strict_public_ip=True,
                deny_networks=deny_list.get_networks(),
            )

    def test_home_network_deny_list_wan_ip_opt_in_and_retention(self) -> None:
        # 既定（wan_ip_url=None）では外部 HTTP 呼び出しを行わない
        with patch.object(daemon, "fetch_wan_ip_from_url") as mock_fetch:
            dl_default = daemon.HomeNetworkDenyList(detect_local_nic=False)
            self.assertEqual(dl_default.get_networks(), ())
            mock_fetch.assert_not_called()

        # 非 https の wan_ip_url は拒否
        with self.assertRaises(ValueError):
            daemon.HomeNetworkDenyList(wan_ip_url="http://api.ipify.org/")

        now = [0.0]
        wan_seq: list[str | None] = ["93.184.216.42"]
        deny_list = daemon.HomeNetworkDenyList(
            detect_local_nic=False,
            refresh_interval_sec=300.0,
            wan_ip_provider=lambda: wan_seq[0],
            monotonic=lambda: now[0],
            async_refresh=False,
        )

        # 初期 WAN IP は拒否
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip("https://93.184.216.42/", deny_networks=deny_list.get_networks())

        # 一時失敗 (None) でも直前の WAN IP 保護は落とさない
        wan_seq[0] = None
        now[0] = 301.0
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip("https://93.184.216.42/", deny_networks=deny_list.get_networks())

        # WAN IP ローテーション後は新 IP を拒否
        wan_seq[0] = "1.0.0.1"
        now[0] = 602.0
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip("https://1.0.0.1/", deny_networks=deny_list.get_networks())

    def test_redirect_hop_reevaluates_dynamic_deny_list(self) -> None:
        nic_ips = [["2606:2800:220:1::1"]]
        deny_list = daemon.HomeNetworkDenyList(
            detect_local_nic=True,
            ipv6_prefix_len=64,
            local_nic_refresh_sec=0.0,
            local_ip_provider=lambda: nic_ips[0],
            async_refresh=False,
        )

        def fake_getaddrinfo(host: str, _port: Any):
            if host == "public.example":
                return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]
            if host == "home-v6.example":
                return [(socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("2606:2800:220:1::77", 0, 0, 0))]
            raise AssertionError(f"unexpected host: {host}")

        def handler(_session: FakeSession, call: dict[str, Any]) -> FakeResponse:
            self.assertEqual(call["url"], "https://public.example/go")
            return FakeResponse(302, headers={"location": "https://home-v6.example/admin"})

        with (
            patch.object(socket, "getaddrinfo", side_effect=fake_getaddrinfo),
            patch.object(fetch_mod.requests, "Session", side_effect=lambda **_kw: FakeSession(handler)),
        ):
            payload, exit_code = fetch_mod.execute_fetch(
                "https://public.example/go",
                strict_public_ip=True,
                deny_networks_provider=deny_list.get_networks,
            )
        self.assertEqual(exit_code, 5)
        self.assertEqual(payload["category"], "ssrf_blocked")
        self.assertIn("denied network rejected", payload["error"])

    def test_nat64_embedded_ipv4_rejected_in_public_and_deny_checks(self) -> None:
        # 64:ff9b::c0a8:101 は 192.168.1.1、64:ff9b::7f00:1 は 127.0.0.1
        for bad in ("64:ff9b::c0a8:101", "64:ff9b::7f00:1"):
            with self.assertRaisesRegex(PermissionError, "private IP rejected"):
                fetch_mod.assert_public_ip(f"https://[{bad}]/", strict_public_ip=True)

        # 64:ff9b::5db8:d82a は 93.184.216.42（public だが拒否 CIDR に一致）
        deny = daemon.parse_deny_cidrs("93.184.216.42/32")
        with self.assertRaisesRegex(PermissionError, "denied network rejected"):
            fetch_mod.assert_public_ip("https://[64:ff9b::5db8:d82a]/", strict_public_ip=True, deny_networks=deny)

    def test_local_nic_detection_failure_and_empty_drop_retain_previous(self) -> None:
        with (
            patch("builtins.open", side_effect=OSError("no procfs")),
            patch.object(daemon.subprocess, "run", side_effect=OSError("no cmd")),
            patch.object(socket, "getaddrinfo", side_effect=socket.gaierror("fail")),
        ):
            self.assertIsNone(daemon.detect_local_global_ips())

        now = [0.0]
        nic_seq: list[list[str] | None] = [["2606:2800:220:1::10"]]
        stderr_buf = io.StringIO()
        with patch("sys.stderr", stderr_buf):
            deny_list = daemon.HomeNetworkDenyList(
                detect_local_nic=True,
                ipv6_prefix_len=64,
                local_nic_refresh_sec=10.0,
                local_ip_provider=lambda: nic_seq[0],
                monotonic=lambda: now[0],
                async_refresh=False,
            )
            # 検出失敗 (None) 時も前回プレフィックスを保持し警告は 1 回
            nic_seq[0] = None
            now[0] = 11.0
            with self.assertRaisesRegex(PermissionError, "denied network rejected"):
                fetch_mod.assert_public_ip("https://[2606:2800:220:1::99]/", deny_networks=deny_list.get_networks())

            # 1 件以上あった状態から 0 件 ([]) に落ちた場合も前回プレフィックスを保持
            nic_seq[0] = []
            now[0] = 22.0
            with self.assertRaisesRegex(PermissionError, "denied network rejected"):
                fetch_mod.assert_public_ip("https://[2606:2800:220:1::99]/", deny_networks=deny_list.get_networks())

        self.assertEqual(stderr_buf.getvalue().count("WARNING:"), 1)

    def test_async_refresh_does_not_block_and_wan_fetch_disables_proxy(self) -> None:
        now = [0.0]
        calls = [0]
        entered = threading.Event()
        release = threading.Event()

        def wan_provider() -> str | None:
            calls[0] += 1
            if calls[0] == 1:
                return "93.184.216.42"
            entered.set()
            release.wait(timeout=2.0)
            return "1.0.0.1"

        deny_list = daemon.HomeNetworkDenyList(
            detect_local_nic=False,
            refresh_interval_sec=10.0,
            wan_ip_provider=wan_provider,
            monotonic=lambda: now[0],
            async_refresh=True,
        )
        now[0] = 11.0
        start = time.monotonic()
        snap = deny_list.get_networks()
        elapsed = time.monotonic() - start
        self.assertLess(elapsed, 0.2)
        self.assertEqual([str(n) for n in snap], ["93.184.216.42/32"])
        self.assertTrue(entered.wait(timeout=1.0))
        release.set()
        # バックグラウンド差し替え完了を短時間待つ
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            if "1.0.0.1/32" in [str(n) for n in deny_list.get_networks()]:
                break
            time.sleep(0.01)
        self.assertEqual([str(n) for n in deny_list.get_networks()], ["1.0.0.1/32"])

        # fetch_wan_ip_from_url は ProxyHandler({}) で環境変数プロキシを無効化する
        captured_handlers: list[Any] = []

        class FakeResp:
            def __enter__(self) -> FakeResp:
                return self

            def __exit__(self, *_a: Any) -> bool:
                return False

            def read(self, _n: int) -> bytes:
                return b"93.184.216.42\n"

        class FakeOpener:
            def open(self, _req: Any, timeout: float = 5.0) -> FakeResp:
                return FakeResp()

        def fake_build_opener(*handlers: Any) -> FakeOpener:
            captured_handlers.extend(handlers)
            return FakeOpener()

        with (
            patch.dict(os.environ, {"HTTPS_PROXY": "http://127.0.0.1:1"}),
            patch.object(daemon.urllib.request, "build_opener", side_effect=fake_build_opener),
        ):
            self.assertEqual(daemon.fetch_wan_ip_from_url("https://ip.example/"), "93.184.216.42")
        self.assertTrue(any(isinstance(h, daemon.urllib.request.ProxyHandler) and h.proxies == {} for h in captured_handlers))

    def test_validate_home_relay_options_enforces_wan_and_caps(self) -> None:
        with self.assertRaisesRegex(ValueError, "WAN IPv4 hairpin"):
            daemon.validate_home_relay_options(
                max_concurrency=4,
                rate_limit_per_min=60,
                ipv6_prefix_len=64,
                has_wan_protection=False,
                allow_no_wan_protection=False,
            )
        with self.assertRaisesRegex(ValueError, "ipv6-prefix-len"):
            daemon.validate_home_relay_options(
                max_concurrency=4,
                rate_limit_per_min=60,
                ipv6_prefix_len=128,
                has_wan_protection=True,
                allow_no_wan_protection=False,
            )
        with self.assertRaisesRegex(ValueError, "rate-limit-per-min"):
            daemon.validate_home_relay_options(
                max_concurrency=4,
                rate_limit_per_min=0,
                ipv6_prefix_len=64,
                has_wan_protection=True,
                allow_no_wan_protection=False,
            )
        with self.assertRaisesRegex(ValueError, "max-concurrency"):
            daemon.validate_home_relay_options(
                max_concurrency=32,
                rate_limit_per_min=60,
                ipv6_prefix_len=64,
                has_wan_protection=True,
                allow_no_wan_protection=False,
            )

        stderr_buf = io.StringIO()
        with patch("sys.stderr", stderr_buf):
            daemon.validate_home_relay_options(
                max_concurrency=4,
                rate_limit_per_min=60,
                ipv6_prefix_len=64,
                has_wan_protection=False,
                allow_no_wan_protection=True,
            )
        self.assertIn("WARNING", stderr_buf.getvalue())
        self.assertIn("--allow-no-wan-protection", stderr_buf.getvalue())

    def test_require_auth_and_rate_limiter_on_daemon(self) -> None:
        with self.assertRaises(ValueError):
            daemon.create_daemon_server(host="127.0.0.1", port=0, secret=None, require_auth=True)

        with tempfile.TemporaryDirectory(prefix="hr-") as tmpdir:
            with self.assertRaises(ValueError):
                daemon.create_daemon_server(unix_socket=os.path.join(tmpdir, "d.sock"), secret=None, require_auth=True)

        secret = "home-relay-secret"
        now_ms = int(time.time() * 1000)
        mono = [0.0]
        server = daemon.create_daemon_server(
            host="127.0.0.1",
            port=0,
            secret=secret,
            require_auth=True,
            rate_limit_per_min=2,
            monotonic=lambda: mono[0],
            now_ms=lambda: now_ms,
            fetcher=lambda **kw: (
                {"status": 200, "final_url": kw["url"], "content_type": "text/html", "headers": {}, "body": "ok"},
                0,
            ),
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            def post_fetch(nonce: str, use_sig: bool = True) -> int:
                raw = json.dumps({"url": "https://example.com/"}).encode("utf-8")
                headers = {"Content-Type": "application/json"}
                if use_sig:
                    ts = str(now_ms)
                    headers["X-Summaly-Ts"] = ts
                    headers["X-Summaly-Nonce"] = nonce
                    headers["X-Summaly-Sig"] = daemon.compute_v2_signature(secret, "POST", "/fetch", ts, nonce, raw)
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request("POST", "/fetch", body=raw, headers=headers)
                    resp = conn.getresponse()
                    resp.read()
                    return resp.status
                finally:
                    conn.close()

            # 未認証は 403 になりレート枠を消費しない
            self.assertEqual(post_fetch("unauth", use_sig=False), 403)
            self.assertEqual(post_fetch("n1"), 200)
            self.assertEqual(post_fetch("n2"), 200)
            self.assertEqual(post_fetch("n3"), 429)

            mono[0] = 61.0
            self.assertEqual(post_fetch("n4"), 200)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()


class DecodeBodyTest(unittest.TestCase):
    """ヘッダーに charset がないとき、<meta> の charset で読む (Shift_JIS のページが U+FFFD だらけになっていた)。"""

    SJIS_HTML = (
        '<html><head><meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">'
        "<title>生ハムユッケ①</title></head></html>"
    ).encode("cp932")

    def test_meta_http_equiv_charset_used_when_header_has_none(self) -> None:
        body = fetch_mod._decode_body(self.SJIS_HTML, "text/html", "utf-8")
        self.assertIn("生ハムユッケ①", body)
        self.assertNotIn("\ufffd", body)

    def test_meta_charset_attribute_and_extended_scan(self) -> None:
        html = ("<!-- " + "x" * 5000 + ' --><meta charset="euc-jp"><title>日本語</title>').encode("euc-jp")
        self.assertIn("日本語", fetch_mod._decode_body(html, "", "utf-8"))

    def test_ignores_charset_attribute_of_non_meta_tags(self) -> None:
        html = (
            '<script src="a.js" charset="UTF-8"></script>'
            '<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS"><title>アサヒ</title>'
        ).encode("cp932")
        body = fetch_mod._decode_body(html, "text/html", "utf-8")
        self.assertIn("アサヒ", body)
        self.assertNotIn("\ufffd", body)

    def test_header_charset_wins_over_meta(self) -> None:
        html = '<meta charset="Shift_JIS"><title>日本語</title>'.encode("utf-8")
        self.assertIn("日本語", fetch_mod._decode_body(html, "text/html; charset=utf-8", "utf-8"))

    def test_header_shift_jis_uses_cp932(self) -> None:
        self.assertIn("①", fetch_mod._decode_body("①髙".encode("cp932"), "text/html; charset=Shift_JIS", None))

    def test_unknown_or_utf16_meta_falls_back_to_utf8(self) -> None:
        for meta in ("x-unknown", "utf-16"):
            html = f'<meta charset="{meta}"><title>日本語</title>'.encode("utf-8")
            self.assertIn("日本語", fetch_mod._decode_body(html, "text/html", "utf-8"))

    def test_no_charset_anywhere_keeps_utf8(self) -> None:
        self.assertEqual(fetch_mod._decode_body("日本語".encode("utf-8"), "text/html", "utf-8"), "日本語")
