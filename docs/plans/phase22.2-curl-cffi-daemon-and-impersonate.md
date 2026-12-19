# phase22.2 — `curl_cffi` 常駐デーモン化＋impersonate 最新化・HTTP/1.1 フォールバック

## 背景

現在の `curl_cffi` 経路 ([src/utils/curl-cffi-fetch.ts](../../src/utils/curl-cffi-fetch.ts) + [tools/curl-cffi-fetcher/src/curl_cffi_fetcher/fetch.py](../../tools/curl-cffi-fetcher/src/curl_cffi_fetcher/fetch.py)) には 2 つの大きな改善余地がある:

1. **毎リクエスト `spawn` の起動オーバーヘッド**: リクエストごとに `uv run fetch <url>` を新規プロセス起動しているため、毎回 **200〜500ms のプロセス起動コスト** がかかり、TCP / TLS セッションも再利用できない
2. **TLS / HTTP/2 プロファイルの固定化**: `impersonate = "chrome120"`（2023 年末世代の JA3/JA4）かつ HTTP/2 固定のため、新しいブラウザ指紋を要求する WAF や HTTP/2 `INTERNAL_ERROR` (curl error 92) を返すサイトで取りこぼしが発生し得る

また、常駐デーモンを **本文ハッシュ＋nonce 付きの HMAC-SHA256 認証 HTTP/UDS サーバ** として設計し、さらに `fetch.py` に **`CURLOPT_RESOLVE` による検証済み IP 固定（DNS rebinding 根絶）** を入れることで、後続の **phase23.1（自宅回線リレー経路）の必須セキュリティ基盤を完全に共有** できる。

## ゴール

- `fetch.py` に **`CURLOPT_RESOLVE` による検証済み IP 固定** を実装し、`assert_public_ip()` の DNS rebinding TOCTOU を根本解消する（phase23.1 の必須前提条件）
- `tools/curl-cffi-fetcher` に軽量な常駐デーモン（`uv run fetch-daemon`）を追加し、Unix ドメインソケットまたは `127.0.0.1` HTTP で並列リクエストを受けられるようにする（起動コスト 200-500ms → 数 ms、TLS セッション再利用）
- 従来の `spawn` モードもフォールバック・後方互換として残し、`[scraping.curl_cffi].daemonUrl` または `socketPath` 設定時のみデーモン経路を使う
- `impersonate` のデフォルトを最新追従（例: `chrome` または `chrome131`、実環境 `curl_cffi` バージョンで対応確認）へ見直し、HTTP/2 `INTERNAL_ERROR` (curl 92) 発生時に **同一セッション内で HTTP/1.1 (`http_version=CurlHttpVersion.V1_1`) へ自動フォールバック** する仕組みを追加する

## 非ゴール

- `systemd` ユニットの自動インストール（デプロイ例 `docs/deploy-examples/summaly-curl-cffi.service.example` の提供まで）
- ブラウザ JS 実行（Playwright / Browser Rendering は phase23.2 の責務）

## 設計詳細

### 1. 常駐デーモン `tools/curl-cffi-fetcher/src/curl_cffi_fetcher/daemon.py`
- `POST /fetch` と `GET /health` を提供
  - リクエストボディ JSON: `{ url, impersonate, timeout, max_bytes, headers }`
  - レスポンス JSON: 現行 `fetch.py` と完全同一スキーマ (`{ status, final_url, content_type, headers, body }` / `{ error, category }`)
- 認証・リプレイ防止（**デーモン専用 v2 署名** — `cf-proxy-worker` の `${url}\n${ts}` 形式とは分離）:
  - `POST` 本文の `headers` / `impersonate` / `max_bytes` 改ざんおよびウィンドウ内リプレイを防ぐため、環境変数 `SUMMALY_DAEMON_SECRET` 設定時は以下を必須検証する:
    - ヘッダ: `X-Summaly-Ts` (unix ms), `X-Summaly-Nonce` (ランダム 16 byte hex), `X-Summaly-Sig` (HMAC-SHA256 hex)
    - 署名対象文字列: **`${method}\n${path}\n${ts}\n${nonce}\n${sha256Hex(rawBody)}`**
    - 検証: 定数時間比較 + ±5 分タイムスタンプ窓 + デーモン側 5 分 TTL の in-memory `nonce` キャッシュ（使用済み nonce 再送を 403 拒否）
