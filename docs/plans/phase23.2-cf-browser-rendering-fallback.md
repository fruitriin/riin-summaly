# phase23.2 — Cloudflare Browser Rendering フォールバック（fail mode I / SPA 動的 OGP 対策、デフォルト無効）

## 背景

`react-helmet` / `vue-meta` 等でクライアント側 JS 実行後にしか `<meta property="og:...">` を生成しない SPA サイト（fail mode I）は、HTML スクレイプや `curl_cffi` だけでは `title` / `description` / `thumbnail` が空の thin レスポンスになる。

[phase15.1-playwright-fallback.md](phase15.1-playwright-fallback.md) では自前 VPS 上での Playwright 実行を検討していたが、Vultr VPS に常駐 Chromium を載せるとメモリ要件・ゾンビプロセス管理・セキュリティ隔離の負担が大きい。
一方、すでに運用中の Cloudflare Workers には **Cloudflare Browser Rendering（Workers binding / REST API、無料枠 10 分/日）** があり、VPS のメモリ消費ゼロ・サンドボックス隔離済み環境で `<head>` だけを描画して返却できる。

## ゴール

- **デフォルト無効（`[scraping.browser_render].enabled = false`）** のオプトイン最終フォールバックとして、Cloudflare Browser Rendering 経由で JS 実行後の `<head>` HTML（または抽出済み OGP JSON）を取得できる経路を追加する
- **無料枠を枯渇させない厳格な発火ゲート**: 通常の hedged race では発火させず、**他経路が 200 を返したが `isThinSummary === true`（OGP・title ともに欠損の SPA シェル）だった場合のみ** 1 回だけ起動する設計にする
- 日次コール数上限 (`dailyLimit`) とホスト単位ネガティブキャッシュで課金・クォータ超過を構造的に防止する

## 非ゴール

- 通常の HTML サイトや bot block（403 / 500）サイトへの無差別適用（それらは既存 4 経路＋phase23.1 の責務）
- ページ全体のスクリーンショット取得やフル DOM スクレイピング（`<head>` 内メタ抽出のみ）
- Paid プランへの自動課金が発生する運用（無料枠内＋summaly 側 `dailyLimit` ハードキャップで制御）

## 設計詳細

### 1. Worker 側エンドポイント (`tools/cf-browser-worker/` または既存 `tools/cf-proxy-worker/` 拡張)
- 既存 `tools/cf-proxy-worker/` の HMAC-SHA256 認証＋±5 分タイムスタンプ窓＋`https:` 限定をそのまま流用
- 専用エンドポイント（例: `GET /render?url=<encoded>`）または独立 Worker `tools/cf-browser-worker/`（既存 proxy Worker の Free プラン制限・デプロイ頻度と分離するなら独立 Worker 推奨）
- **Worker 側の日次上限強制（summaly 再起動耐性）**:
  - summaly 側の in-memory `dailyLimit` カウンタはプロセス再起動で 0 に戻るため、**Worker 側にも Cloudflare KV（または Durable Object）による UTC 日付キー (`quota:YYYY-MM-DD`, TTL 48h) の日次カウンタ** を持たせ、上限超過時は HTTP 429 で確実に遮断する
  - ※Workers Rate Limiting binding は 10 秒 / 60 秒の短期窓専用であり日次上限には使えないため採用しない。KV の現行無料枠（1 日の書き込み上限回数）は Step 1 の GO/NO-GO 時点で最新仕様を実測確認する
- 描画の軽量化（無料枠のブラウザ時間消費を最小化）:
  - 画像・フォント・動画・広告・アナリティクス等の不要リソースを `page.setRequestInterception` で abort（HTML + script + XHR/fetch のみ許可）
  - `waitUntil: 'domcontentloaded'` + `<meta property="og:title">` 出現待ち（最大 5 秒タイムアウト）
  - 取得するのは **`document.head.outerHTML` のみ**（最大 256 KiB）とし、JSON で `{ status, final_url, head_html }` を返却して即座にページをクローズ

