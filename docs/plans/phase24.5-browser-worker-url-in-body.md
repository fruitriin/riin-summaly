# phase24.5 — Browser Run Worker に対象 URL を POST のボディで渡す

## 背景

2026-12-20 の本番検証（honban-ops、記録は honban-ops の `logs/2026-12-20-summalyのphase24.4への更新.md`）で見つかった問題。

- summaly は Worker を `GET /render?url=<encodeURIComponent(対象 URL)>` で呼んでいる（`src/utils/browser-render-fallback.ts` の endpoint の組み立て）
- 7b05757 で Workers Logs（`[observability] enabled = true`）を有効にし、`[observability.logs] invocation_logs = false` でリクエスト URL を残さないつもりだった
- 実際には、Cloudflare は `console.log` の各行に `$workers.event.request.url`（クエリに対象 URL を含む）と `$workers.event.request.search.url`（対象 URL そのもの）を付けて保存していた。プレビュー対象の URL はユーザーが投稿した URL で、個人情報を含みうる
- f657282 で observability を無効にしたが、本番にはデプロイしていない（オーナーの判断: 入れているサーバーは自分のところだけなので、つなぎの対処はせず根本から直す）

根本の原因は、対象 URL をリクエスト URL のクエリに載せていること。リクエスト URL は Cloudflare のログ・トレース・ダッシュボードなど Worker の外の仕組みに渡りうるので、設定で記録を止める対処では、ほかの経路で漏れる可能性が残る。

## ゴール

- summaly から Worker への描画要求で、対象 URL をリクエスト URL（パス・クエリ）にもヘッダーにも載せない。ボディだけで渡す
- Workers Logs を再び有効にでき、記録に対象 URL が入らない状態にする
- 署名（HMAC）は、ボディの内容を改ざんできない形にする

## 設計

- エンドポイント: `POST /render`。ボディは JSON `{"url": "<対象 URL>"}`、`content-type: application/json`
- 署名: 署名の対象は、これまでの `${url}\n${ts}` から「ボディの生のバイト列」と時刻にする（例: `${ts}\n${body}`）。Worker はボディを JSON として解釈する前に、受け取った生の文字列で署名を検証する（解釈後に組み立て直した値で検証しない）
- ボディの上限: Worker はボディを読む前に `content-length` を確かめ、上限（例: 8 KiB）を超えたら拒否する。`content-length` がない、または実際の長さが上限を超えた場合も拒否する
- `GET /render` は廃止して 403 を返す（互換のために残さない。残すと、古い呼び出しがあったときに URL がまたログに入る）。`GET /health` はそのまま
- `forbidden()` が出す理由のログ（`[forbidden] <reason>`）と `logResult` に、対象 URL・ボディ・署名が入らないことを保つ。Browser Run の例外メッセージ（`browser_render_failed` の `message`）に対象 URL が含まれうるかを確かめ、含まれうるならログに出さない
- Workers Logs を再び有効にする（f657282 を戻す）。`invocation_logs = false` は残す。wrangler.toml のコメントには、invocation logs を切っても `console.log` の行にリクエスト URL が付くこと、だから対象 URL はリクエスト URL に載せないことを書く
- Durable Object（`https://quota/reserve`・`https://quota/finalize`）への呼び出しのボディと URL に対象 URL が入っていないことを確かめる（入っていないはずだが、確認して計画書の完了状況に書く）

## 実装ステップ

1. Worker（`tools/cf-browser-worker/src/index.ts`）を `POST /render` と JSON ボディ・ボディ署名に変える。先頭の docstring も更新する
2. summaly（`src/utils/browser-render-fallback.ts`）の呼び出しを POST とボディ署名に変える（`generateHmacSignature` の引数も合わせる）。got のリダイレクト追従は無効のまま
3. テスト
   - Worker のテスト（`tools/cf-browser-worker/test/worker.test.ts`）を POST に書き換える。GET の `/render` が 403 になること、署名がボディと一致しないとき・ボディを 1 文字変えたとき・上限を超えたとき・JSON でないとき・`url` がない／文字列でないときに拒否することを足す
   - summaly 側のテスト（`test/browser-render-fallback.test.ts`、`test/browser-render-negative-race.test.ts` など、モックサーバーで `searchParams.get('url')` を読んでいるもの）を、ボディから読む形に直す
   - summaly が送るリクエストの URL とヘッダーに対象 URL が含まれないことを確かめるテストを足す（モックサーバーで受け取った `req.url` とヘッダーの値に、対象 URL もそのエンコード形も含まれないこと）
   - Worker が出す `console.log` / `console.error` の全行に対象 URL が含まれないことを確かめるテストを足す（console を差し替えて集め、成功・各種の拒否・Browser Run の例外のそれぞれで確かめる）
