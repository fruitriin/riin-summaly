"""
curl_cffi 経由で URL を取得して JSON で stdout に出力する CLI / 共通 fetch モジュール。

summaly の Node.js 側からは `spawn` (CLI) または `daemon.py` (HTTP / UDS 常駐サーバ) 経由で呼ばれる。
`assert_public_ip()` で解決した public IP を `CURLOPT_RESOLVE` で接続先へ固定し、DNS rebinding を防ぐ。
HTTP/2 固有エラー時は残りタイムアウトの範囲で 1 回だけ HTTP/1.1 へ自動フォールバックする。
"""

from __future__ import annotations

import argparse
import codecs
import ipaddress
import json
import os
import re
import socket
import sys
import time
from typing import Any, Callable, Sequence
from urllib.parse import urljoin, urlparse

IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network

try:
    from curl_cffi import CurlHttpVersion, CurlOpt, requests  # type: ignore[import-not-found]
except ImportError as e:
    json.dump({"error": f"curl_cffi import failed: {e}", "category": "setup"}, sys.stdout)
    sys.exit(1)


# curl_cffi 0.15.0 の `chrome` は最新プロファイル (chrome146) に解決される
DEFAULT_IMPERSONATE = "chrome"
DEFAULT_TIMEOUT_SEC = 20.0
# OGP 取得目的なので 5 MiB を既定上限とする
DEFAULT_MAX_BYTES = 5 * 1024 * 1024
MAX_REDIRECTS = 5
REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_HTTP2_ERROR_CODES = frozenset({16, 92})
_HTTP2_ERROR_MARKERS = (
    "http/2",
    "http2",
    "internal_error",
    "curl: (92)",
    "curl: (16)",
    "stream error",
    "protocol_error",
)


_NAT64_WELL_KNOWN_PREFIX = ipaddress.IPv6Network("64:ff9b::/96")


