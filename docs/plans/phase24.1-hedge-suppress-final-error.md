# phase24.1 — hedge 抑制で URL 単位の確定的な失敗をホストの抑制に数えない

## 背景

2026-12-20 の形式検証（TLA+、Antigravity 会話 84dfac2e）で見つかったバグ。成果物は `worktrees/formal-bughunt-agy/formal/hedge-suppress-final-error/` と `test/formal-hedge-suppress.test.ts`。

- `src/utils/got.ts` は、challenger まで発火して全経路が失敗したとき（`HedgedRaceAllFailedError` かつ `hedgeFired`）、`err.causes` の中身を見ずにホストを 1 時間抑制する
- champion（`default`）が 403、challenger が 404・410・`unsupported_type` を返すと、存在しない URL を 1 回取得しただけで、同じホストの正常な URL まで challenger が走らなくなる（TLC の反例 3 状態、実装の `scpaping()` でも再現）
- phase20.3 の目的は、全経路が 429 などで失敗するホスト（playing-games.com・skeb.jp）で hedge がレート制限を悪化させるのを止めること。404・410・`unsupported_type` は URL 単位の結果で、ホストの状態ではない（phase20.3〜23 を実装したセッションの確認、2026-12-20）

## ゴール

- `err.causes` に `isFinalError(c.error) === true` が 1 つでも含まれるときは、ホストを抑制しない（`src/index.ts` の `shouldRenderAfterFetchError` と同じ考え方）
- 全経路が 429 などの非確定的な失敗のときは、これまでどおり抑制する（phase20.3 の動作を保つ）

## 実装ステップ

1. `src/utils/got.ts` の抑制登録の条件に「確定的な失敗を含まない」を加える。`recState.hedgeSuppressRegistered` などの観測用フィールドの意味が変わらないようにする
2. 形式検証の成果物を取り込む: `formal/hedge-suppress-final-error/`（モデル・cfg・反例・ORACLE・LEDGER・sensitivity.json）を `worktrees/formal-bughunt-agy` からコピーする
3. `test/formal-hedge-suppress.test.ts` を回帰テストに書き換える。いまはバグの挙動を assert して通るので、修正後の正しい挙動（`/dead` のあとも抑制されず `/good` が取得できる、`image/png` でも同じ）を assert する形にする。全経路 429 のときに抑制されることのテストも残す
4. `fixed.cfg` のモデルが修正後の実装と対応しているか確かめ、LEDGER の判断を「修正」に更新する
5. CHANGELOG（unreleased）に追記する

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`、および `fm-tlc formal/hedge-suppress-final-error/HedgeSuppress.tla -c fixed.cfg --expect ok`

## 非ゴール

- 抑制を URL 単位にする変更（ドメインへの質問として LEDGER に残す）
- `championCause` 優先で呼び出し元に 404 でなく 403 が返る挙動（仕様か未確認。今回は触らない）

## 完了状況（2026-12-20）

- 完了。e35cfe5（got.ts の抑制条件・形式検証の取り込み・回帰テスト）と f3a41fd（レビュー対応）。Antigravity とのペア開発で実装し、Claude が Stage 2 レビュー、phase21〜23 の実装セッションがデグレ確認（デグレなし）
- レビュー対応（Medium）: proxy・curl_cffi・home_relay 経由で content-type が空のレスポンスが `unsupported_type`（確定的な失敗）に分類されていたため、修正後はブロック型ホストが抑制されなくなるところだった。`categorizeError` で got 経由と同じ `bot_blocked` に寄せた
- 記録のみ（Low）: challenger だけ `tls_error` のホストは抑制されなくなる（fan-out が増える側に倒れるので許容）。「抑制中は TTL を延長しない」は既存テストで固定できていない（以前からの弱点）
- 分類の修正による副次的な変化（phase21〜23 の実装セッションが確認、意図に合う）: 迂回経路の空 content-type が `bot_blocked` になったので、(1) champion がこの失敗で終わったときも hedge を発火する、(2) phase23.2 の取得エラー時の Browser Run の対象にもなる（2 回目から・10 分あける・1 日 180 秒の上限・ネガティブキャッシュは従来どおり効く）。本番検証ではこの 2 点のログの増え方も見る
