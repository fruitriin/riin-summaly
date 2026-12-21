# phase25.2 — `cf-proxy-worker` のセキュリティ・プライバシー水準を `cf-browser-worker` と揃える

## 背景

`tools/cf-browser-worker` は phase24.4（`ipaddr.js` 2.4.0 と予約 IP 域を一致させる `url-guard.ts` + 自動突合テスト）と phase24.5（対象 URL を `POST` JSON ボディへ移し、Workers Logs の `$workers.event.request.url` に対象 URL を残さない）で防御・プライバシー水準を引き上げた。

一方、`tools/cf-proxy-worker/src/index.ts` と `src/utils/proxy-fallback.ts` は次の点で差が残っている。

- **クエリに対象 URL を載せている**: `GET /?url=<encoded>` のため、Workers Logs を有効化した際や Cloudflare のリクエストログで対象 URL（クエリ含む）が記録されうる。`forbidden()` も常に `console.log('[forbidden]', reason)` を出している
- **URL / IP ガードが弱い**: 初期 URL・リダイレクトホップともに `target.protocol !== 'https:'` のみで、userinfo 拒否・内部ホスト名拒否・予約 IP 域チェック（`ipaddr.js` 相当）が Worker 側にない（Workers ランタイム側の遮断任せ）
- **検証体制が本体と分離**: `tools/cf-proxy-worker/tsconfig.json` はルートの `pnpm typecheck` に含まれておらず、Worker 単体テストもまだない
- **ドキュメントの陳腐化**: `tools/cf-proxy-worker/README.md` に phase12.1 時点の GO/NO-GO 実験手順や撤退手順、「`pnpm typecheck` 対象外」の記述が残っている

## ゴール

- `tools/cf-proxy-worker` と `src/utils/proxy-fallback.ts` の呼び出し方式・プライバシー保護・URL / IP ガード・型チェック・テスト体制を `tools/cf-browser-worker` と同水準に揃える
- `GET /health` の無認証固定応答は既存どおり維持する

## 非ゴール

- `cf-proxy-worker` と `cf-browser-worker` の Worker 統合（責務・レート制限・デプロイ単位は分離のまま）
- `cf-proxy-worker` の透過プロキシ仕様（Forwarded UA・リダイレクト最大 5 ホップ・受信ボディ上限 5 MiB）の変更
- nonce リプレイ防止の追加（±5 分時刻窓で `cf-browser-worker` と揃える）

## 設計

### 1. `POST /fetch` + JSON ボディ生バイト署名への移行

- エンドポイントを `GET /?url=<encoded>` から **`POST /fetch`** + JSON ボディ `{"url": "<対象 URL>"}` へ変更する（互換のため `GET /?url=...` は残さない）
- 必須ヘッダ:
  - `content-type: application/json`
  - `content-length`: 整数・上限 `8192` バイト（宣言長と実ストリーム長の二重チェック、`cf-browser-worker` と同方式）
  - `x-summaly-ts`: Unix ミリ秒（±5 分窓）
  - `x-summaly-sig`: HMAC-SHA256 hex（`${ts}\n` + ボディ生 UTF-8 バイト列を `SHARED_SECRET` で署名、JSON 解釈前に定数時間比較）
  - `x-summaly-forward-ua`: 任意（省略時は既存既定 UA）
- `GET /` やクエリ付き要求、未知のパスは `forbiddenWithoutLog()`（`console.log` を 1 行も出さずに `403`）で拒否する
- `wrangler.toml` に `[observability]` 方針をコメントで明記する（`invocation_logs = false`、`[observability.traces]` は有効にしない）

### 2. URL / IP ガードのパリティ導入

- `tools/cf-browser-worker/src/url-guard.ts` と同じ仕様の `tools/cf-proxy-worker/src/url-guard.ts` を配置する（`https:` 限定、userinfo 拒否、内部ホスト名拒否、`ipaddr.js` 2.4.0 の全予約 IPv4/IPv6 域・IPv4-mapped IPv6 拒否）
- 初期 URL と手動リダイレクトの各ホップ（最大 5 回）の両方で `validateTargetUrl()` を通す
- **重複防止の検討**: 実装時に、`cf-browser-worker` と `cf-proxy-worker` が別 `package.json`（Wrangler 独立ビルド）のためコピー＋共通突合テストで持つか、相対 import 可能かを検証して確定する

