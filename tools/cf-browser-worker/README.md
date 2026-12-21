# summaly Browser Run Fallback Worker (`tools/cf-browser-worker`)

SPA のように初期 HTML へ OGP を含めないページ（thin summary）や条件を満たす取得エラーで終わったページに対してのみ、Cloudflare Browser Run の `quickAction("content")` を使ってメタデータタグを抽出・返却する独立 Worker です。

## 設計の要点

- **`waitForSelector` は使いません**: 実機計測で OGP 不在ページが `timeout: 5000` でも約 10.7 秒消費して `422` (code `6002`) となり HTML が返らないことを確認したため、`gotoOptions: { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS }`（既定 `10000` ms）のみを使います。
- **生 `<head>` の 256 KiB 切り詰めはしません**: 一部サイトの `<head>` は 207〜390 KiB あり、インライン `<script>` の後ろ（~125 KiB 付近）に `og:title` が置かれます。代わりに HTML 全体から `<base href>`・`<title>`・`<meta>`・アイコン / canonical / oEmbed / ActivityPub 系の `<link>`・`<script type="application/ld+json">` だけを抜き出し、抽出結果に `MAX_HEAD_BYTES`（既定 128 KiB）の上限をかけます。
- **予約制の日次ブラウザ時間上限 + 同時実行制限 (Durable Objects SQLite)**: `/reserve` で見積もり時間（`min(GOTO_TIMEOUT_MS, 日次上限)`）を原子的に先行加算し、同時実行数（`MAX_CONCURRENCY`、既定 `2`）を制限します。描画完了後に `/finalize` で実測 `X-Browser-Ms-Used` との差分を補正します。`/reserve` 障害時は `503 quota_unavailable` で fail-close し、`/finalize` 障害時は描画結果を捨てずにログのみ残します。
- **認証と URL ガード**: `POST /render` で JSON ボディ `{"url": "<対象 URL>"}`（`content-type: application/json`、上限 8 KiB）を受け取り、生バイト列に対する HMAC-SHA256 (`x-summaly-sig` / `x-summaly-ts`、message `${ts}\n${rawBody}`、±5 分窓、定数時間比較) を JSON パース前に検証します。`GET /render` とクエリ付き要求は対象 URL のログ混入を防ぐため `403` で拒否します。`https:` 以外・userinfo 付き・プライベート IP / 予約域リテラル（`ipaddr.js` 2.4.0 と一致）・内部ホスト名を `403` で拒否します。

## セキュリティ上の既知の制限

- **リプレイ防止なし**: 署名は `±5` 分の時刻窓内で同じ URL に対して再送できます（nonce 検証なし）。
- **日次枠の枯渇リスク**: 署名付きで異なる URL を大量に送信されると、日次ブラウザ時間枠（既定 `480` 秒）を使い切られ得ます。`SHARED_SECRET` を厳重に管理し、summaly 側でのみ保持してください。
- **`final_url` と Browser Run 遷移先の制限**: `x-browser-final-url` ヘッダが実際に返るかは未確認です。ヘッダと `meta.finalUrl` のどちらも返らない場合は要求 URL を `final_url` として返します。返ってきた値が URL ガードを通らない場合は `head_html` を返さず `502 final_url_rejected` を返しますが、Browser Run 内部でのリダイレクト / JS 遷移先そのものを Worker 側から事前制限することはできません。

## 環境変数（`wrangler.toml` `[vars]`）

| 変数名 | 説明 | 既定値 |
|:--|:--|:--|
| `TIMESTAMP_WINDOW_MS` | 署名タイムスタンプ許容窓（ms） | `300000` |
| `DAILY_BROWSER_SECONDS` | UTC 日ごとのブラウザ時間上限（秒） | `480` |
| `MAX_HEAD_BYTES` | 抽出後 HTML の最大バイト数 | `131072` |
| `GOTO_TIMEOUT_MS` | `quickAction` の `gotoOptions.timeout`（ms）。1 回の予約時間としても使用 | `10000` |
| `MAX_CONCURRENCY` | DO 側で許可する同時描画数 | `2` |

