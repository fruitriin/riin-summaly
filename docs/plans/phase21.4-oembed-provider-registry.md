# phase21.4 — 宣言型 oEmbed プロバイダテーブル（HTML スクレイプ回避の汎用拡張）

## 背景

`youtube` / `spotify` プラグインは HTML をスクレイプせず公式 oEmbed API を直叩きすることで、1 リクエスト・高速・WAF 回避のプレビューを実現している。
同じ構造を持つサービスは他にも多数あり、HTML 本体は重い SPA や Cloudflare / Bot Management 配下であっても **oEmbed エンドポイントだけは別経路で安定して JSON を返す** ケースが多い（例: Vimeo, SoundCloud, SpeakerDeck, Reddit, Flickr, TikTok, SlideShare 等）。

先日のリファクタで [src/utils/oembed-plugin.ts](../../src/utils/oembed-plugin.ts) に oEmbed JSON → `Summary` の共通ビルダーが整備されたため、URL マッチ条件と oEmbed エンドポイントを宣言的に登録する仕組みを作れば、最小コードで対応サイトを安全に拡充できる。

## ゴール

- `oEmbed` 直叩き型プラグインを宣言テーブルから生成・登録できる基盤（`src/plugins/oembed-providers.ts` 等、または個別プラグインがテーブルを共有する構成）を整備する
- 優先度の高いプロバイダ（例: **Vimeo / SoundCloud / SpeakerDeck / Reddit / Flickr** — 実機疎通確認できたもののみ採用）を追加する
- 既存の `youtube` / `spotify` プラグインの名前・挙動・`allowedPlugins` 互換性は 100% 維持する

## 非ゴール

- `oembed.com/providers.json` の全 300+ プロバイダを無検証で一括取り込みすること（壊れたエンドポイントや SSRF 踏み台、不要な外部依存の温床になるため、**厳選・実測済みプロバイダのみ** を登録する）
- `player.allow` の権限拡大（引き続き `PLAYER_ALLOW_OEMBED` の範囲内に限定）

## 設計詳細

### 1. プロバイダ定義スキーマ
```ts
export interface OEmbedProviderSpec {
	name: string;                    // allowedPlugins で制御可能なプラグイン名
	hosts: readonly string[];        // 許可ホスト（完全一致 or 正規表現）
	pathPattern: RegExp;             // 対象パス（トップページ等を除外）
	endpoint: string;                // https: 固定の公式 oEmbed エンドポイント
	icon: string;                    // 固定 favicon URL
	defaultSitename: string;
	requiredType?: 'video' | 'rich' | 'photo';
	useProviderName?: boolean;
	allowPlayer?: boolean;           // blockquote+script 型 (Reddit/TikTok 等) は false で card のみ返す
	skipRedirectResolution?: boolean;
}
```

### 2. セキュリティ・フォールバック設計
- `buildSummaryFromOEmbedResponse()` を拡張し、`allowPlayer: false` のプロバイダ（iframe ではなく `<blockquote class="...">` を返す Reddit 等）は `title` / `author_name` / `thumbnail_url` からカード用 `Summary` を生成（`player.url = null`）
- `iframe` を許可するプロバイダは `src` の `https:` チェックに加えて、プロバイダごとの **許可 iframe オリジンリスト (`allowedIframeHosts`)** で検証（万一プロバイダ側で別ドメインの iframe が返っても拒否）
- oEmbed 取得失敗（404 / 403 / タイムアウト）時の扱いを明文化（既存 `youtube` と同様にエラー伝播か、非対応パスは `test()` で事前に弾く）

### 3. `allowedPlugins` / `config.example.toml` / `README.md` との整合
- `test/config-example-plugins.test.ts` と `test/readme-plugins.test.ts` の同期チェックに整合させるため、追加するプロバイダごとにプラグイン単位または単一プラグイン名 (`oembed-providers`) のどちらで管理するか Step 1 で確定する
  - 推奨: 運用者がサイト単位で on/off しやすいよう、個別プラグイン（`vimeo` / `soundcloud` / `speakerdeck` / `flickr` 等）として薄く定義し、中身は共通ファクトリ `createOEmbedPlugin(spec)` の 1 行呼び出しにする（既存の `test/config-example-plugins.test.ts` / `test/readme-plugins.test.ts` / `allowedPlugins` 設計と完全一致）

## 実装ステップ

### Step 1: 候補プロバイダの実機疎通調査と汎用パスとの差分計測 (S)
- [x] Vimeo / SoundCloud / SpeakerDeck / Reddit / Flickr / TikTok について、以下を両方実測して表に記録し、**「HTML 取得の省略（レイテンシ短縮）」または「bot 対策で HTML が取れない場合の救済」の明確な価値があるプロバイダのみ採用**する:
  1. **現行の汎用パス (`general()` + `<link type="application/json+oembed">` 自動検出)** での取得可否・`player` 生成有無・所要時間
  2. **公式 oEmbed エンドポイント直叩き** での認証不要性・安定応答・返却 JSON 構造・所要時間

#### Step 1 実測結果（2026-12-20、家庭用回線・`SummalyBot/5.3.0` UA）

