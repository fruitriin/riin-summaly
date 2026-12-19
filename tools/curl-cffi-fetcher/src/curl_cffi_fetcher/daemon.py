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
import ipaddress
import json
import math
import os
import re
import select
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
DEFAULT_MAX_CONNECTIONS_MULTIPLIER = 4
DEFAULT_REQUEST_QUEUE_SIZE = 64
DEFAULT_REQUEST_TIMEOUT_SEC = 10.0
MAX_REQUEST_BODY_BYTES = 64 * 1024
MAX_TIMEOUT_SEC = 120.0
# 同時実行数 16 でのメモリ膨張を抑えるため 10 MiB を上限とする
MAX_RESPONSE_BYTES_CAP = 10 * 1024 * 1024
AUTH_WINDOW_MS = 5 * 60 * 1000
MAX_NONCE_CACHE_SIZE = 100_000
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_UMASK_LOCK = threading.Lock()


def is_loopback_host(host: str) -> bool:
    """TCP バインド先が loopback（localhost / 127.0.0.0/8 / ::1）かを判定する。"""
    h = host.strip().lower()
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _is_client_disconnected(conn: socket.socket) -> bool:
    """ソケットを非ブロッキングで覗き見て、クライアント側が切断済みかを判定する。"""
    try:
        readable, _, _ = select.select([conn], [], [], 0)
        if not readable:
            return False
        chunk = conn.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
        return chunk == b""
    except BlockingIOError:
        return False
    except OSError:
        return True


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
        if not _HEX64_RE.fullmatch(sig):
            return False, "invalid signature"
        if not hmac.compare_digest(expected.encode("ascii"), sig.encode("ascii")):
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
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT_SEC,
) -> type[http.server.BaseHTTPRequestHandler]:
    class DaemonRequestHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = request_timeout

        def address_string(self) -> str:
            if isinstance(self.client_address, tuple) and len(self.client_address) >= 1:
                return str(self.client_address[0])
            return "unix"

        def log_message(self, _format: str, *_args: Any) -> None:
            # URL を含むアクセスログはプライバシー保護のため出力しない
            return

        def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
            encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status_code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(encoded)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(encoded)
            except (BrokenPipeError, ConnectionResetError, TimeoutError, OSError):
                self.close_connection = True
                return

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

            # ブラウザからの simple POST による CSRF 的リクエストを拒否する
            media_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if media_type != "application/json":
                self._send_json(415, {"error": "Content-Type must be application/json", "category": "invalid_url"})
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

            try:
                raw_body = self.rfile.read(content_length)
            except (TimeoutError, OSError):
                self.close_connection = True
                return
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

            # libcurl 取得自体は完了/timeout まで走るため、クライアント切断済みなら応答を書き込まず破棄する
            if _is_client_disconnected(self.connection):
                self.close_connection = True
                return

            self._send_json(200, payload)

    return DaemonRequestHandler


_OVERLOADED_CONN_RESPONSE = (
    b"HTTP/1.1 503 Service Unavailable\r\n"
    b"Content-Type: application/json; charset=utf-8\r\n"
    b"Connection: close\r\n"
    b'Content-Length: 55\r\n\r\n{"error":"too many connections","category":"overloaded"}'
)


class _BoundedConnectionMixin:
    """スレッド数とファイルディスクリプタ枯渇を防ぐ同時接続数制限 mixin。"""

    request_queue_size = DEFAULT_REQUEST_QUEUE_SIZE
    _conn_semaphore: threading.BoundedSemaphore

    def process_request(self, request: Any, client_address: Any) -> None:
        if not self._conn_semaphore.acquire(blocking=False):
            try:
                request.settimeout(0.5)
                request.sendall(_OVERLOADED_CONN_RESPONSE)
            except OSError:
                pass
            self.shutdown_request(request)  # type: ignore[attr-defined]
            return
        try:
            super().process_request(request, client_address)  # type: ignore[misc]
        except Exception:
            self._conn_semaphore.release()
            self.shutdown_request(request)  # type: ignore[attr-defined]
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)  # type: ignore[misc]
        finally:
            self._conn_semaphore.release()


def _verify_unix_socket_parent(parent: str) -> None:
    if not os.path.exists(parent):
        os.makedirs(parent, mode=0o700, exist_ok=True)
    st_dir = os.stat(parent)
    if not stat.S_ISDIR(st_dir.st_mode):
        raise PermissionError(f"unix socket parent is not a directory: {parent}")
    if st_dir.st_uid != os.geteuid():
        raise PermissionError(f"unix socket parent directory must be owned by current user: {parent}")
    if (st_dir.st_mode & (stat.S_IWGRP | stat.S_IWOTH)) != 0:
        raise PermissionError(
            f"unix socket parent directory must not be group/world-writable: {parent} "
            f"(mode={oct(stat.S_IMODE(st_dir.st_mode))})"
        )


