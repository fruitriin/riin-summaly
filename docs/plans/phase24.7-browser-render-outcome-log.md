# phase24.7 — Browser Run の結果と見送りの理由を、本番の info ログに出す

## 背景

- 2026-12-21 の本番反映（phase24.5・24.6、honban-ops の `logs/2026-12-21-summalyのphase24.6への更新.md`）で、phase24.6 で足した見送りの理由（`host_lock_wait_timeout`・`skipped_before_execute`）を数えられないことが分かった
- Browser Run の失敗・見送りの理由は `logFailure` から `debugLog`（`NODE_DEBUG=summaly:browser-render`）にしか出ない。本番の unit は NODE_DEBUG を付けていない。12/20 の項目 7 の集計でも「skip の理由は debuglog にしか出ない」と指摘されていた
- さらに、描画の前の判定（ネガティブキャッシュ・1 日の予算・レート制限・取得エラーの 1 回目の記録・10 分の間隔）で見送ったときは、`canAttemptRender` / `recordBrowserRenderFetchError` が false を返すだけで、debuglog にも理由が出ない
- 本番で Browser Run の効き目を見るには、いま Workers Logs の browser_render_result と summaly のログを時刻で突き合わせている。summaly 側だけで「描画した・救えた・救えなかった・なぜ見送った」が分かるようにする

## ゴール

- Fastify モードで、Browser Run の判定に入った要求（thin、または取得エラーで描画の対象になった要求）ごとに、info レベルのログを 1 行出す。hedge の `hedge race fired` と同じ出し方にする
- ログに入れるもの: trigger（`thin` / `fetch_error`）、結果（`rescued` / `unrescuable` / `skipped`）、見送りの理由（`skipped` のとき）、Worker の status と `browser_ms`（描画したとき）、`url`（`sanitizeUrlForLog` を通したもの）
- secret・署名・head_html は入れない。`url` は既存の hedge ログと同じ扱い（クエリ・fragment・認証情報を除去）にする
- 描画の判定に入らなかった要求（thin でも取得エラーでもない、Browser Run が無効）では何も出さない

## 設計

- `CacheRecordingState`（`src/utils/domain-strategy-cache.ts`）に Browser Run の記録欄を足す（例: `browserRender?: { trigger; outcome; reason?; status?; browserMs? }`）。summaly() が `_cacheRecording` 経由で書き、Fastify ハンドラ（`src/index.ts` の `fetchEntry`）が summaly() のあとに読んで、`logHedgeIfFired` と並べて `logBrowserRenderIfAttempted`（仮）で `req.log.info({ browser_render: {...}, url }, 'browser render')` を出す。成功・失敗（catch 側）の両方で出す
- 見送りの理由を値で返す
  - `canAttemptRender` を、理由（`negative_host` / `rate_limited` / `daily_budget` / `fetch_error_budget` など）を返す形にし、`fetchBrowserRenderHead` で `logFailure` を通す（いまは理由なしで null を返している）
  - `recordBrowserRenderFetchError` の false にも理由（`negative_host` / `fetch_error_first`（1 回目の記録）/ `fetch_error_interval`（10 分未満））を付ける。戻り値の型を変えるなら、呼び出し元と既存テストを合わせる
  - `tryBrowserRenderFallback` の `isBrowserRenderHostNegative` による見送り、排他待ちのタイムアウト（`host_lock_wait_timeout`）、残り時間切れも理由を付ける
  - `fetchBrowserRenderHead` の失敗（`logFailure` の既存の reason）は `onFailureLog` で受け取って記録に入れる
- 1 回の summaly() で Browser Run を 2 回判定することはない想定だが、もし 2 回目があれば後勝ちにする（理由をコメントに書く）
- 同じ URL の重複排除（phase24.6 の inFlightBrowserRenderByKey）で結果を共有した要求は、`shared: true` を付けて出す（Worker を呼んだのは 1 回であることがログで分かるように）
- debugLog の既存の出力は残す
- ライブラリとして使うときの公開 API（`SummalyOptions` / `SummalyResult`）は変えない（`_cacheRecording` は @internal のまま）

## 実装ステップ

1. `CacheRecordingState` に記録欄を足し、`src/utils/browser-render-fallback.ts` の判定関数が理由を返すようにする
2. `src/index.ts` の `tryBrowserRenderFallback` と、その呼び出し元（thin・取得エラー）で記録欄に書く
3. Fastify ハンドラで info ログを出す
4. テスト
   - 救えた・救えなかった・各見送りの理由（ネガティブキャッシュ、1 日の予算、取得エラーの 1 回目、10 分未満、排他待ちのタイムアウト、待ち行列の上限、Worker の失敗）で、記録欄に想定どおりの値が入ること
   - Fastify 経由で info ログが 1 行出て、`url` にクエリが入らず、secret・署名が入らないこと（pino の出力を捕まえて確かめる。既存の hedge ログのテストを参考にする）
   - Browser Run の判定に入らなかった要求ではログが出ないこと
   - 同じ URL の重複排除で共有した要求に `shared: true` が付くこと
5. ドキュメント: docs/SETUP.md の「デバッグログ」の節に、info ログの項目と jq の例（`select(.browser_render) | .browser_render.reason` で数える）を書く。CHANGELOG（unreleased）に追記する

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`

## 運用者の作業

summaly 本体の更新と再起動だけ。Worker・設定・SQLite の変更はない。反映後、Browser Run の見送りの理由の件数を info ログから数える。

## 完了状況（2026-12-21）

- 実装: Antigravity（2ffd0d5・6b41a0f・47acdb5・f3889d3）、レビューとマージ: Claude
- Fastify モードで、Browser Run の判定に入った要求ごとに info ログ 'browser render' を 1 行出す。browser_render に trigger・outcome・reason・status・browser_ms・error・shared、url は sanitizeUrlForLog を通す
- outcome は rescued / unrescuable / failed / skipped の 4 種類。r1 では Worker を呼んで失敗した場合も skipped だったため、r2 で BrowserRenderFailureLog.workerCalled を足して failed に分けた（Worker を呼んだ回数を outcome から数えられる。Worker の 429 と事前判定の rate_limited も分かれる）
- recordBrowserRenderFetchError は { allow, reason }、canAttemptRender は理由または null を返す形に変えた。reason は文字列リテラルの union 型
- 公開 export は不変（_cacheRecording は @internal のまま）
- 対応しなかったこと: ログの量（ネガティブキャッシュ中のホストでも thin の MISS ごとに negative_host が出る。多すぎれば運用で debug に下げる）、重複排除のテストのタイミング依存
- レビュー記録: .claude/logs/review-phase24.7-r1.md（REQUEST_CHANGES、Low のみ）、r2.md（APPROVE）
