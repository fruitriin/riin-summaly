# oEmbed 直叩きプラグインのファクトリ化

phase21.4 で `createOEmbedPlugin(spec)`（`src/utils/oembed-plugin.ts`）を導入し、Vimeo / SoundCloud / SpeakerDeck / Reddit / Flickr を宣言だけで追加した。そのときの判断と落とし穴をまとめる。

## 採用の判断基準

プロバイダは「HTML 取得の省略で速くなる」か「HTML が取れない・欠ける場合の救済になる」のどちらかがあるときだけ採用する。実測した値は計画書 `docs/plans/phase21.4-oembed-provider-registry.md` の Step 1 にある。

- 家庭用回線の計測だけで決めない。Reddit は家庭用回線では HTML が 200（ただし OGP のない JS スタブ）だが、本番 IP からは HTML が 403 で、`/oembed` は 200 を返した。採用の価値は本番から `ssh` で確かめて初めて分かる
- TikTok は oEmbed が返っても `title` / `author_name` / `thumbnail_url` が欠けるため不採用にした。「oEmbed がある」だけでは採用しない

## 失敗したら general() に戻す

oEmbed が 404・403・5xx を返す、型が合わない、`null` になる、のいずれでも `general(url, opts)` で取り直す。ディスパッチャ（`src/index.ts`）は `null` を `failed summarize` にするので、フォールバックがないと「これまで汎用パスで出ていたカード」が失敗に変わる。埋め込み禁止・非公開の動画、`test()` に一致するが oEmbed 非対応のパス、プロバイダ障害が該当する。

例外として、プライベート IP ガードのエラー（`Private IP Rejected` / `Invalid IP`）は取り直さずにそのまま投げる。

## iframe の検証

- `allowedIframeHosts` は `URL.hostname` の完全一致で見る。`player.vimeo.com@evil.com` や `player.vimeo.com.evil.com` はこれで落ちる
- userinfo 付き、既定以外のポート付きの src も拒否する
- `player.url` には検証に使った `URL` の `href` を出す。生の文字列を出すと、検証した値と出力する値がずれる
- `thumbnail_url` も http(s) に限る。`data:` は下流の sanitize を通ってしまう

## 汎用パスで player が落ちる例

SpeakerDeck の oEmbed は `version` が数値の `1` で、`html` の末尾に改行がある。汎用パスの `getOEmbedPlayer` は `version === '1.0'` と `endsWith('</iframe>')` を要求するので、player が `null` になる。直叩きのプラグインならこの判定を通らない。

## テストとの関係

`test/config-example-plugins.test.ts` と `test/readme-plugins.test.ts` は、各プラグインのファイルからリテラルの `export const name = '...'` を正規表現で拾う。ファクトリで生成するプラグインでも、ファイルごとにリテラルの `name` を書いておく必要がある。

## oEmbed では分からないこと

oEmbed には成人向けかどうかの情報がないため、`sensitive` は常に false になる。Flickr の制限付き写真も高解像度の `url` がそのまま出る。
