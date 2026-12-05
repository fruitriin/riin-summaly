# phase20.2: Shazam プラグイン (別の曲がプレビューされる問題)

## 症状

`https://www.shazam.com/track/844360542?referrer=share` (V6「WAになっておどろう」) のプレビューに「DtMF - Bad Bunny」が出る。

## 原因 (2026-12-05 curl で確認)

- Shazam は `/track/<shazamId>` を `/song/<appleMusicId>/<slug>` に解決 (307) するのを **`facebookexternalhit` / `Slackbot-LinkExpanding` UA に限っている**
- `SummalyBot` / `Twitterbot` / `Discordbot` UA には **ID と無関係な固定ページ** が 200 で返る。存在しない ID (`/track/1`、乱数 ID) でも同じ 953,423 bytes の DtMF ページで、`x-cache: HIT, age: ~38000` = CDN (Fastly) にキャッシュされた単一オブジェクト
- `/song/...` にも未知のクエリを付けると別の曲 (Tame Impala 等) が返る。非 allowlist UA へのキャッシュキーが URL を正しく区別していない
- FB UA は常に `x-cache: MISS` でオリジンに届き、正しく解決される
- エラーではなく 200 + 正しい形の OGP で別の曲が返るため、summaly の失敗検出には一切引っかからない

## 対応

- `src/plugins/shazam.ts`: `/(<locale>/)?track/<id>` にマッチ。`buildTrackUrl` でクエリを落としてロケール接頭辞を付け、FB UA 固定で取得
- 曲名表記は `Accept-Language` では変わらず、パス接頭辞 (`/ja-jp/`) で変わるため `lang` を接頭辞に変換
- UA は `scpaping(url, { ...opts, userAgent: FACEBOOK_BOT_UA })` で差し替えるだけ。`FACEBOOK_BOT_UA` を `src/utils/user-agents.ts` に置き、`nintendo-store` / `dmm` / `google-drive` と共有する。fallback UA の既定値 (`bin/config-loader.ts`) もこれを直接入れ、`DEFAULT_FALLBACK_UA` は廃止 (「fallback であること」は代入先 `fallbackUserAgent` が表す。fallback の既定値を変えても Facebook UA を固定しているプラグインは巻き込まれない)
- 方針からの変更: 一度 `scpapingAsSnsBot()` (UA 固定 + fallback 無効化のラッパー) に共通化したが、取りやめた。理由:
  - fallback の無効化は phase18 以降ほぼ効果がない (`fallbackRetryCategories` は hedged race で未参照、`fallback_ua` 経路は先頭が失敗 / 5 秒超過のときだけ走り、既定 UA も同じ Facebook UA)
  - 呼ぶ側が `scpaping` の内部事情を知って外から潰す形で、アダプターのように見えた
  - 「経路選択は経路学習キャッシュ専用」の原則に対して、プラグイン側の経路制御を正式な道具にする方向 (廃止済みの `forceX` と同じ方向) だった
  - UA を `fallback` の既定値から借りていたため、「Facebook bot の UA」と「fallback の既定値」の区別が消えていた
- 原則に完全に沿う形 (bootstrap による経路固定を、学習が無効でも効かせる) は phase20.3 に回す

## 完了状況

- [x] テスト先行 (test() マッチ / buildTrackUrl / fastify mock で UA 分岐 + 307 追従)
- [x] プラグイン実装 + `FACEBOOK_BOT_UA` の共有 (nintendo-store / dmm も UA 差し替えだけに統一)
- [x] README / Plugins.md / 両 config example / dev sample / CHANGELOG
- [x] E2E: 2 URL × lang 有無で正しい曲名 (2026-12-05)
