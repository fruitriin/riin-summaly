# phase24.8 — WAF に弾かれる URL で Browser Run を試し、安定して救えるホストは直行する

## 背景

- phase23.2 Followup #1 で、全経路が取得エラーで終わったときにも Browser Run で描画し直すようにした。ただし対象は**プラグインに一致しない URL だけ**（`src/index.ts` の `summaly()`、`!match` の条件）
- そのため、プラグインに一致する URL は、プラグインの取得が WAF で弾かれても Browser Run に進まない
  - 例: ニトリ（`src/plugins/nitori.ts`）は本番（Vultr）から curl_cffi で商品 API を呼ぶが、データセンターの IP を TLS のレベルで拒否される fail mode J のため curl 28 のタイムアウトで毎回 500 になる（honban-ops の 12/20 の記録）。一方、Browser Run の Worker 単体ではニトリの商品ページから og:title・og:description・og:image が取れた（2.9 秒）
  - 12/20 の集計では、プラグインに一致した URL の summaly error は twitter 2302・youtube 180・yodobashi 60・spotify 19・nitori 16・amazon 8・kakuyomu 7 など（honban-ops の `logs/2026-12-20-summalyのBrowserRun対象の見積もりの調査.md`。種別の内訳はまだ取っていない）
- オーナーの要望（2026-12-21）: WAF に弾かれる系の URL 全般で Browser Run のフォールバックを試し、駄目ならネガティブキャッシュで以後は試さないようにしたい。共通の仕組みが望ましいが、プラグインの個別対応でもよい

## ゴール

- （Part A）プラグインに一致する URL でも、プラグインの取得が WAF 系の失敗（`shouldRenderAfterFetchError` が通す種別）で終わったときに、Browser Run で元のページを描画し直す
- 救えなかったホストは、既存のネガティブキャッシュ（1 日 → 4 日 → 16 日 → 30 日、SQLite に永続化）で以後は描画しない。仕組みはプラグインに一致しない URL と共通にする
- どのプラグインに適用するかは、プラグインが宣言する。判定と描画のコードパスは 1 か所（`summaly()`）に置く
- （Part B）取得エラーのあとの描画で続けて救えたホストは、通常の経路のタイムアウトを待たずに Browser Run に直行する。予算切れや障害のときは通常の経路に戻り、1 日 1 回は通常の経路が戻ったかを確かめる

## 非ゴール

- プラグインの結果が thin のときの描画（プラグインは thin を返さず null か例外にする設計が多い。必要なら別計画）
- 1 日の予算（取得エラー側 180 秒）や 2 回目から描画する条件の変更

## Part A: プラグインの URL でも、失敗したら Browser Run を試す

### プラグインの宣言

- `SummalyPlugin`（`src/iplugin.ts`）に省略可能な欄を足す: `browserRenderOnFetchError?: boolean`
  - `true` のプラグインは、`summarize` が例外で終わり、`shouldRenderAfterFetchError(err)` が true のとき、`actualUrl`（ユーザーが貼ったページの URL）を Browser Run で描画する
  - 省略時は `false`。外部プラグインの挙動と課金を変えないため（公開 API に欄が増えるので docs/Plugins.md と README に書く）
