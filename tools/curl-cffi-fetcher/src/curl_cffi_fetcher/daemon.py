"""
curl_cffi 常駐デーモン (`uv run fetch-daemon`)。

Unix ドメインソケット (`--unix-socket`, chmod 600) または loopback TCP (`--host 127.0.0.1 --port 8788`)
で `GET /health` と `POST /fetch` を提供し、プロセス起動コストを抑える。
`SUMMALY_DAEMON_SECRET` が設定されている場合は v2 HMAC-SHA256 + 5 分窓 nonce リプレイ防止を強制する。
"""

from __future__ import annotations

import argparse
from collections import deque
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
import subprocess
import sys
import threading
import time
from typing import Any, Callable, Sequence
from urllib.parse import urlparse
import urllib.request

from curl_cffi_fetcher.fetch import (
    DEFAULT_IMPERSONATE,
    DEFAULT_MAX_BYTES,
    DEFAULT_TIMEOUT_SEC,
    IPNetwork,
    _is_public_ip,
    execute_fetch,
)

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8788
DEFAULT_MAX_CONCURRENCY = 16
HOME_RELAY_DEFAULT_MAX_CONCURRENCY = 4
HOME_RELAY_MAX_CONCURRENCY_CAP = 16
HOME_RELAY_DEFAULT_RATE_LIMIT_PER_MIN = 60
HOME_RELAY_MAX_IPV6_PREFIX_LEN = 64
DEFAULT_DENY_REFRESH_INTERVAL_SEC = 300.0
DEFAULT_LOCAL_NIC_REFRESH_INTERVAL_SEC = 15.0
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
_IFCONFIG_INET_RE = re.compile(r"\binet6?\s+([0-9a-fA-F:.]+)(?:%[A-Za-z0-9_.-]+)?(?:/\d+)?")


def parse_deny_cidrs(raw: str | Sequence[str] | None) -> tuple[IPNetwork, ...]:
    """カンマ区切り文字列または文字列配列から拒否 CIDR リストを解析する。"""
    if raw is None:
        return ()
    tokens: list[str] = []
    if isinstance(raw, str):
        tokens.extend(raw.split(","))
    else:
        for item in raw:
            tokens.extend(item.split(","))
    networks: list[IPNetwork] = []
    seen: set[IPNetwork] = set()
    for tok in tokens:
        cleaned = tok.strip()
        if not cleaned:
            continue
        net = ipaddress.ip_network(cleaned, strict=False)
        if net not in seen:
            seen.add(net)
            networks.append(net)
    return tuple(networks)


def _extract_addresses_from_text(text: str) -> list[str]:
    found: list[str] = []
    for match in _IFCONFIG_INET_RE.finditer(text):
        found.append(match.group(1))
    return found


def detect_local_global_ips() -> list[str] | None:
    """外部サービスへ問い合わせず、OS 情報から自ホストのグローバル IP 一覧を検出する。

    全取得手段に失敗した場合は空リストではなく `None` を返し、呼び出し側で前回値を保持できるようにする。
    """
    candidates: list[str] = []
    succeeded = False
    try:
        with open("/proc/net/if_inet6", "r", encoding="utf-8") as fp:
            succeeded = True
            for line in fp:
                parts = line.split()
                if parts and len(parts[0]) == 32:
                    try:
                        candidates.append(str(ipaddress.IPv6Address(int(parts[0], 16))))
                    except ValueError:
                        pass
    except OSError:
        pass

    for cmd in (["ip", "-o", "addr", "show"], ["ifconfig"]):
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=2.0, check=False)
            if proc.returncode == 0:
                succeeded = True
                if proc.stdout:
                    candidates.extend(_extract_addresses_from_text(proc.stdout))
                break
        except (OSError, subprocess.SubprocessError):
            continue

    if not succeeded:
        try:
            for _af, _socktype, _proto, _canon, sockaddr in socket.getaddrinfo(socket.gethostname(), None):
                candidates.append(str(sockaddr[0]).split("%", 1)[0])
            succeeded = True
        except OSError:
            pass

    if not succeeded:
        return None

    result: list[str] = []
    seen: set[str] = set()
    for addr in candidates:
        if addr in seen or not _is_public_ip(addr):
            continue
        seen.add(addr)
        result.append(addr)
    return result


