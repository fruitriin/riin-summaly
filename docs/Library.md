Library.md — ライブラリとしての利用
================================================================

summaly を **Node.js ライブラリとして直接 import** して使う場合のリファレンスです。

Fastify サーバとして運用する場合（Misskey 管理人など）は **[SETUP.md](SETUP.md)** を、組み込みプラグインの仕様やカスタムプラグインの書き方は **[Plugins.md](Plugins.md)** を参照してください。

インストール
----------------------------------------------------------------

```
npm install @misskey-dev/summaly
```

最小サンプル
----------------------------------------------------------------

```javascript
import { summaly } from '@misskey-dev/summaly';

const summary = await summaly('https://www.youtube.com/watch?v=NMIEAhH_fTU');
console.log(summary);
```

出力例:

```json
{
  "title": "【アイドルマスター】「Stage Bye Stage」(歌：島村卯月、渋谷凛、本田未央)",
  "icon": "https://www.youtube.com/favicon.ico",
  "description": null,
  "thumbnail": "https://i.ytimg.com/vi/NMIEAhH_fTU/maxresdefault.jpg",
  "player": {
    "url": "https://www.youtube.com/embed/NMIEAhH_fTU?feature=oembed",
    "width": 200,
    "height": 113,
    "allow": ["autoplay", "clipboard-write", "encrypted-media", "picture-in-picture", "web-share", "fullscreen"]
  },
  "sitename": "YouTube",
  "activityPub": null,
  "fediverseCreator": null,
  "url": "https://www.youtube.com/watch?v=NMIEAhH_fTU"
}
```

複数画像を返すサイト（nitori プラグイン等）の出力例:

```json
{
  "title": "Example product",
  "thumbnail": "https://store.example.com/images/img1.jpg",
  "medias": [
    "https://store.example.com/images/img1.jpg",
    "https://store.example.com/images/img2.jpg",
    "https://store.example.com/images/img3.jpg"
  ],
  "player": {
    "url": null,
    "width": null,
    "height": null,
    "allow": []
  },
  "sitename": "Example Store",
  "sensitive": false,
  "url": "https://store.example.com/products/..."
}
```

`summaly(url, opts?)` の `opts` はすべて optional。

opts (`SummalyOptions`) — ライブラリ利用時に効くオプション
----------------------------------------------------------------

下表のオプションは `summaly()` 関数を直接呼ぶときに参照されます。Fastify プラグインモード専用のオプション（`inMemoryCache` / `inFlightDedup` / `cacheMaxAge` / `parseFailureLog` 等）は `summaly()` に渡しても無視されます — 後述の「Fastify モード専用オプション」を参照。

