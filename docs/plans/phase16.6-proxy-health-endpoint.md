# phase16.6 — proxy Worker の `/health` と起動時の実疎通確認

## 背景

[phase16.4](phase16.4-startup-healthcheck.md) の起動時 healthcheck（[bin/healthcheck.ts](../../bin/healthcheck.ts)）は、`[scraping.proxy]` の `url` / `secret` が placeholder のままかどうかだけを検出している。そのため、次のような設定ミスは起動時に分からず、最初の proxy 経由リクエストが失敗して初めて気づく。

- Worker を deploy していない、または `url` のサブドメインを打ち間違えている（DNS 解決失敗・404）
- 別の Worker や別サービスの URL を書いている

現在の Worker（[tools/cf-proxy-worker/src/index.ts](../../tools/cf-proxy-worker/src/index.ts)）は `GET` 以外と、`url` クエリ・HMAC ヘッダの欠けたリクエストをすべて 403 で返す。疎通確認だけに使える経路がない。

## ゴール

- Worker に、HMAC を要求せず上流へのリクエストも行わない `GET /health` を追加する。応答は `200` と `{"ok":true,"service":"summaly-proxy"}` だけにし、設定値・バージョン・環境変数は返さない
- `[scraping.proxy].enabled = true` のとき、summaly サーバの起動時に `${url}/health` へ `GET` を 1 回送り、結果に応じて起動を止めるか警告する
- library mode（`summaly()` の直接呼び出し）では動かさない（phase16.4 と同じ）

## 非ゴール

- HMAC の secret が Worker 側と一致するかの検証（`/health` は認証なしにするため検証できない。署名付きの検証用エンドポイントは、必要になったら別 phase で検討する）
- 起動後の定期的な死活監視
- curl_cffi デーモンの疎通確認（[phase22.2](phase22.2-curl-cffi-daemon-and-impersonate.md) の `GET /health` で扱う）

## 設計詳細

### 1. Worker 側 `GET /health`

- `fetch` ハンドラの先頭（メソッド検査の直後、`url` クエリの検査より前）で、`reqUrl.pathname === '/health'` のときだけ `200` を返す
- 応答: `content-type: application/json`、`cache-control: no-store`、本文 `{"ok":true,"service":"summaly-proxy"}`
- `/health` 以外の経路の挙動は一切変えない（既存の 403 のまま）
- `service` の値は、summaly 側が「別のサービスに当たっていないか」を確かめるために使う

### 2. summaly 側の起動時チェック

- `bin/healthcheck.ts` に `async function checkProxyReachability(config)` を追加し、`runConfigHealthchecks` の placeholder 検査（同期）のあとに呼ぶ。`bin/summaly-server.ts` の呼び出しを `await` に変える
- `GET ${url の末尾スラッシュを除いたもの}/health`、タイムアウト 5 秒、リダイレクトは追わない
- 判定:

| 結果 | 扱い | 理由 |
|:--|:--|:--|
| `200` かつ JSON の `service === "summaly-proxy"` | 通過 | |
| DNS 解決失敗（`ENOTFOUND`）・接続拒否（`ECONNREFUSED`） | 起動失敗 | 設定の誤りがほぼ確実 |
| `200` だが `service` が違う・JSON でない | 起動失敗 | 別のサービスの URL を書いている |
| `404` / `403` | 警告して起動を続ける | `/health` 追加前の Worker が動いている可能性がある。再 deploy を案内する |
| タイムアウト・`5xx`・その他のネットワークエラー | 警告して起動を続ける | 一時的な障害で summaly 全体を止めない |

- エラー・警告のメッセージには、確かめた URL と、対処（`tools/cf-proxy-worker/README.md` に従った deploy、`[scraping.proxy].url` の見直し）を書く
- 起動時の外部通信を避けたい運用者向けに、`[scraping.proxy].startupCheck = false`（既定 `true`）で無効にできるようにする

## 実装ステップ

### Step 1: Worker に `/health` を追加 (S)
- [x] `tools/cf-proxy-worker/src/index.ts` に `/health` の分岐を追加する
- [x] `tools/cf-proxy-worker/README.md` に `/health` の説明と、再 deploy が必要なことを書く
- [x] `tools/cf-proxy-worker` で `tsc --noEmit` が通ることを確かめる

### Step 2: 起動時の疎通確認 (S〜M)
- [x] `bin/healthcheck.ts` に `checkProxyReachability` を追加し、上の表のとおりに判定する
- [x] `bin/summaly-server.ts` の呼び出しを `await` にする
- [x] `bin/config-loader.ts` に `startupCheck` を追加する（`expectKnownKeys` も更新）

### Step 3: テスト・ドキュメント・品質ゲート (S)
- [x] `test/healthcheck.test.ts` に、ローカルの fastify サーバを相手にしたケースを追加する（200 正常 / `service` 不一致 / 404 は警告 / 5xx は警告 / 接続拒否は失敗 / タイムアウトは警告 / `startupCheck = false` で通信しない / `enabled = false` で通信しない）
- [x] `config.example.toml` と `docs/deploy-examples/summaly-config.example.toml` の両方に `startupCheck` を追記する
- [x] `docs/SETUP.md`・`CHANGELOG.md` を更新する
- [x] `pnpm typecheck && pnpm eslint && pnpm build && SKIP_NETWORK_TEST=true pnpm test && bash .claude/tests/run-all.sh` を通す

## 検証

- `/health` を追加した Worker に対し、正しい `url` で起動が通り、存在しないサブドメインでは起動が止まること
- `/health` のない旧 Worker に対しては、警告だけで起動が続くこと
- `/health` の応答に設定値や secret が含まれないこと

## 運用上の注意

- Worker の変更は運用者が `wrangler deploy` するまで反映されない。summaly 側だけ先に更新しても、404 の警告で起動は続く

## サイズ見積もり

S〜M

## 実装完了状況

2026-12-20 に完了した。Antigravity が実装し、Claude Code がレビューと取り込みを担当した。検証結果は 945 件成功・1 件スキップである。

- Worker の `GET /health` は、メソッドの検査の直後、`url` クエリと HMAC の検査より前に置いた。上流へのリクエストはせず、固定の応答だけを返す
- `checkProxyReachability` は `bin/healthcheck.ts` の独立した関数にし、`runConfigHealthchecks` は変えていない。`bin/summaly-server.ts` は、同期の placeholder 検査のあとに `await` で呼ぶ
- 判定は計画の表のとおりにした。エラーコードは `cause` と `AggregateError` の `errors` を深さ 4 までたどって取り出す（デュアルスタックの接続拒否に対応するため）
- レビューの判定は 1 回目で承認だった。記録のみの Low が 1 件ある。`/health` の応答本文にはサイズの上限がない。上限 5 秒のタイムアウトがあり、相手は運用者が設定した URL なので、修正は見送った
- Worker を本番に反映するには、運用者が `wrangler deploy` を実行する必要がある
- 方針からの変更はない