def fetch_wan_ip_from_url(url: str, timeout: float = 5.0) -> str | None:
    """オプトイン指定された HTTPS エンドポイントから WAN IP を取得する（環境変数プロキシは無視）。"""
    parsed = urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError(f"wan-ip-url must use https: scheme: {url!r}")
    req = urllib.request.Request(url, method="GET")
    # HTTP_PROXY / HTTPS_PROXY 経由だとプロキシ側の IP を誤検出するため無効化する
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:  # noqa: S310 — https 限定検証済み
            text = resp.read(256).decode("ascii", errors="ignore").strip()
    except OSError as e:
        sys.stderr.write(f"[curl-cffi-daemon] WARNING: failed to detect WAN IP from {url}: {e}\n")
        sys.stderr.flush()
        return None
    if not _is_public_ip(text):
        sys.stderr.write(f"[curl-cffi-daemon] WARNING: ignored non-public WAN IP value from {url}: {text!r}\n")
        sys.stderr.flush()
        return None
    return text


def validate_home_relay_options(
    *,
    max_concurrency: int,
    rate_limit_per_min: int,
    ipv6_prefix_len: int,
    has_wan_protection: bool,
    allow_no_wan_protection: bool,
) -> None:
    """--home-relay 起動時に安全設定を弱めるフラグ指定や WAN ヘアピン保護欠落を拒否する。"""
    if ipv6_prefix_len > HOME_RELAY_MAX_IPV6_PREFIX_LEN:
        raise ValueError(
            f"--ipv6-prefix-len must be <= {HOME_RELAY_MAX_IPV6_PREFIX_LEN} in --home-relay mode, got {ipv6_prefix_len}"
        )
    if rate_limit_per_min < 1:
        raise ValueError(f"--rate-limit-per-min must be >= 1 in --home-relay mode, got {rate_limit_per_min}")
    if max_concurrency > HOME_RELAY_MAX_CONCURRENCY_CAP:
        raise ValueError(
            f"--max-concurrency must be <= {HOME_RELAY_MAX_CONCURRENCY_CAP} in --home-relay mode, got {max_concurrency}"
        )
    if not has_wan_protection:
        if not allow_no_wan_protection:
            raise ValueError(
                "--home-relay requires --deny-cidrs or --wan-ip-url for WAN IPv4 hairpin protection "
                "(or pass --allow-no-wan-protection explicitly)"
            )
        sys.stderr.write(
            "[curl-cffi-daemon] WARNING: --allow-no-wan-protection is set; "
            "WAN IPv4 hairpin protection is disabled\n"
        )
        sys.stderr.flush()