| プロバイダ | 代表 URL | 汎用パス相当 (HTML) | oEmbed 直叩き | 判定・理由 |
|:--|:--|:--|:--|:--|
| Vimeo | `https://vimeo.com/76979871` | 200 / 418ms / 13.4KB（`<link oembed>` なし・`twitter:player` あり） | `vimeo.com/api/oembed.json` 200 / **27ms**（認証不要・`video`・`version: "1.0"`・`iframe src=https://player.vimeo.com/...`） | **採用**（約 15 倍短縮＋1 リクエスト化） |
| SoundCloud | `https://soundcloud.com/forss/flickermood` | 200 / 591ms / 97.2KB（`<link oembed>` なし・`twitter:player` あり） | `soundcloud.com/oembed?format=json` 200 / **253ms**（認証不要・`rich`・`version: 1`・`width: "100%"`・`iframe src=https://w.soundcloud.com/player/...`、`m.soundcloud.com` も 200） | **採用**（約 2.3 倍短縮＋97KB HTML 回避） |
| SpeakerDeck | `https://speakerdeck.com/marcoroth/sf-ruby-2026` | 200 / 557ms / 214KB（`<link oembed>` ありだが `version: 1` 数値＋`html` 末尾 `\n` で `getOEmbedPlayer` に弾かれ `player: null`、計約 740ms） | `speakerdeck.com/oembed.json` 200 / **182ms**（認証不要・`rich`・`iframe src=https://speakerdeck.com/player/...`、`thumbnail_url` なし） | **採用**（約 4 倍短縮＋214KB HTML 回避＋汎用パスで欠落するスライドプレーヤー救済） |
| Reddit | `https://www.reddit.com/r/announcements/comments/93qnm5/we_had_a_security_incident_heres_what_you_need_to/` | 200 / 56ms / 8.5KB（`title: "Reddit"` のみ・OGP ゼロの JS スタブ） | `www.reddit.com/oembed` 200 / 669ms（認証不要・`rich`・`title` + `author_name`・`blockquote` 型、`old.reddit.com` / `reddit.com` も 200） | **採用（`allowPlayer: false` カード専用・本番 IP での確認が必要）**（HTML が OGP ゼロの JS スタブのため救済価値が高い。DC IP での oEmbed 通行可否は本番 IP での確認が必要） |
| Flickr | `https://www.flickr.com/photos/bees/2362225867/` | 200 / 479ms / 496.7KB（`<link oembed>` を再取得して `type: "photo"` で破棄、計約 656ms） | `www.flickr.com/services/oembed/?format=json` 200 / **177ms**（認証不要・`photo`・`title` + `author_name` + 高解像度 `url` 1024×768 / `thumbnail_url` 150×150） | **採用（`allowPlayer: false` カード専用）**（約 3.7 倍短縮＋約 500KB HTML と無駄な 2 段目取得を回避） |
| TikTok | `https://www.tiktok.com/@scout2015/video/6718335390845095173` | 200 / 558ms / 466KB（OGP なし） | `www.tiktok.com/oembed` 200 / 112ms（`video`・`autoplay=1` 強制 iframe だが `title` / `author_name` / `thumbnail_url` が全欠落） | **不採用**（タイトル・作者・サムネイルが欠落しカード品質が不十分） |

> 補足: 個別プラグイン（`vimeo` / `soundcloud` / `speakerdeck` / `reddit` / `flickr`）として薄く定義し、共通ファクトリ `createOEmbedPlugin(spec)` で実装する。全 5 社の固定 favicon URL (`/favicon.ico`) は HEAD 200 を確認済み。

### Step 2: `createOEmbedPlugin(spec)` ファクトリと `oembed-plugin.ts` 拡張 (S〜M)
- [x] `src/utils/oembed-plugin.ts` に `allowedIframeHosts` 検証と `allowPlayer: false`（カード専用）モードを追加
- [x] `createOEmbedPlugin(spec)` を実装し、必要なら `youtube.ts` も同ファクトリへ寄せる（既存 export `buildSummaryFromOEmbed` は互換維持）

### Step 3: 採用プロバイダプラグインの追加と登録 (S)
- [x] 疎通確定したプロバイダを `src/plugins/<name>.ts` として追加し `src/plugins/index.ts` に登録
- [x] `config.example.toml` / `docs/deploy-examples/summaly-config.example.toml` / `README.md` / `docs/Plugins.md` に反映

### Step 4: テスト・品質ゲート (S)
- [x] 各プロバイダの URL マッチ・実レスポンス縮小フィクスチャによる `buildSummaryFromOEmbed` テスト・不正 iframe ホスト拒否テストを追加
- [x] `pnpm typecheck && pnpm eslint && pnpm build && pnpm test` 全通過

## 検証

- 採用した各プロバイダの代表 URL が HTML 本体を叩かずに oEmbed 1 リクエストでプレビュー生成できること
- `test/config-example-plugins.test.ts` と `test/readme-plugins.test.ts` がパスすること

## サイズ見積もり

M（疎通確認＋ファクトリ実装＋3〜5 プロバイダ追加で 1 セッション）

## 実装完了状況

2026-12-20 完了（riin-summaly に取り込み。テストは 862 件成功・1 件スキップ）。

- 採用: vimeo / soundcloud / speakerdeck / reddit（カード専用）/ flickr（カード専用）。不採用: tiktok（タイトル・作者・サムネイルが欠落）
- 本番 IP（ssh summaly）から 5 社の oEmbed がすべて 200 を返すことを確認した。Reddit は本番 IP から HTML が 403 で、oEmbed は 200 のため、本番でも救済になる
- `youtube.ts` / `spotify.ts` は互換維持のためファクトリへ移していない
- レビュー r1 で次を追加した: oEmbed 失敗時の `general()` フォールバック（プライベート IP エラーは再 throw）、iframe src の userinfo・ポート拒否と検証済み `href` の出力、`thumbnail_url` の http(s) 限定、`docs/Plugins.md` に `sensitive` が常に false である旨
- 記録のみ（Low）: 短縮ホスト（on.soundcloud.com / redd.it / flic.kr / m.reddit.com）は汎用パスに落ちる。youtube / spotify に `allowedIframeHosts` は未適用。`hostPatterns` の RegExp に g / y フラグを渡すと `test()` が状態を持つ
- ノウハウ: `docs/knowhow/oembed-provider-factory.md`