def _unwrap_embedded_ipv4(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    """IPv4-mapped IPv6 および NAT64 (64:ff9b::/96) に埋め込まれた IPv4 を取り出す。"""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return ip.ipv4_mapped
        if ip in _NAT64_WELL_KNOWN_PREFIX:
            return ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
    return ip


def _is_public_ip(ip_str: str) -> bool:
    """IP が public unicast かを判定する（private / loopback / link-local / CGNAT / NAT64 等を拒否）。"""
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    # IPv4-mapped IPv6 (::ffff:127.0.0.1 等) や NAT64 (64:ff9b::c0a8:101 等) は IPv4 に展開してから判定する
    unwrapped = _unwrap_embedded_ipv4(ip)
    if unwrapped is not ip:
        return _is_public_ip(str(unwrapped))
    if not ip.is_global:
        return False
    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return False
    return True


def normalize_hostname_ascii(host: str) -> str:
    """ホスト名を IDNA/punycode ASCII 小文字へ正規化する（IP リテラルはそのまま返す）。"""
    try:
        ipaddress.ip_address(host)
        return host
    except ValueError:
        pass
    if host.isascii():
        return host.lower()
    try:
        return host.encode("idna").decode("ascii").lower()
    except UnicodeError as e:
        raise PermissionError(f"invalid hostname: {host!r}: {e}") from e


def _matches_deny_networks(ip_str: str, deny_networks: Sequence[IPNetwork]) -> IPNetwork | None:
    """IP が静的・動的な拒否 CIDR リストに一致するかを判定する（IPv4-mapped IPv6 / NAT64 を展開）。"""
    if not deny_networks:
        return None
    try:
        ip = ipaddress.ip_address(ip_str)
    except ValueError:
        return None
    unwrapped = _unwrap_embedded_ipv4(ip)
    candidates = (ip, unwrapped) if unwrapped is not ip else (ip,)
    for net in deny_networks:
        for candidate in candidates:
            if candidate.version == net.version and candidate in net:
                return net
    return None


def assert_public_ip(
    url: str,
    *,
    strict_public_ip: bool = False,
    deny_networks: Sequence[IPNetwork] = (),
) -> list[str] | None:
    """URL のホストを名前解決し、全結果が public unicast かつ拒否リスト外であることを検証して IP 一覧を返す。

    `strict_public_ip=True` では `SUMMALY_ALLOW_PRIVATE_IP` を常に無視する。
    `SUMMALY_ALLOW_PRIVATE_IP=true`（非 strict 時）や IP リテラル指定時は `CURLOPT_RESOLVE` 固定不要のため `None` を返す。
    1 件でも非 public IP または拒否 CIDR 一致が含まれる場合は `PermissionError` を送出する。
    """
    if not strict_public_ip and os.environ.get("SUMMALY_ALLOW_PRIVATE_IP", "").lower() == "true":
        return None
    host = urlparse(url).hostname
    if host is None or host == "":
        raise PermissionError("invalid URL: no hostname")
    ascii_host = normalize_hostname_ascii(host)
    try:
        ipaddress.ip_address(ascii_host)
        if not _is_public_ip(ascii_host):
            raise PermissionError(f"private IP rejected: {ascii_host}")
        matched = _matches_deny_networks(ascii_host, deny_networks)
        if matched is not None:
            raise PermissionError(f"denied network rejected: {ascii_host} matched {matched}")
        return None
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(ascii_host, None)
    except socket.gaierror as e:
        raise PermissionError(f"DNS resolution failed for {ascii_host}: {e}") from e
    if not infos:
        raise PermissionError(f"DNS resolution returned no results for {ascii_host}")
    resolved_ips: list[str] = []
    seen: set[str] = set()
    for _af, _socktype, _proto, _canon, sockaddr in infos:
        ip_str = str(sockaddr[0])
        if not _is_public_ip(ip_str):
            raise PermissionError(f"private IP rejected: {ascii_host} resolved to {ip_str}")
        matched = _matches_deny_networks(ip_str, deny_networks)
        if matched is not None:
            raise PermissionError(f"denied network rejected: {ascii_host} resolved to {ip_str} (matched {matched})")
        if ip_str not in seen:
            seen.add(ip_str)
            resolved_ips.append(ip_str)
    return resolved_ips


def format_resolve_entry(host: str, port: int, ips: list[str]) -> str:
    """`CURLOPT_RESOLVE` 用の `host:port:ip1,ip2` 文字列を組み立てる（IPv6 はブラケットで囲む）。"""
    formatted = [f"[{ip}]" if ":" in ip else ip for ip in ips]
    return f"{host}:{port}:{','.join(formatted)}"


def is_http2_error(err: BaseException) -> bool:
    """curl_cffi の例外が HTTP/2 固有エラー（curl 16 / 92 等）かどうかを判定する。"""
    code = getattr(err, "code", None)
    if code in _HTTP2_ERROR_CODES:
        return True
    msg = str(err).lower()
    return any(marker in msg for marker in _HTTP2_ERROR_MARKERS)


class _RedirectLimitError(Exception):
    """リダイレクト上限超過（JSON 出力では network カテゴリとして扱う）。"""


def _extract_charset(content_type: str) -> str | None:
    for part in content_type.split(";")[1:]:
        k, sep, v = part.partition("=")
        if sep and k.strip().lower() == "charset":
            charset = v.strip().strip('"').strip("'")
            if charset:
                return charset
    return None


# <meta> タグの中だけを見る。<script charset="UTF-8"> などほかのタグの charset 属性を拾わない
_META_CHARSET_RE = re.compile(rb"""<meta\b[^>]*?charset\s*=\s*["']?([A-Za-z0-9._:-]+)""", re.IGNORECASE)
_META_FAST_SCAN_BYTES = 4096
_META_EXTENDED_SCAN_BYTES = 65536
# ブラウザ (WHATWG Encoding) と同じく、Shift_JIS 系は上位集合の cp932 で読む (①・髙 など)
_CHARSET_ALIASES = {
    "shift_jis": "cp932",
    "shift-jis": "cp932",
    "sjis": "cp932",
    "x-sjis": "cp932",
    "ms_kanji": "cp932",
    "windows-31j": "cp932",
}


def _normalize_charset(charset: str) -> str | None:
    """Python のコーデック名に直す。知らない名前と、<meta> では無効な UTF-16 は None を返す。"""
    name = _CHARSET_ALIASES.get(charset.lower(), charset)
    try:
        codec = codecs.lookup(name).name
    except LookupError:
        return None
    if codec.startswith("utf-16"):
        return None
    return name


def _sniff_meta_charset(body_bytes: bytes) -> str | None:
    """<meta charset> / <meta http-equiv="Content-Type"> の charset を先頭 4 KiB、無ければ 64 KiB から探す。

    Node 側の detectEncoding (src/utils/encoding.ts) と同じ範囲を見る。
    """
    for limit in (_META_FAST_SCAN_BYTES, _META_EXTENDED_SCAN_BYTES):
        m = _META_CHARSET_RE.search(body_bytes[:limit])
        if m:
            return _normalize_charset(m.group(1).decode("ascii"))
        if len(body_bytes) <= limit:
            break
    return None


def _decode_body(body_bytes: bytes, content_type: str, fallback_encoding: str | None) -> str:
    """本文を文字列にする。優先順位: ヘッダーの charset → <meta> の charset → UTF-8 (厳密) → fallback → latin-1。

    fallback_encoding (curl_cffi の response.encoding) はヘッダーに charset がないと "utf-8" を返すので、
    <meta> を見ずにこれで読むと Shift_JIS などが U+FFFD だらけになる。
    """
    charset = _extract_charset(content_type)
    if charset:
        try:
            return body_bytes.decode(_CHARSET_ALIASES.get(charset.lower(), charset), errors="replace")
        except LookupError:
            pass
    meta_charset = _sniff_meta_charset(body_bytes)
    if meta_charset:
        return body_bytes.decode(meta_charset, errors="replace")
    try:
        return body_bytes.decode("utf-8")
    except UnicodeDecodeError:
        pass
    if fallback_encoding:
        try:
            return body_bytes.decode(fallback_encoding, errors="replace")
        except LookupError:
            pass
    return body_bytes.decode("latin-1", errors="replace")


def _read_streamed_response(response: Any, current_url: str, max_bytes: int) -> dict[str, Any]:
    content_length_raw = response.headers.get("content-length") or response.headers.get("Content-Length")
    if content_length_raw is not None:
        try:
            if int(content_length_raw) > max_bytes:
                return {
                    "error": f"body too large ({content_length_raw} > {max_bytes})",
                    "category": "content_too_large",
                }
        except ValueError:
            pass

    chunks: list[bytes] = []
    total = 0
    for chunk in response.iter_content(chunk_size=65536):
        if not chunk:
            continue
        total += len(chunk)
        if total > max_bytes:
            return {
                "error": f"body too large ({total} > {max_bytes})",
                "category": "content_too_large",
            }
        chunks.append(chunk)

    body_bytes = b"".join(chunks)
    content_type = response.headers.get("content-type") or response.headers.get("Content-Type") or ""
    body = _decode_body(body_bytes, content_type, getattr(response, "encoding", None))
    return {
        "status": response.status_code,
        "final_url": current_url,
        "content_type": content_type,
        "headers": dict(response.headers),
        "body": body,
    }


def fetch(
    url: str,
    impersonate: str,
    timeout: float,
    max_bytes: int,
    extra_headers: dict[str, str] | None = None,
    http1_fallback: bool = True,
    *,
    strict_public_ip: bool = False,
    deny_networks: Sequence[IPNetwork] = (),
    deny_networks_provider: Callable[[], Sequence[IPNetwork]] | None = None,
) -> dict[str, Any]:
    """curl_cffi で URL を取得して結果 dict を返す。例外は呼び出し側で分類する。

    - 各ホップ送信前に `https:` スキームと `assert_public_ip()` を検証し、`session.curl_options` で
      `CurlOpt.RESOLVE` を検証済み IP に固定する（DNS rebinding TOCTOU 対策）。
    - リダイレクト間は単一 `Session` で Cookie を維持する（呼び出しごとに生成しユーザー間漏洩を防ぐ）。
    - HTTP/2 固有エラー時は残りタイムアウトの範囲で 1 回だけ HTTP/1.1 へフォールバックする。
    """
    current_url = url
    headers = extra_headers or None
    deadline = time.monotonic() + timeout
    used_http1_fallback = False
    http_version: Any = None

    # 環境変数プロキシ経由だと RESOLVE 固定が効かないため trust_env=False と libcurl 側の無効化を併用する
    with requests.Session(impersonate=impersonate, trust_env=False) as session:  # type: ignore[arg-type]
        hop = 0
        while hop <= MAX_REDIRECTS:
            parsed = urlparse(current_url)
            if parsed.scheme != "https" or not parsed.hostname:
                raise PermissionError(f"https only (rejected URL: {current_url})")
            ascii_host = normalize_hostname_ascii(parsed.hostname)
            active_deny = deny_networks_provider() if deny_networks_provider is not None else deny_networks
            resolved_ips = assert_public_ip(
                current_url,
                strict_public_ip=strict_public_ip,
                deny_networks=active_deny,
            )
            curl_opts: dict[Any, Any] = {
                CurlOpt.PROXY: "",
                CurlOpt.NOPROXY: "*",
            }
            if resolved_ips:
                port = parsed.port or 443
                resolve_entry = format_resolve_entry(ascii_host, port, resolved_ips)
                # curl_cffi 0.15 の Session.get は curl_options 引数を受けず属性から読み取る
                curl_opts[CurlOpt.RESOLVE] = [resolve_entry]
            session.curl_options = curl_opts

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("request timed out")

            response = None
            try:
                response = session.get(
                    current_url,
                    timeout=max(0.1, remaining),
                    allow_redirects=False,
                    stream=True,
                    headers=headers,
                    http_version=http_version,
                )

                if response.status_code in REDIRECT_STATUSES:
                    location = response.headers.get("location") or response.headers.get("Location")
                    if location:
                        response.close()
                        response = None
                        if hop >= MAX_REDIRECTS:
                            raise _RedirectLimitError(f"Redirected {MAX_REDIRECTS} times. Aborting.")
                        current_url = urljoin(current_url, location)
                        hop += 1
                        continue

                try:
                    return _read_streamed_response(response, current_url, max_bytes)
                finally:
                    response.close()
                    response = None
            except Exception as err:
                if response is not None:
                    try:
                        response.close()
                    except Exception:
                        pass
                retry_remaining = deadline - time.monotonic()
                if (
                    http1_fallback
                    and not used_http1_fallback
                    and retry_remaining > 0.1
                    and is_http2_error(err)
                ):
                    used_http1_fallback = True
                    http_version = CurlHttpVersion.V1_1
                    continue
                raise

        raise _RedirectLimitError(f"Redirected {MAX_REDIRECTS} times. Aborting.")


def execute_fetch(
    url: str,
    impersonate: str = DEFAULT_IMPERSONATE,
    timeout: float = DEFAULT_TIMEOUT_SEC,
    max_bytes: int = DEFAULT_MAX_BYTES,
    extra_headers: dict[str, str] | None = None,
    http1_fallback: bool = True,
    *,
    strict_public_ip: bool = False,
    deny_networks: Sequence[IPNetwork] = (),
    deny_networks_provider: Callable[[], Sequence[IPNetwork]] | None = None,
) -> tuple[dict[str, Any], int]:
    """URL 検証・取得・例外の JSON 変換を共通化する（戻り値は `(payload, cli_exit_code)`）。"""
    parsed_initial = urlparse(url)
    if parsed_initial.scheme != "https" or not parsed_initial.hostname:
        return {"error": "https only", "category": "invalid_url"}, 2

    try:
        result = fetch(
            url,
            impersonate=impersonate,
            timeout=timeout,
            max_bytes=max_bytes,
            extra_headers=extra_headers,
            http1_fallback=http1_fallback,
            strict_public_ip=strict_public_ip,
            deny_networks=deny_networks,
            deny_networks_provider=deny_networks_provider,
        )
        return result, 0
    except PermissionError as e:
        return {"error": str(e), "category": "ssrf_blocked"}, 5
    except _RedirectLimitError as e:
        return {"error": str(e), "category": "network"}, 3
    except TimeoutError as e:
        return {"error": str(e), "category": "timeout"}, 3
    except requests.errors.RequestsError as e:  # type: ignore[attr-defined]
        msg = str(e)
        category = "network"
        if "timeout" in msg.lower() or "timed out" in msg.lower():
            category = "timeout"
        elif "ssl" in msg.lower() or "tls" in msg.lower():
            category = "tls"
        return {"error": msg, "category": category}, 3
    except Exception as e:  # noqa: BLE001 — CLI / daemon 共通で全例外を JSON 化する
        return {"error": f"{type(e).__name__}: {e}", "category": "other"}, 4


def main() -> None:
    parser = argparse.ArgumentParser(description="curl_cffi で URL を取得して JSON 出力")
    parser.add_argument("url", help="取得する URL (https のみ想定)")
    parser.add_argument(
        "--impersonate",
        default=DEFAULT_IMPERSONATE,
        help=f"impersonate target (default: {DEFAULT_IMPERSONATE})。chrome / firefox135 / safari18_0 等",
    )
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_SEC)
    parser.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    parser.add_argument(
        "--no-http1-fallback",
        action="store_true",
        help="HTTP/2 固有エラー時の HTTP/1.1 自動フォールバックを無効化する",
    )
    parser.add_argument(
        "--header",
        action="append",
        default=[],
        metavar="NAME:VALUE",
        help="追加 / 上書きヘッダを `Name:Value` 形式で指定 (反復可)",
    )
    args = parser.parse_args()

    extra_headers: dict[str, str] = {}
    for raw in args.header:
        if ":" not in raw:
            json.dump(
                {"error": f"invalid --header format (expected NAME:VALUE): {raw!r}", "category": "invalid_url"},
                sys.stdout,
            )
            sys.exit(2)
        name, _, value = raw.partition(":")
        if name.strip() == "":
            json.dump({"error": f"empty header name in --header: {raw!r}", "category": "invalid_url"}, sys.stdout)
            sys.exit(2)
        extra_headers[name.strip()] = value.strip()

    payload, exit_code = execute_fetch(
        args.url,
        impersonate=args.impersonate,
        timeout=args.timeout,
        max_bytes=args.max_bytes,
        extra_headers=extra_headers,
        http1_fallback=not args.no_http1_fallback,
    )
    json.dump(payload, sys.stdout, ensure_ascii=False)
    if exit_code != 0:
        sys.exit(exit_code)


if __name__ == "__main__":
    main()
