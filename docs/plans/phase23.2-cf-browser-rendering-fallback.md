# phase23.2 — Cloudflare Browser Rendering フォールバック（fail mode I / SPA 動的 OGP 対策、デフォルト無効）

## 背景

`react-helmet` / `vue-meta` 等でクライアント側 JS 実行後にしか `<meta property="og:...">` を生成しない SPA サイト（fail mode I）は、HTML スクレイプや `curl_cffi` だけでは `title` / `description` / `thumbnail` が空の thin レスポンスになる。

[phase15.1-playwright-fallback.md](phase15.1-playwright-fallback.md) では自前 VPS 上での Playwright 実行を検討していたが、Vultr VPS に常駐 Chromium を載せるとメモリ要件・ゾンビプロセス管理・セキュリティ隔離の負担が大きい。
一方、すでに運用中の Cloudflare Workers には **Cloudflare Browser Rendering（2026 年に「Browser Run」へ改名。Workers binding / REST API、Free プランで 10 分/日）** があり、VPS のメモリ消費ゼロ・サンドボックス隔離済み環境で `<head>` だけを描画して返却できる。

## ゴール

- **デフォルト無効（`[scraping.browser_render].enabled = false`）** のオプトイン最終フォールバックとして、Cloudflare Browser Rendering 経由で JS 実行後の `<head>` HTML（または抽出済み OGP JSON）を取得できる経路を追加する
- **無料枠を枯渇させない厳格な発火ゲート**: 通常の hedged race では発火させず、**他経路が 200 を返したが `isThinSummary === true`（OGP・title ともに欠損の SPA シェル）だった場合のみ** 1 回だけ起動する設計にする
- ブラウザ時間の日次上限 (`dailyBrowserSeconds`) とホスト単位ネガティブキャッシュで課金・クォータ超過を構造的に防止する

## 非ゴール

- 通常の HTML サイトや bot block（403 / 500）サイトへの無差別適用（それらは既存 4 経路＋phase23.1 の責務）
- ページ全体のスクリーンショット取得やフル DOM スクレイピング（`<head>` 内メタ抽出のみ）
- Paid プランへの自動課金が発生する運用（無料枠内＋summaly 側と Worker 側の `dailyBrowserSeconds` ハードキャップで制御）

## 設計詳細

### 1. Worker 側エンドポイント (`tools/cf-browser-worker/` または既存 `tools/cf-proxy-worker/` 拡張)
- 既存 `tools/cf-proxy-worker/` の HMAC-SHA256 認証＋±5 分タイムスタンプ窓＋`https:` 限定をそのまま流用
- 専用エンドポイント（例: `GET /render?url=<encoded>`）または独立 Worker `tools/cf-browser-worker/`（既存 proxy Worker の Free プラン制限・デプロイ頻度と分離するなら独立 Worker 推奨）
- **描画の呼び出し方**（Step 1 の机上調査で第一案を変更）:
  - **第一案: Worker 内で browser binding の `env.BROWSER.quickAction("content", ...)`（Quick Actions の `/content`）を使う**。API トークンが要らず、同時ブラウザ数の課金もない（`compatibility_date` 2026-03-24 以降）
    - 不要リソースの遮断は `rejectResourceTypes: ["image", "font", "media"]` などの宣言で行う
    - 待ち合わせは `gotoOptions.waitUntil: "domcontentloaded"` と `waitForSelector: 'meta[property="og:title"]'`（最大 5 秒）で行う
    - 返るのは JS 実行後の HTML 全体なので、Worker 側で `<head>` を切り出して 256 KiB に切り詰め、JSON で `{ status, final_url, head_html, browser_ms }` を返す（`browser_ms` は応答ヘッダ `X-Browser-Ms-Used`）
  - 第二案: `@cloudflare/puppeteer` の Browser Sessions（`document.head.outerHTML` だけを取るなど細かく制御できるが、Free では新規ブラウザの起動が 20 秒に 1 回、同時 3 まで）
- **Free プランの制限**（2026-12 時点の公式ドキュメントによる）:
  - ブラウザ稼働時間 10 分/日（UTC 0 時リセット）。超えると次の UTC の日まで 429 を返す
  - Quick Actions は 10 秒に 1 回まで。超えると 429 を返す
  - Paid は月 10 時間まで込み、超過は 0.09 ドル/時間
