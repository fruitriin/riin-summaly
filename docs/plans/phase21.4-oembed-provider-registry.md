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
- [ ] Vimeo / SoundCloud / SpeakerDeck / Reddit / Flickr / TikTok について、以下を両方実測して表に記録し、**「HTML 取得の省略（レイテンシ短縮）」または「bot 対策で HTML が取れない場合の救済」の明確な価値があるプロバイダのみ採用**する:
  1. **現行の汎用パス (`general()` + `<link type="application/json+oembed">` 自動検出)** での取得可否・`player` 生成有無・所要時間
  2. **公式 oEmbed エンドポイント直叩き** での認証不要性・安定応答・返却 JSON 構造・所要時間

### Step 2: `createOEmbedPlugin(spec)` ファクトリと `oembed-plugin.ts` 拡張 (S〜M)
- [ ] `src/utils/oembed-plugin.ts` に `allowedIframeHosts` 検証と `allowPlayer: false`（カード専用）モードを追加
- [ ] `createOEmbedPlugin(spec)` を実装し、必要なら `youtube.ts` も同ファクトリへ寄せる（既存 export `buildSummaryFromOEmbed` は互換維持）

### Step 3: 採用プロバイダプラグインの追加と登録 (S)
- [ ] 疎通確定したプロバイダを `src/plugins/<name>.ts` として追加し `src/plugins/index.ts` に登録
- [ ] `config.example.toml` / `docs/deploy-examples/summaly-config.example.toml` / `README.md` / `docs/Plugins.md` に反映

### Step 4: テスト・品質ゲート (S)
- [ ] 各プロバイダの URL マッチ・実レスポンス縮小フィクスチャによる `buildSummaryFromOEmbed` テスト・不正 iframe ホスト拒否テストを追加
- [ ] `pnpm typecheck && pnpm eslint && pnpm build && pnpm test` 全通過

## 検証

- 採用した各プロバイダの代表 URL が HTML 本体を叩かずに oEmbed 1 リクエストでプレビュー生成できること
- `test/config-example-plugins.test.ts` と `test/readme-plugins.test.ts` がパスすること

## サイズ見積もり

M（疎通確認＋ファクトリ実装＋3〜5 プロバイダ追加で 1 セッション）
