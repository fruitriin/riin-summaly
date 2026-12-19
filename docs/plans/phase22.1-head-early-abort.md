# phase22.1 — `general()` 経路の `</head>` 早期打ち切り＋部分 DOM パース

## 背景

現在、`scpaping()` ([src/utils/got.ts](../../src/utils/got.ts)) は `Range: bytes=0-65535` 等に対応していないサーバから数 MB の HTML を全文受信したあと、丸ごと `cheerio.load(body)` で DOM ツリーを構築している。
しかし汎用パス `parseGeneral()` ([src/general.ts](../../src/general.ts)) が参照するのは `<head>` 内の `<title>` / `<meta>` / `<link>`（および phase21.1 の `<head>` 内 JSON-LD）だけである。

数 MB のブログ・EC・Wikipedia 以外の長大記事ページでは、`</head>` 以降の巨大な `<body>` をダウンロードして cheerio で全ノード化するコスト（帯域・GC・CPU）が無駄になっている。

## ゴール

- `scpaping()` にオプトインの `headOnly?: boolean` オプションを追加し、**`general()` 経路からの呼び出し時のみ** 以下を有効化する:
  1. ストリーミング受信中に `</head>` を検出したら即座にダウンロードを打ち切る（`AbortController` 相当で接続を切る / ストリームを終了）
  2. `cheerio.load()` に渡す文字列も `</head>`（または上限サイズ）までに切り詰める
- 本文 DOM を読むプラグイン（`amazon`, `kakuyomu`, `syosetu`, `iwara`, `nijie` 等）は `headOnly: false`（デフォルト）のまま全文を取得し、一切デグレさせない

## 非ゴール

- `curl_cffi` / CF Proxy Worker 側でのストリーミング途中切断（まずは Node.js `got` 経路と cheerio パース範囲の最適化から入り、必要なら後続で拡張）
- `<body>` 内に `<meta property="og:...">` を書く非標準サイトへの救済（`</head>` が見つからない HTML は従来どおり全文 / `contentLengthLimit` まで読むため壊れない）

## 設計詳細

### 1. `got` ストリームでの `</head>` 早期打ち切り
- `GotOptions` に `stopAtClosingHead?: boolean` を追加（`enablePdf: true` で `application/pdf` が返った場合は無効化し PDF 全文を読む）
- `got.stream` または `response` イベントのチャンク受信時に、ASCII バイト列 `</head>`（大小文字非区別、チャンク境界またぎを考慮して直前 7 バイトと結合して走査）を検出
- 検出条件の安全ガード:
  - 誤爆防止のため、`<script>` / `<style>` 内にある文字列 `"</head>"` に引っかからないか検証（簡易的には「`</head>` の直後に `<body` や空白/改行が来る」または `headOnly` でも最小限の安全窓を持たせる、あるいは JSON-LD が `<body>` にしか無いサイトとの兼ね合いを確認）
  - 打ち切り後は蓄積済みバッファを正常レスポンス（`statusCode: 200`）として返す（abort エラーにしない）
- `Range` (`useRange: true`) と併用可能: `Range` 対応サーバなら最初から 64 KiB だけ返り、非対応サーバでも `</head>` 到達時点で受信を止められる

### 2. `cheerio.load` 前のスライス最適化
- `headOnly: true` かつ `</head>` が見つかった場合、`body.slice(0, headEndIndex + 7)` だけを `cheerio.load()` に渡す（`proxy` / `curl_cffi` 経由で全文が返った場合でも cheerio の CPU/メモリ消費を大幅削減できる）
- `phase21.1`（JSON-LD フォールバック）との整合: JSON-LD が `<body>` 末尾に置かれているケースでは、OGP 欠損時にのみフル `body` から `<script type="application/ld+json">` を抽出するか、あるいは `headOnly` 時は `<head>` 内 JSON-LD のみ対象とする仕様を明記

### 3. `general()` / プラグイン境界
- `general()` から呼ぶ `scpaping` は `headOnly: true` を渡す
- `amazon` / `iwara` / `nijie` / `kakuyomu` / `syosetu` / `dlsite` / `komiflo` 等、自前で `scpaping` を呼ぶプラグインや `general()` に委譲しつつ本文参照するプラグインが無いか全 21 プラグインを棚卸し（`dmm` / `bluesky` / `nintendo-store` / `yodobashi` / `sqex` は `general()` 委譲なので `<head>` のみで問題ないことを実フィクスチャで確認）

## 実装ステップ

### Step 1: バイト境界対応の `findClosingHeadIndex` 実装 (S)
- [ ] チャンク境界をまたぐ `</head>` / `</HEAD>` を O(N) で検出する純関数 `findClosingHeadIndex` を実装（`<script>` 内文字列の誤検出ガード含む）

### Step 2: `src/utils/got.ts` と `src/general.ts` への組み込み (M)
- [ ] `getResponse` / `scpaping` に `headOnly?: boolean` を追加（`application/pdf` 応答時は自動オフ）
- [ ] `</head>` 検出時の正常打ち切り処理＋`cheerio.load` 前のスライスを実装
- [ ] `general()` から `headOnly: true` を渡す

### Step 3: テスト・ベンチマーク・品質ゲート (S〜M)
- [ ] `test/index.test.ts` にテスト追加:
  - 巨大 `<body>`（例: 2 MiB チャンク配信）を持つ HTML で `</head>` 到達後に配信が打ち切られ、OGP が正しく取れること
  - チャンク境界（`</he` + `ad>`）をまたぐケース
  - `</head>` が存在しない HTML や PDF レスポンスが壊れないこと
  - `amazon` 等の本文 DOM プラグインが全文取得できること
- [ ] `CHANGELOG.md` / `docs/Library.md` 更新・全検証通過

## 検証

- 2 MiB の `<body>` をチャンク送信するモックサーバに対し、受信バイト数が `<head>` サイズ付近で止まり、かつ `title` / `description` / `thumbnail` が正常抽出されること
- 全既存テスト（804+ 件）が 100% パスすること

## サイズ見積もり

M（ストリーム打ち切りと PDF / チャンク境界エッジケースの丁寧なテスト込みで 1 セッション）
