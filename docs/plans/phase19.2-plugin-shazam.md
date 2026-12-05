# phase19.2: Shazam プラグイン (別の曲がプレビューされる問題)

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
- DRY: `nintendo-store` / `dmm` で重複していた「FB UA 固定 + fallback 無効化の scpaping」を `scpapingAsSnsBot()` (`src/utils/got.ts`) に集約し、3 プラグインで共有。UA 文字列は既存の `DEFAULT_FALLBACK_UA` を再利用

## 完了状況

- [x] テスト先行 (test() マッチ / buildTrackUrl / fastify mock で UA 分岐 + 307 追従)
- [x] プラグイン実装 + 共通ヘルパー抽出 + 既存 2 プラグインの置き換え
- [x] README / Plugins.md / 両 config example / dev sample / CHANGELOG
- [x] E2E: 2 URL × lang 有無で正しい曲名 (2026-12-05)
