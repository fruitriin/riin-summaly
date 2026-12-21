SETUP.md — Misskey 管理人向けセットアップガイド
================================================================

summaly を Misskey 等のフロントエンドから利用するために、**スタンドアロンの HTTP サーバ（Fastify モード）として運用する** 場合のガイドです。

ライブラリとしてアプリ内で `summaly()` 関数を直接呼ぶだけなら [README.md](../README.md) で十分です。

目次
----------------------------------------------------------------

- [全体像](#全体像)
- [最小起動](#最小起動)
- [Fastify モード固有のオプション](#fastify-モード固有のオプション)
- [キャッシュ戦略](#キャッシュ戦略)
- [経路優先システム俯瞰 (hedged race / 経路学習キャッシュ)](#経路優先システム俯瞰)
- [Bot block フォールバック UA / hedged race 設定](#bot-block-フォールバック-ua--hedged-race-設定)
- [Outbound proxy (Cloudflare Workers)](#outbound-proxy-cloudflare-workers)
- [curl_cffi (TLS layer bot block 対策)](#curl_cffi-tls-layer-bot-block-対策)
- [自宅回線リレー (`home_relay`、オプトイン)](#自宅回線リレー-home_relayオプトイン)
- [Cloudflare Browser Run フォールバック (`browser_render`、オプトイン)](#cloudflare-browser-run-フォールバック-browser_renderオプトイン)
- [経路学習キャッシュ](#経路学習キャッシュ)
- [`/embed` エンドポイント](#embed-エンドポイント)
- [パース失敗ドメインのログ蓄積](#パース失敗ドメインのログ蓄積)
- [バージョン確認エンドポイント `GET /v`](#バージョン確認エンドポイント-get-v)
- [エラーレスポンスのカテゴリ](#エラーレスポンスのカテゴリ)
- [エラー観測ログ](#エラー観測ログ)
- [PDF 対応](#pdf-対応)
- [プラグインの絞り込み](#プラグインの絞り込み)
- [HTTP エージェント / プロキシ / IP family](#http-エージェント--プロキシ--ip-family)
- [本番デプロイ例（nginx + systemd）](#本番デプロイ例nginx--systemd)
- [SSRF / セキュリティ既定値](#ssrf--セキュリティ既定値)
- [運用上の注意点](#運用上の注意点)

全体像
----------------------------------------------------------------

```
[Misskey API] ──HTTP──> [nginx (任意)] ──proxy_pass──> [summaly Fastify (port 3000)] ──HTTPS──> [対象サイト]
```

- summaly Fastify は `GET /?url=<エンコードされた URL>&lang=<lang>` を受け、`Cache-Control` 付きの JSON を返す
- Misskey 側は `summaly` の URL をプレビュー解決のエンドポイントとして設定する
- nginx を前段に置くと `proxy_cache` が効き、CDN を被せるとさらに広範囲でキャッシュできる

最小起動
----------------------------------------------------------------

```bash
git clone https://github.com/fruitriin/riin-summaly.git
cd riin-summaly
pnpm install --frozen-lockfile
pnpm build
cp config.example.toml config.toml   # 設定をコピーして編集する
pnpm serve config.toml               # = tsx bin/summaly-server.ts config.toml
```

`pnpm serve` は引数として TOML 設定ファイルのパスを受け取る。引数省略時は環境変数 `SUMMALY_CONFIG_PATH` → `./config.toml` の順にフォールバックする:

```bash
SUMMALY_CONFIG_PATH=/etc/summaly/config.toml pnpm serve
```

ポート / バインドアドレスは TOML の `[server]` セクションで指定する:

```toml
[server]
host = "127.0.0.1"
port = 3000
```

設定例: [config.example.toml](../config.example.toml) または [docs/deploy-examples/summaly-config.example.toml](deploy-examples/summaly-config.example.toml)。

### example 更新時の運用 config への反映手順

新バージョンに移行するときは **example と運用 config の差分を必ず確認**して、漏れなく反映する:

```bash
# 1. リポジトリを更新後、example と運用 config の差分を確認
diff -u config.example.toml /etc/summaly/config.toml | less

# 2. 新規セクション / 新規キーが example にあれば運用 config に追加
#    (運用 config の値は維持し、新規行のみコピー)
```

**設計方針** (2026-05-08〜): 新規追加されたセクションは **`enabled = false` 明示 + 必須でない値はデフォルトで書く** スタイルに統一されている。これにより:

- セクション全体をコメントアウトしないため「セクションごと忘れる」事故が発生しない
- 機能を有効化したいときは `enabled = false` → `true` の 1 行差分で済む
- `secret` / `url` / `projectDir` のような有効化時の必須値だけがコメントアウトで残っており、運用者は「コメントアウトを外しつつ実値を書く」だけで設定が完結する

旧バージョン (`< 5.x`) からのアップグレードで「セクション全体がコメントアウト」になっていた箇所がある場合は、新 example の構造に揃えてコメントアウトを外すこと。**`enabled = false` のままならアップグレード前と挙動は変わらない**。

> 旧 fastify-cli `--options summaly-config.json` ベースから TOML への移行手順は [DEPRECATED.md](../DEPRECATED.md#fastify-cli---options-summaly-configjson-phase81--リリース-54-で廃止) を参照。

Fastify モード固有のオプション
----------------------------------------------------------------

`fastify.register(Summaly, opts)` で渡せる関数オプション、または `config.toml` の `[summaly]` 系セクションに対応する設定。ライブラリ共通のオプション（`lang` / `userAgent` / `responseTimeout` / `operationTimeout` / `contentLengthLimit` / `agent` 等）は [README.md](../README.md) を参照。

| プロパティ (関数) | TOML キー | 型 | 説明 | デフォルト |
|:--|:--|:--|:--|:--|
| **cacheMaxAge** | `[summaly.cache] maxAge` | *number* | 成功レスポンスの `Cache-Control: public, max-age=<秒>`。`0` で `no-store` | `604800` (1 週間) |
| **cacheErrorMaxAge** | `[summaly.cache] errorMaxAge` | *number* | エラーレスポンスの `Cache-Control` | `3600` (1 時間) |
| **inMemoryCache** | `[summaly.cache] inMemory` | *boolean* | プロセス内 LRU キャッシュを有効化 | `false`（`config.example.toml` でもコメントアウトの `false`。本番サーバでは `true` 推奨） |
| **inMemoryCacheMaxEntries** | `[summaly.cache] inMemoryMaxEntries` | *number* | LRU の最大エントリ数 | `1000` |
| **sqliteCachePath** | `[summaly.cache] sqlitePath` | *string* | `node:sqlite` による永続 L2 キャッシュのファイルパス（オプトイン、Node.js 22.5+）。`inMemory = true` 併用推奨 | `undefined`（無効） |
| **sqliteCacheMaxEntries** | `[summaly.cache] sqliteMaxEntries` | *number* | SQLite 永続キャッシュの最大エントリ数 | `50000` |
| **inFlightDedup** | `[summaly.cache] inFlightDedup` | *boolean* | 同一 URL の並列リクエストを 1 本化（thundering herd 緩和） | `true` |
| **useRange** | `[summaly] useRange` | *boolean* | `Range: bytes=0-N-1` で先頭領域だけ取得（帯域節約） | `true` |
| **allowedPlugins** | `[plugins] allowed` | *string[]* | 利用許可するプラグイン名の配列 | `undefined` (全有効) |
| **enablePdf** | `[summaly.pdf] enabled` | *boolean* | PDF レスポンスのタイトル取得を有効化 | `false` |

`SUMMALY_ALLOW_PRIVATE_IP` / `SUMMALY_FAMILY` には対応する TOML キーが**ない**（環境変数のみ）。`SUMMALY_ENABLE_PDF` は `[summaly.pdf] enabled` 未指定時のフォールバックとして読まれる（明示すれば TOML が優先）。

`SUMMALY_FAMILY` / `SUMMALY_ENABLE_PDF` / `SUMMALY_ALLOW_PRIVATE_IP` の詳細は後述。

キャッシュ戦略
----------------------------------------------------------------

summaly のキャッシュ・流量制御は **5 段重ね** で考えるのが運用の基本:

1. **`Cache-Control` ヘッダ（自動）** — 全レスポンスに `public, max-age=<cacheMaxAge>` が付く。前段の nginx `proxy_cache` / Cloudflare 等が尊重して再リクエストを減らす
2. **in-flight dedup（`inFlightDedup: true` がデフォルト）** — 同一 URL に並列で来たリクエストを先頭リクエストの結果に集約し、origin への同時アクセスを 1 本化する（thundering herd 緩和）
3. **インメモリ LRU キャッシュ（`inMemoryCache: true` でオプトイン）** — `Cache-Control` を解釈しない HTTP クライアント（Misskey の Got / node-fetch 等）でも summaly サーバ単独で重複アクセスを抑える
4. **SQLite 永続 L2 キャッシュ（`sqlitePath` 指定でオプトイン）** — Node.js 22.5+ 標準の `node:sqlite` を使い、再起動後もキャッシュを維持する（追加 npm 依存なし）
5. **前段プロキシ / CDN（運用者が用意）** — nginx の `proxy_cache_path` + `proxy_cache_valid` で `Cache-Control` を尊重した永続キャッシュ

### `Cache-Control`

すべてのレスポンスに付く（[phase1.1](plans/phase1.1-fastify-cache-control.md)）:

- 200: `Cache-Control: public, max-age=604800`
- 400 / 500: `Cache-Control: public, max-age=3600`

エラーも短くキャッシュするのは、壊れた URL への連続リクエストを増幅させないため（[Mastodon link-preview DDoS issue](https://github.com/mastodon/mastodon/issues/23662) 関連）。

`cacheMaxAge: 0` / `cacheErrorMaxAge: 0` で `Cache-Control: no-store` に切り替え、ヘッダによるキャッシュを無効化できます。

### インメモリ LRU キャッシュ

```jsonc
{
  "inMemoryCache": true,
  "inMemoryCacheMaxEntries": 1000,
  "cacheMaxAge": 604800,
  "cacheErrorMaxAge": 3600
}
```

`inMemoryCache: true` でプロセス内に `lru-cache` ベースのキャッシュを持ちます。Misskey の Got / node-fetch は `Cache-Control` を解釈しないので、**前段プロキシなしの構成では事実上必須の設定** です。

- **キャッシュキー**: URL（フラグメント `#...` 除去、定番トラッキングパラメータ `utm_*` / `fbclid` 等およびホスト限定共有パラメータ `si` / `s` / `t` 等の除外、残クエリのキーソート）+ NULL byte + `lang` クエリ値。`ja` と `en` は別エントリ。origin への取得先 URL 自体は変更しない
- **プライバシー保護**: キャッシュ格納・返却時の `Summary.url` からも同一ルールでトラッキングパラメータを除去する（最初のリクエスト者の `fbclid` / `utm_*` 等を後続ユーザーへ漏らさない）
- **TTL**: 成功は `cacheMaxAge`、エラーは `cacheErrorMaxAge`
- **エントリ上限**: `inMemoryCacheMaxEntries`（デフォルト 1000）。1 エントリは数 KB だが、長い `description` や `data:` thumbnail で大きくなる可能性あり
- **`X-Cache` ヘッダ**: `HIT` / `MISS` / `HIT-COALESCED` が付く（dedup・LRU 共に無効時は付かない）

#### 注意点

- **5xx エラーもキャッシュされる**: 上流が一時障害から復旧しても `cacheErrorMaxAge` までエラーが返り続けます。プロセス再起動するか `cacheErrorMaxAge` を短く設定して緩和
- **プロセス再起動でメモリ上のキャッシュは消えます**。再起動後も維持したい場合は後述の `[summaly.cache].sqlitePath`（SQLite 永続 L2 キャッシュ）を有効化してください

### SQLite 永続キャッシュ（L2、オプトイン）

```toml
[summaly.cache]
inMemory = true
sqlitePath = "/var/cache/summaly/cache.sqlite"
sqliteMaxEntries = 50000
```

Node.js 22.5+ 標準の `node:sqlite` (`DatabaseSync`) を使った軽量なディスク永続キャッシュ（追加 npm 依存ゼロ）です。`sqlitePath` 未設定時は `node:sqlite` を動的 import すらせず、ファイルも一切作成しません。

- **2 層構成（併用推奨）**: 読み取りは `L1 (inMemory LRU) → in-flight dedup → L2 (SQLite) → origin` の順で、L1 HIT 時は SQLite に一切触りません。L2 HIT 時は残り TTL で L1 へ書き戻し、`X-Cache: HIT` を返します。`inMemory = false` で `sqlitePath` 単独動作も可能ですが、毎リクエストの同期 SQLite 読み出しを避けるため `inMemory = true` 併用を推奨します
- **キー・TTL・プライバシー**: L1 と同じ `buildCacheKey()` / `stripTrackingParams()` を共有し、トラッキングパラメータ除去済みの `Summary.url` を格納します。成功は `maxAge`、エラーは `errorMaxAge` の TTL を `expires_at` として保持します（`0` 指定時は格納せず `no-store`）
- **遅延バッチ書き込みとシャットダウン**: `set`・`accessed_at` 更新・期限切れ削除・追い出しは短いデバウンス（既定 75ms）で 1 トランザクションにまとめて flush し、Fastify の `onClose`（`shutdown()` 時の `app.close()`）で同期 flush してから `db.close()` します。**`SIGKILL` や電源断などのハードクラッシュ時に直近数十 ms の未 flush 書き込みが失われることは、キャッシュの性質上許容します**
- **容量管理と障害時フォールバック**: `sqliteMaxEntries`（既定 `50000`）を超えると定期的に期限切れ行を削除し、`accessed_at` の古い順から追い出します。DB 破損やディスク I/O エラー時は stderr に 1 回だけ警告を出して無効化し、リクエスト処理は継続します
- **ファイル権限**: キャッシュには過去にプレビューされた URL が含まれるため、1 プロセス 1 ファイル運用を前提とし、作成される親ディレクトリは `0700`、DB ファイルおよび `-wal` / `-shm` は `chmod 600` に自動制限されます。複数プロセスで同じファイルを共有するとロック待ち（`busy_timeout` 500ms）で同期読み書きが遅くなるため避けてください

### in-flight dedup

`inFlightDedup: true`（デフォルト）で、**同一 URL の進行中リクエストの結果** を後続の並列リクエストにも共有し、origin への同時アクセスを 1 本化します。Misskey のユーザーストリーミング機能で 1 本の URL が同時に多数のクライアントから引かれるケースで発生する thundering herd を抑える機構です。

- **動作**: 先頭リクエストが origin にスクレイピング中、後続の同 URL リクエストは Promise を共有して待機。完了時に全 waiter が同じ結果を受け取る
- **`inMemoryCache` とは独立**: dedup だけ有効・キャッシュ無効でも「並列の集中」は止まる。両方有効が推奨（最初の集中は dedup、後続の重複は LRU で吸収）
- **キャッシュキー**: LRU キャッシュと同一（トラッキングパラメータ除外・クエリソート・フラグメント除去済み URL + `lang`）
- **エラー時**: 先頭リクエストの error が全 waiter に伝搬し、各 waiter が同じ `errorPayload` をレスポンスする
- **`X-Cache: HIT-COALESCED`**: 並列待ちで取得したリクエストにこのヘッダが付き、dedup 効果を可視化できる
- **完全に従来挙動に戻すには `inFlightDedup: false`**: dedup と LRU 両方を無効化したい場合は両方 `false` を明示

| 状態 | X-Cache | 意味 |
|---|---|---|
| LRU HIT | `HIT` | キャッシュから返した |
| in-flight 待ちで完了 | `HIT-COALESCED` | 並列リクエストの先頭結果を共有した（dedup 効果あり） |
| 完全な MISS | `MISS` | 自分が origin に行った |
| dedup・LRU 共に無効 | （ヘッダなし） | 既存挙動 |

異なる URL の並列数に上限はかけません（dedup は同 URL のみ）。Fastify 全体のリクエストキューイングは上位レイヤ（nginx の `limit_conn` 等）の責務です。

経路優先システム俯瞰
----------------------------------------------------------------

URL 取得は **基本 4 種類 + オプトインの `home_relay`（計 5 経路）** に整理され、サイト固有の bot 排除レイヤーに応じて **hedged race (champion / challenger 並列発火) + 経路学習キャッシュ** で適切な経路を自動選択します。さらに薄口 (`thin`) や条件を満たす取得エラー時には、後段フォールバックとして **Cloudflare Browser Run (`browser_render`、オプトイン)** も利用できます。各経路の詳細設定は後続の独立セクション ([UA / hedged race](#bot-block-フォールバック-ua--hedged-race-設定) / [Proxy](#outbound-proxy-cloudflare-workers) / [curl_cffi](#curl_cffi-tls-layer-bot-block-対策) / [自宅回線リレー](#自宅回線リレー-home_relayオプトイン) / [Browser Run](#cloudflare-browser-run-フォールバック-browser_renderオプトイン) / [経路学習キャッシュ](#経路学習キャッシュ)) を参照してください。

### 5 経路の責務分担

| 経路 | 内部キー | 突破対象 | 設定セクション |
|:--|:--|:--|:--|
| **Summaly UA (default)** | `default` | (デフォルト経路、bot block 無し) | (なし) |
| **SNS Preview Bot UA** | `fallback_ua` | `SummalyBot` 文字列を弾く WAF (`socket hang up` 等) | `[scraping.fallback]` |
| **Proxy 経由** | `proxy` | datacenter IP block (Vultr Tokyo IP の amazon.co.jp 500 等) | `[scraping.proxy]` |
| **curl_cffi** | `curl_cffi` | TLS / HTTP/2 layer の bot block (yodobashi 級 INTERNAL_ERROR) | `[scraping.curl_cffi]` |
| **自宅回線リレー（オプトイン）** | `home_relay` | datacenter IP 全般 block (fail mode J: `nitori-net.jp` 等)。既定は Stage 2 フォールバック | `[scraping.home_relay]` |

### Hedged race (champion / challenger 並列発火)

`scpaping()` は経路学習キャッシュ（または未学習時は `default`）から選んだ **champion 経路** をまず単独発火し、以下のいずれかで有効化されている残り全経路（**challenger**）を並列発火 (`Promise.any` 相当) します:

1. champion がエラー終了（ただし 404 や SSRF 拒否など確定エラー時は challenger を発火せず即終了）
2. champion が `hedgedThresholdMs`（デフォルト `5000` ms）以内に完了しない
3. champion が HTTP 200 を返したが中身がスカスカ（thin HTML / JS challenge 等）

最初に有効なレスポンスを返した経路を採用して他経路は `AbortController` でキャンセルし、勝った経路をキャッシュへ即時昇格させます。全経路が失敗したホストは `hedgeSuppressTtlMs`（デフォルト `3600000` ms = 1 時間）の間 in-memory で記憶し、challenger fan-out を一時抑制します（champion は常時発火して復旧を検知）。ただし 404・410・非 HTML（`unsupported_type`）などの URL 単位の確定的な失敗を含む場合はホストを抑制しません。

> 旧バージョン (`< phase18`) の段階的 cascade と `domains` / `categories` allowlist は廃止されました。詳細は [DEPRECATED.md](../DEPRECATED.md) を参照してください。

### 経路学習キャッシュの概要

- 成功した経路を **`host` + `pathPrefix` (1〜2 段) 単位で JSONL 永続化**
- 次回以降のリクエストは学習済み経路を champion として最初に発火
- リポ同梱の **bootstrap JSONL** (`data/domain-strategy-bootstrap.jsonl`、yodobashi → curl_cffi、sqex → proxy 等) で初回コストもゼロ
- N 連続失敗で entry 破棄 + bootstrap 値打ち消しマーカー JSONL append (サイト側仕様変更耐性)
- **host レベル昇格**: pathKey がリンクごとに変わるサイト (redd.it 等の短縮 URL 型) では pathPrefix 単位の学習が効かないため、**異なる pathKey で同じ非 default 経路が 3 回成功した時点で host 全体のエントリに自動一般化**する（昇格閾値 `3` はコード側固定）。昇格エントリも通常エントリと同じ N 連続失敗 invalidate に乗る

**経路選択の責務はすべて経路学習キャッシュ + hedged race 側に集約** されており、プラグインは extraction (例: `yodobashi` で `skipRedirectResolution = true` / `kakuyomu` で `__NEXT_DATA__` parse) の自在性専用に整理されています。旧 `forceCurlCffiFallback` / `forceProxyFallback` プラグインフラグからの移行は [DEPRECATED.md](../DEPRECATED.md#forcecurlcffifallback--forceproxyfallback-プラグインフラグ-phase14-step-4-で廃止) を参照。

設定は `[scraping.strategy_cache]` で `enabled = true` (デフォルト)。詳細設定は [経路学習キャッシュ](#経路学習キャッシュ) を参照。

Bot block フォールバック UA / hedged race 設定
----------------------------------------------------------------

`SummalyBot` 文字列を WAF が検知して TCP/TLS 確立後に HTTP 応答前で切断する（`socket hang up` シグニチャ）サイトに対して、別 UA での取得経路 (`fallback_ua`) と hedged race のタイミング制御を設定します。

### デフォルト UA の複合化

デフォルト UA は `Mozilla/5.0` プレフィックス付きの複合 UA です:

```
Mozilla/5.0 (compatible; SummalyBot/<version>; +https://github.com/fruitriin/riin-summaly)
```

これで「Mozilla プレフィックスを期待する WAF」は通るようになります。一方「`SummalyBot` 文字列を含むと弾く WAF」（`playing-games.com` 等で実証）には依然として届かないため、`fallback_ua` 経路で救援します。

### 設定 (`config.toml`)

```toml
[scraping.fallback]
enabled = true
userAgent = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"
hedgedThresholdMs = 5000
hedgeSuppressTtlMs = 3600000
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `enabled` | `fallback_ua` 経路を有効化 | `false`（セクション有効化時は `true`） |
| `userAgent` | `fallback_ua` 経路で送る UA。`SummalyBot` 文字列を含まないものを指定する | `facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)` |
| `hedgedThresholdMs` | champion がこの時間 (ms) 以内に応答しない場合に challenger を並列発火する閾値。`0` で即時並列発火 | `5000` |
| `hedgeSuppressTtlMs` | 全経路が失敗したホストで challenger fan-out を一時抑制する TTL (ms)。`0` で抑制無効（404・410・非 HTML 等の URL 単位の確定的な失敗を含む場合は抑制対象外） | `3600000` (1 時間) |

> `categories` キーは廃止されており、`config.toml` に残っていると起動時エラーになります ([DEPRECATED.md](../DEPRECATED.md))。また、プラグインが `pinnedUserAgent` を指定している URL では、誤った 200 ページ取得を防ぐため `fallback_ua` 経路は発火しません。

### `facebookexternalhit/1.1` を採用した理由

`facebookexternalhit/1.1` は share link 公開しているサイトの多くが OGP 取得用途として明示的に許可しています（fb / Twitter / Discord / Slack 等の正規 bot UA）。一方で「`SummalyBot` 文字列で WAF が弾く」サイトの多くは、これら正規 bot UA を allow リストに入れていることが実証されました（`playing-games.com` で 200 を返す等）。

倫理的に気になる場合は中立的な `Mozilla/5.0 (compatible; LinkPreviewBot/1.0)` 等に差し替え可能です（ただし WAF を通る保証は減る）。

### 観測

`req.log` の pino 出力や迂回候補ログ (`parseFailureLogBlockedJsonlPath`) で `error.category` を見れば、全経路で救えなかった URL を抽出できます:

```bash
# bot block / connection_dropped で失敗した URL を抽出
sudo journalctl -u summaly -o cat | jq -c 'select(.err.category == "bot_blocked" or .err.category == "connection_dropped")'
```

Outbound proxy (Cloudflare Workers)
----------------------------------------------------------------

UA fallback でも救えない **IP レピュテーション層の遮断** （Vultr Tokyo IP からの amazon.co.jp 等で UA に関わらず 500 が返る問題、[knowhow/outbound-ip-reputation.md](knowhow/outbound-ip-reputation.md)）に対し、Cloudflare Workers Free を outbound proxy 経路 (`proxy`) として利用する救援機構です。

### 実証データ

- 対象: `https://www.amazon.co.jp/dp/B0C4LRBFX6` (Vultr 直叩きで 500)
- CF Workers 経由: **HTTP 200 / 2.6 MB / 1.81 秒** ← フル商品ページ取得成功
- 確認日: 2026-05-05 (GO 判定)

### 設定 (`config.toml`)

```toml
[scraping.proxy]
enabled = true
url = "https://summaly-proxy.<your>.workers.dev"
# secret は環境変数 SUMMALY_PROXY_SECRET 経由が推奨 (TOML 直書きを避ける)
timeoutMs = 30000
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `enabled` | Proxy 経路を有効化 | `false` |
| `url` | Worker のエンドポイント URL (`http:` / `https:`) | （`enabled = true` 時必須） |
| `secret` | HMAC 共有シークレット。env `SUMMALY_PROXY_SECRET` が優先 | （`enabled = true` 時必須、env 経由可） |
| `timeoutMs` | Proxy リクエストのタイムアウト (ms) | `30000` |
| `startupCheck` | 起動時に Worker の `GET /health` へ実疎通確認を行うか | `true` |

起動時（`pnpm serve` / `bin/summaly-server.ts` のみ）に `enabled = true` かつ `startupCheck = true` の場合、`${url}/health` をタイムアウト 5 秒・リダイレクト追跡なしで `GET` します。

- `200` かつ `{"service":"summaly-proxy"}`: 通過
- `ENOTFOUND` / `ECONNREFUSED`、または `200` で `service` 不一致・非 JSON: 起動失敗（設定ミスの早期検出）
- `404` / `403`（`/health` 未対応の旧 Worker の可能性）、タイムアウト、`5xx`、その他のネットワークエラー: stderr に警告を出して起動を継続

> `categories` / `domains` キーおよび Worker 側の `ALLOWED_DOMAINS` は廃止されました (`config.toml` に残っていると起動時エラー、[DEPRECATED.md](../DEPRECATED.md))。hedged race では `enabled = true` かつ対象が `https:` の URL に対して自動で候補に入ります。

### Worker のデプロイ

`tools/cf-proxy-worker/` 配下に Cloudflare Workers 用のソースが入っています。デプロイ手順は [tools/cf-proxy-worker/README.md](../tools/cf-proxy-worker/README.md) 参照。

```bash
cd tools/cf-proxy-worker
npm install
npx wrangler login                          # 初回のみ
SECRET=$(openssl rand -hex 32)
echo "$SECRET" | npx wrangler secret put SHARED_SECRET
npx wrangler deploy
```

summaly 側にも同じシークレットを渡す:

```bash
export SUMMALY_PROXY_SECRET="<上で生成した SECRET>"
pnpm serve config.toml
```

dev サーバ (`pnpm dev`) でも proxy 経由を手元再現できます:

```bash
export SUMMALY_PROXY_URL="https://summaly-proxy.<your>.workers.dev"
export SUMMALY_PROXY_SECRET="<同じ SECRET>"
pnpm dev
# → http://127.0.0.1:3000 のオプション内に proxy fallback checkbox 出現
# → サンプル URL 「Amazon JP (proxy 経由 — IP block 救援)」をクリックで自動 ON
```

> ⚠️ dev サーバは `SUMMALY_ALLOW_PRIVATE_IP=true` をプロセス内で固定セットしています。proxy 機能を使う場合は **デフォルト `HOST=127.0.0.1` を変更しない** ことを推奨します。`HOST=0.0.0.0` で起動すると LAN 内の別ホストから `?proxy=1` 経由で Worker を叩かれる可能性があります。

### コスト・上限

- **Free プラン**: 100,000 req/day。Amazon 失敗の頻度（1 日数十〜数百件と推定）から見て十分
- **CPU 時間**: Free プランは 10ms CPU/req。subrequest 待ち時間は CPU 時間にカウントされない
- **超過時の挙動**: 429 が返るだけ。**金額課金は発生しない**（Paid プランへの自動切替は無い設計）

### セキュリティ

オープンプロキシ化を防ぐため、以下を多層で適用:

1. **HTTPS 限定（全リダイレクトホップ含む）** — `target.protocol !== 'https:'` は 403。リダイレクトも手動で最大 5 ホップまで追い、各ホップで `https:` を再検証
2. **HMAC-SHA256 + 共有シークレット** — `target_url\ntimestamp` を署名 (Node std crypto と Worker Web Crypto API で相互運用)
3. **タイムスタンプ窓 ±5 分** — replay 攻撃の有効期間を 5 分に限定
4. **受信ボディ上限** — Worker 側 5 MiB (`MAX_BODY_BYTES`)、summaly 側 `contentLengthLimit`（ストリーミング中も中断）
5. **定数時間比較** — HMAC 検証でタイミング攻撃を防ぐ
6. **403 で詳細を返さない** — attacker に検証失敗理由を与えない（Worker ログのみ）

### 観測

`req.log` の pino 出力で proxy 救援でも救えなかったエラーを追跡できます:

```bash
sudo journalctl -u summaly -o cat | jq -c 'select(.err.category == "origin_error" or .err.category == "bot_blocked")'
```

curl_cffi (TLS layer bot block 対策)
----------------------------------------------------------------

proxy 経路でも救えない **TLS layer bot block** (yodobashi 級の HTTP/2 INTERNAL_ERROR / 即時切断) に対し、`tools/curl-cffi-fetcher/` の Python CLI を `child_process.spawn` で呼び出す取得経路 (`curl_cffi`) です。`curl_cffi` (libcurl-impersonate) で Chrome / Firefox / Safari の TLS フィンガープリント (JA3) を完全再現することで突破します。

### 設定 (`config.toml`)

```toml
[scraping.curl_cffi]
enabled = true
projectDir = "/path/to/summaly/tools/curl-cffi-fetcher"   # 絶対パス推奨
uvPath = "uv"                                             # PATH 上の `uv` を使う場合は省略可
impersonate = "chrome120"                                 # firefox120 / safari17_0 等も可
timeoutMs = 30000
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `enabled` | `curl_cffi` 経路を有効化 | `false` |
| `projectDir` | `tools/curl-cffi-fetcher/` のパス (絶対 or cwd 相対) | （`daemonUrl` / `socketPath` 未指定かつ `enabled = true` 時必須） |
| `uvPath` | `uv` バイナリの場所。PATH 上にあれば `'uv'` でよい | `"uv"` |
| `impersonate` | 偽装する TLS フィンガープリント (`chrome` / `firefox135` / `safari18_0` 等) | `"chrome"` |
| `timeoutMs` | spawn 起動またはデーモン往復の合計タイムアウト (ms) | `30000` |
| `daemonUrl` | 常駐デーモン (`uv run fetch-daemon`) の loopback HTTP URL（`http:` かつ `127.0.0.0/8` / `::1` / `localhost` のみ。TLS 非対応のため `https:` 不可、`socketPath` と排他） | （省略時は従来の `spawn`） |
| `socketPath` | 常駐デーモンの Unix ドメインソケットパス（`daemonUrl` と排他、`:` を含められない。内部で got の `http://unix:<path>:/fetch` へ変換） | （省略時は従来の `spawn`） |
| `daemonSecret` | デーモン v2 HMAC-SHA256 シークレット。env `SUMMALY_CURL_CFFI_SECRET` が優先（デーモン側は `SUMMALY_DAEMON_SECRET`） | （任意） |

> `categories` / `domains` キーは廃止されており、`config.toml` に残っていると起動時エラーになります ([DEPRECATED.md](../DEPRECATED.md))。hedged race では `enabled = true` かつ対象が `https:` の URL に対して自動で候補に入ります。

### Production 環境への配備

production server に Python パッケージマネージャ `uv` を別途インストールし、`tools/curl-cffi-fetcher/` で `uv sync` を実行しておく必要があります。npm の build/publish 対象には含まれていません (`package.json` `files: ["built", "data", "LICENSE"]` で除外)。

```bash
# uv のインストール (推奨: 公式 stand-alone installer)
curl -LsSf https://astral.sh/uv/install.sh | sh

# summaly 配備後
cd /path/to/summaly/tools/curl-cffi-fetcher
uv sync
# `uv run fetch https://www.yodobashi.com/product/100000001003176109/` で動作確認
```

常駐デーモンモードを使う場合は `docs/deploy-examples/summaly-curl-cffi.service.example` を参考に `uv run fetch-daemon --unix-socket /run/summaly/curl-cffi.sock` を起動します（`SUMMALY_DAEMON_SECRET` を設定すると v2 HMAC-SHA256 + 5 分窓 nonce リプレイ防止が必須になります）。**loopback 以外の `--host` にバインドする場合は `SUMMALY_DAEMON_SECRET` が必須**で、未設定なら起動を拒否します（loopback TCP で未設定の場合は警告を 1 回出力）。デーモン設定時は起動時に `GET /health` で疎通確認を行います。

### セキュリティ

- **`spawn` を `shell: false` (デフォルト) で呼ぶ** ため shell injection の経路は無い
- **URL は `https:` 限定**（Node ラッパーと Python 側で二重検証、リダイレクトの各ホップも `https:` を検証）
- **SSRF ガード (`assert_public_ip`) + `CURLOPT_RESOLVE` IP 固定** — Python 側で各リダイレクトホップの解決先 IP を検証し、`CurlOpt.RESOLVE` で検証済み IP を接続先へ固定（DNS rebinding TOCTOU を防止）。HTTP/2 固有エラー（curl 92 等）時は残りタイムアウト内で 1 回だけ HTTP/1.1 へ自動フォールバック
- **デーモン認証 (v2 HMAC-SHA256 + nonce)** — `POST /fetch` の `${method}\n${path}\n${ts}\n${nonce}\n${sha256Hex(rawBody)}` を定数時間比較し、±5 分窓・使用済み nonce を 403 拒否（UDS は `chmod 600`）
- **ストリーミングサイズ上限 + 子プロセスグループ強制終了** — 受信中に `max_bytes` を超過したら即時中断、`timeoutMs` / abort 時は spawn 経路でプロセスグループごと `SIGKILL`、デーモン経路でリクエスト abort
- 詳細は `tools/curl-cffi-fetcher/README.md` 参照

自宅回線リレー (`home_relay`、オプトイン)
----------------------------------------------------------------

datacenter IP 全般を拒否するサイト（fail mode J: `nitori-net.jp` 等）を、運用者自身の自宅マシン上で動かした `fetch-daemon --home-relay` 経由で取得するオプトイン経路です。`enabled = false` がデフォルトで、未利用環境では起動チェック・実行時ともに影響しません。

### 設定 (`config.toml`)

```toml
[scraping.home_relay]
enabled = true
url = "https://home-relay.example.com"   # または http://100.64.x.y:8788 / http://<host>.ts.net:8788
# secret は環境変数 SUMMALY_HOME_RELAY_SECRET 経由が推奨
timeoutMs = 30000
impersonate = "chrome"
onlyOnFallback = true
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `enabled` | `home_relay` 経路を有効化 | `false` |
| `url` | 自宅リレーの URL。**`https:` または Tailscale 範囲（`100.64.0.0/10` / `*.ts.net`）の `http:` のみ許可**（HMAC は本文を暗号化しないため平文インターネット経路を拒否）。`*.ts.net` は summaly 側で Tailscale MagicDNS による名前解決ができる前提 | （`enabled = true` 時必須） |
| `secret` | v2 HMAC-SHA256 共有シークレット。env `SUMMALY_HOME_RELAY_SECRET` が優先 | （`enabled = true` 時必須、env 経由可） |
| `timeoutMs` | リクエスト全体のタイムアウト (ms) | `30000` |
| `impersonate` | 偽装する TLS フィンガープリント | `"chrome"` |
| `onlyOnFallback` | `true` なら他経路全滅時（404/410/SSRF 等の確定エラーを除く）のみ Stage 2 で発火し、経路学習キャッシュに記録しない（自宅回線の常用化を防止） | `true` |

### 自宅側セットアップ（Tailscale / Cloudflare Tunnel）

1. 自宅マシンで `cd tools/curl-cffi-fetcher && uv sync` を実行
2. v2 HMAC シークレットを生成し、`SUMMALY_HOME_RELAY_SECRET` に設定して、**WAN IPv4 ヘアピン保護（`--deny-cidrs` または `--wan-ip-url`）を必ず指定して** `--home-relay` 付きで起動:
   ```bash
   export SUMMALY_HOME_RELAY_SECRET="$(openssl rand -hex 32)"
   # 例: 静的 CIDR (自宅 WAN IP と ISP 委譲 IPv6 プレフィックス全体) を指定して起動
   uv run --no-sync fetch-daemon --home-relay \
     --deny-cidrs "<WAN_IP>/32,<DELEGATED_IPV6_PREFIX>/56" \
     --host 127.0.0.1 --port 8788
   # 例: 動的 WAN IP 環境でオプトインの HTTPS 検出を併用する場合
   uv run --no-sync fetch-daemon --home-relay \
     --wan-ip-url "https://<your-wan-ip-endpoint>/" \
     --host 127.0.0.1 --port 8788
   ```
   > **必須**: 一般的な NAT 環境では NIC が private IPv4 しか持たないため、`--deny-cidrs` も `--wan-ip-url` も無い状態での `--home-relay` 起動は拒否されます（明示的に `--allow-no-wan-protection` を付けた場合のみ警告付きで起動）。
   > **IPv6 `/56` / `/60` 委譲環境**: ローカル NIC の自動検出は既定で `/64` 単位です。ISP から `/56` や `/60` を委譲されている環境では別サブネットの自宅機器へ到達し得るため、`--deny-cidrs` または `--ipv6-prefix-len` で委譲プレフィックス全体を指定してください。起動時に `active deny networks` が stderr に出力されるので、意図どおりか必ず確認してください。
3. `--home-relay` は以下を自動有効化します（安全設定を弱める `--ipv6-prefix-len > 64` / `--rate-limit-per-min 0` / `--max-concurrency > 16` は起動拒否）:
   - `--strict-public-ip`: `SUMMALY_ALLOW_PRIVATE_IP` を常に無視し、`assert_public_ip`（NAT64 `64:ff9b::/96` 埋め込み IPv4 展開含む）+ `CURLOPT_RESOLVE` 固定を強制
   - `--require-auth`: loopback / UDS でも `SUMMALY_HOME_RELAY_SECRET`（または `SUMMALY_DAEMON_SECRET`）未設定なら起動拒否
   - `--deny-local-nic`: 外部サービスへ問い合わせず OS 情報から自ホストのグローバル IPv4 / IPv6 プレフィックス（既定 `/64`）を非ブロッキングで定期検出し、失敗や 0 件低下時は前回値を保持して警告
   - 同時実行上限 `4`（上限 `16`）・レート制限 `60 req/min`（`1` 以上必須、超過時 HTTP `429`）
4. `--wan-ip-url`（既定無効、5 分ごとに環境変数プロキシ無効で再検出）と静的 `--deny-cidrs`（環境変数 `SUMMALY_DENY_CIDRS` も可）は併用できます。
5. **閉域接続のつなぎ込み例**:
   - **Cloudflare Tunnel（`https:`）**: デーモンは `--host 127.0.0.1 --port 8788` のまま待ち受け、`cloudflared` の ingress で `https://home-relay.<your-domain>.com` → `http://127.0.0.1:8788` に転送します。
   - **Tailscale（`100.64.0.0/10` / `*.ts.net`）**: 自宅マシンの Tailscale IP に bind（例: `--host 100.64.x.y --port 8788`）するか、`tailscale serve` で `http://127.0.0.1:8788` を公開し、summaly 側 `url` に `http://100.64.x.y:8788` または `http://<host>.ts.net:8788`（MagicDNS 前提）を指定します。
6. **疎通確認と常駐化**:
   - 起動時に stderr へ出る `active deny networks` に、自宅 WAN IP・委譲 IPv6 プレフィックスが含まれていることを確認します。
   - 疎通確認: `curl -sS http://127.0.0.1:8788/health`（またはトンネル経由の URL + `/health`）で `200` が返ること、および summaly 起動時ヘルスチェックが通ることを確認します。
   - systemd 常駐ユニットの参考例: [docs/deploy-examples/summaly-home-relay.service.example](deploy-examples/summaly-home-relay.service.example)
7. `nitori` プラグインは `home_relay` が有効な場合、`onlyOnFallback` の設定にかかわらず**毎回 `home_relay` 経由で** OCC API を呼び出します（`curl_cffi` と両方有効時は `home_relay` を優先）。

Cloudflare Browser Run フォールバック (`browser_render`、オプトイン)
----------------------------------------------------------------

SPA のように初期 HTML へ OGP を含めないページ（汎用パスで `isThinSummary()` 判定になった URL）および条件を満たす取得エラーで終わった URL に対してのみ、独立 Worker (`tools/cf-browser-worker/`) の Cloudflare Browser Run `quickAction("content")` でメタデータ HTML を取得し、`parseGeneral()` に再投入するオプトイン経路です。既定は `enabled = false` で、未設定環境の挙動に一切影響しません。

```toml
[scraping.browser_render]
enabled = true
url = "https://summaly-browser.<your>.workers.dev"
# secret は環境変数 SUMMALY_BROWSER_RENDER_SECRET 経由を推奨
timeoutMs = 15000
dailyBrowserSeconds = 480
fetchErrorDailyBrowserSeconds = 180
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `enabled` | Browser Run フォールバックを有効化 | `false` |
| `url` | Worker のオリジン URL（`https:` 必須、パス・クエリ・フラグメント・userinfo・プライベート IP 不可） | 必須 |
| `secret` | HMAC 共有シークレット（環境変数 `SUMMALY_BROWSER_RENDER_SECRET` 優先） | 必須 |
| `timeoutMs` | ジョブ全体（DNS 解決 + Worker 通信）のタイムアウト（ミリ秒、正整数） | `15000` |
| `dailyBrowserSeconds` | UTC 日ごとのブラウザ実行時間上限（秒、正整数。Free 枠 600 秒の 80%） | `480` |
| `fetchErrorDailyBrowserSeconds` | 取得エラー起因の描画の UTC 日次上限（秒、0 以上の整数。`0` で無効、`dailyBrowserSeconds` 以下） | `180` |

### 発火条件・保護機構

- **発火するとき**: 次のどちらかのときだけ発火します。
  - プラグインに一致しない URL で、汎用パスの結果を `isThinSummary()` が薄口と判定したとき（1 回目から発火）
  - プラグインに一致しない URL、または `browserRenderOnFetchError: true` を宣言したプラグインの URL で、全経路（プラグインの取得）が取得エラーで終わり、確定的な失敗（`404`・`410`・SSRF 拒否・非対応の型など）が含まれず、最頻値の種別（同数はすべて）が許可リスト（`bot_blocked`・`timeout`・`connection_dropped`、`429` は除外）に一致したとき。未救済ホストは 1 回目の失敗時刻（`first_error_at`、7 日失効）から 10 分以上空いた 2 回目以降のみ描画し、一度救済できたホストは次から 1 回目でも描画します（`browserRenderOnFetchError: true` を宣言したプラグインの URL は、救えることを確かめてあるので最初から 1 回目で描画します）。description・サムネイル・player のどれかが取れた場合だけ救援結果とし、title だけの結果（bot block のページなど）は採用しません
- **直行**: 取得エラーのあとの描画で `2` 回続けて救えたホストは、通常の経路（プラグインまたは汎用パス）のタイムアウトを待たずに Browser Run に直行します（`trigger: "direct"`、取得エラー側の予算を使い、経路学習キャッシュには記録しません）。
  - 直行の描画が見送り・失敗（予算切れ・Worker の 429・障害・待ち時間切れなど）のときは、その要求だけ通常の経路に戻り、同じ要求で 2 回目の描画はしません。描画しても救えなかったときはネガティブキャッシュに入れて直行をやめます（Worker の `502` などの失敗も、取得エラー側と同じく段階的 TTL で外して直行をやめます）
  - 通常の経路が薄口でない結果を返したら、続けて救えた回数を 0 に戻して直行をやめます。thin のあとの描画で救えた回数は数えません
  - 直行中でも、`24` 時間ごとに 1 件だけ通常の経路を先に試します（`probe: true`）。成功すれば直行をやめ（`reason: "normal_path_recovered"` の行が出ます）、取得エラーならそのまま取得エラーのあとの描画に進み、救えれば直行を続けます
- **予算の分離**: 取得エラー起因の描画（直行を含む）は `fetchErrorDailyBrowserSeconds` に達したら止まり、`thin` 起因は全体上限 `dailyBrowserSeconds` まで引き続き使えます。
- **直列化 + 同一ホスト排他 + 待ち上限 + in-flight 共有**: Free プランのレート制限（1 req/10s）に合わせ、全呼び出しを直列化（最大待機 `3` 件・キュー待ち上限 `3` 秒）し、同一ホストの別 URL は先行描画の解析・判定完了まで待機させます（救えなかったホストへの連続描画を防止）。同一 URL の並列リクエストは排他より前で 1 本化します。ジョブ全体（DNS タイムアウト `2` 秒を含む）は `timeoutMs` を超えません。
- **ネガティブキャッシュ**: 描画しても救えなかった host は、救えなかった回数に応じて `1` 日 → `4` 日 → `16` 日 → `30` 日（上限）スキップします。取得エラーのあとの描画と直行で救えなかったときは、WAF が一時的にチャレンジ画面などを返すことがあるため、最初だけ `1` 時間にします（`1` 時間 → `1` 日 → `4` 日 → `16` 日 → `30` 日）。救えたら回数を消して救済済み時刻（`rescued_at`）を残します。Worker 側の失敗（`502`・`403`・タイムアウト・不正 `final_url` 等）が発生した host は `10` 分間スキップします（`429 rate_limited` は除外）。
- **ネガティブキャッシュの永続化**: `[summaly.cache].sqlitePath` を設定していると、救えなかった host と回数・`first_error_at`・`rescued_at`・直行の状態（`rescue_streak`・`direct_since`・`normal_probe_at`）を同じ SQLite ファイル（テーブル `browser_render_negative_v3`）に保存し、再起動後も引き継ぎます（旧 `v1`・`v2` テーブルは起動時に自動移行して削除します。古い summaly に戻すと、空のテーブルから始まります）。未設定ならメモリ上だけで、再起動で消えます。Worker の失敗による `10` 分のスキップは保存しません。
- **コストの目安**: Free プランは 10 分/日（UTC 0 時リセット）、Paid プランは月 10 時間込み・超過 `$0.09`/時間です（2026-12 時点）。Paid プランで使うときは再起動後も除外が効くよう SQLite 設定を推奨します。
- **429 の静かなスキップ**: Worker は `daily_limit_exceeded`（当日 UTC 終了まで停止）と `rate_limited`（短時間クールダウン。分類に迷う上流 `429` は安全にこちらへ倒す）を応答本文で区別して返し、summaly 側は元の結果を維持します。
- **デバッグログ**: `NODE_DEBUG=summaly:browser-render` を設定すると、失敗理由・HTTP ステータス・`error` 種別（secret や署名は含まない）が出力されます。
- **本番の info ログ（Fastify モード）**: Browser Run の判定に入った要求（`thin`、取得エラーで描画対象になった要求、直行した要求、直行中に通常の経路を試して成功した要求）ごとに、`msg: "browser render"` の info ログが 1 行出ます（判定に入らなかった要求や無効時は出ません）。
  - フィールド: `url`（`sanitizeUrlForLog` でクエリ・fragment・認証情報を除去）、`browser_render`（`trigger`: `thin` / `fetch_error` / `direct`、`outcome`: 下表、`reason`: `failed` / `skipped` / `unrescuable` 時、`status`・`browser_ms`: 描画時、`error`: 下記参照、`shared: true`: 同一 URL の重複排除で結果を共有した要求のみ、`plugin`: 一致したプラグイン名（一致なし・名前のない外部プラグインでは出ない）、`probe: true`: 直行中に通常の経路を先に試した要求のみ、`head`: `unrescuable` のときだけ、Worker が返した head のバイト数 `bytes`・`<title>` の先頭 80 文字 `title`・あった og タグ `og`（`title` / `description` / `image`））。secret・署名・`head_html` 本体は含みません。
  - `outcome` の意味: `rescued`（描画して救えた）/ `unrescuable`（描画したが救えなかった）/ `failed`（Worker へ要求を送ったが失敗した。Worker の 429 も含む）/ `skipped`（Worker を呼ぶ前に見送った）
  - `error` 欄の意味: `reason` によって異なります。Worker の失敗（`http_error` / `daily_limit_exceeded` / `rate_limited`）では Worker が返したコード、`skipped_before_execute` では実行直前再判定で見送った理由（`negative_host` / `rate_limited` / `daily_budget` / `fetch_error_budget`）が入ります。
  - 主な理由（`reason`）: `negative_host` / `rate_limited` / `daily_budget` / `fetch_error_budget` / `fetch_error_first` / `fetch_error_interval` / `host_lock_wait_timeout` / `queue_full` / `queue_wait_timeout` / `skipped_before_execute` / `job_timeout` / `dns_timeout` / `dns_rejected` / `http_error` / `request_error` / `daily_limit_exceeded` / `final_url_rejected` / `missing_head_html` / `invalid_json` / `response_too_large` / `invalid_target_url` / `invalid_host` / `unexpected_error` / `normal_path_recovered` / `unknown`
  - `unrescuable` の理由: `empty_head`（head が空）/ `parse_failed`（解析で例外）/ `no_summary`（結果なし）/ `thin_result`（title だけなど薄い結果）/ `no_rich_content`（取得エラー側で description・サムネイル・player のどれもない）
  - 取得エラーのあとの描画と直行では、元のホストが弾いている前提で、favicon の HEAD と oEmbed の取得を元のホストへ送りません（宣言された favicon は検証せずに使います）

```bash
# 結果別件数
sudo journalctl -u summaly -o cat | jq -r 'select(.browser_render) | .browser_render.outcome' | sort | uniq -c | sort -rn

# Worker を呼んだ回数（共有行を除く）
sudo journalctl -u summaly -o cat | jq -c 'select(.browser_render and .browser_render.outcome != "skipped" and (.browser_render.shared | not))' | wc -l

# 見送り・失敗理由別件数
sudo journalctl -u summaly -o cat | jq -r 'select(.browser_render) | .browser_render.reason // empty' | sort | uniq -c | sort -rn

# trigger・プラグイン別の結果
sudo journalctl -u summaly -o cat | jq -r 'select(.browser_render) | [.browser_render.trigger, (.browser_render.plugin // "-"), .browser_render.outcome] | @tsv' | sort | uniq -c | sort -rn
```
- **Worker のデプロイ手順**: [tools/cf-browser-worker/README.md](../tools/cf-browser-worker/README.md) を参照してください。

経路学習キャッシュ
----------------------------------------------------------------

ドメイン (host + path prefix 1〜2 段) ごとに「成功した取得経路」(`default` / `fallback_ua` / `proxy` / `curl_cffi` / `home_relay`) を学習し、JSONL で永続化する仕組みです。次回以降のリクエストでは学習した経路を champion として最初に発火することで無駄な待ち時間・失敗を回避します。

- `scpaping()` に統合済: 学習済み経路を champion 選択 → hedged race 結果の即時記録 → Summary 層 thin 判定 → N 連続失敗で entry 破棄 → 3 つの異なる pathKey で成功したら host レベル昇格
- Fastify モードでは `[scraping.strategy_cache] enabled = true` (デフォルト) で自動インスタンス化
- リポ同梱 bootstrap (`data/domain-strategy-bootstrap.jsonl`、yodobashi → curl_cffi、sqex → proxy、amazon co.jp/com の dp/gp → proxy) で新規環境でも初日から最適化された経路で動く
- yodobashi / sqex プラグインは bootstrap エントリ + extraction-only 整理済み (旧 `forceX` フラグからの移行は [DEPRECATED.md](../DEPRECATED.md#forcecurlcffifallback--forceproxyfallback-プラグインフラグ-phase14-step-4-で廃止) 参照)

### 設定 (`config.toml`)

```toml
[scraping.strategy_cache]
enabled = true
bootstrapPath = "data/domain-strategy-bootstrap.jsonl"   # リポ同梱の初期データ (省略時は内蔵 default)
runtimePath = "/var/cache/summaly/domain-strategy.jsonl" # 学習結果の永続化先
maxEntries = 5000
consecutiveFailureThreshold = 3
compactionThreshold = 1000
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `enabled` | 経路学習キャッシュを有効化 | `true` |
| `bootstrapPath` | リポ同梱の初期 JSONL パス (yodobashi → curl_cffi 等の bootstrap 値) | 省略時は npm 同梱の `data/domain-strategy-bootstrap.jsonl` を自動解決してロード |
| `runtimePath` | 学習結果の永続化先 JSONL。`fs.appendFileSync` で 1 行ずつ追記 | （省略時は永続化なし、in-memory のみ） |
| `maxEntries` | in-memory LRU の上限エントリ数 | `5000` |
| `consecutiveFailureThreshold` | N 連続失敗でエントリ破棄 | `3` |
| `compactionThreshold` | 前回 compaction からの追記回数がこの値に達したら全件書き換え | `1000` |

### 永続化ファイルの取り扱い

- `runtimePath` には **学習履歴** (どのサイトをよく見ているか) が含まれるため、ファイルパーミッション 600 を推奨
- bootstrap (`data/domain-strategy-bootstrap.jsonl`、リポ同梱で横断共有) と runtime (環境固有) を分離する設計
- 連続失敗で破棄されたエントリは「閾値到達状態」を JSONL に append する形で記録。次回起動時のロードで bootstrap の値があっても「破棄済み」として打ち消す

`/embed` エンドポイント
----------------------------------------------------------------

プレイヤー iframe として読まれる **JS なし HTML+CSS** を返すエンドポイント。Misskey の URL preview の player iframe で表示される前提。`renderEmbed` を実装したプラグイン（`syosetu` / `kakuyomu` / `dmm` / `dlsite` / `iwara` / `komiflo` / `nijie` / `google-drive`）が対象 URL に対して当該 HTML を返す。

### 設定 (`config.toml`)

```toml
[embed]
enabled = true                              # /embed エンドポイントを有効化
publicUrl = "https://summaly.example.com"   # https: 必須 (browser から直接 iframe で読まれるため、phase16.3 で server から embed に移動)
frameAncestors = ["https://misskey.example.com"]   # 商用は明示制限推奨。["*"] でも可だが stderr 警告
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `[embed].enabled` | embed エンドポイントを有効化 | `true` (セクション省略時は `embedConfig` 自体が `undefined` になり実質無効) |
| `[embed].publicUrl` | summaly 自身の公開 URL ベース (phase16.3 で `[server].publicUrl` から移動)。**https: 必須** | (指定必須、未設定で embed 機能は実質無効) |
| `[embed].frameAncestors` | iframe を読み込んで良いオリジン (CSP `frame-ancestors`) | `["*"]` (stderr に警告、商用は明示制限) |

> **phase16.3**: 旧 `[embed].allowedPlugins` は廃止。`[plugins].allowed` に含まれるプラグインで `renderEmbed` 実装済のものが自動で embed 対応される。詳細は [DEPRECATED.md](../DEPRECATED.md#embedallowedplugins-phase163-で削除) を参照。

### CSP / セキュリティ設計

`/embed` レスポンスは以下の固定ヘッダ構成で防御（`google-drive` 等の一部プラグインは `cspDirectives` で `frame-src https://drive.google.com` 等を最小限追加）:

```
Content-Security-Policy: default-src 'none'; img-src https:; style-src 'unsafe-inline'; font-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors <config>
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Cache-Control: public, max-age=600
```

**多層防御**:
1. URL バリデーション: `https:` only (404 で `javascript:` / `data:` / `http:` を弾く)
2. CSP `default-src 'none'` で script を構造的にブロック (CSS injection は `style-src 'unsafe-inline'` で残るが `<style>` ブロックは静的)
3. プラグイン側で `escapeHtml` を契約として通す (Fastify 側はエスケープしない)
4. Fastify 側 `<script>` sanity check (defense-in-depth、契約違反の早期検出)
5. `body` 512KB cap (DoS 防御)
6. `frameAncestors` の各要素を origin-only に厳格検証 (CSP インジェクション防御)

### 運用上の注意

- `[embed].publicUrl` 未設定 (Fastify サーバが閉域 / VPC 内など browser から到達不可) では embed は使えない。`[embed].enabled = false` で完全無効化を推奨
- `frameAncestors = ["*"]` のまま運用すると stderr に警告。商用運用では Misskey インスタンスのオリジンに明示制限すること
- カスタムプラグイン (`opts.plugins` 経由) は `/embed` から呼ばれない (組み込みプラグインのみ dispatch)。カスタムサイトで embed を使いたい場合は fork でビルド必要

### Misskey 側の挙動 (Step 0 調査結果)

- Misskey フロント (`MkUrlPreview.vue`) は **iframe ドメイン allowlist 無し** (`http(s)://` プロトコルチェックのみ)。Misskey fork 修正不要で動く
- **デフォルト `playerEnabled = false`**: 初回表示は card style のみ、ユーザーが「enable player」を押した時に iframe が出る → `summarize()` の card 用 description / thumbnail も embed と同じくらい大事
- アスペクト比は `padding: height/width * 100%` で計算される (絶対値ではなく **比率**)
- `transformPlayerUrl` が `autoplay=1` / `auto_play=1` を勝手に追加するため、`/embed` は未知クエリを静かに無視する設計

パース失敗ドメインのログ蓄積
----------------------------------------------------------------

`parseFailureLog: true` で「**汎用パスでスカスカ（OG/Twitter Card/`<title>` のいずれも取れず）になった URL**」をホスト + パス先頭 1〜2 セグメント単位で集約してプロセス内に保持します。**プラグイン化候補のドメイン発見器** として運用する想定です。

```toml
[diagnostics]
parseFailureLog = true
parseFailureLogMaxGroups = 1000
parseFailureLogSamplesPerGroup = 5
# JSONL パスは両方とも省略するとデフォルトパス (./data/parse-failures*.jsonl) が使われる。
# 明示指定する場合は parseFailureLogJsonlPath と parseFailureLogBlockedJsonlPath を必ずペアで指定する。
parseFailureLogJsonlPath = "/var/log/summaly/parse-failures.jsonl"
parseFailureLogBlockedJsonlPath = "/var/log/summaly/parse-failures-blocked.jsonl"
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `parseFailureLog` | 集約を有効化 | `false` |
| `parseFailureLogMaxGroups` | グループ数上限（超過時 LRU 風に最古から削除） | `1000` |
| `parseFailureLogSamplesPerGroup` | 1 グループあたりの直近サンプル数 | `5` |
| `parseFailureLogJsonlPath` | プラグイン候補 JSONL パス（`BlockedJsonlPath` とペア指定） | `./data/parse-failures.jsonl` |
| `parseFailureLogBlockedJsonlPath` | 迂回候補 JSONL パス（`JsonlPath` とペア指定） | `./data/parse-failures-blocked.jsonl` |

> 集約データの参照は JSONL ファイル経由のみ。旧 `/__diagnostics/parse-failures` HTTP エンドポイントおよび `parseFailureLogEndpoint` TOML キーは廃止されており、`config.toml` に残っていると起動時エラーになります ([DEPRECATED.md](../DEPRECATED.md#__diagnosticsparse-failures-http-エンドポイント-phase115-で廃止))。

### 「絶対失敗する類型」は自動除外

プラグインを書いても救えない以下のケースは **記録されません**（ノイズ削減）:

- HTTP 4xx / 5xx ステータス (`StatusError`、Akamai/Cloudflare の bot block 含む)
- タイムアウト / abort
- 非 HTML レスポンス（`Rejected by type filter`）
- SSRF ガードによるプライベート IP 拒否

### グループ key の粒度

- `https://qiita.com/UserA/items/abc?token=...` → `qiita.com/UserA/items`
- `https://note.com/foo/n/abc` → `note.com/foo/n`
- `https://example.com/` → `example.com/`

ユーザー＋投稿カテゴリ単位の粒度で「サイト全体の構造」を把握しやすくしています。

### プライバシー保護

サンプルに保存される `url` は **`${origin}${pathname}` のみ**（query / fragment / basic auth は捨てる）。session ID / API token がクエリに乗っているケースをある程度防ぎます。それでも path 自体に機密が含まれる URL は記録されるため、JSONL ファイルへのアクセス権限はサーバ運用者のみに限定してください（`chmod 600` 推奨）。

### JSONL ファイル経由のレビュー（推奨運用）

プロセス再起動で in-memory ログは消えるため、月次レビュー等で過去ログを残す場合は JSONL ファイルへの append を有効化します。phase11.5 以降、集約データの参照は **JSONL を `cat | jq` するファイルベースの運用が唯一の経路** です。

```toml
[diagnostics]
parseFailureLog = true
parseFailureLogJsonlPath = "/var/log/summaly/parse-failures.jsonl"
parseFailureLogJsonlMaxBytes = 10485760   # 10 MiB（デフォルト）
parseFailureLogBlockedJsonlPath = "/var/log/summaly/parse-failures-blocked.jsonl"
parseFailureLogBlockedJsonlMaxBytes = 10485760   # 10 MiB（デフォルト）
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `parseFailureLogJsonlPath` | 永続化先 JSONL パス（`parseFailureLogBlockedJsonlPath` とペア指定） | `./data/parse-failures.jsonl` |
| `parseFailureLogJsonlMaxBytes` | これを超えたら以降の append を停止（**ローテーションはしない**、超過時に 1 度だけ stderr 警告） | `10485760`（10 MiB） |

挙動:
- `record()` 1 回ごとに `{"key":"...","url":"...","ts":...,"reason":"thin|throw","errorMessage":"..."}` を 1 行 append
- 起動時に既存ファイルサイズを読んで cap 判定の起点にする
- 書き込み権限エラー / ディレクトリ未存在は **サイレントに失敗**（リクエスト処理を止めない）。stderr に 1 度だけ警告を出力
- cap 越え後の挙動は「以降の append を**停止**」のみ。**ファイルローテーションはしない**ため、運用者は `logrotate` や cron で `mv` / `rm` する想定

集約データの参照例:

```bash
# 月次レビュー: 頻出グループ key を集計してプラグイン化候補を発見
cat /var/log/summaly/parse-failures.jsonl | jq -r '.key' | sort | uniq -c | sort -rn | head -20

# tail -f でリアルタイム観察
tail -f /var/log/summaly/parse-failures.jsonl | jq -c '.'

# thin だけに絞る（throw は除外）
cat /var/log/summaly/parse-failures.jsonl | jq -c 'select(.reason == "thin")'
```

ローテーションを `logrotate` で組むなら:

```
/var/log/summaly/parse-failures.jsonl {
    monthly
    rotate 6
    missingok
    notifempty
    nocreate
    copytruncate
}
```

`copytruncate` を使うと summaly プロセスを再起動せずローテートできますが、in-memory のサイズキャッシュとファイル実体に齟齬が出るため、ローテート後は `summaly serve` を再起動するのが確実です。

### 迂回候補ログ（phase11.6）

`parseFailureLogJsonlPath`（プラグイン候補）とは別ファイルに、**4xx/5xx・timeout・SSRF block・type filter 等で記録対象外になった失敗**を集約できます:

```toml
[diagnostics]
parseFailureLog = true
parseFailureLogJsonlPath = "/var/log/summaly/parse-failures.jsonl"          # プラグイン候補
parseFailureLogBlockedJsonlPath = "/var/log/summaly/parse-failures-blocked.jsonl"  # 迂回候補
parseFailureLogBlockedJsonlMaxBytes = 10485760  # 10 MiB（デフォルト）
```

| 設定キー | 説明 | デフォルト |
|:--|:--|:--|
| `parseFailureLogBlockedJsonlPath` | 迂回候補 JSONL パス（`parseFailureLogJsonlPath` とペア指定） | `./data/parse-failures-blocked.jsonl` |
| `parseFailureLogBlockedJsonlMaxBytes` | 迂回候補 JSONL の cap（超過時に 1 度だけ stderr 警告） | `10485760`（10 MiB） |

各行に `category` (`SummalyErrorCategory`) と `errorName` が含まれるため、jq で細分フィルタが可能:

```bash
# bot block (4xx) されたサイトを集計 → 別 API がある SaaS の発見
cat /var/log/summaly/parse-failures-blocked.jsonl \
  | jq -c 'select(.category == "bot_blocked") | .url' | sort -u | head -20

# connection_dropped (WAF 黙殺) を抽出 → phase11.9 のフォールバック UA で救えなかった残り
cat /var/log/summaly/parse-failures-blocked.jsonl \
  | jq -c 'select(.category == "connection_dropped") | .url' | sort -u

# timeout 多発サイトを発見 → 別 CDN ホスト or モバイル版を探す候補
cat /var/log/summaly/parse-failures-blocked.jsonl \
  | jq -c 'select(.category == "timeout") | .url' | sort | uniq -c | sort -rn
```

#### プラグイン候補ログとの違い

| 比較軸 | `parseFailureLogJsonlPath` (phase10.1) | `parseFailureLogBlockedJsonlPath` (phase11.6) |
|:--|:--|:--|
| 記録対象 | thin Summary + 非フィルタ throw（プラグインで救える候補） | フィルタ対象 throw（4xx/5xx, timeout, SSRF, type filter, network, connection_dropped） |
| 用途 | プラグイン化候補の発見 | 迂回候補（別 API ホスト・別エンドポイント）の発見 |
| in-memory 集約 | あり (1000 group × 5 sample) | **なし**（流量過大によるメモリ消費を避ける） |
| 流量 | 少 | 多（4xx/5xx 全部が来うる） |
| 行のフィールド | `key, url, ts, reason, errorMessage?` | `key, url, ts, reason, errorMessage?, errorName?, category` |

#### プライバシー注意

迂回候補ログには **失敗した URL の origin+pathname** が記録されます。プラグイン候補ログと同様、ファイルパーミッションを 600 に絞ること推奨:

```bash
chmod 600 /var/log/summaly/parse-failures-blocked.jsonl
```

バージョン確認エンドポイント `GET /v`
----------------------------------------------------------------

`GET /v` で「いま動いているデプロイのバージョン情報」を返します。設定不要・常時 mount。

```bash
$ curl https://summaly.example.com/v
{
  "version": "5.3.0",
  "commit": "c68296b",
  "message": "fix: Fastify モードで scpaping のリダイレクト follow が無効化されていたバグを修正 (phase11.3)"
}
```

| フィールド | 説明 |
|:--|:--|
| `version` | `package.json` の `version` |
| `commit` | git HEAD の short hash（`git rev-parse --short HEAD`）。`.git` が無いと `unknown` |
| `message` | git HEAD のコミットメッセージ 1 行目（`git log -1 --pretty=%s`）。`.git` が無いと `unknown` |

レスポンスは `Cache-Control: no-store`。値はビルド時 (`tsdown` / `vitest`) または起動時 (`tsx bin/summaly-server.ts`) の git 情報で確定するため、再起動するまで動的には変わりません。

**用途**:
- bug fix 後のロールアウト確認（「`amzn.asia` の HEAD→GET fallback はもう入ったか?」）
- 監視ツール (uptime check 等) でサーバ生存確認 + バージョン記録
- 開発時に「dev サーバが古いままじゃないか」のサニティチェック

エラーレスポンスのカテゴリ
----------------------------------------------------------------

Fastify モードで `summaly()` が throw した場合、500 ステータス + JSON ボディに `error.category` フィールドが乗ります。Misskey 等のクライアントが「プレビューできませんでした」を細分化表示する用途。

```jsonc
{
  "error": {
    "category": "not_found",
    "message": "404 Not Found",
    "name": "StatusError",
    "statusCode": 404
  }
}
```

| `error.category` | 推奨ユーザー向けメッセージ例 | 対応すべきか |
|:--|:--|:--|
| `timeout` | サーバが応答しません（タイムアウト） | 一時的なら再試行を案内 |
| `bot_blocked` | このサイトはプレビュー取得をブロックしています | サイト側ポリシー、対応不可 |
| `not_found` | ページが見つかりません (404) | リンク切れ確認 |
| `origin_error` | サイト側でエラーが起きています (5xx) | 一時的なら再試行を案内 |
| `unsupported_type` | このコンテンツタイプはプレビュー対象外（PDF 等） | `enablePdf` 設定の見直し |
| `content_too_large` | ページが大きすぎてプレビュー対象外 | `useRange: true` で先頭領域取得を検討 |
| `ssrf_blocked` | プライベート IP はプレビュー禁止 | URL を確認 |
| `network_error` | サーバに到達できません | URL のホスト名を確認 |
| `connection_dropped` | サーバが応答せず切断されました | WAF 黙殺の典型。`[scraping.fallback]` / `curl_cffi` の対象 |
| `tls_error` | TLS ハンドシェイクまたは証明書検証に失敗しました | 対象サイトの証明書期限切れ / TLS 互換性問題 |
| `parse_error` | プレビューが取得できませんでした | プラグイン化候補（パース失敗ログで追跡） |
| `unknown` | 不明なエラー | ログを確認 |

`StatusError` のときは `error.statusCode` も同梱されるため、Misskey 側で `URL_PREVIEW_NOT_FOUND` (404) と `URL_PREVIEW_BOT_BLOCKED` (403/429 等) を分けて API エラーコードを返すことができます。

**後方互換**: 既存の `error.message` / `error.name` は維持されます。`category` を見ない既存実装は影響を受けません。

エラー観測ログ
----------------------------------------------------------------

Fastify モードで `summaly()` が throw したとき、`req.log` 経由で **pino ログが 1 行出力**されます。これまではクライアントに 500 を返すだけでサーバ側ログは無音だったため、本番のエラー原因切り分けが不可能でした (例: `https://summaly.riinswork.space/?url=https://amzn.asia/d/...` が 500 になるが原因不明)。

### ログレベル

`error.category` 由来で 3 段階に分けて出力します:

| level | category | 例 |
|:--|:--|:--|
| `info` | `not_found` / `bot_blocked` | upstream 404, 403, 429 (普通の bot block) |
| `warn` | `origin_error` / `timeout` / `unsupported_type` / `content_too_large` / `ssrf_blocked` / `network_error` / `connection_dropped` / `tls_error` | upstream 障害・遅延・TLS 切断・SSRF ガード発動・型 reject など外部要因 |
| `error` | `parse_error` / `unknown` | プラグインのバグ・cheerio 失敗・想定外（必ず確認） |

journalctl で気にすべき分だけ追う例:

```bash
journalctl -u summaly --priority=warning -f
```

### ログ出力例 (pino JSON)

```json
{
  "level": 30,
  "time": 1700000000000,
  "msg": "summaly error",
  "url": "https://www.amazon.co.jp/dp/B0989HTQ32",
  "lang": "ja-JP",
  "statusCode": 500,
  "err": { "type": "StatusError", "name": "StatusError", "message": "500 Internal Server Error", "stack": "...", "statusCode": 500 }
}
```

### ログのフィルタ (jq + journalctl)

```bash
# error / fatal だけ (アプリバグ系)
sudo journalctl -u summaly -o cat | jq -c --unbuffered 'select(.level >= 50)'

# warn 以上 (運用上気にすべき分)
sudo journalctl -u summaly -o cat | jq -c --unbuffered 'select(.level >= 40)'

# tail (リアルタイム)
sudo journalctl -u summaly -f -o cat | jq -c --unbuffered 'select(.msg == "summaly error")'

# 特定 Error クラス
sudo journalctl -u summaly -o cat | jq -c 'select(.err.type == "StatusError" and .err.statusCode >= 500)'
```

`-o cat` で MESSAGE フィールド (= pino JSON) のみ抜き出し jq に渡す。`--priority=err` (syslog priority) は pino の level と対応しないため使えないので、JSON の `level` を JSON 側で見るのが確実。

pino のレベル値: `trace=10, debug=20, info=30, warn=40, error=50, fatal=60`

### スパム抑制

- LRU キャッシュ HIT 時は再ログしない (`errorMaxAge` 中の同 URL は最初の MISS で 1 回だけ)
- in-flight dedup HIT 時も再ログしない (先頭リクエストの結果共有)
- `info` レベルに落とした 4xx 系は priority filter で簡単に切れる

### URL の PII 保護

ログに出力される `url` は `${origin}${pathname}` のみ（query / fragment / basic auth は除去）。session ID / API token がクエリに乗っていても漏れない設計。

### 想定外エラーのセーフティネット

`bin/summaly-server.ts` で `app.setErrorHandler` を仕掛けてあり、summaly プラグイン外で発生した throw（404 ハンドラ未マッチ等）も `unhandled fastify error` として error レベルで残ります。

PDF 対応
----------------------------------------------------------------

`enablePdf: true` または環境変数 `SUMMALY_ENABLE_PDF=true` で `application/pdf` レスポンスからタイトル取得が有効化されます（デフォルト無効）。**関数オプションが環境変数より優先** されます（`enablePdf: false` を明示すれば環境変数 `true` を上書き可能）。

挙動:
- `pdf-parse` v2 の `getInfo()` で document-level metadata だけを読みます（本文ページ解析は走りません）
- 5 秒で hard timeout、`contentLengthLimit`（10 MiB デフォルト）で受信前にサイズ制限
- `useRange: true` と組み合わせると先頭領域のみ取得して帯域節約
- タイトル取得失敗 / timeout / 破損 PDF はホスト名にフォールバック + 固定の SVG PDF アイコン

デフォルト無効の理由:
- `pdf-parse` は内部に `pdfjs-dist`（約 30 MB）を抱えるため初回 PDF リクエストに数十ミリ秒の追加レイテンシが乗る
- PDF パースは CPU / メモリを消費するため運用者が「PDF を扱う／扱わない」を意識的に選ぶ設計

プラグインの絞り込み
----------------------------------------------------------------

`allowedPlugins` で組み込みプラグインをオプトイン許可リストで絞り込めます。

```jsonc
{
  // 全プラグイン有効（デフォルト）
  "allowedPlugins": undefined,

  // amazon と wikipedia だけ有効
  "allowedPlugins": ["amazon", "wikipedia"],

  // 組み込み全 disable（汎用パスのみで動作）
  "allowedPlugins": []
}
```

組み込みプラグイン名は [Plugins.md](Plugins.md#組み込みプラグイン詳細) の表参照。

### 性的コンテンツを含むサイトのプラグインを除外したい場合

`dmm` / `iwara` / `komiflo` / `nijie` / `dlsite` を除外:

```jsonc
{
  "allowedPlugins": [
    "amazon", "bluesky", "wikipedia", "branchio-deeplinks",
    "youtube", "spotify"
  ]
}
```

これらのサイトは `general()` パスで処理されますが、サイト構造によってはタイトル / description が取れない可能性があります。

### YouTube の description を取りたい場合

`youtube` プラグインは oEmbed 直叩きで高速ですが、oEmbed には description フィールドが無いため `description: null` を返します（`spotify` は track / album でアーティスト名を並行取得して `description` に補完します）。YouTube でも OG meta 由来の description を取得したい場合は `allowedPlugins` から `youtube` を除外してください:

```jsonc
{
  "allowedPlugins": ["amazon", "bluesky", "wikipedia", "branchio-deeplinks", "spotify"]
}
```

HTTP エージェント / プロキシ / IP family
----------------------------------------------------------------

### keep-alive デフォルト agent

`setAgent()` で外部 agent を設定していない限り、summaly は自前の **keep-alive 有効な `http.Agent` / `https.Agent`** を使います。高頻度プレビューでの TCP/TLS ハンドシェイクを節約します。

### IP family の強制

環境変数で IP family を固定できます（mei23 fork 互換）:

```bash
SUMMALY_FAMILY=4   # IPv4 のみ
SUMMALY_FAMILY=6   # IPv6 のみ
# 未設定 → システム任せ
```

### カスタム agent（プロキシ用途）

```javascript
import { setAgent } from 'summaly';
import { HttpsProxyAgent } from 'https-proxy-agent';

setAgent({ https: new HttpsProxyAgent('http://proxy:8080') });
```

⚠️ **`setAgent` で外部 agent を設定すると、プライベート IP 拒否（SSRF ガード）が無効になります**。プロキシ越しに任意 IP に到達する用途のためですが、信頼できないユーザーから URL を受け取る環境では使用前にリスク評価してください。

本番デプロイ例（nginx + systemd）
----------------------------------------------------------------

[docs/deploy-examples/](deploy-examples/) に以下のサンプルがあります（**動作保証なし、参考用**。OS / ディストリ / 配置構成に応じた読み替えが必要）:

- [summaly.nginx.conf.example](deploy-examples/summaly.nginx.conf.example) — nginx reverse proxy 設定
- [summaly.service.example](deploy-examples/summaly.service.example) — systemd unit（TOML 設定 + `bin/summaly-server.ts`）
- [summaly-curl-cffi.service.example](deploy-examples/summaly-curl-cffi.service.example) — `curl_cffi` 常駐デーモン（UDS）向け systemd unit
- [summaly-home-relay.service.example](deploy-examples/summaly-home-relay.service.example) — 自宅マシン側 `fetch-daemon --home-relay` 向け systemd unit
- [summaly-config.example.toml](deploy-examples/summaly-config.example.toml) — **推奨**: TOML 設定例
- [summaly-config.example.json](deploy-examples/summaly-config.example.json) — DEPRECATED: 旧 fastify-cli `--options` 用 JSON。リリース 1 サイクル後に削除予定

### nginx + summaly 推奨構成

```nginx
proxy_cache_path /var/cache/nginx/summaly levels=1:2 keys_zone=summaly:10m max_size=1g inactive=7d;

upstream summaly_backend {
    server 127.0.0.1:3000;
    keepalive 32;
}

server {
    listen 443 ssl http2;
    server_name summaly.example.com;
    # TLS 設定省略

    location / {
        proxy_pass http://summaly_backend;
        proxy_http_version 1.1;
        proxy_set_header Connection "";

        # summaly が返す Cache-Control を尊重
        proxy_cache summaly;
        proxy_cache_valid 200 7d;
        proxy_cache_valid 4xx 5xx 1h;
        proxy_cache_use_stale error timeout updating http_500 http_502 http_503 http_504;
        add_header X-Cache-Status $upstream_cache_status;

        proxy_read_timeout 65s;
    }
}
```

`proxy_cache_use_stale` を設定しておくと、summaly や対象サイトが落ちても直近のキャッシュを返せて UX が下がりにくくなります。

SSRF / セキュリティ既定値
----------------------------------------------------------------

- **プライベート IP 拒否**: 対象 URL の解決先 IP が `127.0.0.0/8` / `10.0.0.0/8` / `192.168.0.0/16` 等の unicast でないアドレスなら 400 Bad Request。`ipaddr.js` で判定（IPv4-mapped IPv6 も展開）
- **レスポンスサイズ上限**: `contentLengthLimit`（デフォルト 10 MiB）。`content-length` ヘッダと受信中の `downloadProgress` 両方で検査
- **typeFilter**: スクレイピングは `text/html` / `application/xhtml+xml` のみ許可（`enablePdf: true` のとき `application/pdf` も追加）
- **結果 URL の sanitize**: `icon` / `thumbnail` / `player.url` / `medias[]` は `https:` / `http:` / `data:` <10KB のみ通過。`javascript:` / `file:` 等は `null` に置換
- **HTTP/2 無効**、リトライ無効
- **HEAD リクエストの maxRedirects: 5**（短縮 URL 解決時の SSRF チェイン緩和）

### テスト用エスケープ

`SUMMALY_ALLOW_PRIVATE_IP=true` でプライベート IP ガードを無効化できますが、**本番では絶対に有効化しないでください**。CI / 開発環境のローカルテスト専用の逃げ道です。

運用上の注意点
----------------------------------------------------------------

- **プロセス再起動の頻度**: インメモリキャッシュは再起動で消えます。長期運用では起動直後にキャッシュが冷えている時間帯があることを意識
- **メモリ消費の見積もり**: `inMemoryCacheMaxEntries: 1000` は数 MB 〜 数十 MB 程度。`description` が長い記事や `data:` URI thumbnail を含む結果が混じると上振れする可能性あり
- **タイムアウト調整**: 海外の重いサイトを扱うなら `responseTimeout` / `operationTimeout` を上げる。逆にレスポンス時間 SLA が厳しいなら下げる
- **PDF 機能の本番投入**: `enablePdf: true` を投入する前に、トラフィックの中で PDF URL がどれくらいの割合・サイズで来るかを確認してから判断
