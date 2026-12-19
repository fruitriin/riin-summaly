# phase20.5 — UA の固定を `pinnedUserAgent` として fallback UA から分ける

## 背景

SNS bot の UA でないと **200 で別のページ** を返すサイトがある。

| サイト | 必要な UA | 他の UA で返るもの |
|---|---|---|
| shazam (`/track/<id>`) | `facebookexternalhit` | ID と無関係な曲のページ (phase20.2) |
| dmm / FANZA | `facebookexternalhit` | 年齢ゲート |
| nintendo-store | `facebookexternalhit` | Akamai の bot challenge |
| syosetu / kakuyomu | `Twitterbot/1.0` | 年齢ゲート (なろう R-18) |
| spotify (補助取得) | `facebookexternalhit` | アーティスト情報のない OGP |

これらのプラグインは `scpaping(url, { ...opts, userAgent: <bot UA> })` で UA を上書きしていた。
しかし `userAgent` は「運用者の名乗り」で、hedged race の `fallback_ua` 経路は UA を運用者の
`[scraping.fallback].userAgent` に差し替えて発火する。経路ごとの UA は次のとおり。

| 経路 | 送る UA |
|---|---|
| `default` | `userAgent` |
| `proxy` | `userAgent` (ヘッダをそのまま転送) |
| `curl_cffi` | `userAgent` (`user-agent` は上書き許可ヘッダ) |
| `fallback_ua` | 運用者の `fallbackUserAgent` |

運用者が fallback UA を Facebook bot 以外 (ブラウザの UA 等) に変えていると、先頭の経路が失敗するか
5 秒を超えたときに、`fallback_ua` 経路が間違ったページを 200 で取ってきて race に勝ちうる。
hedged race は HTTP 層で成否を判定するので、200 の間違ったページを失敗として扱えない。

1 つの設定値に「bot block を避けるために差し替えてよい UA」と「サイトの都合で変えてはいけない UA」の
2 つの意味が混ざっているのが根本原因。

## ゴール

- 「サイトの都合で固定する UA」を `GeneralScrapingOptions.pinnedUserAgent` として分ける
- `pinnedUserAgent` があるときは、どの経路もその UA で送り、UA を差し替える `fallback_ua` 経路は発火しない
- UA を上書きしていたプラグインをすべて `pinnedUserAgent` に移す

## 非ゴール

- 経路の選択をプラグインから制御すること (「経路選択は経路学習キャッシュ専用」の原則を守る)。
  `pinnedUserAgent` は「この UA が必要だ」という条件の宣言で、条件を満たせない経路をゲートで外すだけ
- bootstrap の `fallback_ua` エントリで経路を固定する案 (phase20.2 のレビュー中に作者が検討)。
  `fallbackUserAgent` が Facebook bot の UA であることを前提にするので、2 つの意味が混ざったままになる
- `SummalyOptions` (ライブラリ利用者・運用者向け) への公開。プラグイン内部の指定に限る

## 設計

- `getGotOptions`: UA の優先順位を `pinnedUserAgent || userAgent || DEFAULT_BOT_UA` にする (空文字列は未指定扱い)
- `buildFallbackConfig`: `pinnedUserAgent` があれば `undefined` を返す。`fetchByStrategy` の `fallback_ua` は
  設定がなければ `null` (ゲート不通過) を返すので、hedged race 側の変更は不要
- 経路学習キャッシュが `fallback_ua` を champion として覚えていた場合、champion がゲート不通過になり、
  challenger が並列発火する既存の動きで回復する

## ステップと完了状況

- [x] Step 1: `GeneralScrapingOptions.pinnedUserAgent` を追加し、`getGotOptions` / `buildFallbackConfig` に反映
- [x] Step 2: プラグインの移行 — dmm / nintendo-store / shazam / syosetu / kakuyomu / spotify
  - spotify の `fetchArtist` は `fallbackUserAgent` / `fallbackRetryCategories` を潰す行を削除した。
    proxy / curl_cffi / 経路学習キャッシュ記録の無効化は quota とキャッシュ汚染を防ぐための意図的な設定なので残す
- [x] Step 3: google-drive の `/view` (OGP の取得) は `getResponse` を直接使っていて、`opts?.userAgent ?? FACEBOOK_BOT_UA`
  と運用者の UA が優先されていた。Drive は Facebook bot の UA にしか OGP を返さないので `FACEBOOK_BOT_UA` に固定した。
  thumbnail の取得は Facebook bot の UA が必要だという根拠がないので変えていない
- [x] Step 4: テスト (`test/index.test.ts` の phase20.5)
  - Facebook bot の UA にだけ遅れて正しいページを返し、他の UA には即座に間違ったページを返すサーバーで、
    `pinnedUserAgent` なら正しいページが採用され、運用者の fallback UA が送られないこと
  - 対照: `userAgent` の上書きでは間違ったページが勝つこと (変更前の穴の再現)
  - `getGotOptions` の UA の優先順位と、`buildFallbackConfig` が `undefined` を返すこと
- [x] Step 5: ドキュメント — knowhow `age-gate-bypass-pattern.md` 対策 3 / `embed-endpoint-design.md` / Plugins.md / CHANGELOG / TODO

## リスクと判断

- **プラグインの外から UA を変えられなくなる**: 運用者の `[summaly].userAgent` は、`pinnedUserAgent` を使うプラグインには効かない。
  これらのサイトは特定の UA でないと正しいページを返さないので、上書きできないほうが正しい
- **`fallback_ua` 経路で救えていたケースを失う可能性**: 固定した UA 自体がブロックされた場合、以前は運用者の fallback UA で
  取り直せた。ただし取れるのは間違ったページなので、救えていたとは言えない
