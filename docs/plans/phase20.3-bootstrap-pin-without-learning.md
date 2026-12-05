# phase20.3: bootstrap の経路固定を、学習が無効でも効かせる

## 背景

README / `docs/SETUP.md` / `docs/knowhow/domain-strategy-cache.md` の原則は
「プラグインは extraction 専用、経路選択は経路学習キャッシュ専用」。

ところが `nintendo-store` / `dmm` / `shazam` は、プラグイン内で `userAgent: FACEBOOK_BOT_UA` を指定している。
これはプラグインが経路 (SNS Preview Bot UA) を選んでいることになる。

原則どおり bootstrap (`data/domain-strategy-bootstrap.jsonl`) に `fallback_ua` を書けない理由:

- 3 サイトとも SummalyBot UA で **200 だが中身が違う** ページを返す (shazam: 別の曲 / dmm: 年齢ゲート / nintendo: Akamai challenge)。
  hedged race は HTTP 層で `() => true` 判定なので失敗に気づかず、学習では見つけられない → bootstrap による固定が必須
- bootstrap は経路学習キャッシュ (`setActiveCache`, `src/index.ts`) が有効なときしか読まれない。
  deploy example では `[scraping.strategy_cache].enabled = false` (proxy + curl_cffi が前提、phase16.3 fail-fast)。library mode でも効かない
- プラグインが UA を上書きすると、経路のラベルは `default` のまま中身だけ Facebook UA になり、学習やログにも `default` で記録される

## やりたいこと (案)

- 「学習」と「bootstrap による固定」を分け、学習が無効でも bootstrap の champion 固定は効くようにする
- 3 サイトを bootstrap の `fallback_ua` エントリにし、プラグインから UA 指定を外す (`nintendo-store` はプラグインごと不要になる見込み)
- `fallback_ua` 経路は `fallbackUserAgent` 未設定 (library mode の既定) だとゲート不通過になる。固定エントリのときの扱いを決める必要がある
- bootstrap に proxy / curl_cffi のエントリがあると起動時 fail-fast する件 (phase16.3) との整合を取る

## 着手トリガー

プラグイン側で UA を指定するサイトがさらに増えたとき。