- **Worker 側の日次上限強制（summaly 再起動耐性）**:
  - summaly 側の in-memory カウンタはプロセス再起動で 0 に戻るため、Worker 側にも UTC 日付ごとの日次カウンタを持たせ、上限を超えたら 429 で遮断する
  - **数えるのは回数ではなくブラウザ時間（`X-Browser-Ms-Used` の合計）にする**。OGP のない SPA では `og:title` 待ちの 5 秒を毎回使い切るため、1 回 6〜10 秒かかりうる。回数で 100 回/日にすると、最悪 600〜1,000 秒になり Free の 600 秒を超える。既定は 480 秒/日（2 割の余裕を残す）とする
  - **カウンタの保存先は Durable Objects（SQLite バックエンド、Free で使える）を推奨する**。KV は結果整合性（他拠点への反映に 60 秒以上かかることがある）で read-modify-write が atomic でなく、同じキーへの書き込みも毎秒 1 回までのため、近似でよい場合に限る（Free 枠: 書き込み 1,000/日）
  - Free プランでは Cloudflare 自身の 10 分上限が課金を防ぐ最後の守りになるので、Worker 側カウンタが本当に必要になるのは Paid にしたとき。それでも Free の枠を summaly 以外の用途と分け合うために持つ
  - ※Workers Rate Limiting binding は 10 秒 / 60 秒の短期窓専用であり日次上限には使えないため採用しない
- **救えないサイトがある**: Browser Run の通信は常に bot として識別され、`cf-brapi-*` ヘッダと Web Bot Auth の署名（`Signature` / `Signature-Input`）が必ず付く。対象サイトは WAF でこれを拒否できるため、Cloudflare Bot Management の配下にある SPA（fail mode J の類）は救えない可能性が高い

### 2. summaly 側の発火条件（超限定トリガー）
- 既存の `hedgedRace` には混ぜず、**`summaly()` の `isThinSummary(summary) === true` 判定後** にだけ発火する後段フォールバックとする:
  1. `[scraping.browser_render].enabled === true`
  2. 対象 URL が `https:` かつプラグイン未マッチの汎用パス（または明示許可）
  3. 既存取得が HTTP 200 だったが `isThinSummary === true`（SPA シェル疑い）
  4. 日次カウンタが上限未満（ブラウザ時間で数える。既定 480 秒/日、UTC 0 時リセット。summaly 側でも `X-Browser-Ms-Used` を足し上げて事前に止める）
  4.5 同時に発火させない（Free の Quick Actions は 10 秒に 1 回のため、summaly 側で直列化し、同じ URL は in-flight で 1 本にまとめる）
  5. ホスト単位の「ブラウザ描画しても thin だった」ネガティブキャッシュ（TTL 24 時間）に未登録
- 描画後の `head_html` を既存の `parseGeneral()` へ流して `Summary` を生成（XSS / URL sanitize / 既存パイプラインをそのまま通す）
- 描画結果も依然として thin だった場合はネガティブキャッシュへ登録し、同じ非 OGP サイトで無料枠を浪費しない
- Worker や Cloudflare が返す 429 は「エラー」ではなく「静かにスキップ」として扱う。日次上限による 429（その日はもう呼ばない）とレート上限による 429（10 秒ほど空ける）は、Worker の応答本文で区別する

### 3. 設定スキーマ (`config.example.toml` / `bin/config-loader.ts` / `bin/healthcheck.ts`)
```toml
[scraping.browser_render]
# SPA (JS 動的 OGP 注入 / fail mode I) 向け Cloudflare Browser Rendering フォールバック。
# 通常経路が HTTP 200 + thin (OGP 欠損) の場合のみ発火する。未利用なら enabled = false のまま。
enabled = false
url = "https://summaly-browser.<your>.workers.dev"
# secret は環境変数 SUMMALY_BROWSER_RENDER_SECRET 経由が推奨
timeoutMs = 15000
dailyBrowserSeconds = 480
```

## 実装ステップ

