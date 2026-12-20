# summaly Browser Run Fallback Worker (`tools/cf-browser-worker`)

SPA のように初期 HTML へ OGP を含めないページ（thin summary）に対してのみ、Cloudflare Browser Run の `quickAction("content")` を使ってメタデータタグを抽出・返却する独立 Worker です。

## 設計の要点

- **`waitForSelector` は使いません**: 実機計測で OGP 不在ページが `timeout: 5000` でも約 10.7 秒消費して `422` (code `6002`) となり HTML が返らないことを確認したため、`gotoOptions: { waitUntil: "domcontentloaded" }` のみを使います。
- **生 `<head>` の 256 KiB 切り詰めはしません**: 一部サイトの `<head>` は 207〜390 KiB あり、インライン `<script>` の後ろ（~125 KiB 付近）に `og:title` が置かれます。代わりに HTML 全体から `<title>`・`<meta>`・アイコン / canonical / oEmbed / ActivityPub 系の `<link>`・`<script type="application/ld+json">` だけを抜き出し、抽出結果に `MAX_HEAD_BYTES`（既定 128 KiB）の上限をかけます。
- **日次ブラウザ時間の上限 (Durable Objects SQLite)**: UTC 日付ごとに `X-Browser-Ms-Used` を合算し、既定 `480` 秒（Free プラン枠 600 秒/日の 80%）を超えたら `429` を返します。
- **認証と URL ガード**: `tools/cf-proxy-worker/` と同じ HMAC-SHA256 (`x-summaly-sig` / `x-summaly-ts`、message `${url}\n${ts}`、±5 分窓、定数時間比較) を用い、`https:` 以外・userinfo 付き・プライベート IP リテラル・内部ホスト名を `403` で拒否します。

## エンドポイント

### `GET /health`

無認証の疎通確認用エンドポイントです。秘密値や環境変数は含めません。

```json
{ "ok": true, "service": "summaly-browser" }
```

### `GET /render?url=<encoded>`

必須ヘッダ:
- `x-summaly-sig`: HMAC-SHA256 hex（`${targetUrl}\n${ts}` を `SHARED_SECRET` で署名）
- `x-summaly-ts`: Unix ミリ秒

成功応答 (`200`):

```json
{
  "status": 200,
  "final_url": "https://example.com/page",
  "head_html": "<!DOCTYPE html><html><head>\n<meta property=\"og:title\" content=\"...\">\n</head><body></body></html>",
  "browser_ms": 2150
}
```

`429` 応答は本文の `error` で区別します:
- `{ "error": "daily_limit_exceeded", "used_ms": 481000, "limit_ms": 480000, "utc_date": "2026-05-15" }` — 日次上限到達
- `{ "error": "rate_limited", "retry_after_sec": 10 }` — 一時的なレート制限（Free プランの 1 req/10s 等）

## デプロイ手順（参考）

> 注意: Cloudflare Workers Free プランの Browser Run は **1 日 10 分 (600 秒)**、Quick Actions は **1 リクエスト / 10 秒** の制限があります。`wrangler.toml` の `compatibility_date` は `quickAction` 対応の `2026-03-24` 以降（既定 `2026-04-01`）を維持してください。

```bash
cd tools/cf-browser-worker
npm install
npx wrangler secret put SHARED_SECRET
npx wrangler deploy
```

デプロイ後、summaly 側で以下を設定します:

```toml
[scraping.browser_render]
enabled = true
url = "https://summaly-browser.<your>.workers.dev"
# secret は環境変数 SUMMALY_BROWSER_RENDER_SECRET で渡すことを推奨
```

## ローカルテスト・型チェック

リポジトリルートから実行できます:

```bash
pnpm vitest run tools/cf-browser-worker/test/worker.test.ts
```

型チェック（`tools/cf-browser-worker` で依存インストール済みの場合）:

```bash
cd tools/cf-browser-worker && npm run typecheck
```