- 組み込みプラグインのどれを `true` にするかは、Step 0・Step 1 の実測で決め、計画書に表で残す。採用の基準（すべて満たすものだけ `true` にする）:
  1. ページそのものに OGP があり、プラグインの取得が WAF で弾かれうる
  2. **プラグインが NSFW の制御を持たない**。`sensitive: true` や `applyNsfwCardSuppression` をプラグイン側で付けているもの（dmm・dlsite・iwara・komiflo・nijie、R-18 を含む syosetu、性的表現のフラグを見る kakuyomu）は、汎用の `parseGeneral` に抜けると R-18 の画像やあらすじがマスクなしで出るので対象外にする。年齢確認のページを救援結果と誤認するおそれもある
  3. **プラグイン固有の約束事を、汎用の結果で壊さない**。たとえば twitter は player を null にし、`link[type="application/json+oembed"]` を取り除いて publish.x.com への無駄な通信を防いでいる。汎用の結果でも同じ約束が守れるか（守れないなら、救援結果に後処理を足すか対象外にする）を Step 1 で確かめる
  4. **ホスト単位で救えるかどうかがそろう**。ネガティブキャッシュはホスト単位なので、x.com や www.amazon.co.jp のように URL ごとに救える・救えない（鍵アカウント・削除済み・ログイン壁・年齢制限）が混ざるホストでは、1 件の失敗でホスト全体が 1 日〜30 日止まる。Step 1 で同じホストの性質の違う URL を複数試し、そろわないホストは対象外にする
  5. **描画する URL がプラグインの正規化とずれない**。描画するのは `actualUrl` で、プラグイン内部の正規化（amazon の `/dp/<ASIN>` など）を通らない。長いクエリ付きの URL や、リダイレクトの解決に失敗した短縮 URL（amzn.asia など）が渡ってもよいかを Step 1 で確かめる
  - 対象外の例: oEmbed / API 専用で、失敗の原因が WAF ではないもの

### 判定と描画（共通のコードパス）

- `summaly()` の catch で、`!match` の条件を「`!match || match.browserRenderOnFetchError === true`」に広げる。それ以外の流れ（`shouldRenderAfterFetchError`・`tryBrowserRenderFallback(..., afterFetchError = true)`・2 回目から描画する条件・ホスト単位の排他・同じ URL の重複排除・ネガティブキャッシュ・救援の条件 `hasRichContent`）はそのまま使う
- 救えた結果は、プラグインの結果ではなく `parseGeneral` の汎用の結果になる（プラグイン固有の欄、たとえば player は付かない）。この点を docs に書く
- `shouldRenderAfterFetchError` の許可リスト（`bot_blocked`・`timeout`・`connection_dropped`）は、Step 0 の内訳を見て必要なら見直す（たとえば WAF の 5xx が `origin_error` に入っているなら、ステータスやヘッダーで WAF と分かるものだけを足す）。見直さない場合もその判断を計画書に残す
- 2 回目から描画する条件（初回の取得エラーから 10 分以上あけた 2 回目以降。救えたことのあるホストは 1 回目から）は、プラグインにも同じく適用する
- phase24.7 の info ログ `browser render` に `plugin`（一致したプラグイン名。一致なし、または `name` のない外部プラグインなら出さない）を足し、プラグインごとの効果を数えられるようにする。同じ URL の重複排除（`inFlightBrowserRenderByKey`）で結果を共有した側にも、共有元ではなく自分が一致したプラグイン名を付ける

### 予算とレイテンシ

- 取得エラー側の描画の予算は 1 日 180 秒（1 回 2〜3 秒として 60〜90 回）。プラグイン分が加わっても、ネガティブキャッシュがホスト単位で効くので、増えるのは「失敗するホストの数」程度の見込み。Step 0 で、対象にするプラグインの 1 日のエラー件数とホスト数から見積もる
- プラグインの取得が失敗するまでの時間（例: curl_cffi のタイムアウト）に、描画の時間（最大 `timeoutMs` 15 秒）が足される。Misskey 側のタイムアウトに収まるかを Step 1 で測る
- 例: nitori は、home_relay が無効で curl_cffi が有効なまま対象にすると、毎回 20〜30 秒のタイムアウトのあとに描画（3〜15 秒）するので、合計 23〜45 秒になり、Misskey 側のタイムアウトを超えうる。これは Part B（直行）で解消する

## 実装ステップ（Part A）

