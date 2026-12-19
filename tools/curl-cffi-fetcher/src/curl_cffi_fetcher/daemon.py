"""
curl_cffi 常駐デーモン (`uv run fetch-daemon`)。

Unix ドメインソケット (`--unix-socket`, chmod 600) または loopback TCP (`--host 127.0.0.1 --port 8788`)
で `GET /health` と `POST /fetch` を提供し、プロセス起動コストを抑える。
`SUMMALY_DAEMON_SECRET` が設定されている場合は v2 HMAC-SHA256 + 5 分窓 nonce リプレイ防止を強制する。
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import http.server
import json
import math
import os
import signal
import socket
import socketserver
import stat
import sys
import threading
import time
from typing import Any, Callable
from urllib.parse import urlparse

from curl_cffi_fetcher.fetch import (
    DEFAULT_IMPERSONATE,
    DEFAULT_MAX_BYTES,
    DEFAULT_TIMEOUT_SEC,
    execute_fetch,
)

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8788
DEFAULT_MAX_CONCURRENCY = 16
MAX_REQUEST_BODY_BYTES = 64 * 1024
MAX_TIMEOUT_SEC = 120.0
MAX_RESPONSE_BYTES_CAP = 50 * 1024 * 1024
AUTH_WINDOW_MS = 5 * 60 * 1000
MAX_NONCE_CACHE_SIZE = 100_000


def compute_v2_signature(secret: str, method: str, path: str, ts_str: str, nonce: str, raw_body: bytes) -> str:
    """デーモン専用 v2 HMAC-SHA256 署名を計算する。"""
    body_hash = hashlib.sha256(raw_body).hexdigest()
    canonical = f"{method.upper()}\n{path}\n{ts_str}\n{nonce}\n{body_hash}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), canonical, hashlib.sha256).hexdigest()


class DaemonAuthenticator:
    """v2 HMAC-SHA256 署名と 5 分 TTL の nonce キャッシュでリクエストを検証する。"""

    def __init__(
        self,
        secret: str | None,
        window_ms: int = AUTH_WINDOW_MS,
        max_nonces: int = MAX_NONCE_CACHE_SIZE,
        now_ms: Callable[[], int] | None = None,
    ) -> None:
        self._secret = secret if secret else None
        self._window_ms = window_ms
        self._max_nonces = max_nonces
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._lock = threading.Lock()
        self._nonces: dict[str, int] = {}

    @property
    def enabled(self) -> bool:
        return self._secret is not None

    def verify(
        self,
        method: str,
        path: str,
        headers: Any,
        raw_body: bytes,
    ) -> tuple[bool, str]:
        if self._secret is None:
            return True, ""

        ts_str = (headers.get("X-Summaly-Ts") or "").strip()
        nonce = (headers.get("X-Summaly-Nonce") or "").strip()
        sig = (headers.get("X-Summaly-Sig") or "").strip().lower()
        if not ts_str or not nonce or not sig:
            return False, "missing auth headers"
        if len(nonce) > 128:
            return False, "invalid nonce length"

        try:
            ts_ms = int(ts_str)
        except ValueError:
            return False, "invalid timestamp"

        now = self._now_ms()
        if abs(now - ts_ms) > self._window_ms:
            return False, "timestamp outside allowed window"

        expected = compute_v2_signature(self._secret, method, path, ts_str, nonce, raw_body)
        if not hmac.compare_digest(expected, sig):
            return False, "invalid signature"

        # HMAC 検証を通過した nonce のみ記録し、未認証リクエストによるキャッシュ膨張を防ぐ
        with self._lock:
            self._prune_expired(now)
            if nonce in self._nonces:
                return False, "replayed nonce"
            if len(self._nonces) >= self._max_nonces:
                oldest_key = next(iter(self._nonces))
                del self._nonces[oldest_key]
            self._nonces[nonce] = now + self._window_ms

        return True, ""

    def _prune_expired(self, now: int) -> None:
        expired = [k for k, exp in self._nonces.items() if exp <= now]
        for k in expired:
            del self._nonces[k]


def _parse_fetch_payload(raw_body: bytes, default_impersonate: str) -> dict[str, Any]:
    data = json.loads(raw_body.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("request body must be a JSON object")

    url = data.get("url")
    if not isinstance(url, str) or url == "":
        raise ValueError("url must be a non-empty string")

    impersonate = data.get("impersonate", default_impersonate)
    if not isinstance(impersonate, str) or impersonate.strip() == "":
        raise ValueError("impersonate must be a non-empty string")

    timeout = data.get("timeout", DEFAULT_TIMEOUT_SEC)
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("timeout must be a positive finite number")
    timeout = min(float(timeout), MAX_TIMEOUT_SEC)

    max_bytes = data.get("max_bytes", DEFAULT_MAX_BYTES)
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 1:
        raise ValueError("max_bytes must be a positive integer")
    max_bytes = min(max_bytes, MAX_RESPONSE_BYTES_CAP)

    raw_headers = data.get("headers")
    headers: dict[str, str] = {}
    if raw_headers is not None:
        if not isinstance(raw_headers, dict):
            raise ValueError("headers must be an object")
        for k, v in raw_headers.items():
            if not isinstance(k, str) or not isinstance(v, str) or k.strip() == "":
                raise ValueError("headers must map non-empty strings to strings")
            headers[k.strip()] = v

    http1_fallback = data.get("http1_fallback", True)
    if not isinstance(http1_fallback, bool):
        raise ValueError("http1_fallback must be a boolean")

    return {
        "url": url,
        "impersonate": impersonate.strip(),
        "timeout": timeout,
        "max_bytes": max_bytes,
        "extra_headers": headers,
        "http1_fallback": http1_fallback,
    }


def _make_handler(
    authenticator: DaemonAuthenticator,
    semaphore: threading.BoundedSemaphore,
    default_impersonate: str,
    max_concurrency: int,
    fetcher: Callable[..., tuple[dict[str, Any], int]],
) -> type[http.server.BaseHTTPRequestHandler]:
    class DaemonRequestHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def address_string(self) -> str:
            if isinstance(self.client_address, tuple) and len(self.client_address) >= 1:
                return str(self.client_address[0])
            return "unix"

        def log_message(self, _format: str, *_args: Any) -> None:
            # URL を含むアクセスログはプライバシー保護のため出力しない
            return

        def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
            encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(encoded)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(encoded)

        def do_GET(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "default_impersonate": default_impersonate,
                        "max_concurrency": max_concurrency,
                    },
                )
                return
            self._send_json(404, {"error": "not found", "category": "other"})

        def do_POST(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path != "/fetch":
                self._send_json(404, {"error": "not found", "category": "other"})
                return

            content_length_raw = self.headers.get("Content-Length")
            if content_length_raw is None:
                self._send_json(400, {"error": "Content-Length required", "category": "invalid_url"})
                return
            try:
                content_length = int(content_length_raw)
            except ValueError:
                self._send_json(400, {"error": "invalid Content-Length", "category": "invalid_url"})
                return
            if content_length < 0 or content_length > MAX_REQUEST_BODY_BYTES:
                self._send_json(413, {"error": "request body too large", "category": "content_too_large"})
                return

            raw_body = self.rfile.read(content_length)
            if len(raw_body) != content_length:
                self._send_json(400, {"error": "incomplete request body", "category": "invalid_url"})
                return

            ok, reason = authenticator.verify("POST", path, self.headers, raw_body)
            if not ok:
                self._send_json(403, {"error": f"unauthorized: {reason}", "category": "other"})
                return

            try:
                params = _parse_fetch_payload(raw_body, default_impersonate)
            except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as e:
                self._send_json(400, {"error": str(e), "category": "invalid_url"})
                return

            if not semaphore.acquire(blocking=False):
                self._send_json(503, {"error": "too many concurrent requests", "category": "overloaded"})
                return
            try:
                payload, _exit_code = fetcher(**params)
            finally:
                semaphore.release()

            self._send_json(200, payload)

    return DaemonRequestHandler


class ThreadingUnixHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    """Unix ドメインソケット対応のスレッド並列 HTTP サーバ。"""

    address_family = socket.AF_UNIX
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, socket_path: str, handler_cls: type[http.server.BaseHTTPRequestHandler]) -> None:
        self.socket_path = socket_path
        parent = os.path.dirname(socket_path)
        if parent:
            os.makedirs(parent, mode=0o700, exist_ok=True)
        try:
            st = os.lstat(socket_path)
            if stat.S_ISSOCK(st.st_mode):
                os.unlink(socket_path)
            else:
                raise RuntimeError(f"path exists and is not a socket: {socket_path}")
        except FileNotFoundError:
            pass
        super().__init__(socket_path, handler_cls)
        os.chmod(socket_path, 0o600)

    def server_close(self) -> None:
        super().server_close()
        try:
            st = os.lstat(self.socket_path)
            if stat.S_ISSOCK(st.st_mode):
                os.unlink(self.socket_path)
        except OSError:
            pass


class _DaemonTCPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def create_daemon_server(
    *,
    unix_socket: str | None = None,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
    default_impersonate: str = DEFAULT_IMPERSONATE,
    secret: str | None = None,
    fetcher: Callable[..., tuple[dict[str, Any], int]] = execute_fetch,
    now_ms: Callable[[], int] | None = None,
) -> http.server.HTTPServer:
    """テストと CLI から共通利用するデーモン HTTP サーバを生成する。"""
    if max_concurrency < 1:
        raise ValueError("max_concurrency must be >= 1")
    authenticator = DaemonAuthenticator(secret=secret, now_ms=now_ms)
    semaphore = threading.BoundedSemaphore(max_concurrency)
    handler_cls = _make_handler(
        authenticator=authenticator,
        semaphore=semaphore,
        default_impersonate=default_impersonate,
        max_concurrency=max_concurrency,
        fetcher=fetcher,
    )
    if unix_socket:
        return ThreadingUnixHTTPServer(unix_socket, handler_cls)
    return _DaemonTCPServer((host, port), handler_cls)


def main() -> None:
    parser = argparse.ArgumentParser(description="curl_cffi 常駐デーモン (GET /health, POST /fetch)")
    parser.add_argument("--unix-socket", default=None, help="Unix ドメインソケットパス (chmod 600)")
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"TCP bind host (default: {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"TCP bind port (default: {DEFAULT_PORT})")
    parser.add_argument(
        "--max-concurrency",
        type=int,
        default=DEFAULT_MAX_CONCURRENCY,
        help=f"同時実行数上限 (default: {DEFAULT_MAX_CONCURRENCY}、超過時は 503)",
    )
    parser.add_argument(
        "--impersonate",
        default=DEFAULT_IMPERSONATE,
        help=f"デフォルト impersonate target (default: {DEFAULT_IMPERSONATE})",
    )
    args = parser.parse_args()

    secret = os.environ.get("SUMMALY_DAEMON_SECRET") or None
    server = create_daemon_server(
        unix_socket=args.unix_socket,
        host=args.host,
        port=args.port,
        max_concurrency=args.max_concurrency,
        default_impersonate=args.impersonate,
        secret=secret,
    )

    def _handle_signal(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    bind_desc = args.unix_socket if args.unix_socket else f"http://{args.host}:{args.port}"
    auth_desc = "enabled" if secret else "disabled"
    sys.stderr.write(f"[curl-cffi-daemon] listening on {bind_desc} (hmac={auth_desc}, max={args.max_concurrency})\n")
    sys.stderr.flush()
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