4. `tools/cf-browser-worker/wrangler.toml` の observability を有効に戻し、コメントを直す
5. ドキュメント: `tools/cf-browser-worker/README.md` の呼び出し方、`docs/plans/phase23.2-cf-browser-rendering-fallback.md` には手を入れず、knowhow に「Workers Logs は invocation logs を切っても console.log の行にリクエスト URL を付ける」ことを書く（新規か既存の Browser Run の knowhow に追記し、INDEX も更新する）
6. CHANGELOG（unreleased）に追記する

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`（Worker のテストもルートの vitest で実行される）

## 運用者の作業（honban-ops）

summaly と Worker のプロトコルが変わるので、デプロイの順番に注意する。

1. Worker のデプロイ直前の時刻（ミリ秒）を控えてから、Worker をデプロイする。この時点から summaly を更新するまでの間、古い summaly の `GET /render?url=...` は 403 になる。Worker はクエリ付きの要求をログを出さずに拒否するので、この間も対象 URL は Workers Logs に残らない
2. 続けてすぐ summaly を更新して再起動する
3. 間の時間に summaly 側で起きること: thin で描画しようとしたホストは、メモリ上で 10 分外れるだけ（再起動で消える）。取得エラーで描画しようとしたホスト（`fetch_error`）は「救えなかった」として 1 日外れ、SQLite（`browser_render_negative_v2`）に残る。再起動後に `sqlite3 /var/lib/summaly/cache.sqlite "SELECT host, strikes, updated_at FROM browser_render_negative_v2 WHERE updated_at >= <控えた時刻>;"` で確かめ、summaly のログで同じ時刻に browser render の 403 が出ているホストの行は削除してよい
4. Browser Run を通るプレビューを 1 件出し、200 が返ること、Workers Logs のイベントの JSON 全体（`$workers.event.request.*` を含む）に対象 URL が入っていないことを確かめる。f657282 以前のデプロイで記録された分は、保持期間が過ぎるまで残る

切り戻すときは、summaly と Worker を両方そろえて戻す。

## 完了条件

- 上の検証が通る
- 本番で Workers Logs に対象 URL が記録されないことを確かめる

## 確認結果（実装時）

- Durable Object（`https://quota/reserve`・`https://quota/finalize`）の URL・ボディに対象 URL が含まれないことを確認済み（`reservationId` / `date` / `reserveMs` / `actualMs` / `limitMs` / `maxConcurrency` / `nowMs` / `staleAfterMs` のみ送信。`tools/cf-browser-worker/test/worker.test.ts` でも検証）
- `BROWSER.quickAction` が例外を投げた場合の `browser_render_failed` の `message` は応答 JSON には含まれるが、`logResult` は `{ event, status, error, browser_ms }` だけを出すためログには出力されないことを確認済み（同テストで検証）
- レビュー対応（High H-1）: Workers Logs は `console.log` の各行にリクエスト URL を付けるため、古い summaly の `GET /render?url=...` を拒否するときの `[forbidden]` ログが対象 URL を記録させていた。クエリ付き・未知のパスの要求は、ログを 1 行も出さずに 403 を返すようにした（`forbiddenWithoutLog`）
- レビュー対応（Medium M-1）: 切り替え期間に `fetch_error` 起因のホストが SQLite に残ることを、運用者の作業に書いた
- レビュー対応（Low）: 拒否のテストで理由まで確かめる。上限内で宣言と実際の長さが違うケースを足した。README のデプロイ手順に注意を書いた。wrangler.toml に traces を有効にしないことを書いた

## 完了状況（2026-12-20）

- 完了。959f645（POST ボディ化・生バイト列への署名・8 KiB 上限・漏れ検知テスト。実装は Antigravity で、レート制限で止まったため Claude が検証とコミットを引き継いだ）と 5814cde（レビュー対応）
- レビューで、拒否理由のログ自体がリクエスト URL ごと記録される穴（High）が見つかり、クエリ付き・未知のパスの要求はログを出さずに拒否するようにした
- phase21〜23 の実装セッションのデグレ確認: デグレなし
- 運用者の作業: Worker を先にデプロイし、すぐ summaly を更新する（上の「運用者の作業」）。本番で Workers Logs に対象 URL が入らないことの確認は honban-ops に依頼する