0. **本番の実測（honban-ops、読み取りのみ）**: 直近 1〜3 日の summaly error について、プラグインごと・エラー種別（`categorizeError` / `classifyFetchErrorForBrowserRender` の結果）ごとの件数とホスト数を取る。`parse_error`・`origin_error` の内訳も見る（JSON API を呼ぶプラグインは、WAF が 200 で返すブロック用の HTML を受けると `JSON.parse` に失敗して `parse_error` になり、確定的な失敗として許可リストを通らないため。WAF の 5xx も `origin_error` に入る）。プラグインに一致しない URL の `browser render` ログ（phase24.7）の件数・結果も併せて見て、予算の見積もりに使う
1. **Browser Run の効き目の実測**: 候補のプラグインごとに代表 URL を 1〜2 件、Worker を直接呼んで描画し、`parseGeneral` で救援の条件（`hasRichContent`）を満たすかと所要時間を記録する（本番の Worker を使うなら honban-ops に依頼し、予算の消費を記録する）。結果から、`browserRenderOnFetchError: true` にするプラグインを決めて表にする
2. `src/iplugin.ts` に `browserRenderOnFetchError` を足し、`src/index.ts` の `summaly()` の条件を広げる。info ログに `plugin` を足す
3. Step 1 で決めた組み込みプラグインに `browserRenderOnFetchError = true` を付ける
4. テスト
   - `browserRenderOnFetchError: true` のプラグインが WAF 系の失敗（403 / タイムアウト / 接続断）で終わったとき、2 回目から描画して救えること。救えなかったらホストがネガティブキャッシュに入り、以後は Worker を呼ばないこと
   - 確定的な失敗（404・410 など）、許可リストにない種別、`browserRenderOnFetchError` を宣言していないプラグイン、外部プラグイン（省略時）では描画しないこと
   - プラグインが null を返した（`failed summarize`）ときは描画しないこと
   - info ログに `plugin` が出ること。救えたときは summaly error が出ず、`browser render` の rescued と `plugin` が出ること
   - 同じ URL の重複排除で共有した側に、自分が一致したプラグイン名が付くこと
   - 既存のテスト（プラグインに一致しない URL の取得エラー時の描画、phase24.6 の排他・重複排除、phase24.7 のログ）が通ること