| プロパティ | 型 | 説明 | デフォルト |
|:--|:--|:--|:--|
| **lang** | *string* | リクエストの `Accept-Language` | `null` |
| **followRedirects** | *boolean* | `summaly()` の **初期 HEAD/GET でリダイレクト解決をするか**。`KNOWN_SHORT_HOSTS` のホストは false でも HEAD/GET 解決される。本フラグは scrape 本体の HTTP リダイレクト follow には影響しない（後者は常に有効、`maxRedirects: 5` + プライベート IP ガードで抑制） | `true` |
| **plugins** | *SummalyPlugin[]* | カスタムプラグイン（組み込みより後ろに連結。詳細は [Plugins.md](Plugins.md)） | `null` |
| **userAgent** | *string* | リクエストの `User-Agent` | `Mozilla/5.0 (compatible; SummalyBot/[version]; +https://github.com/fruitriin/riin-summaly)` |
| **responseTimeout** | *number* | フェーズ単位のタイムアウト（DNS解決・接続・レスポンス各々）ミリ秒 | `20000` |
| **operationTimeout** | *number* | リクエスト全体のタイムアウト ミリ秒 | `60000` |
| **contentLengthLimit** | *number* | レスポンスサイズ上限（content-length ヘッダ + ストリーミング両方で検査） | `10485760` (10 MiB) |
| **contentLengthRequired** | *boolean* | true なら content-length 未返却サーバをエラー扱い | `false` |
| **agent** | *Got.Agents* | カスタム HTTP エージェント（プロキシ用途。設定するとプライベート IP 拒否は無効化される） | `null` |
| **allowedPlugins** | *string[]* | 利用許可するプラグイン名の配列。`undefined` で全有効、`[]` で組み込み全 disable | `undefined` |
| **useRange** | *boolean* | `Range: bytes=0-N-1` で先頭領域のみ取得して帯域節約（サーバ未対応時は通常 GET と同等にフォールバック）。明示 `false` で off | `true` |
| **enablePdf** | *boolean* | PDF レスポンスのタイトル取得を有効化（5 層のハング対策付き）。`false` を明示すると環境変数 `SUMMALY_ENABLE_PDF=true` を上書きする | `undefined` |
| **fallbackUserAgent** | *string* | hedged race の `fallback_ua` 経路で使う UA。`undefined` または空文字列なら `fallback_ua` 経路は無効。`SummalyBot` 文字列を WAF が弾くサイトを `facebookexternalhit/1.1` 等で救援する用途 | `undefined` |
| **fallbackRetryCategories** | *SummalyErrorCategory[]* | 旧カスケード時代の後方互換フィールド（hedged race ではすべてのリトライ可能エラーで並列発火するため機能上は不使用） | `undefined` |
| **proxyFallback** | *ProxyFallbackConfig* | Cloudflare Workers proxy 経由の救援経路。`{ enabled, url, secret, timeoutMs, startupCheck? }`。Fastify モードでは `[scraping.proxy]` から自動注入され、hedged race の challenger として全 `https:` URL に並列発火する | `undefined` |
| **curlCffiFallback** | *CurlCffiFallbackConfig* | curl_cffi (libcurl-impersonate) 経由の TLS フィンガープリント偽装経路。`{ enabled, uvPath, projectDir, impersonate, timeoutMs, daemonUrl?, socketPath?, daemonSecret? }`。Fastify モードでは `[scraping.curl_cffi]` から自動注入され、hedged race の challenger として全 `https:` URL に並列発火する（SSRF 防御は Python 側 `assert_public_ip` + `CURLOPT_RESOLVE`）。production server には `uv` + `cd tools/curl-cffi-fetcher && uv sync` 必須 | `undefined` |
| **homeRelay** | *HomeRelayConfig* | 自宅回線上の `fetch-daemon --home-relay` を経由するオプトイン経路。`{ enabled, url, secret, timeoutMs, impersonate?, onlyOnFallback? }`。Fastify モードでは `[scraping.home_relay]` から自動注入され、既定（`onlyOnFallback: true`）では他経路全滅時のみ Stage 2 で発火する。`https:` または Tailscale（`100.64.0.0/10` / `*.ts.net`）の `http:` のみ許可 | `undefined` |
| **browserRender** | *BrowserRenderConfig* | Cloudflare Browser Run Worker 経由の後段フォールバック（オプトイン）。`{ enabled, url, secret, timeoutMs, dailyBrowserSeconds, fetchErrorDailyBrowserSeconds? }`。Fastify モードでは `[scraping.browser_render]` から自動注入され、薄口 (`isThinSummary`) または条件を満たす取得エラー時のみ発火する | `undefined` |
| **domainStrategyCache** | *DomainStrategyCacheOptions* | 経路学習キャッシュ設定。host + path prefix 1〜2 段ごとに「成功した取得経路」(`default` / `fallback_ua` / `proxy` / `curl_cffi` / `home_relay`) を学習・JSONL 永続化し、次回以降のリクエストで champion（第一候補）として使う。`{ enabled, bootstrapPath?, runtimePath?, maxEntries?, consecutiveFailureThreshold?, compactionThreshold? }`。Fastify モードでは `[scraping.strategy_cache]` から自動インスタンス化され、npm 同梱の `data/domain-strategy-bootstrap.jsonl` が自動ロードされる。異なる pathKey で同じ非 default 経路が 3 回成功すると host レベルエントリへ自動昇格する | `undefined` |
| **hedgedThresholdMs** | *number* | Hedged race の champion 単独猶予期間 ms。champion がこの時間内に valid を返さなければ challenger (残り全 strategy) を並列発火。0 で即時並列発火 (debug 用) | `5000` |
| **hedgeSuppressTtlMs** | *number* | hedge 負の学習の抑制 TTL ms。全経路失敗した host はこの期間 challenger 並列発火を抑制し champion のみ発火する (rate limit サイトへの多重リクエスト防止)。champion 成功で即解除 | `3600000` (1h) |
| **embedBaseUrl** | *string* | Fastify モード専用。`/embed?url=...` を経由したプレイヤー iframe 用 HTML を返す自身の公開 URL ベース。設定すると `renderEmbed` 実装プラグイン（`syosetu` / `kakuyomu` / `google-drive` / `dmm` / `dlsite` / `iwara` / `komiflo` / `nijie`）が Summary の `player.url` を `<embedBaseUrl>/embed?url=<encoded>` で組み立てる。`[embed].publicUrl` から自動投入 | `undefined` |
| **embedConfig** | *{ enabled, allowedPlugins, frameAncestors }* | Fastify モード専用。`/embed` エンドポイントの有効化 + CSP `frame-ancestors`。`[embed]` TOML から自動投入され、`allowedPlugins` は Fastify 起動時に `renderEmbed` 実装プラグイン × `[plugins].allowed` から自動構成される（TOML の `[embed].allowedPlugins` は廃止済み） | `undefined` |

