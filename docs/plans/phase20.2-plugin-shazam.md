# phase20.2 — Shazam プラグイン (共有 URL で別の曲がプレビューされる問題)

> **追認 Plan**: 本 Plan は shika さん ([@t1nyb0x](https://github.com/t1nyb0x)) の fork ([t1nyb0x/riin-summaly PR #1](https://github.com/t1nyb0x/riin-summaly/pull/1)) で**実装が先行**し、レビュー・品質ゲート通過後に実装内容から遡って起票したもの。コントリビューションモデル（「コードではなく計画をレビューする」）の設計記録として残す。

## 背景

Shazam の共有 URL `https://www.shazam.com/track/844360542?referrer=share` (V6「WAになっておどろう」) のプレビューに、**まったく別の曲「DtMF - Bad Bunny」** が出る。同じく `/track/603669573` (川本真琴「1/2」) も、調査時点では同じ DtMF が返っていた。

summaly は Shazam 専用のプラグインを持たず、汎用パス (`SummalyBot` UA) で取得していた。

### 調査結果（黒箱確認、2026-12-05 curl 検証済み）

`/track/<id>` の応答は UA によって分かれる:

| UA                                                   | `/track/<id>` の応答                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `facebookexternalhit/1.1` / `Slackbot-LinkExpanding` | **307 → `/song/<appleMusicId>/<slug>`**。正しい曲。`x-cache: MISS` でオリジンに届く          |
| `SummalyBot` / `Twitterbot` / `Discordbot`           | **200、ID と無関係な固定ページ** (953,423 bytes の DtMF ページ)。`x-cache: HIT, age: ~38000` |
| ブラウザ UA                                          | 405                                                                                          |

重要な発見 4 点:

1. **ID と無関係**: `/track/1` や乱数で作った未使用の ID でも、同じ DtMF ページが `x-cache: HIT` で返る。非 allowlist UA に対しては、CDN (Fastly) のキャッシュ済みオブジェクト 1 つが全 ID に返されている
2. **`/song/...` も同類**: リダイレクト先の `/song/...` は SummalyBot UA でも正しく取れるが、未知のクエリを付けると別の曲 (Tame Impala 等) が返る。非 allowlist UA 向けのキャッシュキーが URL を正しく区別していない
3. **失敗に見えない**: エラーではなく 200 + 形の整った OGP で別の曲が返るため、summaly の失敗検出 (hedged race は HTTP 層で `() => true` 判定) には一切引っかからない。経路学習キャッシュの学習でも見つけられない
4. **曲名の表記はパスで決まる**: `Accept-Language: ja-JP` では変わらず、パスのロケール接頭辞で変わる (`/ja-jp/track/844360542` → `og:title="WAになっておどろう - V6：歌詞、…"`、接頭辞なしは `WAninatte odorou - V6`)。未知のロケール (`/xx-yy/track/...`) は Shazam 側が接頭辞を剥がして通常の解決にフォールバックする。`/ja/` は `/ja-jp/` に 301

## ゴール

`www.shazam.com` / `shazam.com` の `/track/<id>` URL について、正しい曲の title / thumbnail / description を返す。

- Facebook bot の UA で `/track/<id>` を取得し、`/song/...` への 307 を追う
- Misskey から渡る `lang` を曲名の表記 (ロケール接頭辞) に反映する
- Facebook bot の UA を固定する他プラグイン (nintendo-store / dmm 等) と、UA の持ち方を揃える

## 設計詳細

### マッチ条件 (`test`)

```typescript
const TRACK_PATH = /^\/(?:([^/]+)\/)?track\/(\d+)\/?$/;

export function test(url: URL): boolean {
	return (
		(url.hostname === "www.shazam.com" || url.hostname === "shazam.com") &&
		TRACK_PATH.test(url.pathname)
	);
}
```

- hostname は完全一致 (`www.shazam.com.evil.example` を弾く)
- ID は数字に限定。先頭のパス要素 1 つはロケール候補として受け取る (形式の検証は `buildTrackUrl` 側)
- `/song/<appleId>/<slug>` は SummalyBot UA でも正しく取れるため**対象外** (プラグインの責務を最小化)

### 取得 URL の組み立て (`buildTrackUrl`, pure 関数 export)

```typescript
const LOCALE = /^[a-z]{2}-[a-z]{2}$/i;

export function buildTrackUrl(url: URL, lang?: string | null): string {
	const m = TRACK_PATH.exec(url.pathname);
	const locale = [m?.[1], lang].find((l) => l != null && LOCALE.test(l));
	return `${url.origin}${locale ? `/${locale.toLowerCase()}` : ""}/track/${m?.[2]}`;
}
```

- ロケールは「URL 側の接頭辞 → `lang`」の順に、`xx-YY` 形式のものを小文字化して使う。形式の検証は `LOCALE` 1 か所に集約
- `Accept-Language` の q 値付き文字列 (`ja,en;q=0.9`) など形式外の `lang` は無視して接頭辞なし
- クエリ (`referrer=share`) は落とす
- `url.origin` を使うので、テストではローカルの fastify mock に向けられる

### UA の指定 — 差し替えるだけ

```typescript
const res = await scpaping(buildTrackUrl(url, opts?.lang), {
	...opts,
	userAgent: FACEBOOK_BOT_UA,
});
return await parseGeneral(url, res);
```

- `FACEBOOK_BOT_UA` は `src/utils/user-agents.ts` に置く (`BROWSER_UA` と同じ「プラグインが上書きに使う UA」の置き場)。`docs/knowhow/age-gate-bypass-pattern.md` 対策 3 と同じ形
- **fallback の設定は潰さない**。nintendo-store / dmm は `fallbackUserAgent: undefined, fallbackRetryCategories: undefined` も渡していたが、これは phase11.9 の古いカスケードの前提で、phase18 の hedged race ではほぼ効果がない:
  - `fallbackRetryCategories` は hedged race で参照されない
  - `fallback_ua` 経路が走るのは先頭が失敗するか 5 秒を超えたときだけで、既定の fallback UA も同じ Facebook UA
  - 例外: 運用者が `[scraping.fallback].userAgent` を別の UA に変えていて、かつ先頭が 5 秒を超えたときだけ、違う UA で取ったページが採用されうる (既定の設定では起きない)
- `parseGeneral` には元の URL を渡す (Shazam の og 値は絶対 URL なので支障なし)

### `skipRedirectResolution = true`

`summaly()` 冒頭の HEAD probe は `SummalyBot` UA で送られ、固定ページに当たって 200 が返るだけ (URL は変わらない)。無害だが 1 リクエスト無駄になるため省く。短縮 URL も無い。

### UA 定数の整理 (付随変更)

Facebook bot の UA の文字列は `FACEBOOK_BOT_UA` だけが持ち、使う側が目的に応じて直接参照する:

| 使う側                                                 | 目的                                           |
| ------------------------------------------------------ | ---------------------------------------------- |
| nintendo-store / dmm / shazam / spotify / google-drive | 「このサイトは Facebook bot の UA で取る」     |
| `bin/config-loader.ts` (`fallbackUserAgent` の既定値)  | fallback 経路の既定値として Facebook UA を選ぶ |

- 旧 `DEFAULT_FALLBACK_UA` (`src/utils/got.ts`) は廃止 (公開 API ではない)。「fallback であること」は代入先の `fallbackUserAgent` が表す
- これで fallback の既定値を将来変えても、Facebook UA を固定しているプラグインは巻き込まれない。旧状態では google-drive が `DEFAULT_FALLBACK_UA` を参照していたため、fallback の既定値を変えると google-drive の UA も黙って変わる状態だった
- spotify の `fetchArtist` が fallback / proxy / curl_cffi / 経路キャッシュ記録をまとめて止めている部分はそのまま。UA を守るためではなく、補助取得で外部経路の quota やキャッシュを汚さないための意図的な設定 (phase20.1)

## ステップと完了状況

- [x] Step 1: 調査 — UA 別の黒箱比較、CDN キャッシュ挙動、ロケール接頭辞の挙動 (上記の調査結果)
- [x] Step 2: テスト先行 — `test()` マッチ / `buildTrackUrl` (lang なし・`ja-JP`・URL 側ロケール優先・不正ロケールのフォールバック・q 値付き lang・クエリ除去) / fastify mock で「Facebook UA にだけ 307 を返し、それ以外には固定ページ」を再現して 307 追従を確認。計 3 件
- [x] Step 3: プラグイン本体 (`src/plugins/shazam.ts`) + `src/plugins/index.ts` 登録
- [x] Step 4: 設定 example 同期 — `config.example.toml` と `docs/deploy-examples/summaly-config.example.toml` の**両方**の `[plugins].allowed` に `"shazam"` (NSFW ではないのでアクティブ形式)
- [x] Step 5: ドキュメント — README プラグイン表 / `docs/Plugins.md` (shazam セクション) / CHANGELOG / `dev/sample-urls.ts` / knowhow (`age-gate-bypass-pattern.md`)
- [x] Step 6: UA 定数の整理 — `FACEBOOK_BOT_UA` 新設、nintendo-store / dmm / spotify / google-drive / config-loader を置き換え、`DEFAULT_FALLBACK_UA` 廃止
- [x] Step 7: レビュー + 品質ゲート (typecheck / eslint / build / test、計 737 件 pass)
- [x] Step 8: E2E 検証 (ビルド成果物から実際の Shazam に対して):

| URL                               | `lang` なし             | `lang=ja-JP`              |
| --------------------------------- | ----------------------- | ------------------------- |
| `/track/844360542?referrer=share` | `WAninatte odorou - V6` | `WAになっておどろう - V6` |
| `/track/603669573?referrer=share` | `1/2 - Kawamoto Makoto` | `1/2 - 川本真琴`          |

- [x] Step 9: 本番動作確認 (デプロイ後 — 運用者側)。`config.toml` の `[plugins].allowed` に `"shazam"` を追加する

## 方針からの変更 — 共通ヘルパーを作って取りやめた

実装の途中で、nintendo-store / dmm / shazam の「Facebook UA 固定 + fallback 無効化」を共通ヘルパー `scpapingAsSnsBot()` (`src/utils/got.ts`) にまとめた (7be4aae)。shika さんのレビューで違和感が出て、言語化したうえで取りやめた (14b5152):

1. **呼ぶ側が `scpaping` の内部事情を知って外から潰していた**: 「fallback が UA を上書きする」ことを知って `fallbackUserAgent` 等を打ち消す形で、アダプターのように見えた。しかもその打ち消しは phase18 以降ほぼ効果がなかった
2. **原則に逆行していた**: README / `docs/SETUP.md` / `docs/knowhow/domain-strategy-cache.md` の原則は「プラグインは extraction 専用、経路選択は経路学習キャッシュ専用」。ヘルパーはプラグイン側の経路制御を正式な道具にする方向で、廃止済みの `forceX` フラグと同じ向きだった
3. **経路のラベルと中身がずれる**: プラグインが `userAgent` を上書きすると、hedged race の `default` 経路のまま中身だけ Facebook UA になり、学習やログにも `default` で記録される
4. **「Facebook」と「fallback」が混ざった**: UA を `DEFAULT_FALLBACK_UA` から借りていたため、「Facebook bot の UA」と「fallback の既定値」の区別がコードから消えていた

UA を差し替えるだけにすると、knowhow の既存パターン (対策 3) と syosetu / kakuyomu の書き方に揃い、経路を選ぶ新しい道具も増えない。

## レビュー指摘と対応

| #   | Severity             | 指摘                                                                                         | 対応                                                       |
| --- | -------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1   | Medium               | `docs/Plugins.md` の「組み込み 14 プラグイン」が実数とずれている (google-drive 追加時点から) | ✅ 数字を削除 (プラグイン追加のたびに直す箇所を増やさない) |
| 2   | Low                  | `skipRedirectResolution` が無く、HEAD probe が SummalyBot UA で 1 リクエスト無駄に走る       | ✅ `skipRedirectResolution = true`                         |
| 3   | Low                  | `scpapingAsSnsBot` が `DEFAULT_FALLBACK_UA` を使い、名前と用途がずれる                       | ✅ ヘルパー廃止 + `FACEBOOK_BOT_UA` 新設で構造的に解消     |
| 4   | Low                  | `buildTrackUrl` は `test()` を通らない URL だと `/track/undefined` を組み立てうる            | 許容 (`test()` 通過が前提で、他プラグインと同じ前提)       |
| 5   | Low                  | nintendo-store の UA 説明の JSDoc が `NINTENDO_HOST` 定数に付く形になった                    | 許容 (内容はプラグイン全体の説明として読める)              |
| 6   | Low                  | ロケール形式 (`[a-z]{2}-[a-z]{2}`) が `TRACK_PATH` と `LOCALE` で二重定義                    | ✅ 検証を `LOCALE` 1 か所に集約                            |
| 7   | Low                  | fallback 無効化の挙動を検証するテストが無い                                                  | 対象外 (ヘルパー廃止で fallback 無効化自体を削除)          |
| 8   | — (shika さんのレビュー) | ヘルパー化に違和感 (上記「方針からの変更」)                                                  | ✅ ヘルパー廃止、UA 差し替えだけに統一                     |

## リスクと判断

- **Shazam 側の仕様変更**: Facebook UA への 307 をやめた場合、または非 allowlist UA 向けの固定ページの挙動が変わった場合に壊れる。壊れ方は「別の曲が出る」で、エラーにならず気付きにくい。気付いたら skill `/url-preview-check` の手順で UA 別の黒箱比較から確認する
- **UA の倫理判断**: nintendo-store / dmm と同じ。Shazam が Facebook / Slack のリンクプレビュー bot を通しているのは SNS 共有を意図したもので、OGP 取得のためにその導線に乗る使い方
- **ロケール接頭辞**: 未知のロケールは Shazam 側が剥がしてフォールバックするので、`lang` をそのまま流しても壊れない (確認済み)

## 関連 knowhow / 関連プラグイン

- `docs/knowhow/age-gate-bypass-pattern.md` — 対策 3 (bot allowlist UA)、UA は差し替えるだけでよいこと
- `docs/knowhow/domain-strategy-cache.md` / `docs/knowhow/hedged-fallback.md` — 経路学習キャッシュと hedged race
- `src/plugins/nintendo-store.ts` / `src/plugins/dmm.ts` — 同型の SNS bot UA allowlist パターン

## 将来検討

- **`/ja/track/...` 形式**: 2 文字だけのロケールは `LOCALE` に合わず接頭辞なしで取得する (Shazam 側では `/ja-jp/` に 301)。実際の共有 URL で見かけたら対応を検討
- **`/song/...` のクエリ付き URL**: 未知のクエリ付きで SummalyBot UA だと別の曲が返る (調査結果 2)。本 phase は `/track/` のみ対象。`/song/` の共有 URL が実際に流通しているか確認できたら、同じ扱いに広げるか検討

## サイズ

S〜M (プラグイン本体は S。UA 定数の整理とヘルパー化の取りやめを含めて M 寄り)
