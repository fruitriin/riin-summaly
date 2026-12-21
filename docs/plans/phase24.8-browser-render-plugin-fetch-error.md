# phase24.8 — WAF に弾かれたプラグインの URL にも Browser Run を試す

## 背景

- phase23.2 Followup #1 で、全経路が取得エラーで終わったときにも Browser Run で描画し直すようにした。ただし対象は**プラグインに一致しない URL だけ**（`src/index.ts` の `summaly()`、`!match` の条件）
- そのため、プラグインに一致する URL は、プラグインの取得が WAF で弾かれても Browser Run に進まない
  - 例: ニトリ（`src/plugins/nitori.ts`）は本番（Vultr）から curl_cffi で商品 API を呼ぶが、データセンターの IP を TLS のレベルで拒否される fail mode J のため curl 28 のタイムアウトで毎回 500 になる（honban-ops の 12/20 の記録）。一方、Browser Run の Worker 単体ではニトリの商品ページから og:title・og:description・og:image が取れた（2.9 秒）
  - 12/20 の集計では、プラグインに一致した URL の summaly error は twitter 2302・youtube 180・yodobashi 60・spotify 19・nitori 16・amazon 8・kakuyomu 7 など（honban-ops の `logs/2026-12-20-summalyのBrowserRun対象の見積もりの調査.md`。種別の内訳はまだ取っていない）
- オーナーの要望（2026-12-21）: WAF に弾かれる系の URL 全般で Browser Run のフォールバックを試し、駄目ならネガティブキャッシュで以後は試さないようにしたい。共通の仕組みが望ましいが、プラグインの個別対応でもよい

## ゴール

- プラグインに一致する URL でも、プラグインの取得が WAF 系の失敗（`shouldRenderAfterFetchError` が通す種別）で終わったときに、Browser Run で元のページを描画し直す
- 救えなかったホストは、既存のネガティブキャッシュ（1 日 → 4 日 → 16 日 → 30 日、SQLite に永続化）で以後は描画しない。仕組みはプラグインに一致しない URL と共通にする
- どのプラグインに適用するかは、プラグインが宣言する。判定と描画のコードパスは 1 か所（`summaly()`）に置く

## 非ゴール

- プラグインの結果が thin のときの描画（プラグインは thin を返さず null か例外にする設計が多い。必要なら別計画）
- プラグインの取得自体を速くする（ネガティブキャッシュ中でも、プラグインは従来どおり取得を試みてから失敗する）
- 1 日の予算（取得エラー側 180 秒）や 2 回目から描画する条件の変更

## 設計

### プラグインの宣言

- `SummalyPlugin`（`src/iplugin.ts`）に省略可能な欄を足す: `browserRenderOnFetchError?: boolean`
  - `true` のプラグインは、`summarize` が例外で終わり、`shouldRenderAfterFetchError(err)` が true のとき、`actualUrl`（ユーザーが貼ったページの URL）を Browser Run で描画する
  - 省略時は `false`。外部プラグインの挙動と課金を変えないため（公開 API に欄が増えるので docs/Plugins.md と README に書く）
- 組み込みプラグインのどれを `true` にするかは、Step 0・Step 1 の実測で決め、計画書に表で残す。候補の考え方:
  - 対象: ページそのものに OGP があり、プラグインの取得が WAF で弾かれうるもの（nitori・yodobashi・amazon・dmm・sqex・nintendo-store・dlsite・kakuyomu・syosetu・twitter など）
  - 対象外: 描画しても良い結果にならないもの、またはプラグインの結果のほうが明らかに豊かで、失敗の原因が WAF ではないもの（oEmbed / API 専用で、失敗が API 側の都合によるもの）

### 判定と描画（共通のコードパス）