class HomeNetworkDenyList:
    """静的 CIDR + ローカル NIC プレフィックス + 任意 WAN IP を非ブロッキングで更新する拒否リスト。"""

    def __init__(
        self,
        *,
        static_networks: Sequence[IPNetwork] = (),
        detect_local_nic: bool = False,
        ipv6_prefix_len: int = 64,
        wan_ip_url: str | None = None,
        refresh_interval_sec: float = DEFAULT_DENY_REFRESH_INTERVAL_SEC,
        local_nic_refresh_sec: float = DEFAULT_LOCAL_NIC_REFRESH_INTERVAL_SEC,
        local_ip_provider: Callable[[], Sequence[str] | None] | None = None,
        wan_ip_provider: Callable[[], str | None] | None = None,
        monotonic: Callable[[], float] = time.monotonic,
        async_refresh: bool = True,
    ) -> None:
        if ipv6_prefix_len < 32 or ipv6_prefix_len > 128:
            raise ValueError(f"ipv6_prefix_len must be between 32 and 128, got {ipv6_prefix_len}")
        if wan_ip_url is not None and wan_ip_url != "":
            parsed = urlparse(wan_ip_url)
            if parsed.scheme != "https" or not parsed.hostname:
                raise ValueError(f"wan-ip-url must use https: scheme: {wan_ip_url!r}")
        if refresh_interval_sec < 0 or not math.isfinite(refresh_interval_sec):
            raise ValueError("refresh_interval_sec must be a non-negative finite number")

        self._static: tuple[IPNetwork, ...] = tuple(static_networks)
        self._detect_local_nic = detect_local_nic
        self._ipv6_prefix_len = ipv6_prefix_len
        self._wan_ip_url = wan_ip_url or None
        self._refresh_interval_sec = refresh_interval_sec
        self._local_nic_refresh_sec = local_nic_refresh_sec
        self._local_ip_provider = local_ip_provider or detect_local_global_ips
        self._wan_ip_provider = wan_ip_provider
        self._monotonic = monotonic
        self._async_refresh = async_refresh

        self._lock = threading.Lock()
        self._local_networks: tuple[IPNetwork, ...] = ()
        self._wan_networks: tuple[IPNetwork, ...] = ()
        self._last_local_refresh: float | None = None
        self._last_wan_refresh: float | None = None
        self._local_refreshing = False
        self._wan_refreshing = False
        self._local_warned = False

        self.refresh_local_nic(force=True)
        self.refresh_wan_ip(force=True)

    @property
    def local_networks(self) -> tuple[IPNetwork, ...]:
        with self._lock:
            return self._local_networks

    def _to_networks(self, ips: Sequence[str]) -> tuple[IPNetwork, ...]:
        nets: list[IPNetwork] = []
        seen: set[IPNetwork] = set()
        for raw_ip in ips:
            try:
                ip = ipaddress.ip_address(raw_ip.strip())
            except ValueError:
                continue
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
                ip = ip.ipv4_mapped
            if not _is_public_ip(str(ip)):
                continue
            if isinstance(ip, ipaddress.IPv6Address):
                net: IPNetwork = ipaddress.IPv6Network(f"{ip}/{self._ipv6_prefix_len}", strict=False)
            else:
                net = ipaddress.IPv4Network(f"{ip}/32", strict=False)
            if net not in seen:
                seen.add(net)
                nets.append(net)
        return tuple(nets)

    def _run_local_refresh(self) -> None:
        warn_msg: str | None = None
        try:
            ips = self._local_ip_provider()
        except Exception as e:  # noqa: BLE001 — 検出失敗で保護を落とさず前回値を保持する
            ips = None
            warn_msg = f"[curl-cffi-daemon] WARNING: local NIC refresh failed ({e}); keeping previous deny list\n"
        with self._lock:
            try:
                if ips is None:
                    if not self._local_warned:
                        self._local_warned = True
                        if warn_msg is None:
                            warn_msg = "[curl-cffi-daemon] WARNING: local NIC detection failed; keeping previous deny list\n"
                    else:
                        warn_msg = None
                else:
                    new_nets = self._to_networks(ips)
                    # 前回 1 件以上あったのに 0 件へ落ちた場合は一時異常とみなし前回値を保持する
                    if not new_nets and self._local_networks:
                        if not self._local_warned:
                            self._local_warned = True
                            warn_msg = "[curl-cffi-daemon] WARNING: local NIC detection returned 0 global IPs; keeping previous deny list\n"
                    else:
                        self._local_networks = new_nets
                        if new_nets:
                            self._local_warned = False
            finally:
                self._last_local_refresh = self._monotonic()
                self._local_refreshing = False
        if warn_msg is not None:
            sys.stderr.write(warn_msg)
            sys.stderr.flush()

    def _run_wan_refresh(self) -> None:
        try:
            detected = (
                self._wan_ip_provider()
                if self._wan_ip_provider is not None
                else fetch_wan_ip_from_url(self._wan_ip_url or "")
            )
        except Exception:  # noqa: BLE001 — 検出失敗で既存 WAN 保護を落とさない
            detected = None
        with self._lock:
            try:
                if detected is not None:
                    new_nets = self._to_networks([detected])
                    # 一時失敗や不正値で既存の WAN 保護を落とさない
                    if new_nets:
                        self._wan_networks = new_nets
            finally:
                self._last_wan_refresh = self._monotonic()
                self._wan_refreshing = False

    def refresh_local_nic(self, force: bool = False) -> None:
        if not self._detect_local_nic:
            return
        with self._lock:
            if self._local_refreshing:
                return
            now = self._monotonic()
            if (
                not force
                and self._last_local_refresh is not None
                and (now - self._last_local_refresh) < self._local_nic_refresh_sec
            ):
                return
            self._local_refreshing = True
        self._run_local_refresh()

    def refresh_wan_ip(self, force: bool = False) -> None:
        if self._wan_ip_url is None and self._wan_ip_provider is None:
            return
        with self._lock:
            if self._wan_refreshing:
                return
            now = self._monotonic()
            if (
                not force
                and self._last_wan_refresh is not None
                and (now - self._last_wan_refresh) < self._refresh_interval_sec
            ):
                return
            self._wan_refreshing = True
        self._run_wan_refresh()

    def _build_snapshot_locked(self) -> tuple[IPNetwork, ...]:
        merged: list[IPNetwork] = []
        seen: set[IPNetwork] = set()
        for net in (*self._static, *self._local_networks, *self._wan_networks):
            if net not in seen:
                seen.add(net)
                merged.append(net)
        return tuple(merged)

    def get_networks(self) -> tuple[IPNetwork, ...]:
        start_local = False
        start_wan = False
        with self._lock:
            now = self._monotonic()
            if (
                self._detect_local_nic
                and not self._local_refreshing
                and (self._last_local_refresh is None or (now - self._last_local_refresh) >= self._local_nic_refresh_sec)
            ):
                self._local_refreshing = True
                start_local = True
            if (
                (self._wan_ip_url is not None or self._wan_ip_provider is not None)
                and not self._wan_refreshing
                and (self._last_wan_refresh is None or (now - self._last_wan_refresh) >= self._refresh_interval_sec)
            ):
                self._wan_refreshing = True
                start_wan = True
            snapshot = self._build_snapshot_locked()

        if start_local or start_wan:
            if self._async_refresh:
                if start_local:
                    threading.Thread(target=self._run_local_refresh, daemon=True).start()
                if start_wan:
                    threading.Thread(target=self._run_wan_refresh, daemon=True).start()
                return snapshot
            if start_local:
                self._run_local_refresh()
            if start_wan:
                self._run_wan_refresh()
            with self._lock:
                return self._build_snapshot_locked()
        return snapshot


