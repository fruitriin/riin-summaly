# summaly outbound proxy worker (phase12.1)

> 状態: **本番稼働中** (2026-05-06 GO 確定 + followup #1〜#4 で本番救援動作確認済み)
> 用途: Vultr Tokyo の outbound IP では amazon.co.jp が UA 関係なく 500 を返す問題（[knowhow/outbound-ip-reputation.md](../../docs/knowhow/outbound-ip-reputation.md)）を、Cloudflare Workers Free 経由のアウトバウンド proxy で救援。

## 本フェーズの位置づけ

phase12.1 [Plan](../../docs/plans/phase12.1-cf-workers-proxy-fallback.md) は **完了**。本 Worker は本番運用中で、`amzn.asia` 短縮 URL / 長 query 付き / bare hostname など全 URL バリエーションで Amazon 商品ページ取得が通る状態。

新規導入時の手順 (デプロイ + 認証セットアップ + 動作確認) は下記の各セクションを参照。

## 構成

```
tools/cf-proxy-worker/
├── package.json     — wrangler / workers-types のみ。**summaly 本体の package.json には影響しない**
├── tsconfig.json    — Workers 専用 (lib: ES2022, types: workers-types)
├── wrangler.toml    — Free プラン用設定 + MAX_BODY_BYTES / TIMESTAMP_WINDOW_MS env vars
├── src/index.ts     — HMAC 検証 + HTTPS 限定手動リダイレクト追跡 + fetch 透過
├── sign.mjs         — curl テスト用の HMAC 署名生成スクリプト (Node std crypto)
└── README.md        — 本ファイル
```

`tools/` ディレクトリは summaly のルート `package.json` の `files: ["built", "data", "LICENSE"]` 対象外なので、**npm publish には含まれない**（summaly を `npm install` する利用者は影響を受けない）。

## デプロイ手順 (オーナー実行)

### 0. 前提

- Cloudflare アカウント（無料）が必要。アカウント作成 → wrangler ログイン:
  ```bash
  npx wrangler login
  ```

### 1. 依存インストール

リポジトリルートで:

```bash
cd tools/cf-proxy-worker
npm install   # pnpm から workspaces にしていないので独立 npm install
```

### 2. 共有シークレット設定

```bash
# 適当に強いシークレットを生成
SECRET=$(openssl rand -hex 32)

# Worker に設定（ローカルには保存しない）
echo "$SECRET" | npx wrangler secret put SHARED_SECRET
```

このシークレットは後で summaly 側にも `SUMMALY_PROXY_SECRET` 環境変数で渡す。`.env` 等に保存して紛失しないこと。

### 3. デプロイ

```bash
npx wrangler deploy
```

成功すると `https://summaly-proxy.<your-account>.workers.dev` のような URL が出る。これを以降の検証で使う。

## デプロイ後の疎通確認

1. 無認証のヘルスチェック:
   ```bash
   WORKER_URL="https://summaly-proxy.<your>.workers.dev"
   curl -sS "${WORKER_URL}/health"
   # → {"ok":true,"service":"summaly-proxy"}
   ```
2. 署名付きリクエストでの取得確認:
   ```bash
   export SHARED_SECRET="<wrangler secret put した値>"
   node sign.mjs "https://www.amazon.co.jp/dp/B0C4LRBFX6" "$WORKER_URL"
   # 内容を目視確認した上で実行
   node sign.mjs "https://www.amazon.co.jp/dp/B0C4LRBFX6" "$WORKER_URL" | bash | head -c 2000
   ```
   > ⚠️ `| bash` で実行する前に、必ず生成された curl コマンドの内容を確認すること。

- `403 + forbidden` のみ返る場合は `wrangler tail` でログを確認し、HMAC シークレットやタイムスタンプのズレを確認する。
- 過去の GO/NO-GO 実験記録（phase12.1）は [docs/plans/phase12.1-cf-workers-proxy-fallback.md](../../docs/plans/phase12.1-cf-workers-proxy-fallback.md) を参照。

## 動作確認 (`wrangler dev` ローカル実行)

デプロイ前にローカルでも動作確認できる:

```bash
cd tools/cf-proxy-worker
echo "test-secret" | npx wrangler secret put SHARED_SECRET --local  # ローカル secret
npx wrangler dev    # http://localhost:8787 で起動

# 別ターミナルで
export SHARED_SECRET="test-secret"
node sign.mjs "https://www.example.com/" "http://localhost:8787" | bash
```

## セキュリティ防衛層 (整理)

オープンプロキシ化を防ぐため、以下を多層で適用:

1. **HTTPS 限定（リダイレクト各ホップ含む）** — `target.protocol !== 'https:'` は 403。リダイレクトは手動で最大 5 ホップまで追い、各ホップで `https:` を検証（なおプライベート IP 宛ての接続遮断は Cloudflare Workers ランタイム側が担保）
2. **HMAC-SHA256 + 共有シークレット** — `target_url\ntimestamp` を署名。秘密鍵を知らないと有効リクエストを作れない
3. **タイムスタンプ窓 ±5 分** — replay 攻撃の有効期間を 5 分に限定
4. **受信ボディ上限** — `MAX_BODY_BYTES` (デフォルト 5 MiB)、巨大ファイル送り込み防止
5. **定数時間比較** — HMAC 検証でタイミング攻撃を防ぐ
6. **403 で詳細を返さない** — attacker に情報を与えない（理由は Worker のログに残るだけ）

> 旧設計にあった Worker 側 `ALLOWED_DOMAINS` および summaly 側 `[scraping.proxy].domains` は hedged race 移行 (phase18.1) に伴い撤廃されました。シークレット漏洩時は `wrangler secret put SHARED_SECRET` でローテーションしてください。

## Free プランの上限

- **100,000 req/day** — Amazon 失敗の頻度（1 日数十〜数百件と推定）から見て十分
- **10ms CPU/req** — `fetch` の subrequest 待ち時間は CPU 時間に含まれない
- **超過時の挙動**: 429 を返すだけ。**金額課金は発生しない**（Paid プランへの自動切替は無い設計）

## 型チェック

Worker の TypeScript は **メイン summaly の `pnpm typecheck` 対象外** です（独立 tsconfig + workers-types 使用）。Worker 側の型チェックは:

```bash
cd tools/cf-proxy-worker
npm install
npx tsc --noEmit
```

CI に組み込む場合は Step 2 (Worker 本実装) で別 GitHub Actions ジョブとして追加する想定。

## ヘルスチェック (`GET /health`)

summaly の起動時に proxy Worker の疎通と誤 URL 設定を早期検出するため、無認証の `GET /health` を提供しています。

- 応答: `200 OK`, `content-type: application/json`, `cache-control: no-store`, ボディ `{"ok":true,"service":"summaly-proxy"}`
- 安全性: 上流 `fetch` を行わず、秘密値・設定・バージョン・環境変数は一切返しません
- 既存デプロイの更新: `/health` が無い旧 Worker を稼働させている場合は、最新コードで `npx wrangler deploy` を実行してください（未更新のままでも summaly 側は 404/403 を警告のみで継続起動します）

## 監視 / ログ

```bash
# リアルタイムログ
npx wrangler tail

# 過去ログ (Workers Analytics)
# https://dash.cloudflare.com/<account>/workers-and-pages/view/summaly-proxy
```

## 関連

- [docs/plans/phase12.1-cf-workers-proxy-fallback.md](../../docs/plans/phase12.1-cf-workers-proxy-fallback.md) — Plan
- [docs/knowhow/cf-workers-outbound-proxy.md](../../docs/knowhow/cf-workers-outbound-proxy.md) — Worker 設計と運用知見 (followup #1〜#5)
- [docs/knowhow/amazon-url-normalization.md](../../docs/knowhow/amazon-url-normalization.md) — Amazon URL 正規化と短縮 URL 対応
- [docs/knowhow/outbound-ip-reputation.md](../../docs/knowhow/outbound-ip-reputation.md) — 背景となる Vultr/Amazon 問題の実証データ
- [docs/knowhow/bot-block-ua-retry.md](../../docs/knowhow/bot-block-ua-retry.md) — phase11.9 (UA レイヤ救援) の知見