### 環境変数

| 変数 | 効果 |
|:--|:--|
| `SUMMALY_ALLOW_PRIVATE_IP=true` | プライベート IP 宛のリクエストを許可（テスト用） |
| `SUMMALY_FAMILY=4` / `=6` | IP family を強制 |
| `SUMMALY_ENABLE_PDF=true` | `enablePdf` 未指定時のフォールバック |
| `SUMMALY_PROXY_SECRET` | `[scraping.proxy].secret` より優先される HMAC シークレット |
| `SUMMALY_CURL_CFFI_SECRET` | `[scraping.curl_cffi].daemonSecret` より優先される v2 HMAC シークレット |
| `SUMMALY_HOME_RELAY_SECRET` | `[scraping.home_relay].secret` より優先される v2 HMAC シークレット |
| `SUMMALY_BROWSER_RENDER_SECRET` | `[scraping.browser_render].secret` より優先される HMAC シークレット |

### Fastify モード専用オプション

下記オプションは `fastify.register(Summaly, opts)` 経由でのみ意味を持ちます。`summaly()` 関数に渡しても何もしません。詳細は [SETUP.md](SETUP.md) 参照。

| プロパティ | 説明 |
|:--|:--|
| `cacheMaxAge` / `cacheErrorMaxAge` | レスポンスの `Cache-Control` ヘッダ |
| `inMemoryCache` / `inMemoryCacheMaxEntries` | プロセス内 LRU キャッシュ |
| `sqliteCachePath` / `sqliteCacheMaxEntries` | `node:sqlite` によるオプトイン L2 永続キャッシュ（Node.js 22.5+、`inMemoryCache: true` 併用推奨） |
| `inFlightDedup` | 同一 URL の並列リクエストを 1 本化 |
| `parseFailureLog` / `parseFailureLogMaxGroups` / `parseFailureLogSamplesPerGroup` / `parseFailureLogJsonlPath` / `parseFailureLogJsonlMaxBytes` | パース失敗ドメインのログ集約 + JSONL 永続化 |
| `parseFailureLogBlockedJsonlPath` / `parseFailureLogBlockedJsonlMaxBytes` | 迂回候補ログ JSONL (phase11.6)。4xx/5xx・timeout・SSRF block 等の「フィルタ対象」失敗を別ファイルに集約。「公開 HTML はブロックだが別 API で同等情報が取れる」パターン発見用 |

戻り値
----------------------------------------------------------------

ほぼ全フィールドが nullable です（`player` のみ非 null）。

### `SummalyResult`

| プロパティ | 型 | 説明 |
|:--|:--|:--|
| **title** | *string* \| *null* | ページのタイトル |
| **icon** | *string* \| *null* | ページのアイコン URL |
| **description** | *string* \| *null* | ページの説明 |
| **thumbnail** | *string* \| *null* | ページのサムネイル URL。汎用パスでは `og:image` → `twitter:image` → `image_src` → JSON-LD (`thumbnailUrl` / `image`) → `apple-touch-icon` の順で探し、いずれも無い場合は HEAD 検証済みの favicon を採用する。`thumbnail === icon` のとき favicon フォールバックが発動した状態 |
| **sitename** | *string* \| *null* | サイト名。汎用パスでは `og:site_name` → `application-name` → JSON-LD (`publisher.name` / `isPartOf.name`) → ホスト名の順 |
| **player** | *Player* | 埋め込みプレーヤー情報 |
| **sensitive** | *boolean* | 成人向け等、機微なコンテンツの可能性 |
| **activityPub** | *string* \| *null* | ページの ActivityPub 表現の URL |
| **fediverseCreator** | *string* \| *null* | Fediverse の作者ハンドル |
| **medias** | *string[]* \| *undefined* | 追加メディア URL（マルチ写真投稿等）。設定があれば `medias` を優先、無ければ `thumbnail` を使う想定 |
| **url** | *string* | リダイレクト解決後の最終的なページ URL |