- バインド制約:
  - Unix ドメインソケット (`--unix-socket /run/summaly/curl-cffi.sock`, `chmod 600`) または `--host 127.0.0.1 --port 8788`
- 並列実行と安全性:
  - `asyncio` + `curl_cffi.requests.AsyncSession`（または `ThreadingHTTPServer` + `ThreadPoolExecutor(max_workers=16)`）で並列リクエストをさばく
  - セッションはリクエストごとに Cookie を分離しつつ（他ユーザー間の Cookie 漏洩防止）、リダイレクトホップ間だけは Cookie を維持する
  - 既存の SSRF 防御（各ホップ `https:` + `assert_public_ip` + `CURLOPT_RESOLVE` 固定）と `max_bytes` ストリーミング中断を共通関数 `fetch()` 経由でそのまま適用
  - リクエスト過多保護: 同時実行数上限 (`--max-concurrency`, default 16) と超過時 503 返却

### 2. `fetch.py` 強化: `CURLOPT_RESOLVE` 固定＋impersonate 更新＋HTTP/1.1 フォールバック
- **`CURLOPT_RESOLVE` による検証済み IP 固定（DNS rebinding 根絶）**:
  - `assert_public_ip(url)` が解決・検証した public IP を戻り値として返し、各ホップの `session.get()` に `curl_options={CurlOpt.RESOLVE: [f"{host}:{port}:{resolved_ip}"]}` を渡すことで、検査時と接続時の名前解決ズレ（TOCTOU）を構造的に塞ぐ
  - IP リテラル指定時および `SUMMALY_ALLOW_PRIVATE_IP=true` 時は通常接続とする
- `tools/curl-cffi-fetcher/pyproject.toml` の `curl_cffi` バージョンと利用可能な impersonate ターゲットを確認
- `fetch.py` で HTTP/2 固有エラー（`HTTP/2 stream` / `INTERNAL_ERROR` / curl code 92 等）を検出した場合、残りタイムアウトの範囲で 1 回だけ `http_version="v1"`（HTTP/1.1）で再試行するオプション（デフォルト有効）を追加

### 3. Node.js 側（`src/utils/curl-cffi-fetch.ts` / `bin/config-loader.ts` / `bin/healthcheck.ts`）
- `[scraping.curl_cffi]` に optional キーを追加（`daemonUrl` と `socketPath` は排他指定）:
  - `daemonUrl`（例: `"http://127.0.0.1:8788"` — `http:` / `https:` URL）
  - `socketPath`（例: `"/run/summaly/curl-cffi.sock"` — 内部で got の UDS 記法 **`http://unix:${socketPath}:/fetch`** + `enableUnixSockets: true` に変換して接続する。`unix://` スキームは got が非対応のため使わない）
  - `daemonSecret`（任意。env `SUMMALY_CURL_CFFI_SECRET` 優先）
- `daemonUrl` または `socketPath` 設定時は `viaCurlCffi()` が `spawn` ではなくデーモンへ HTTP/UDS リクエストを送る（`AbortSignal` をそのまま渡せるためキャンセルも即座かつ孤児プロセスなし）
- `healthcheck.ts` でデーモン設定時は `GET /health` で疎通確認（未起動なら起動時 fail-fast または明確なエラー案内）

## 実装ステップ

### Step 1: `fetch.py` の `CURLOPT_RESOLVE` 固定＋impersonate 更新＋HTTP/1.1 フォールバック (S〜M)
- [x] `assert_public_ip()` が検証済み IP を返すように拡張し、各ホップで `CurlOpt.RESOLVE` に固定する
- [x] `curl_cffi` の対応プロファイルを確認し、HTTP/2 `INTERNAL_ERROR` 時の HTTP/1.1 自動フォールバックを `fetch.py` に実装
- [x] Python 単体テスト追加（`CURLOPT_RESOLVE` 指定、HTTP/2 エラー → HTTP/1.1 再試行、Cookie 引き継ぎ、SSRF ガード）

### Step 2: `daemon.py` 実装 (M)
- [x] `tools/curl-cffi-fetcher/src/curl_cffi_fetcher/daemon.py` を実装（`GET /health`, `POST /fetch`, 同時実行数上限, UDS/TCP 対応, v2 HMAC-SHA256 + nonce リプレイ防止）
- [x] `pyproject.toml` に `fetch-daemon` エントリポイント追加