class SlidingWindowRateLimiter:
    """単一プロセスのスライディングウィンドウ型レートリミッタ（自宅回線保護用）。"""

    def __init__(
        self,
        max_requests: int,
        window_sec: float = 60.0,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_requests < 1:
            raise ValueError("max_requests must be >= 1")
        if window_sec <= 0 or not math.isfinite(window_sec):
            raise ValueError("window_sec must be a positive finite number")
        self._max_requests = max_requests
        self._window_sec = window_sec
        self._monotonic = monotonic
        self._lock = threading.Lock()
        self._timestamps: deque[float] = deque()

    def allow(self) -> bool:
        with self._lock:
            now = self._monotonic()
            cutoff = now - self._window_sec
            while self._timestamps and self._timestamps[0] <= cutoff:
                self._timestamps.popleft()
            if len(self._timestamps) >= self._max_requests:
                return False
            self._timestamps.append(now)
            return True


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
    rate_limiter: SlidingWindowRateLimiter | None = None,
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

            # 認証通過後にレート制限を判定し、未認証リクエストによる枠消費を防ぐ
            if rate_limiter is not None and not rate_limiter.allow():
                self._send_json(429, {"error": "rate limit exceeded", "category": "overloaded"})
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
    require_auth: bool = False,
    strict_public_ip: bool = False,
    deny_list: HomeNetworkDenyList | None = None,
    rate_limit_per_min: int = 0,
    monotonic: Callable[[], float] = time.monotonic,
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
    if rate_limit_per_min < 0:
        raise ValueError("rate_limit_per_min must be >= 0")

    if require_auth and not secret:
        raise ValueError("SUMMALY_HOME_RELAY_SECRET or SUMMALY_DAEMON_SECRET is required")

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

    effective_fetcher = fetcher
    if fetcher is execute_fetch and (strict_public_ip or deny_list is not None):
        deny_provider = deny_list.get_networks if deny_list is not None else None

        def _guarded_fetch(**kwargs: Any) -> tuple[dict[str, Any], int]:
            return execute_fetch(
                **kwargs,
                strict_public_ip=strict_public_ip,
                deny_networks_provider=deny_provider,
            )

        effective_fetcher = _guarded_fetch

    rate_limiter = (
        SlidingWindowRateLimiter(rate_limit_per_min, window_sec=60.0, monotonic=monotonic)
        if rate_limit_per_min > 0
        else None
    )

    authenticator = DaemonAuthenticator(secret=secret, now_ms=now_ms)
    semaphore = threading.BoundedSemaphore(max_concurrency)
    handler_cls = _make_handler(
        authenticator=authenticator,
        semaphore=semaphore,
        default_impersonate=default_impersonate,
        max_concurrency=max_concurrency,
        fetcher=effective_fetcher,
        request_timeout=request_timeout,
        rate_limiter=rate_limiter,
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
        default=None,
        help=f"同時実行数上限 (既定: 通常 {DEFAULT_MAX_CONCURRENCY} / --home-relay {HOME_RELAY_DEFAULT_MAX_CONCURRENCY}、超過時は 503)",
    )
    parser.add_argument(
        "--impersonate",
        default=DEFAULT_IMPERSONATE,
        help=f"デフォルト impersonate target (default: {DEFAULT_IMPERSONATE})",
    )
    parser.add_argument(
        "--home-relay",
        action="store_true",
        help="自宅リレー向け安全プリセット (strict-public-ip / require-auth / deny-local-nic / 同時4 / 毎分60)",
    )
    parser.add_argument(
        "--strict-public-ip",
        action="store_true",
        help="SUMMALY_ALLOW_PRIVATE_IP を無視して常に public IP 検証を強制する",
    )
    parser.add_argument(
        "--require-auth",
        action="store_true",
        help="loopback / UDS でも HMAC シークレット未設定なら起動を拒否する",
    )
    parser.add_argument(
        "--deny-cidrs",
        default=os.environ.get("SUMMALY_DENY_CIDRS"),
        help="追加で拒否する CIDR 一覧（カンマ区切り、環境変数 SUMMALY_DENY_CIDRS からも読込）",
    )
    parser.add_argument(
        "--deny-local-nic",
        action="store_true",
        help="ローカル NIC のグローバル IPv4 / IPv6 プレフィックスを自動拒否する（外部通信なし）",
    )
    parser.add_argument(
        "--ipv6-prefix-len",
        type=int,
        default=64,
        help="--deny-local-nic 時に拒否するグローバル IPv6 プレフィックス長 (default: 64)",
    )
    parser.add_argument(
        "--wan-ip-url",
        default=None,
        help="オプトイン: 自宅 WAN IP を定期検出する HTTPS URL（未指定なら外部問い合わせを行わない）",
    )
    parser.add_argument(
        "--deny-refresh-interval",
        type=float,
        default=DEFAULT_DENY_REFRESH_INTERVAL_SEC,
        help=f"--wan-ip-url の再検出間隔秒 (default: {DEFAULT_DENY_REFRESH_INTERVAL_SEC})",
    )
    parser.add_argument(
        "--rate-limit-per-min",
        type=int,
        default=None,
        help=f"毎分あたりの POST /fetch 上限 (0 で無制限、--home-relay 既定: {HOME_RELAY_DEFAULT_RATE_LIMIT_PER_MIN})",
    )
    parser.add_argument(
        "--allow-no-wan-protection",
        action="store_true",
        help="--home-relay 時に --deny-cidrs / --wan-ip-url 未指定でも警告付きで起動を許可する",
    )
    args = parser.parse_args()

    is_home_relay = bool(args.home_relay)
    strict_public_ip = bool(args.strict_public_ip or is_home_relay)
    require_auth = bool(args.require_auth or is_home_relay)
    deny_local_nic = bool(args.deny_local_nic or is_home_relay)
    effective_max_concurrency = (
        args.max_concurrency
        if args.max_concurrency is not None
        else (HOME_RELAY_DEFAULT_MAX_CONCURRENCY if is_home_relay else DEFAULT_MAX_CONCURRENCY)
    )
    effective_rate_limit = (
        args.rate_limit_per_min
        if args.rate_limit_per_min is not None
        else (HOME_RELAY_DEFAULT_RATE_LIMIT_PER_MIN if is_home_relay else 0)
    )

    static_deny = parse_deny_cidrs(args.deny_cidrs)
    if is_home_relay:
        validate_home_relay_options(
            max_concurrency=effective_max_concurrency,
            rate_limit_per_min=effective_rate_limit,
            ipv6_prefix_len=args.ipv6_prefix_len,
            has_wan_protection=bool(static_deny or args.wan_ip_url),
            allow_no_wan_protection=bool(args.allow_no_wan_protection),
        )
    deny_list = (
        HomeNetworkDenyList(
            static_networks=static_deny,
            detect_local_nic=deny_local_nic,
            ipv6_prefix_len=args.ipv6_prefix_len,
            wan_ip_url=args.wan_ip_url,
            refresh_interval_sec=args.deny_refresh_interval,
        )
        if (static_deny or deny_local_nic or args.wan_ip_url)
        else None
    )
    if is_home_relay and deny_list is not None and not deny_list.local_networks and not static_deny:
        sys.stderr.write(
            "[curl-cffi-daemon] WARNING: local NIC detection returned 0 global IPs and --deny-cidrs is empty\n"
        )
        sys.stderr.flush()

    secret = (
        (os.environ.get("SUMMALY_HOME_RELAY_SECRET") or os.environ.get("SUMMALY_DAEMON_SECRET") or None)
        if is_home_relay
        else (os.environ.get("SUMMALY_DAEMON_SECRET") or None)
    )
    server = create_daemon_server(
        unix_socket=args.unix_socket,
        host=args.host,
        port=args.port,
        max_concurrency=effective_max_concurrency,
        default_impersonate=args.impersonate,
        secret=secret,
        require_auth=require_auth,
        strict_public_ip=strict_public_ip,
        deny_list=deny_list,
        rate_limit_per_min=effective_rate_limit,
    )

    def _handle_signal(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    bind_desc = args.unix_socket if args.unix_socket else f"http://{args.host}:{args.port}"
    auth_desc = "enabled" if secret else "disabled"
    sys.stderr.write(
        f"[curl-cffi-daemon] listening on {bind_desc} "
        f"(hmac={auth_desc}, max={effective_max_concurrency}, rpm={effective_rate_limit}, "
        f"strict_public_ip={strict_public_ip})\n"
    )
    if deny_list is not None:
        active_nets = deny_list.get_networks()
        nets_str = ", ".join(str(n) for n in active_nets) if active_nets else "(none)"
        sys.stderr.write(f"[curl-cffi-daemon] active deny networks ({len(active_nets)}): {nets_str}\n")
    sys.stderr.flush()
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