### 3. summaly 側・ツール・テスト・ドキュメント更新

- `src/utils/proxy-fallback.ts`: `viaProxyWorker()` を `POST /fetch` + JSON ボディ署名送信に変更。`generateHmacSignature()` の署名インタフェースを `${ts}\n` + 生ボディに更新（または新関数へ切替）
- `tools/cf-proxy-worker/sign.mjs`: POST ボディ署名方式（`-X POST`・`content-type`・`content-length`・JSON ボディ）の curl コマンド生成に更新
- `package.json`: `typecheck` スクリプトに `tsc --noEmit -p tools/cf-proxy-worker/tsconfig.json` を追加
- テスト:
  - `tools/cf-proxy-worker/test/worker.test.ts`: 認証（正常・署名不一致・期限切れ・`content-type` 不正・`content-length` 欠落/不一致・8 KiB 超過）、`GET /` とクエリ付き要求がログ出力ゼロで `403` になること、`GET /health` が `200` 固定応答であること、初期 URL / リダイレクト先が予約 IP・非 `https:`・userinfo のとき `403` で上流 `fetch` しないこと、ログに対象 URL・署名・secret が出ないこと
  - `test/proxy-fallback.test.ts`: モック Worker が `POST /fetch` 生ボディ署名で検証し、リクエスト URL・ヘッダーに対象 URL が含まれないこと
  - `test/formal-browser-render-ip-guard.test.ts` または新規突合テスト: `ipaddr.js` の `SpecialRanges` 境界値で `cf-proxy-worker` の `validateTargetUrl` と summaly 側 `isPublicIpAddress` が一致すること
- ドキュメント: `tools/cf-proxy-worker/README.md` から phase12.1 完了済みの GO/NO-GO 実験手順・撤退手順・旧「`pnpm typecheck` 対象外」を整理し、デプロイ順（Worker 先行 → summaly 更新）を明記。`docs/SETUP.md` の proxy セクション（セキュリティ説明）も同期

## 実装ステップ

1. `tools/cf-proxy-worker/src/url-guard.ts` 追加と `src/index.ts` の `POST /fetch`・生ボディ署名・`forbiddenWithoutLog`・各ホップ検証への移行
2. `tools/cf-proxy-worker/wrangler.toml` / `sign.mjs` / `tsconfig.json` 更新、`package.json` の `typecheck` 組み込み
3. `src/utils/proxy-fallback.ts` を `POST /fetch` + 生ボディ署名送信へ更新
4. Worker 単体テスト・`test/proxy-fallback.test.ts`・`SpecialRanges` 突合テストを追加・更新
5. `tools/cf-proxy-worker/README.md`・`docs/SETUP.md`・`CHANGELOG.md`（unreleased）を更新

## 検証

- `pnpm typecheck`（`tools/cf-proxy-worker` を含む）
- `pnpm eslint`
- `pnpm build`
- `SKIP_NETWORK_TEST=true pnpm test`

## 前提・依存

- 参照実装: phase24.4 / phase24.5（`tools/cf-browser-worker`）
- `cf-proxy-worker` の既存機能・`/health` チェック（phase16.6）に影響しないこと

## サイズ見積もり

M（1 セッションで完結可能）

## 運用者の作業

破壊的なプロトコル変更（`GET /?url=...` → `POST /fetch` JSON ボディ）のため、**次の順序で反映する**。

1. `cd tools/cf-proxy-worker && npx wrangler deploy`（Worker 先行）
2. 直後に summaly 本体を更新・再起動

切替中の短い間だけ旧 summaly からの proxy 要求は `403` になり、hedged race の他経路へフォールバックする。切り戻すときは summaly と Worker の両方をそろえて戻す。
