# phase25.4 — コアモジュール分割と 3 層重複排除の責務整理

## 背景

機能追加の積み重ねにより、次の 2 ファイルが厚くなっている。

- `src/index.ts`（約 1,395 行）: 公開 API 型定義・`summaly()`・`tryBrowserRenderFallback`・`inFlightBrowserRenderByKey`・`logHedgeIfFired`・`logBrowserRenderIfAttempted`・Fastify プラグイン・`/embed` / `/v` ルートが同居
- `src/utils/browser-render-fallback.ts`（約 916 行）: 型定義・HMAC 署名・URL/IP ガード・ネガティブキャッシュ・予算管理・ホスト排他・直列キュー・Worker HTTP 通信が 1 ファイルに同居

また、重複排除が次の **3 層** に分散している。

1. Fastify 層: `inFlight`（`GET /` リクエスト全体、`inFlightDedup: true` 時）
2. `tryBrowserRenderFallback` 層: `inFlightBrowserRenderByKey`（`trigger` + `actualUrl`、ホスト排他**前**で共有）
3. `fetchBrowserRenderHead` 層: `inFlightByUrl`（`parsedTarget.href`、直接呼び出し時の重複排除）

phase24.6 r1 では、この層またぎの関係が見えにくかったことが、`summaly()` 直呼び時に同一 URL 重複排除が効かなくなるデグレ（D-1）の引き金になった。

## ゴール

- **外部挙動・公開 API（`built/index.d.ts`）・ログ出力・既存テストを一切変えずに**、責務単位でモジュール分割し、循環参照ゼロ・見通しの良い構造にする
- 3 層重複排除とホスト排他（`withBrowserRenderHostLock`）の役割分担・順序不変条件を `docs/knowhow/inflight-dedup-pattern.md` に図付きで明文化する

## 非ゴール

- 機能追加、挙動変更、パフォーマンスチューニング
- 公開エクスポート（`SummalyOptions` / `SummalyResult` / `summaly` / default Fastify plugin 等）の追加・削除・型変更
- SQLite テーブル定義や TOML 設定スキーマの変更
- `fetchBrowserRenderHead` の `inFlightByUrl` 撤去（直接呼び出し経路の保護として維持する）

## 設計

### Step 1: `src/utils/browser-render-fallback.ts` の分割

`src/utils/browser-render/` 配下に責務別の小モジュールを切り出し、既存の `src/utils/browser-render-fallback.ts` は互換 barrel（re-export のみ）として維持する。

- `src/utils/browser-render/types.ts` — 設定・結果・ログ・理由 union 型と既定値定数
- `src/utils/browser-render/url-guard.ts` — `isPublicIpAddress` / `validateBrowserRenderTargetUrl` / `normalizeHost` / DNS 解決タイムアウト
- `src/utils/browser-render/negative-cache.ts` — `negativeHostCache` / SQLite store 連携 / `tempExpiresAt` 分離 / `recordBrowserRenderFetchError` / `markBrowserRenderHostUnrescuable` / `clearBrowserRenderHostStrikes`
- `src/utils/browser-render/budget-and-queue.ts` — 日次予算（`dailyUsage`）・レート制限（`rateLimitedUntil`）・ホスト排他（`withBrowserRenderHostLock`）・直列キュー（`serialQueue`）・`inFlightByUrl`
- `src/utils/browser-render/worker-client.ts` — `generateBrowserRenderSignature` / `executeRenderRequest` / `fetchBrowserRenderHead` / `logBrowserRenderFailure`

依存方向は一方向（`types` ← `url-guard` / `negative-cache` / `budget-and-queue` ← `worker-client` ← `browser-render-fallback.ts`）とし、`resetBrowserRenderState()` は状態を持つ各モジュールの `reset*()` をまとめて呼ぶ。

※ 既存テストや `src/index.ts` が import している `@/utils/browser-render-fallback.js` の公開面を完全に保つ。

### Step 2: `src/index.ts` からの責務分離

挙動を変えずに以下を切り出す。

- `src/browser-render-orchestrator.ts`（仮）: `shouldRenderAfterFetchError` / `hasRichContent` / `cloneSummalyResult` / `inFlightBrowserRenderByKey` / `tryBrowserRenderFallback` / `recordBrowserRenderOutcome`
- `src/fastify-loggers.ts`（仮）: `logHedgeIfFired` / `logBrowserRenderIfAttempted`
- `src/index.ts`: 公開型・`summaly()`・Fastify プラグイン配線・再 export（`shouldRenderAfterFetchError` 等、既存 import 元の互換を維持）

### Step 3: 3 層重複排除・排他の図解ドキュメント化

`docs/knowhow/inflight-dedup-pattern.md` に以下を追記する。

- 3 層重複排除（Fastify `inFlight` → `tryBrowserRenderFallback` `inFlightBrowserRenderByKey` → `fetchBrowserRenderHead` `inFlightByUrl`）と `withBrowserRenderHostLock` の mermaid フロー図
- 守るべき順序不変条件（「同一 URL 共有はホスト排他より前」「同一ホスト排他は判定記録完了まで保持」「`fetchBrowserRenderHead` 直接呼び出しでも `inFlightByUrl` を残す理由」）

## 実装ステップ

1. リファクタ前の `built/index.d.ts` を `/tmp/index.d.ts.before` に控え、ベースライン（全テスト通過）を確認
2. `src/utils/browser-render/` への分割と `src/utils/browser-render-fallback.ts` の barrel 化（純粋なコード移動のみ）
3. `src/index.ts` から `browser-render-orchestrator.ts` / `fastify-loggers.ts` を切り出し（純粋なコード移動のみ）
4. `docs/knowhow/inflight-dedup-pattern.md` に 3 層重複排除とホスト排他の図・不変条件を追記
5. `built/index.d.ts` の前後差分を確認し、破壊的差分がないことを検証

## 検証

- `pnpm typecheck`
- `pnpm eslint`（`comment-hygiene`・`import/order`・循環 import がないこと）
- `pnpm build`
- `diff -u /tmp/index.d.ts.before built/index.d.ts`（公開 API に意図しない変更がないこと）
- `SKIP_NETWORK_TEST=true pnpm test`（既存 1067+ 件がテスト変更なしでそのまま通ること）

## 前提・依存

- `phase25.2`（`proxy-fallback`）や `phase25.3`（`browser-render` 施策 B）と触るファイルが重なるため、単独ブランチで進める
- 25.3 の施策 B を大きく入れる前に完了させておくと変更が安全になる

## サイズ見積もり

M（純粋な移動のため 1 セッションで完結可能。レビュー時の差分確認を容易にするため、Step 2 と Step 3 でコミットを分ける）

## 運用者の作業

なし（内部リファクタのみ。通常の更新・再起動で反映される）。