### 2. summaly 側の発火条件（超限定トリガー）
- 既存の `hedgedRace` には混ぜず、**`summaly()` の `isThinSummary(summary) === true` 判定後** にだけ発火する後段フォールバックとする:
  1. `[scraping.browser_render].enabled === true`
  2. 対象 URL が `https:` かつプラグイン未マッチの汎用パス（または明示許可）
  3. 既存取得が HTTP 200 だったが `isThinSummary === true`（SPA シェル疑い）
  4. 日次カウンタ `< dailyLimit`（デフォルト `100` 回/日、UTC 0 時リセット）
  5. ホスト単位の「ブラウザ描画しても thin だった」ネガティブキャッシュ（TTL 24 時間）に未登録
- 描画後の `head_html` を既存の `parseGeneral()` へ流して `Summary` を生成（XSS / URL sanitize / 既存パイプラインをそのまま通す）
- 描画結果も依然として thin だった場合はネガティブキャッシュへ登録し、同じ非 OGP サイトで無料枠を浪費しない

### 3. 設定スキーマ (`config.example.toml` / `bin/config-loader.ts` / `bin/healthcheck.ts`)
```toml
[scraping.browser_render]
# SPA (JS 動的 OGP 注入 / fail mode I) 向け Cloudflare Browser Rendering フォールバック。
# 通常経路が HTTP 200 + thin (OGP 欠損) の場合のみ発火する。未利用なら enabled = false のまま。
enabled = false
url = "https://summaly-browser.<your>.workers.dev"
# secret は環境変数 SUMMALY_BROWSER_RENDER_SECRET 経由が推奨
timeoutMs = 15000
dailyLimit = 100
```

## 実装ステップ

### Step 1: GO/NO-GO 実機検証 (S)
- [ ] Cloudflare Browser Rendering の現行無料枠・利用条件、**Cloudflare KV の最新無料枠（日次書き込み回数上限）**、および代表 SPA サイト 2〜3 件での `<head>` 取得所要時間（1〜3 秒で収まるか）を確認

### Step 2: Worker 実装 (`tools/cf-browser-worker/`) (M)
- [ ] HMAC 認証＋**KV（または Durable Object）による Worker 側日次上限強制**＋リソース遮断（画像/フォント/動画ブロック）＋`<meta property="og:title">` 待機＋`head_html` 返却の Worker を実装
- [ ] `README.md` / `wrangler.toml` 整備・`tsc --noEmit` 通過

### Step 3: summaly 本体への後段フォールバック統合 (M)
- [ ] `src/utils/browser-render-fallback.ts` 実装（ローカル日次上限カウンタ・ネガティブキャッシュ・HMAC 署名・`maxSize` ガード）
- [ ] `src/index.ts` の `isThinSummary` 経路にオプトイン統合
- [ ] `bin/config-loader.ts` / `bin/healthcheck.ts` / `config.example.toml` / `docs/deploy-examples/` 更新

### Step 4: テスト・ドキュメント・`phase15.1` 取り下げ・品質ゲート (S〜M)
- [ ] `test/browser-render-fallback.test.ts` 追加（thin 時のみ発火・非 thin 時は非発火・`dailyLimit` 超過時スキップ・Worker 429 応答の扱い・ネガティブキャッシュ・HMAC 署名・`enabled=false` 無影響）
- [ ] [phase15.1-playwright-fallback.md](phase15.1-playwright-fallback.md) に「phase23.2 で代替済み・取り下げ」を明記し、`TODO.md` からも取り下げ・アーカイブへ移動する
- [ ] `docs/SETUP.md` / `docs/knowhow/spa-dynamic-ogp-unfixable.md` / `CHANGELOG.md` 更新
- [ ] 全検証通過

## 検証

- 通常 OGP 付き HTML では `browser_render` が一切呼ばれないこと
- 空 `<head>` の SPA シェル HTML に対してのみ `browser_render` が 1 回呼ばれ、描画後 `<head>` から OGP が抽出されること
- `dailyLimit` 到達後およびネガティブキャッシュ HIT 時は外部リクエストが発生しないこと

## サイズ見積もり

M〜L（Step 1 の GO/NO-GO 確認後、Step 2 と Step 3-4 の 1〜2 セッション）