### `Summary`

`Omit<SummalyResult, "url">`。プラグインの `summarize()` が返す型。`summaly()` のラッパが解決後の `url` を付与して `SummalyResult` を生成する。

### `Player`

| プロパティ | 型 | 説明 |
|:--|:--|:--|
| **url** | *string* \| *null* | プレーヤーの URL（iframe `src`） |
| **width** | *number* \| *null* | プレーヤーの幅 |
| **height** | *number* \| *null* | プレーヤーの高さ |
| **allow** | *string[]* | iframe に許可する permissions |

`allow` に入りうる値: `autoplay` / `clipboard-write` / `fullscreen` / `encrypted-media` / `picture-in-picture` / `web-share`。詳細は MDN の [Permissions Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Permissions_Policy) 参照。

Fastify プラグインとして
----------------------------------------------------------------

`fastify.register` でも利用できます（`GET /` を受ける）:

```javascript
import Summaly from '@misskey-dev/summaly';
await fastify.register(Summaly, {
  // 上記 SummalyOptions に加えて Fastify モード専用オプションを指定可能
  inMemoryCache: true,
  inFlightDedup: true,
  cacheMaxAge: 604800,
});
```

スタンドアロン HTTP サーバとして起動・運用する詳細（TOML 設定 / nginx + systemd / パース失敗ログ等）は **[SETUP.md](SETUP.md)** を参照。

### Fastify モードのエラーレスポンス (phase11.2)

`summaly()` が throw すると Fastify ハンドラが 500 と JSON ボディを返します。失敗理由を機械可読に区別するため `error.category` を含みます:

```jsonc
{
  "error": {
    "category": "bot_blocked",     // SummalyErrorCategory
    "message": "403 Forbidden",
    "name": "StatusError",
    "statusCode": 403              // StatusError のときのみ
  }
}
```

| `category` | 意味 | 典型例 |
|:--|:--|:--|
| `timeout` | 取得タイムアウト / abort | got の `TimeoutError`、`responseTimeout` 超過 |
| `bot_blocked` | 4xx (404 以外) | Akamai/Cloudflare の 403、429 Too Many Requests |
| `not_found` | 404 | リンク切れ / ASIN 廃番 |
| `origin_error` | 5xx | 上流障害 |
| `unsupported_type` | typeFilter で reject | 非 HTML レスポンス（`enablePdf: false` での PDF 等） |
| `content_too_large` | `contentLengthLimit` 超過 (デフォルト 10 MiB) | 巨大 HTML、`useRange` 推奨 |
| `ssrf_blocked` | プライベート IP 拒否 | `192.168.*` 等 (ガード有効時)、IP パース失敗の `Invalid IP` も含む |
| `network_error` | DNS 失敗 / 接続拒否 | `ENOTFOUND` / `ECONNREFUSED` |
| `connection_dropped` | TCP/TLS 後の HTTP 応答前切断、TLS/HTTP2 層の handshake 拒否 (phase11.9 → phase19.2) | `socket hang up` / `EPIPE` / `ECONNRESET` / `EPROTO` SSL alert / HTTP/2 stream 切断 / WAF 黙殺 |
| `tls_error` | 証明書検証失敗 (phase19.2)。どの取得経路でも救えない決定的失敗 | `certificate has expired` / self-signed / チェーン不完全 / altnames 不一致 |
| `parse_error` | summarize null / cheerio 失敗 | `failed summarize` |
| `unknown` | 上記いずれにも該当しない | catch-all |

既存の `error.message` / `error.name` も維持しており、`category` を見ない実装は単に無視するだけ（後方互換）。Misskey 等の UI でカテゴリ別メッセージを出し分ける用途を想定しています。

カスタムエージェント / プロキシ
----------------------------------------------------------------

`setAgent()` で global agent を差し込めます（プロキシ経由で外向き通信したい場合）:

```javascript
import { setAgent } from '@misskey-dev/summaly';
import { HttpsProxyAgent } from 'https-proxy-agent';

setAgent({
  https: new HttpsProxyAgent('http://proxy.example.com:8080'),
});
```

**`setAgent` を呼ぶと SSRF 対策のプライベート IP ガードが解除されます**（プロキシ前段で別途制御する想定）。`opts.agent` も同じ挙動です。