### Step 1: GO/NO-GO 実機検証 (S)
- [x] 机上調査（2026-12-20）: Browser Run の Free / Paid の上限と料金、KV と Durable Objects の Free 枠を公式ドキュメントで確認し、上の設計詳細に反映した。机上の判定は **条件付き GO**（日次上限をブラウザ時間で数え、Free のレート上限に合わせて直列化すること）
- [x] 実機計測: Worker を deploy せずに、REST の `POST /accounts/{id}/browser-run/content`（または `cf browser-run quick-action content`）を代表 SPA 2〜3 件に向けて実行し、`X-Browser-Ms-Used` と所要時間を記録する。`rejectResourceTypes`・`waitForSelector` の効果と、OGP のないサイトで `waitForSelector` が時間切れになったときにエラーになるか HTML を返すかも確かめる
  - 準備: アカウント ID と、アカウント単位で **`Browser Run - Edit`** の権限を付けた API トークン（運用者が作成する）。計測した分は当日の 10 分枠から引かれる
- **実機計測の結果（2026-12-20、REST `POST /accounts/{id}/browser-run/content`、`rejectResourceTypes: ["image","font","media"]`・`waitUntil: "domcontentloaded"`）。判定は GO（ただし下の 3 点で設計を直す）**

  | 対象 | 待ち合わせ | 結果 | ブラウザ時間 | 所要時間 | `<head>` の大きさ |
  |:--|:--|:--|--:|--:|--:|
  | example.com（OGP なし） | なし | 200 | 0.14 秒 | 2.2 秒 | 0.4 KiB |
  | example.com（OGP なし） | `og:title`（timeout 5000） | **422（code 6002、HTML なし）** | **10.7 秒** | 10.8 秒 | — |
  | ニトリ商品ページ | `og:title` | 200。og:title・og:description は取れたが、og:image が文字列 `undefined` | 3.2 秒 | 3.9 秒 | 390 KiB |
  | ニトリ商品ページ | なし | 200。og:title・og:description・og:image がすべて取れた | 2.4 秒 | 2.9 秒 | 207 KiB |
  | GitHub リポジトリ | `og:title` | 200（サーバ側 OGP あり） | 2.2 秒 | 2.7 秒 | 29 KiB |

  - **`waitForSelector` は使わない:** OGP のないページでは、timeout に 5000 を指定しても約 10.7 秒かかったうえで 422 になり、HTML が返らない（title すら取れない）。ニトリは `domcontentloaded` だけで OGP がそろい、待ち合わせを入れると og:image がまだ `undefined` の途中の状態を拾った。待ち合わせなしを既定にし、必要なら短い `waitForTimeout` を試す
  - **`<head>` を 256 KiB で切り詰めない:** ニトリの `<head>` は 207〜390 KiB で、`og:title` は先頭から約 125 KiB の位置にある（前にインラインスクリプトが並ぶ）。Worker 側では `<head>` を切り詰めるのではなく、`<title>`・`<meta>`・`<link rel="icon">`・JSON-LD だけを抜き出して返す
  - **fail mode J のニトリも救える:** データセンター IP を広く拒否するニトリでも、Browser Run からは 200 で描画できた（2026-12-20 時点）。phase15.4 / phase23.1 で救えなかった経路の代わりになりうる
  - **費用の目安:** OGP のある SPA は 1 回 2〜3 秒。既定の 480 秒/日でおよそ 150〜200 回に当たる

### Step 2: Worker 実装 (`tools/cf-browser-worker/`) (M)
- [x] HMAC 認証＋**Durable Object によるブラウザ時間の日次上限強制**＋`quickAction("content")`（リソース遮断・`og:title` 待機）＋`<head>` 切り出しと `head_html` 返却の Worker を実装
- [x] `README.md` / `wrangler.toml` 整備・`tsc --noEmit` 通過

### Step 3: summaly 本体への後段フォールバック統合 (M)
- [x] `src/utils/browser-render-fallback.ts` 実装（ローカル日次上限カウンタ・ネガティブキャッシュ・HMAC 署名・`maxSize` ガード）
- [x] `src/index.ts` の `isThinSummary` 経路にオプトイン統合
- [x] `bin/config-loader.ts` / `bin/healthcheck.ts` / `config.example.toml` / `docs/deploy-examples/` 更新

### Step 4: テスト・ドキュメント・`phase15.1` 取り下げ・品質ゲート (S〜M)
- [x] `test/browser-render-fallback.test.ts` 追加（thin 時のみ発火・非 thin 時は非発火・日次上限超過時スキップ・直列化・日次とレートの 429 の区別・ネガティブキャッシュ・HMAC 署名・`enabled=false` 無影響）
- [x] [phase15.1-playwright-fallback.md](phase15.1-playwright-fallback.md) に「phase23.2 で代替済み・取り下げ」を明記し、`TODO.md` からも取り下げ・アーカイブへ移動する
- [x] `docs/SETUP.md` / `docs/knowhow/spa-dynamic-ogp-unfixable.md` / `CHANGELOG.md` 更新
- [x] 全検証通過

