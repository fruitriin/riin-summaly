# curl-cffi-fetcher

summaly の TLS layer bot block 救援用 Python fetcher (`curl_cffi` ベース)。
CLI (`uv run fetch`) と常駐デーモン (`uv run fetch-daemon`) の両方を提供する。

## なぜ Python / uv

- `curl_cffi` は libcurl-impersonate の最もメンテされている Python バインディング
- `uv` でプロジェクト隔離 (summaly 本体の pnpm 環境に Python 依存を持ち込まない)
- Node.js 側とは stdio JSON (CLI) または UDS / loopback HTTP JSON (デーモン) で疎結合

## セットアップと CLI 使い方

```sh
cd tools/curl-cffi-fetcher
uv sync
uv run fetch https://www.yodobashi.com/product/100000001003176109/ | jq .status
```

主なオプション:

- `--impersonate <target>` (default: `chrome` — `curl_cffi 0.15.0` では `chrome146` に解決)。`firefox135` / `safari18_0` 等
- `--timeout <sec>` (default: 20)
- `--max-bytes <n>` (default: 5 MiB)
- `--no-http1-fallback` (既定は HTTP/2 固有エラー curl 16/92 等で残りタイムアウト内に 1 回だけ HTTP/1.1 へ自動フォールバック)
- `--header NAME:VALUE` (反復可)

## 常駐デーモン (`fetch-daemon`)

毎リクエストのプロセス起動コスト (200〜500ms) を避けるための軽量並列サーバ。`GET /health` と `POST /fetch` を提供し、リクエストごとに `Session` を分離して Cookie のユーザー間漏洩を防ぐ。

```sh
SUMMALY_DAEMON_SECRET="$(openssl rand -hex 32)" \
  uv run --no-sync fetch-daemon --unix-socket /run/summaly/curl-cffi.sock --max-concurrency 16
```

- `--unix-socket <path>`: Unix ドメインソケット (`chmod 600`、親ディレクトリ `0700`)
- `--host <host>` / `--port <port>`: TCP bind (既定 `127.0.0.1:8788`)
- `--max-concurrency <n>`: 同時実行数上限 (既定 `16`、超過時は HTTP `503`)
- `SUMMALY_DAEMON_SECRET`: 設定時は `POST /fetch` に v2 HMAC-SHA256 認証ヘッダ (`X-Summaly-Ts`, `X-Summaly-Nonce`, `X-Summaly-Sig`、署名対象 `${method}\n${path}\n${ts}\n${nonce}\n${sha256Hex(rawBody)}`) と ±5 分窓・nonce 再送拒否を強制

## セキュリティ

- 各リダイレクトホップで `https:` スキーム検証 + `assert_public_ip()` による public unicast 検証
- 検証済み IP を `CurlOpt.RESOLVE` (`session.curl_options`) で接続先に固定し、DNS rebinding TOCTOU を防止（`SUMMALY_ALLOW_PRIVATE_IP=true` および IP リテラル指定時はスキップ）
- `stream=True` + `iter_content()` で受信中に `max_bytes` 超過を中断

## テスト

```sh
cd tools/curl-cffi-fetcher
uv run python -m unittest discover -s tests -v
```

## 運用上の注意

- 本ツールは **summaly 本体の npm publish 対象外** (`tools/` 配下、`package.json` `files` で除外)。
- `curl_cffi` は **OGP 取得目的** に限定し、ログイン・購入などの自動化用途では使わないこと。
- systemd サンプルは `docs/deploy-examples/summaly-curl-cffi.service.example` を参照。