def _prepare_unix_socket_path(socket_path: str) -> None:
    parent = os.path.dirname(os.path.abspath(socket_path))
    _verify_unix_socket_parent(parent)
    try:
        st = os.lstat(socket_path)
    except FileNotFoundError:
        return
    if not stat.S_ISSOCK(st.st_mode):
        raise RuntimeError(f"path exists and is not a socket: {socket_path}")
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    probe.settimeout(1.0)
    try:
        probe.connect(socket_path)
    except (ConnectionRefusedError, FileNotFoundError):
        os.unlink(socket_path)
    except OSError as e:
        raise RuntimeError(f"cannot probe existing unix socket {socket_path}: {e}") from e
    else:
        raise RuntimeError(f"unix socket already in use: {socket_path}")
    finally:
        probe.close()


class ThreadingUnixHTTPServer(_BoundedConnectionMixin, socketserver.ThreadingMixIn, http.server.HTTPServer):
    """Unix ドメインソケット対応のスレッド並列 HTTP サーバ。"""

    address_family = socket.AF_UNIX
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        socket_path: str,
        handler_cls: type[http.server.BaseHTTPRequestHandler],
        max_connections: int,
    ) -> None:
        self.socket_path = socket_path
        self._conn_semaphore = threading.BoundedSemaphore(max_connections)
        _prepare_unix_socket_path(socket_path)
        # bind から chmod までの間に他ユーザーへ開かないよう umask を一時的に 0o177 へ制限する
        with _UMASK_LOCK:
            old_umask = os.umask(0o177)
            try:
                super().__init__(socket_path, handler_cls)
            finally:
                os.umask(old_umask)
        os.chmod(socket_path, 0o600)

    def server_close(self) -> None:
        super().server_close()
        try:
            st = os.lstat(self.socket_path)
            if stat.S_ISSOCK(st.st_mode):
                os.unlink(self.socket_path)
        except OSError:
            pass


class _DaemonTCPServer(_BoundedConnectionMixin, http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[http.server.BaseHTTPRequestHandler],
        max_connections: int,
    ) -> None:
        self._conn_semaphore = threading.BoundedSemaphore(max_connections)
        super().__init__(server_address, handler_cls)


def create_daemon_server(
    *,
    unix_socket: str | None = None,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY,
    max_connections: int | None = None,
    request_timeout: float = DEFAULT_REQUEST_TIMEOUT_SEC,
    default_impersonate: str = DEFAULT_IMPERSONATE,
    secret: str | None = None,
    fetcher: Callable[..., tuple[dict[str, Any], int]] = execute_fetch,
    now_ms: Callable[[], int] | None = None,
) -> http.server.HTTPServer:
    """テストと CLI から共通利用するデーモン HTTP サーバを生成する。"""
    if max_concurrency < 1:
        raise ValueError("max_concurrency must be >= 1")
    effective_max_connections = (
        max_connections if max_connections is not None else max_concurrency * DEFAULT_MAX_CONNECTIONS_MULTIPLIER
    )
    if effective_max_connections < 1:
        raise ValueError("max_connections must be >= 1")
    if request_timeout <= 0 or not math.isfinite(request_timeout):
        raise ValueError("request_timeout must be a positive finite number")

    if not unix_socket:
        if not is_loopback_host(host):
            if not secret:
                raise ValueError(
                    f"SUMMALY_DAEMON_SECRET is required when binding to non-loopback host: {host!r}"
                )
        elif not secret:
            sys.stderr.write(
                f"[curl-cffi-daemon] WARNING: listening on loopback TCP ({host}) without SUMMALY_DAEMON_SECRET\n"
            )
            sys.stderr.flush()

    authenticator = DaemonAuthenticator(secret=secret, now_ms=now_ms)
    semaphore = threading.BoundedSemaphore(max_concurrency)
    handler_cls = _make_handler(
        authenticator=authenticator,
        semaphore=semaphore,
        default_impersonate=default_impersonate,
        max_concurrency=max_concurrency,
        fetcher=fetcher,
        request_timeout=request_timeout,
    )
    if unix_socket:
        return ThreadingUnixHTTPServer(unix_socket, handler_cls, max_connections=effective_max_connections)
    return _DaemonTCPServer((host, port), handler_cls, max_connections=effective_max_connections)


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