## エンドポイント

### `GET /health`

無認証の疎通確認用エンドポイントです。秘密値や環境変数は含めません。

```json
{ "ok": true, "service": "summaly-browser" }
```

### `POST /render`

対象 URL が Cloudflare の Workers Logs (`$workers.event.request.url`) などに記録されないよう、JSON ボディのみで受け取ります（`GET /render` とクエリ付き要求は `403`）。

必須ヘッダ:
- `content-type: application/json`
- `content-length`: ボディのバイト長（最大 `8192` バイト）
- `x-summaly-sig`: HMAC-SHA256 hex（`${ts}\n` + ボディの生 UTF-8 バイト列を `SHARED_SECRET` で署名）
- `x-summaly-ts`: Unix ミリ秒

リクエストボディ:

```json
{ "url": "https://example.com/page" }
```

成功応答 (`200`):

```json
{
  "status": 200,
  "final_url": "https://example.com/page",
  "head_html": "<!DOCTYPE html><html><head>\n<meta property=\"og:title\" content=\"...\">\n</head><body></body></html>",
  "browser_ms": 2150
}
```

主なエラー応答:
- `403` `forbidden` — メソッド不正 / 認証失敗 / 期限切れ / 要求 URL がガード違反。クエリ付き・未知のパスの要求はログを出さずに拒否する（Workers Logs がログの各行にリクエスト URL を付けるため）
- `429` `{ "error": "daily_limit_exceeded", "used_ms": 481000, "limit_ms": 480000, "utc_date": "2026-05-15" }` — 日次上限到達（または上流の明確な日次時間上限エラー）
- `429` `{ "error": "rate_limited", "retry_after_sec": 10 }` — 同時実行上限・一時的レート制限・分類不能な上流 429（誤って当日停止させないよう保守的にこちらへ倒す）
- `502` `{ "error": "final_url_rejected", "reason": "...", "browser_ms": 1200 }` — 応答の最終 URL がガード違反（`head_html` は返さない）
- `502` `{ "error": "browser_render_failed", ... }` — 描画失敗
- `503` `{ "error": "quota_unavailable" }` — Durable Objects `/reserve` 障害（fail-close）

## デプロイ手順（参考）

> 注意: Cloudflare Workers Free プランの Browser Run は **1 日 10 分 (600 秒)**、Quick Actions は **1 リクエスト / 10 秒** の制限があります（Paid プランは月 10 時間込み・超過 `$0.09`/時間、2026-12 時点）。`wrangler.toml` の `compatibility_date` は `quickAction` 対応の `2026-03-24` 以降（既定 `2026-04-01`）を維持してください。初回デプロイ時は `wrangler.toml` の Durable Objects SQLite migration (`v1`, `new_sqlite_classes = ["BrowserQuotaDO"]`) が自動適用されます。

```bash
cd tools/cf-browser-worker
npm install
npx wrangler login                          # 初回のみ
SECRET=$(openssl rand -hex 32)
echo "$SECRET" | npx wrangler secret put SHARED_SECRET
npx wrangler deploy
curl -sS "https://summaly-browser.<your>.workers.dev/health"
```

summaly との間の呼び出し方（`POST /render` と JSON ボディ）を変えたときは、Worker を先にデプロイし、すぐあとに summaly を更新する。その間、古い summaly からの描画要求は 403 になる。切り戻すときは、summaly と Worker を両方そろえて戻す。`[observability.traces]` は有効にしない（fetch のスパンの属性に URL が入りうる）。

デプロイ後、summaly 側で以下を設定します（`url` はオリジンのみ、パス・クエリ不可）:

```toml
[scraping.browser_render]
enabled = true
url = "https://summaly-browser.<your>.workers.dev"
# secret は環境変数 SUMMALY_BROWSER_RENDER_SECRET で渡すことを推奨
```

## ローカルテスト・型チェック

リポジトリルートから実行できます（`pnpm typecheck` にも組み込まれています）:

```bash
pnpm typecheck
pnpm exec vitest run tools/cf-browser-worker/test/worker.test.ts
```