5. ドキュメント: docs/Plugins.md（新しい欄、救えた結果が汎用の結果になること、採用の基準）、docs/Library.md（`SummalyPlugin` に触れている箇所）、docs/SETUP.md（Browser Run の節に対象の広がりと `plugin` のログ）、README（プラグインのインターフェースに触れている箇所があれば）、CHANGELOG（unreleased）。両 config example は設定キーが増えないので変更なしの見込み（変わるなら両方を更新する）

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`

## 運用者の作業

- summaly 本体の更新と再起動だけ。Worker・設定・SQLite のスキーマは変えない
- 反映後に、`browser render` ログの `plugin` ごとの件数・結果、取得エラー側の予算の消費、ネガティブキャッシュに入ったプラグインのホストを確かめる

## 決めておくこと（Step 0・Step 1 のあと、実装の前に）

- `browserRenderOnFetchError: true` にする組み込みプラグインの一覧（特に twitter は件数が多いので、Browser Run で x.com のページから OGP が取れるかを実測してから決める）
- 許可リストを見直すかどうか
- 予算の見積もりが 1 日 180 秒を超えそうな場合の扱い（対象を絞るか、オーナーに予算の引き上げを相談するか）

## Step 0 の結果（2026-12-21、honban-ops の `logs/2026-12-21-summalyのphase24.8の実測.md`）

12-18 00:00〜12-21 13:40 の summaly error（試験の要求を除く）:

| プラグイン | 件数 | ホスト数 | 主な種別 |
|---|---|---|---|
| general（一致なし） | 2742 | 448 | bot_blocked 2126（193 ホスト）、not_found 245、timeout 74、rate_limited 49、connection_dropped 12 |
| twitter | 2307 | 2 | bot_blocked 2274、not_found 23、origin_error 10（twitter.com の 520） |
| youtube | 77 | 4 | bot_blocked 63、not_found 12 |
| yodobashi | 22 | 1 | timeout 16、curl 92（HTTP/2 stream が閉じない）6 |
| spotify | 8 | 1 | not_found 6、timeout 2 |
| amazon | 5 | 1 | not_found 4、bot_blocked 1 |
| nitori | 2 | 1 | curl 92 2 |
| kakuyomu | 2 | 1 | not_found 2 |

- parse_error は 0 件で、WAF のブロック画面を JSON として読んで失敗した例はなかった。origin_error も少ない。**許可リストは見直さない**
- honban-ops の集計で「other」にした curl 92 は、summaly の `categorizeError` では `connection_dropped` になり、許可リストを通る（実コードで確認）。nitori・yodobashi の失敗は描画の対象になる
- 候補の見立て（Step 1 の前）: nitori・yodobashi は候補。youtube・spotify は oEmbed 専用なので対象外。amazon は件数が少なく、基準 4・5 の懸念があるので対象外。twitter は件数が多い（1 日 600 件前後、2 ホスト）ので、基準 3・4 と予算を Step 1 で確かめてから決める。kakuyomu は NSFW の制御を持つので対象外

## Step 1 の結果（2026-12-21、honban-ops。本番の Worker で 7 回、ブラウザ時間は計 10.6 秒）

| プラグイン | URL | status | browser_ms | 取れたもの | 判定 |
|---|---|---|---|---|---|
| nitori | 商品 1・2 | 200・200 | 1745・2422 | og:title・og:description・og:image・canonical | **true** |
| yodobashi | 商品 1・2 | 200・200 | 1891・2965 | og:title・og:description・og:image（title は「ヨドバシ.com - 商品名 通販」） | **true** |
| twitter | x.com の公開の投稿・404 の投稿 2 件 | 200 | 340〜746 | 3 件とも同じ 329 バイトで title「x.com」だけ。og・oEmbed のリンクなし | 対象外 |

- final_url は 7 件とも元と同じホスト・パスだった
- 宣言している組み込みプラグインは `test/browser-render-plugin-declarations.test.ts` で固定した
- 予算: Step 0 の件数では nitori 1 日 1 件未満、yodobashi 1 日 6 件前後で、取得エラー側の 1 日 180 秒に収まる

## 実装の記録

- Worker の 502 など、直行の描画が Worker に送ったあとで失敗したときは、取得エラー側と同じく段階的 TTL で外し、直行をやめる（`recordWorkerFailureNegative` を取得エラー側と共通にした）。429・予算切れ・待ち時間切れは直行を続ける
- 直行中に通常の経路を試して成功した要求は、`trigger: "direct"`・`outcome: "skipped"`・`reason: "normal_path_recovered"`・`probe: true` の行を出す（本番の info ログで直行をやめた件数を数えられるようにするため）
- SQLite の prune の条件は変えていない。直行中のホストは救えるたびに `rescued_at` が更新され、既存の 90 日の保持で残るため

## Part B: 安定して救えるホストは Browser Run に直行する

オーナーの要望（2026-12-21）: 取得できないと分かっているものを毎回タイムアウトまで試してから Browser Run に行くのは無駄なので、最初から Browser Run に直行したい。Part A と同じフェーズで実装し、両方ができてから本番に反映する。

### 設計

- **覚えさせる場所**: 経路学習キャッシュ（`DomainStrategyCache`）ではなく、Browser Run のネガティブキャッシュの記録に「直行中」の状態を足す。経路学習キャッシュは hedge race で経路を並行に走らせる前提で、課金のある描画を混ぜると並行に描画してしまうため
- **記録する値**（`BrowserRenderNegativeRecord` に追加、SQLite に永続化）
  - `rescueStreak`: 通常の経路（プラグインまたは汎用）が取得エラーで終わり、Browser Run で救えた回数の連続数
  - `directSince`: 直行を始めた時刻（直行中でなければ null）
  - `normalProbeAt`: 直行中に、通常の経路を最後に試した時刻
- **直行に入る**: 取得エラーのあとの描画（trigger `fetch_error`）で救えたとき `rescueStreak` を 1 増やし、`BROWSER_RENDER_DIRECT_ENTER_STREAK`（2）以上になったら `directSince` を記録する。thin のあとの描画は数えない（通常の経路が早く終わっていて、待ち時間の問題がないため）
- **連続が途切れる**: 通常の経路が成功した（thin でない結果を返した）、または描画しても救えなかったときは `rescueStreak` を 0 に戻し、直行もやめる
- **直行の動き**（`summaly()`、プラグインの呼び出しや `general()` の前）
  - 対象: Browser Run が有効で、URL がプラグインに一致しないか、一致したプラグインが `browserRenderOnFetchError: true` を宣言していて、ホストが直行中で、ネガティブキャッシュに入っていないとき
  - 通常の経路を試さずに Browser Run で描画する（trigger `direct`）。救えたらそれを返す。経路学習キャッシュには記録しない
  - 描画が見送り・失敗（予算切れ・429・Worker の障害・待ち時間切れなど、結果が `skipped` / `failed`）のときは、その要求だけ通常の経路に戻る。このとき、通常の経路が取得エラーで終わっても、同じ要求の中で 2 回目の描画はしない
  - 描画したが救えなかった（`unrescuable`）ときは、既存のとおり段階的なネガティブキャッシュに入れ、直行をやめる。その要求は通常の経路に戻る
- **通常の経路が戻ったかを確かめる**: 直行中でも、`normalProbeAt` から `BROWSER_RENDER_DIRECT_PROBE_INTERVAL_MS`（24 時間）以上たった最初の要求は、直行せずに通常の経路を先に試す（試す前に `normalProbeAt` を記録して、同時に何件も試さないようにする）。通常の経路が成功したら直行をやめる。取得エラーで終わったら、既存の取得エラー後の描画（救済済みのホストなので 1 回目から描画できる）に進み、救えれば直行を続ける
- **予算**: 直行の描画は取得エラー側の 1 日の予算（既定 180 秒）から使う。予算を使い切ったら直行は見送りになり、通常の経路に戻る
- **ログ**: `browser render` の trigger に `direct` を足す。通常の経路を確かめた要求には `probe: true` を付ける。直行に入った・やめたことは debugLog に出す
- **SQLite**: テーブルを `browser_render_negative_v3` に上げ（列 `rescue_streak`・`direct_since`・`normal_probe_at` を追加）、起動時に v2 があればトランザクションで移行して v2 を消す（v1 → v2 の移行と同じ形）。prune は `direct_since` がある行を残す
- **形式検証**: `formal/browser-render-negative/` のモデルには直行を入れない。LEDGER の「範囲と限界」に 1 行書く

### 実装ステップ（Part B）

6. `src/utils/browser-render-negative-store.ts` を v3 にし、移行を足す
7. `src/utils/browser-render-fallback.ts` に、直行の判定（`shouldRenderDirect(host, now)` → `direct` / `probe` / `none`）と、救えた・救えなかった・通常の経路が成功したときの状態の更新を足す。trigger `direct` を予算の判定と加算で取得エラー側として扱う
8. `src/index.ts` の `summaly()` に直行のコードパスを足す。通常の経路の成功（thin でない）で直行の状態を消す
9. テスト
   - 取得エラーのあとの描画で 2 回続けて救えたホストが直行に入り、3 回目は通常の経路（プラグインまたは汎用）を呼ばずに Worker だけを呼ぶこと
   - 直行の描画が予算切れ・429・Worker の 5xx のとき、通常の経路に戻り、同じ要求で 2 回目の描画をしないこと
   - 直行の描画で救えなかったとき、ネガティブキャッシュに入って直行をやめること
   - 24 時間たつと通常の経路を先に試し、成功すれば直行をやめ、失敗すれば描画で救って直行を続けること。確かめるのは同時に 1 件だけであること
   - thin のあとの描画で救えても、直行に入らないこと
   - `browserRenderOnFetchError` を宣言していないプラグインの URL は、ホストが直行中でも直行しないこと
   - v2 から v3 への移行（行が保たれる、v2 が消える、再起動で直行の状態が残る）
   - 既存のテストが通ること
10. ドキュメント: docs/SETUP.md の Browser Run の節（直行の条件と、通常の経路に戻る条件、ログ）、CHANGELOG

### 運用者の作業（Part B を含めて）

- summaly 本体の更新と再起動。SQLite のテーブルは起動時に v2 から v3 へ自動で移行される（戻すときは v2 のテーブルが消えているので、古い summaly は空のテーブルから始まる。ネガティブキャッシュと救済済みの記録が消えるだけで、動作に問題はない）
- 反映後に、`browser render` の trigger が `direct` の行の件数・結果、`probe: true` の行、取得エラー側の予算の消費を確かめる

## 実装の分担

オーナーの指示（2026-12-21）: Antigravity のトークンの予算が少ないので、実装は Claude（Opus）、レビューは Antigravity が受け持つ。デグレ確認は Claude のサブエージェントで行う。

## 計画書レビュー（2026-12-21、Antigravity）

- 反映した指摘: NSFW の制御を持つプラグインを対象外にする（H-1）、twitter 固有の約束事（H-2）、ホスト単位で救えるかがそろうこと（H-3）、nitori の待ち時間と本計画の主目的の整理（M-1）、amazon の正規化とのずれ（M-2）、`parse_error`・`origin_error` の内訳（M-3）、共有した側のプラグイン名（L-1）、docs/Library.md（L-2）、救えたときのログのテスト（L-3）

## 反映後の修正（2026-12-21）

- 本番に反映した直後、ニトリの取得エラーで Browser Run の描画が一度も行われなかった。本番のログでは、エラーは 3 件とも `curl_cffi (network): Failed to perform, curl: (28) Operation too slow. Less than 1 bytes/sec transferred the last 20 seconds.` で、`browser render` の行も SQLite の記録もなかった
- 原因: `categorizeError` の timeout 判定（`/timeout|timed out|aborted/`）が、curl 28 の低速打ち切りの文に当たらず `unknown` になり、許可リスト（bot_blocked / timeout / connection_dropped）から外れていた。Step 0 で curl 28 を確かめたときは「Operation timed out」の文しか見ていなかった
- 修正: `Operation too slow` と `curl: (28)` を timeout に加えた。分類は Browser Run 以外（ログの level、hedge の抑制、迂回候補ログ）にも使われるが、どれも timeout として扱うのが正しい

### ニトリの描画で救えなかった件（2026-12-21）

- 00b1275 の反映後、本番で商品 B を描画すると Worker は 200 を返したが、ブラウザ時間 343 ms で og のない head が返り `unrescuable` になった。ニトリは 12/22 14:59 まで 1 日見送りになった
- 手元から本番の Worker を直接呼んで同じ商品を描画すると、2 件とも 1.8〜2.5 秒で og のそろった head が返り、`parseGeneral` も title・description・サムネイルを取れた。Cloudflare の IP が恒常的に弾かれているわけではなく、本番の 1 回だけニトリ側が別のページ（チャレンジ画面など）を返したと見ている。head をログに出していなかったので確かめられない
- 同じ調査で、救済の `parseGeneral` が弾かれたニトリに favicon の HEAD を送り、20 秒のタイムアウトを待っていた（本番の要求全体が 41.9 秒かかった主因）
- 対応（b8be323）:
  - `unrescuable` の行に理由と head の手がかり（バイト数・title の先頭 80 文字・og タグの有無）を出す
  - 取得エラー側の救済では `parseGeneral` の `skipOriginAuxRequests` で favicon の HEAD と oEmbed の取得を送らない（宣言された favicon は未検証で使う）。thin は元のホストが 200 を返しているので従来どおり送る
  - 取得エラー側で初めて救えなかったときの見送りを 1 時間にする（1 時間 → 1 日 → 4 日 → 16 日 → 30 日）。thin は 1 日からのまま
- 宣言したプラグインの URL は 1 回目の取得エラーから描画する（433182a）。2 回目まで待つのは、一度しか貼られない URL や一時的な障害で予算を使わないための汎用パス向けの守りで、救えることを Step 1 で確かめたプラグインでは利用者に最初の 10 分ほど失敗が続いて見えるだけだった（オーナーの指摘）。予算への影響はニトリ 1 日 1 件未満、ヨドバシ 1 日 6 件前後（15 秒前後）で、予算とネガティブキャッシュはそのまま効く
