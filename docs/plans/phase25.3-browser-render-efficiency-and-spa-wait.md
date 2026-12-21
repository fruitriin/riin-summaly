# phase25.3 — Browser Run の救済率と無料枠コストの両立（Step 0 実測ゲート付き）

## 背景

phase23.2 Step 1 の実機計測により、`waitForSelector` は OGP 不在ページで約 10.7 秒を消費したうえで `422`（code `6002`、HTML なし）となるため不採用とし、現在は `gotoOptions: { waitUntil: "domcontentloaded", timeout: 10000 }` のみで運用している。

運用とログ蓄積（phase24.7）が進むと、次の 2 点に改善余地がある。

1. **遅延描画 SPA の取りこぼし**: `domcontentloaded` 時点ではまだ `<meta property="og:...">` を挿入しておらず、直後の非同期スクリプトで注入する SPA が `unrescuable` になる可能性
2. **静的薄口サイトの初回コスト**: OGP を一切出さない静的薄口サイトに対して、初回描画の 2〜3 秒（および取得エラー側・全体の予算）を消費する無駄

ただし、推測で待機時間を伸ばしたり判定を絞ったりすると、平均 `browser_ms` の悪化や本来救えたホストの取りこぼし（偽陰性）につながるため、**本番実測を GO/NO-GO ゲート** にして裏づけのある施策だけを入れる。

## ゴール

- Step 0 の本番ログ実測で、(1) 遅延描画 SPA の比率、(2) 静的薄口の無駄消費比率、を数値で確定する
- 効果が確認された施策だけ（施策 A: 条件付き短待機、施策 B: 軽量 SPA シェル判定）を最小変更で実装する。効果が薄い・リスクが高い場合は NO-GO として見送る

## 非ゴール

- `waitForSelector` の再導入（OGP 不在ページで code `6002` になるため使わない）
- 全リクエストへの無条件待機追加（平均 `browser_ms` を悪化させない）
- ページ全体のレンダリング・スクリーンショット取得

## 設計

### Step 0: 本番ログ実測・GO/NO-GO ゲート（実装前に必須）

phase24.7 反映後 1 週間分の `browser render` info ログ（phase25.1 の `pnpm analyze-logs` を活用）から次を集計・調査する。

- `trigger` × `outcome` 比率、`browser_ms` の分布（合計・平均・中央値・p95）
- `unrescuable` 上位 20 ホストの実 HTML・描画挙動を確認し、以下に分類する
  - **遅延 SPA**: `domcontentloaded` 直後は薄口だが、1〜2 秒の追加待機で OGP が出る
  - **静的薄口**: JS を実行しても OGP / 本文が出ない（ログイン画面・検索窓のみ・404 風 200 等）
  - **Bot 遮断**: Browser Run 自体が WAF で拒否されている
- `rescued` 上位 20 ホストの初期 HTML（`thin` 判定時の HTML）に共通する SPA シェルシグナル有無を確認する

GO/NO-GO 基準（目安）:
- **施策 A（条件付き短待機）**: `unrescuable` のうち遅延 SPA が有意な割合（例: 上位 20 ホスト中 3 ホスト以上、または件数ベースで 15% 以上）を占め、かつ短待機による `browser_ms` 増分が無料枠 / 予算内に収まる場合のみ GO
- **施策 B（軽量 SPA シェルシグナル）**: 静的薄口の初回描画消費が有意な割合を占め、かつ過去 `rescued` サンプルでの偽陰性率がゼロ（または許容閾値以下）の場合のみ GO

### 施策 A（条件付き短待機 — GO 時のみ）

- `waitForSelector` は使わず、Browser Run Quick Actions API が対応する短待機手段（`waitForTimeout` 等。Step 0 時点で公式ドキュメントと REST 実機計測で `X-Browser-Ms-Used` 増分とエラー挙動を確認）を検証する
- 通常ホストの `browser_ms` を悪化させない設計にする（例: Worker 環境変数で上限 1.5〜2 秒に制限し、`domcontentloaded` 時点で既に主要メタタグがある場合は追加待機しない方式が取れるか実機確認する）
- `gotoOptions.timeout` + 短待機が Worker の `GOTO_TIMEOUT_MS` および summaly 側の `timeoutMs` / DO `/reserve` 見積もり時間の内側に収まるよう整合させる

### 施策 B（軽量 SPA シェルシグナル — GO 時のみ）

- `thin` 判定時の HTML を軽量検査し、JS 描画を期待できるシグナル（空 `<div id="root">` / `#app` / `#__next` / `#nuxt`、`<noscript>` 内の JS 必須文言、`<script type="module">` やバンドル JS の存在など）を持つ場合のみ描画対象にする判定関数 `looksLikeSpaShell(html)` を追加する
- 安全側に倒すため、初期導入は **info ログへの記録のみ（shadow mode、判定結果は変えない）** から開始し、1 週間の偽陰性ゼロを確認してから有効化する
- 設定キーを追加する場合はオプトイン（既存挙動維持）とし、`bin/config-loader.ts`・`config.example.toml`・`docs/deploy-examples/`・`docs/SETUP.md` を同期する

## 実装ステップ

1. **Step 0（計測・判断）**: 本番 1 週間分のログ集計と上位ホスト分類を行い、施策 A / B それぞれの GO/NO-GO を本計画書に記録する
2. **施策 A（GO 時のみ）**:
   - REST API で短待機の実機計測（`X-Browser-Ms-Used`・所要時間・OGP 取得率）
   - `tools/cf-browser-worker` の描画処理・DO 見積もり・`wrangler.toml`・`README.md`・テストを更新
3. **施策 B（GO 時のみ）**:
   - `looksLikeSpaShell` 判定関数と単体テストを追加
   - まず `browser render` info ログに `spa_shell: boolean` を shadow 出力して 1 週間検証し、偽陰性ゼロ確認後にゲート有効化
4. ドキュメント・`CHANGELOG.md`（unreleased）更新

## 検証

- Step 0 の計測結果表と GO/NO-GO 判定を本計画書へ追記
- GO した施策について `pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test` と、Worker 変更時は実機計測を実施

## 前提・依存

- phase24.7（`browser render` info ログ）完了済み・本番反映済み
- phase25.1（`pnpm analyze-logs`）があると Step 0 集計が効率化される（必須ではない）

## サイズ見積もり

M（Step 0 計測のみ S）

## 運用者の作業

- Step 0: phase24.7 反映後の 1 週間分のログ集計（と、遅延 SPA 候補の実機 REST 計測用 API トークン）
- 施策 A が GO になった場合: `tools/cf-browser-worker` の再デプロイ（`wrangler deploy`）
- 施策 B が GO になった場合: summaly 本体更新・再起動（有効化時は設定反映）
