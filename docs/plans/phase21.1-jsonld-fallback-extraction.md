# phase21.1 — 汎用パスへの JSON-LD (`application/ld+json`) フォールバック抽出

## 背景

現在の `parseGeneral()` ([src/general.ts](../../src/general.ts)) は OGP → Twitter Card → `<title>` / `<meta name="description">` / `<link>` のみを抽出対象としている。
一方、EC サイト・ニュースメディア・レシピ・動画・求人サイト等では、OGP メタタグが欠落または不完全であっても、Google 検索のリッチリザルト向けに **`<script type="application/ld+json">`（Schema.org JSON-LD）だけは SSR で出力している** ケースが多い。

個別プラグインを増やす前に汎用パスへ JSON-LD フォールバックを 1 段追加することで、プラグイン未対応の幅広いサイトで `title` / `description` / `thumbnail` / `sitename` の取得率を底上げできる。

## ゴール

- `parseGeneral()` で OGP / Twitter Card / 標準メタから欠落したフィールド（`title` / `description` / `thumbnail` / `sitename`）を、HTML 内の `<script type="application/ld+json">` から安全に補完する
- 既存の OGP / Twitter Card 優先順位は一切変えない（あくまでフォールバック）
- `src/plugins/nijie.ts` にある JSON-LD 文字列リテラル内制御文字エスケープ処理を共通ユーティリティへ切り出して再利用する

## 非ゴール

- Microdata (`itemscope`/`itemprop`) や RDFa のパース
- 商品価格・在庫・レビュー評価などのドメイン固有フィールドの独自整形（汎用 `Summary` フィールドの補完に限定）
- `nijie` の `sensitive: true` 判定などサイト固有ロジックの統合

## 設計詳細

### 1. 共通パーサ `src/utils/json-ld.ts`
- `extractJsonLdSummary($: cheerio.CheerioAPI): JsonLdFallback` を pure 関数として実装
- `escapeControlCharsInJsonStrings(raw)` を `nijie.ts` から移動・共有
- 対応する JSON-LD 構造:
  - 単一オブジェクト、配列 (`[...]`)、`@graph` 配列の再帰展開（深さ上限 4、ノード数上限 64 で DoS 防御）
  - 対象 `@type`（文字列または文字列配列）: `Article` / `NewsArticle` / `BlogPosting` / `Product` / `VideoObject` / `WebPage` / `Recipe` / `Event` / `CreativeWork` 等（優先度順: コンテンツ系 → `WebPage`）
- フィールド抽出ルール:
  - `title`: `headline` → `name`
  - `description`: `description`
  - `thumbnail`: `thumbnailUrl` → `image`（文字列 / `{ url }` / 文字列配列 / `{ url }[]` に対応し、`tryResolveUrl` で解決）
  - `sitename`: `publisher.name` → `isPartOf.name`
- `<script>` 要素サイズ上限（例: 1 要素 256 KiB、最大 10 要素）を設け、巨大 JSON-LD による CPU/メモリスパイクを防止