## 検証

- 通常 OGP 付き HTML では `browser_render` が一切呼ばれないこと
- 空 `<head>` の SPA シェル HTML に対してのみ `browser_render` が 1 回呼ばれ、描画後 `<head>` から OGP が抽出されること
- 日次上限到達後およびネガティブキャッシュ HIT 時は外部リクエストが発生しないこと

## サイズ見積もり

M〜L（Step 1 の GO/NO-GO 確認後、Step 2 と Step 3-4 の 1〜2 セッション）

## 実装完了状況

2026-12-20 に完了し、取り込んだ（b4e3dda..8a4daea）。実装は Antigravity が担当し、Claude が 2 回レビューした（r1 は REQUEST_CHANGES、r2 で承認）。Step 1 の実機計測に合わせて、次の 2 点を設計詳細から変えている。

- **待ち合わせ:** `waitForSelector` を使わず、`gotoOptions.waitUntil: "domcontentloaded"` と `gotoOptions.timeout: 10000` だけを指定する
- **返す内容:** `<head>` を切り詰めず、HTML 全体（走査上限 4 MiB）から `<title>`・`<meta>`・関連 `<link>`・`<base>`・JSON-LD だけを抜き出し、128 KiB を上限に返す

レビューでは次の点を強化した。

- **日次上限（Worker）:** Durable Object の `/reserve`・`/finalize` で、見込みの時間を先に予約し、実測との差を補正する。同時に描画できるのは 2 件まで。DO が落ちたときは 503 で拒否する
- **待ち時間（summaly 側）:** 行列は 3 件まで、待ち時間の上限は 3 秒。DNS 解決（2 秒）を含むジョブ全体に `timeoutMs` の締切を掛ける
- **遷移先の扱い:** 最終 URL がガードを通らなければ、中身を返さず `final_url_rejected` にする
- **失敗の記録:** 失敗したホストは 10 分間ネガティブキャッシュに入れる（429 は除く）。429 の分類は、判断に迷うものをレート上限の側に倒す
- **型チェック:** Worker の型チェックを `pnpm typecheck` に含めた

検証: Node 1005 passed・1 skipped（Worker 12 件を含む）、型チェック・eslint・ビルドはエラーなし。

残り（運用者の作業）:

- Worker のデプロイ（`wrangler deploy`、Durable Objects の migration を含む）
- 本番での実際の描画の確認
- `x-browser-final-url` ヘッダが実際に返るかの確認

## Followup #1（2026-12-20）: 取得エラー時にも描画する

本番の試験で、ニトリは curl_cffi の経路がタイムアウトでエラーになり、薄口の判定まで進まないため Browser Run が使われなかった。ニトリはデータセンターの IP を拒否するので、本番の通常経路では取れない。オーナーの判断で、非ゴールの「bot block（403 / 500）サイトへの無差別適用」を次のように緩めた。

- **発火条件:** プラグインに一致せず、全経路がエラーで終わり、その中に確定的な失敗（404・410・SSRF 拒否・非対応の型など、`isFinalError`）が 1 つもないときにも描画する
- **救援の条件:** 取得エラーのあとの描画では、description・サムネイル・player のどれかがある結果だけを救援とする。title だけの結果（bot block のページの「Access Denied」など）は救援とせず、元のエラーを返して host を 24 時間ネガティブキャッシュに入れる
- **未対応:** ネガティブキャッシュはメモリ上だけで、再起動で消える → Followup #2 で対応

## Followup #2（2026-12-20）: ネガティブキャッシュの永続化と段階的な TTL

Paid プランでは描画のたびに課金されるため、救えないと確定したホストを再起動後も外すようにした。