### Step 3: Node.js 側デーモンクライアント・設定・healthcheck 統合 (M)
- [x] `src/utils/curl-cffi-fetch.ts` に `viaCurlCffiDaemon()` を追加し、`daemonUrl` / `socketPath`（`http://unix:<path>:/fetch` + `enableUnixSockets: true`）設定時はそちらへルーティング
- [x] `bin/config-loader.ts` / `bin/healthcheck.ts` / `config.example.toml` / `docs/deploy-examples/`（systemd サンプル含む）を更新

### Step 4: テスト・ドキュメント・品質ゲート (S〜M)
- [x] `test/curl-cffi-fetch.test.ts` にモック HTTP/UDS デーモンに対する正常系 / abort / v2 HMAC 署名（body 改ざん・nonce 再送拒否含む）/ 503 / `ssrf_blocked` / `maxSize` テストを追加
- [x] `test/config-loader.test.ts` / `test/healthcheck.test.ts` に `daemonUrl` / `socketPath` 排他検証を追加
- [x] `docs/SETUP.md` / `tools/curl-cffi-fetcher/README.md` / `CHANGELOG.md` 更新・全検証通過

## 検証

- モックデーモン経由で `viaCurlCffi()` の往復レイテンシが数 ms になること、abort 時に即中断されること
- `daemonUrl` 未設定時は従来の `spawn` モードが 100% 後方互換で動作すること

## サイズ見積もり

M〜L（Step 1 と Step 2-4 の 2 セッション分割も可）

## 実装完了状況

2026-12-20 に完了した。Antigravity が実装し、Claude Code がレビューと取り込みを担当した。検証結果は、Node 側が 959 件成功・1 件スキップ、Python 側が 18 件成功である。

- `fetch.py` は次の 3 つを入れた
  - `assert_public_ip` が検証した IP を、リダイレクトの各ホップで `CURLOPT_RESOLVE` に固定する
  - impersonate の既定値を `chrome` にした（curl_cffi 0.15.0 では chrome146 に解決される）
  - HTTP/2 のエラーが起きたときは、HTTP/1.1 で 1 回だけ再試行する
- curl_cffi 0.15 の `Session.get()` は `curl_options` 引数を受け取らない。そのため、ホップごとに `session.curl_options` 属性を置き換えている
- `daemon.py` の仕様は次のとおりである
  - エンドポイントは `GET /health` と `POST /fetch` の 2 つ
  - 待ち受けは UDS か loopback の TCP
  - 認証は v2 HMAC で、nonce によるリプレイ防止を付けた
  - 同時実行数に上限を設けた
  - Node 側は設定がなければ、従来どおりリクエストごとにプロセスを起動する
- レビュー（r1）は REQUEST_CHANGES だった。r2 で次の 8 件を修正した
  - loopback 以外では secret を必須にした。daemonUrl は loopback の http だけを許す。Content-Type が JSON でなければ 415 を返す
  - ハンドラのタイムアウトと同時接続数の上限を設けた（スローロリス対策）
  - 署名の比較が非 ASCII の入力で例外を出さないようにした
  - 環境変数のプロキシを無効にした。実際の curl で確かめたところ、`trust_env=False` だけでは libcurl が `HTTPS_PROXY` を使った。そこで `CurlOpt.PROXY=""` と `NOPROXY="*"` を併せて指定している
  - UDS の作成時の umask、親ディレクトリの検証、稼働中のソケットの保護を入れた
  - 国際化ドメイン名は punycode に変換してから検証と RESOLVE に使う。Unicode のまま RESOLVE に入れると固定に失敗することを、実際の curl で確かめた
  - Node 側が中断したらデーモンも結果を捨てるようにし、タイムアウトの値をそろえた
  - 応答サイズの上限を 10 MiB にした。socketPath に `:` を入れられないようにし、daemonSecret の placeholder を検出するようにした
- 修正せず記録だけにしたもの:
  - nonce の検証で毎回全件を走査している
  - `getaddrinfo` にタイムアウトがない
  - NAT64 / 6to4 の範囲を検証していない
  - 実際の libcurl で接続先の IP を確かめる統合テストがない
- 方針からの変更はない
