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

- `--unix-socket <path>`: Unix ドメインソケット (`umask 0177` 下で bind + `chmod 600`、親ディレクトリは自ユーザー所有かつ group/other 書き込み不可を検証、稼働中ソケットがあれば起動拒否)
- `--host <host>` / `--port <port>`: TCP bind (既定 `127.0.0.1:8788`。**loopback 以外への bind は `SUMMALY_DAEMON_SECRET` 必須**、未設定なら起動拒否。loopback TCP で未設定なら起動時に警告を 1 回出力)
- `--max-concurrency <n>`: 同時実行数上限 (既定 `16`、超過時は HTTP `503`。同時接続数は既定で `max_concurrency * 4` を上限とし、超過接続はスレッド生成前に `503` で拒否)
- `SUMMALY_DAEMON_SECRET`: 設定時は `POST /fetch` に v2 HMAC-SHA256 認証ヘッダ (`X-Summaly-Ts`, `X-Summaly-Nonce`, `X-Summaly-Sig`、署名対象 `${method}\n${path}\n${ts}\n${nonce}\n${sha256Hex(rawBody)}`) と ±5 分窓・nonce 再送拒否を強制（非 ASCII 署名も `403` で拒否）
- `POST /fetch` は `Content-Type: application/json` 必須（以外は `415`）、受信ボディは上限 `10 MiB`、ハンドラ読取タイムアウトは `10 秒`
- 切断時挙動: Node 側が hedge 等で中断しても進行中の libcurl 取得自体は完了/timeout まで継続するが、完了時にクライアントが切断済みなら応答を書き込まず破棄する。Node 側は送信する `timeout` を `min(responseTimeout, cfg.timeoutMs, operationTimeout)` 以下に揃える

### 自宅リレー向け安全オプション (`--home-relay`)

```sh
SUMMALY_HOME_RELAY_SECRET="$(openssl rand -hex 32)" \
  uv run --no-sync fetch-daemon --home-relay --host 127.0.0.1 --port 8788
```

- `--home-relay`: 以下のプリセットを一括適用（`SUMMALY_HOME_RELAY_SECRET` → `SUMMALY_DAEMON_SECRET` の順でシークレット解決）
  - **WAN IPv4 ヘアピン保護が必須**: `--deny-cidrs` または `--wan-ip-url` のいずれかが無いと起動拒否（明示的に `--allow-no-wan-protection` を指定した場合のみ警告付きで許可）
  - `--strict-public-ip`: `SUMMALY_ALLOW_PRIVATE_IP` を無視して常に `assert_public_ip()`（NAT64 `64:ff9b::/96` 埋め込み IPv4 展開含む）を強制
  - `--require-auth`: loopback / UDS でもシークレット未設定なら起動を拒否
  - `--deny-local-nic`: 外部サービスへ問い合わせず OS 情報（`/proc/net/if_inet6` / `ip` / `ifconfig`）から自ホストのグローバル IPv4 / IPv6 プレフィックスを非ブロッキングで定期検出し、失敗や 0 件低下時は前回値を保持して警告
  - 既定 `--max-concurrency 4`（上限 `16`）・`--rate-limit-per-min 60`（`1` 以上必須、認証通過後に判定し超過時は HTTP `429`）
  - 起動時に検出・適用された拒否ネットワークを `active deny networks` として stderr に出力する
- `--deny-cidrs <cidrs>`: 追加で拒否する静的 CIDR（カンマ区切り、環境変数 `SUMMALY_DENY_CIDRS` からも読込）。ISP から `/56` や `/60` を委譲されている環境では、委譲プレフィックス全体を指定すること
- `--ipv6-prefix-len <n>`: `--deny-local-nic` で拒否するグローバル IPv6 プレフィックス長（既定 `64`、`--home-relay` 時は `64` 以下必須）
- `--wan-ip-url <https-url>`: オプトイン（**既定無効**）で自宅 WAN IP を定期検出する HTTPS URL（環境変数プロキシは無視）。未指定なら外部への問い合わせを一切行わない。取得失敗時は直前の WAN IP を保持する
- `--deny-refresh-interval <sec>`: `--wan-ip-url` の再検出間隔秒（既定 `300`）
- `--rate-limit-per-min <n>`: 毎分あたりの `POST /fetch` 上限（`0` で無制限、`--home-relay` 時は `1` 以上必須）
- `--allow-no-wan-protection`: `--home-relay` 時に `--deny-cidrs` / `--wan-ip-url` 未指定でも警告付きで起動を許可する

## セキュリティ

- 各リダイレクトホップで `https:` スキーム検証 + `assert_public_ip()` による public unicast 検証（国際化ドメイン名は IDNA/punycode ASCII へ正規化してから DNS 検証と `CurlOpt.RESOLVE` の両方に使用）
- 検証済み IP を `CurlOpt.RESOLVE` (`session.curl_options`) で接続先に固定し、DNS rebinding TOCTOU を防止（`SUMMALY_ALLOW_PRIVATE_IP=true` および IP リテラル指定時はスキップ）
- `requests.Session(..., trust_env=False)` に加え `CurlOpt.PROXY=""` / `CurlOpt.NOPROXY="*"` を全ホップで設定し、環境変数 `HTTPS_PROXY` / `ALL_PROXY` 経由による IP 固定すり抜けを防止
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