- **段階的な TTL:** 描画しても救えなかったホスト（head が空・パース失敗・薄口・取得エラー後に description などがない）は、救えなかった回数に応じて 1 日 → 4 日 → 16 日 → 30 日（上限）外す。回数を増やすのは前の記録の期限が切れているときだけで、キューに並んだ同じホストの URL で 1 回の事象が 2 段進まないようにした
- **救えたとき:** 回数を 0 に戻し、期限は残す（並行して救えなかったほかの URL の期限を消さないため）
- **永続化:** `[summaly.cache].sqlitePath` があり Browser Run が有効なとき、同じ SQLite ファイルのテーブル `browser_render_negative_v1` に `{host, expires_at, strikes, updated_at}` を保存する。L2 キャッシュが管理する `PRAGMA user_version` には触らない。期限切れから 90 日たった行は起動時に消す
- **Worker の一時的な失敗:** これまでどおりメモリ上で 10 分外すだけで、回数に数えず保存もしない
- **前提:** 1 プロセスで使う。複数プロセスで同じファイルを共有すると、メモリ上の記録が優先されるため、ほかのプロセスが書いた回数を反映しない
- **防げないこと:** サブドメインを変えながらの投稿はホストが毎回違うので防げない。Worker 側の日次上限が最後の歯止めになる
- **レビュー:** 複数 Fastify インスタンスでストアを巻き添えで外す問題（登録者を確かめてから外すよう修正）、キューでの二重 strike、救えたときの期限消去、追い出し順が FIFO だった点、初期化の例外で done が呼ばれない点を修正した

## Followup #3（2026-12-20）: 取得エラー時の予算制御

本番 7 日間（12-13〜12-20）の集計で、取得エラー起因の描画対象（全経路失敗・確定的な失敗でない・プラグイン外）は 487 ホストあり、うち **1 回のみが 292 ホスト（60%）**、`network_error`・`rate_limited`・`origin_error` の 3 種除外 + 初回から 10 分以上空いた 2 回目から描画にすると **7 日で 150 ホスト・1 日平均約 21 ホスト・約 65 秒** まで落ちることが分かった（`thin` は 1 日 14〜26 ホスト・約 40〜80 秒）。Free の枠枯渇と Paid の不要課金を防ぐため、次を入れた。

- **許可リスト:** 取得エラー後の描画は `bot_blocked`・`timeout`・`connection_dropped` のときだけ行う（`429` は `rate_limited` として分離して除外）。`HedgedRaceAllFailedError` は確定的な失敗が 1 つもないことに加え、causes の最頻値の種別（同数はすべて）が許可リストにあるときだけ許可する
- **2 回目から描画:** 未救済ホストの取得エラー後の描画は、最初の失敗時刻（`first_error_at`、10 分未満の失敗で上書きしない）から 10 分以上たった 2 回目以降のみ行う。記録は 7 日で失効し、`rescued_at` がある救済済みホストは次から 1 回目でも描画する（後で救えなくなったら段階的な TTL が効く）。`thin` 起因には適用しない
- **予算の分離:** `[scraping.browser_render].fetchErrorDailyBrowserSeconds`（既定 `180`、0 以上の整数、0 で無効、`dailyBrowserSeconds` を超える明示指定は起動時エラー）を追加。取得エラー起因のブラウザ時間を UTC 日ごとに別集計し、上限到達後は取得エラー後の描画だけ止める（`thin` は `dailyBrowserSeconds` まで使用可）
- **永続化テーブル v2:** `browser_render_negative_v2` に `first_error_at`・`rescued_at` を追加し、起動時に `browser_render_negative_v1` があればトランザクションで移行して v1 を削除する（`PRAGMA user_version` には触らない）。`prune` は `first_error_at`（7 日以内）・`rescued_at`（90 日以内）も考慮する
- **失敗時の予算加算と段階的 TTL:** 非 200・不正 JSON・`missing_head_html`・`final_url_rejected`・通信失敗でも `browser_ms`（読めないときは要求経過時間）を予算へ加算する（未描画の `429` と `503 quota_unavailable` は除外）。取得エラー起因の Worker 失敗（`503 quota_unavailable` 除く）および `parseGeneral` 例外にも段階的 TTL（`strikes`）を適用する
- **phase24.3 追補（一時期限と段階的 TTL の分離）:** thin 起因の Worker 失敗や `503 quota_unavailable` で付く一時的な 10 分期限をメモリ専用の `tempExpiresAt` に分離し、段階的 TTL（`expiresAt`、SQLite 永続化）と混ぜないようにした。判定待ちの競合で「救えなかった」事象が 10 分期限に隠されて捨てられる問題、`clearBrowserRenderHostStrikes` で 10 分期限が SQLite に書かれる問題、早期 return で `firstErrorAt` のリセットが飛ぶ問題を解消した（形式検証: `formal/browser-render-negative/`）。