- `summaly()` の catch で、`!match` の条件を「`!match || match.browserRenderOnFetchError === true`」に広げる。それ以外の流れ（`shouldRenderAfterFetchError`・`tryBrowserRenderFallback(..., afterFetchError = true)`・2 回目から描画する条件・ホスト単位の排他・同じ URL の重複排除・ネガティブキャッシュ・救援の条件 `hasRichContent`）はそのまま使う
- 救えた結果は、プラグインの結果ではなく `parseGeneral` の汎用の結果になる（プラグイン固有の欄、たとえば player は付かない）。この点を docs に書く
- `shouldRenderAfterFetchError` の許可リスト（`bot_blocked`・`timeout`・`connection_dropped`）は、Step 0 の内訳を見て必要なら見直す（たとえば WAF の 5xx が `origin_error` に入っているなら、ステータスやヘッダーで WAF と分かるものだけを足す）。見直さない場合もその判断を計画書に残す
- 2 回目から描画する条件（初回の取得エラーから 10 分以上あけた 2 回目以降。救えたことのあるホストは 1 回目から）は、プラグインにも同じく適用する
- phase24.7 の info ログ `browser render` に `plugin`（一致したプラグイン名。一致なしなら出さない）を足し、プラグインごとの効果を数えられるようにする

### 予算とレイテンシ

- 取得エラー側の描画の予算は 1 日 180 秒（1 回 2〜3 秒として 60〜90 回）。プラグイン分が加わっても、ネガティブキャッシュがホスト単位で効くので、増えるのは「失敗するホストの数」程度の見込み。Step 0 で、対象にするプラグインの 1 日のエラー件数とホスト数から見積もる
- プラグインの取得が失敗するまでの時間（例: curl_cffi のタイムアウト）に、描画の時間（最大 `timeoutMs` 15 秒）が足される。Misskey 側のタイムアウトに収まるかを Step 1 で測る

## 実装ステップ

0. **本番の実測（honban-ops、読み取りのみ）**: 直近 1〜3 日の summaly error について、プラグインごと・エラー種別（`categorizeError` / `classifyFetchErrorForBrowserRender` の結果）ごとの件数とホスト数を取る。プラグインに一致しない URL の `browser render` ログ（phase24.7）の件数・結果も併せて見て、予算の見積もりに使う
1. **Browser Run の効き目の実測**: 候補のプラグインごとに代表 URL を 1〜2 件、Worker を直接呼んで描画し、`parseGeneral` で救援の条件（`hasRichContent`）を満たすかと所要時間を記録する（本番の Worker を使うなら honban-ops に依頼し、予算の消費を記録する）。結果から、`browserRenderOnFetchError: true` にするプラグインを決めて表にする
2. `src/iplugin.ts` に `browserRenderOnFetchError` を足し、`src/index.ts` の `summaly()` の条件を広げる。info ログに `plugin` を足す
3. Step 1 で決めた組み込みプラグインに `browserRenderOnFetchError = true` を付ける
4. テスト
   - `browserRenderOnFetchError: true` のプラグインが WAF 系の失敗（403 / タイムアウト / 接続断）で終わったとき、2 回目から描画して救えること。救えなかったらホストがネガティブキャッシュに入り、以後は Worker を呼ばないこと
   - 確定的な失敗（404・410 など）、許可リストにない種別、`browserRenderOnFetchError` を宣言していないプラグイン、外部プラグイン（省略時）では描画しないこと
   - プラグインが null を返した（`failed summarize`）ときは描画しないこと
   - info ログに `plugin` が出ること
   - 既存のテスト（プラグインに一致しない URL の取得エラー時の描画、phase24.6 の排他・重複排除、phase24.7 のログ）が通ること
5. ドキュメント: docs/Plugins.md（新しい欄、救えた結果が汎用の結果になること）、docs/SETUP.md（Browser Run の節に対象の広がりと `plugin` のログ）、README（プラグインのインターフェースに触れている箇所があれば）、CHANGELOG（unreleased）。両 config example は設定キーが増えないので変更なしの見込み（変わるなら両方を更新する）

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`

## 運用者の作業

- summaly 本体の更新と再起動だけ。Worker・設定・SQLite のスキーマは変えない
- 反映後に、`browser render` ログの `plugin` ごとの件数・結果、取得エラー側の予算の消費、ネガティブキャッシュに入ったプラグインのホストを確かめる

## 決めておくこと（Step 0・Step 1 のあと、実装の前に）

- `browserRenderOnFetchError: true` にする組み込みプラグインの一覧（特に twitter は件数が多いので、Browser Run で x.com のページから OGP が取れるかを実測してから決める）
- 許可リストを見直すかどうか
- 予算の見積もりが 1 日 180 秒を超えそうな場合の扱い（対象を絞るか、オーナーに予算の引き上げを相談するか）