### 2. `parseGeneral()` への統合優先順位
- **フル HTML 対象（`<body>` 末尾 JSON-LD を含む）**: WordPress / Next.js / EC サイトでは JSON-LD が `<body>` 末尾に出力されることが多いため、`<head>` 限定にせずフル HTML の `$` から抽出する（phase22.1 の `</head>` スライスよりも本機能での抽出網羅を優先する）。
- `title`: `og:title` → `twitter:title` → `<head><title>` → **JSON-LD (`headline`/`name`)**
  - **例外ルール（サイト名だけ `<title>` ページの救済）**: `og:title` / `twitter:title` が無く `<head><title>` 由来で取得した場合に限り、**`cleanupTitle(title, siteName)` を通した後**（かつ `if (title === '') title = siteName` フォールバックの前、[`src/general.ts:485-489`](../../src/general.ts#L485-L489)）で判定する。
  - 判定条件: 前後空白を除去し大小文字を区別せず比較（`.trim().toLowerCase()`）したうえで、以下のいずれかに該当すれば JSON-LD の `headline`/`name` を採用する（採用した JSON-LD タイトルにも `decodeHtml` → `clip(..., 100)` → `cleanupTitle` を適用）:
    1. `cleanupTitle` 後の `title` が空文字列（例: `<title>` がサイト名のみで `cleanupTitle` が削って空になったケース）
    2. `title.trim().toLowerCase() === siteName.trim().toLowerCase()`
    3. `title.trim().toLowerCase() === url.host.toLowerCase()`
  - 上記に該当しない通常の `<head><title>` や `og:title` / `twitter:title` は一切上書きしない（既存サイトのタイトル互換性を維持）。
- `description`: `og:description` → `twitter:description` → `meta[name="description"]` → **JSON-LD (`description`)**
- `thumbnail`: `og:image` → `twitter:image` → `image_src` → **JSON-LD (`thumbnailUrl`/`image`)** → `apple-touch-icon` → `favicon`
  （※favicon へのフォールバックより前に JSON-LD 画像を採用する）
- `sitename`: `og:site_name` → `application-name` → **JSON-LD (`publisher.name`)** → `url.host`
- すべての抽出値に既存と同じ `decodeHtml` / `clip` / `tryResolveUrl` / `sanitizeUrl` を適用

### 3. パフォーマンスへの配慮
- OGP ですでに `title` / `description` / `image` / `site_name` の 4 項目すべてが揃っている場合は `<script type="application/ld+json">` を **一切パースしない**（ホットパスへのオーバーヘッド 0）

## 実装ステップ

### Step 1: `src/utils/json-ld.ts` の新設と `nijie.ts` からの共通化 (S)
- [x] `escapeControlCharsInJsonStrings` を `src/utils/json-ld.ts` へ切り出し、`src/plugins/nijie.ts` から import する
- [x] `extractJsonLdFallback($)` を実装（`@graph`・配列・`image` バリエーション・サイズ/深さ制限）

### Step 2: `src/general.ts` への組み込み (S)
- [x] OGP 欠損時のみ `extractJsonLdFallback($)` を遅延実行してフォールバック補完する
- [x] `thumbnail` 優先順位で `apple-touch-icon` / `favicon` より前に JSON-LD 画像を配置

### Step 3: テスト・ドキュメント・品質ゲート (S)
- [x] `test/json-ld.test.ts` を追加（Product / NewsArticle / `@graph` / `image` 配列・ImageObject / 制御文字混入 / 不正 JSON / 巨大 JSON スキップ / OGP 完備時の非パース）
- [x] `test/index.test.ts` に `parseGeneral` 統合ケースを追加（`<body>` 末尾 JSON-LD、`cleanupTitle` 後に空になる `<title>` での JSON-LD `title` 採用、通常 `<title>` が上書きされないことの回帰テスト）
- [x] `docs/Library.md` / `CHANGELOG.md` を更新し、`pnpm typecheck && pnpm eslint && pnpm build && pnpm test` 通過

## 検証

- OGP 無し・JSON-LD 有りのフィクスチャ HTML で `title` / `description` / `thumbnail` / `sitename` が埋まること
- 既存の OGP 付きフィクスチャおよび `nijie` テストが一切デグレしないこと

## サイズ見積もり

S〜M（1 セッションで完結可能）

## 実装完了状況（2026-12-20）

- 完了。実装は Antigravity、レビューと完了処理は Claude Code が行った（`57bca51`、レビュー対応 `0eb04bc`）
- 計画に足したこと（レビュー r1 の指摘から）:
  - フィールド抽出ヘルパ（`image` / `publisher` / `isPartOf` の配列走査）にも深さと要素数の上限を入れ、`extractJsonLdFallback` 全体を try/catch で `{}` に倒した。`collect()` の深さ上限だけでは、2 万段の入れ子配列（約 40 KB、256 KiB 上限の内側）で `RangeError` になり、そのページの要約全体が失敗した（H1）
  - 画像候補は抽出段階で http(s) 以外のスキームを外し、次の候補を試す。`thumbnailUrl` が `javascript:` だと、有効な `image` があっても apple-touch-icon / favicon に落ちていた（M1）
- そのまま進めたこと: `og:site_name` と `application-name` がないページでは、`sitename` が `url.host` から JSON-LD の `publisher.name` / `isPartOf.name` に変わり、`cleanupTitle` で取り除く文字列も変わる。計画どおりの仕様。本番での影響はデプロイ後に確かめる
- レビュー記録: `.claude/logs/review-phase21.1-r1.md`（REQUEST_CHANGES）、`.claude/logs/review-phase21.1-r2.md`（APPROVE）
- 記録だけにした指摘: 先頭に C0 制御文字が付いた `javascript:` は抽出段階では相対 URL として通るが、`general.ts` の http(s) 検証で捨てられる。title と description を別のノードから拾うことがある。`<!-- -->` や CDATA で囲まれた JSON-LD は無視される
