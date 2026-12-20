# phase24.3 — Browser Run のネガティブキャッシュで一時的な期限と段階的 TTL の期限を分ける

## 背景

2026-12-20 の形式検証（TLA+）で見つかったバグ。成果物は `worktrees/formal-bughunt/formal/browser-render-negative/`（基点 7b05757）と `test/browser-render-negative-race.test.ts`。f0c13a8 でも再現する。

- `markBrowserRenderHostUnrescuable` は「strikes > 0 かつ nowMs < expiresAt なら何もしない」で、1 回の事象で段階が 2 つ進むのを防いでいる
- thin で発火したときの Worker の失敗と `quota_unavailable` は `markBrowserRenderHostNegative` で strikes を引き継いだまま `expiresAt` を 10 分延ばす
- 前回の記録が期限切れ（strikes ≥ 1）のホストで、URL A の描画が返って `parseGeneral`（favicon の HEAD）で判定待ちの間に、同じホストの URL B の描画が Worker の失敗で終わると、A の「救えなかった」が 10 分の記録を期限内とみなして捨てられる。4 日外すはずが 10 分で外れ、段階も進まない
- 付随: `clearBrowserRenderHostStrikes` が 10 分の期限を SQLite に書く。`markBrowserRenderHostUnrescuable` の早期 return で `firstErrorAt` のリセットが飛ぶ。`recordBrowserRenderFetchError` が `expiresAt` を直接見ている

## 守る設計意図（phase23.2 を実装したセッションの確認、2026-12-20）

1. strikes を増やすのは、前の「救えなかった」記録（段階的 TTL）の期限が切れたあとだけ（e909e36 のレビュー H2）
2. `clearBrowserRenderHostStrikes` は strikes を 0 にし、救えなかった記録の期限は残す（同 M1）
3. 10 分の記録（thin 起因の Worker 失敗・`quota_unavailable`）は一時的なもので、strikes に数えず、SQLite にも書かない
4. fetch_error 起因の Worker 失敗を段階的 TTL にしたのは a5fe500 の意図どおりなので変えない

## 実装ステップ

1. メモリ上の記録に一時的な期限（例: `tempExpiresAt`）を別に持つ。SQLite のテーブルは変えない（一時的な期限は書かない）
2. `markBrowserRenderHostNegative` は `tempExpiresAt` だけを延ばす
3. `markBrowserRenderHostUnrescuable` の据え置き判定は、段階的 TTL の `expiresAt` だけを見る
4. `isBrowserRenderHostNegative`（`canAttemptRender` が使う）は両方の期限を見る。`recordBrowserRenderFetchError` も同じ判定を使う
5. `clearBrowserRenderHostStrikes` と `recordBrowserRenderFetchError` は、SQLite には段階的 TTL の期限だけを渡し、メモリ側では `tempExpiresAt` を引き継ぐ
6. 形式検証の成果物（`formal/browser-render-negative/`）と再現テストを取り込む。モデルの O2 は自明に成り立つ弱い性質なので、長い窓ごとに段階を進めた回数を数えるゴースト変数で強める。モデルに `quota_unavailable` と fetch_error 起因の失敗も入れる
7. phase23.2 の計画書（Followup #3 の節）、`docs/knowhow/` の該当箇所、CHANGELOG（unreleased）を更新する

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`（特に `test/browser-render-fallback.test.ts`・`test/browser-render-negative-store.test.ts`・`test/browser-render-negative-race.test.ts`）、および `fm-tlc formal/browser-render-negative/spec/NegCache.tla -c fixed.cfg --expect ok`

## 完了状況（2026-12-20）

- 完了。1985954（一時的な期限 `tempExpiresAt` の分離・4 か所の修正・形式検証と再現テストの取り込み）と f9aba4f（レビュー対応）。Antigravity とのペア開発で実装し、Claude が Stage 2 レビュー、phase21〜23 の実装セッションがデグレ確認（デグレなし。守る設計意図 4 項目はすべて保たれている）
- SQLite のテーブル（v2）は変更していない。計画書の「v1」は起票時の誤記で、ベースの時点ですでに v2 だった
- 形式検証: TLC fixed 934 状態で違反なし。O2 はゴースト変数で「長い窓 1 つにつき段階は 1 回だけ進む」に強め、no-dedup の mutant で破れることを確認した
- レビュー対応（Low）: `markBrowserRenderHostNegative` の既定 TTL を 10 分に、早期 return の防御分岐にコメント、LEDGER の範囲と限界に 2 行
- 記録のみ: 旧バージョンが clear で `expires_at` に 10 分の期限を書いた行があると、更新直後の最大 10 分だけ段階が進まないことがある（影響ごく小）
