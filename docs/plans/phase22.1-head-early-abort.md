# phase22.1 — `general()` 経路の `<head>` パース軽量化と早期打ち切り（事前計測ゲート付き）

## 背景

現在、`scpaping()` ([src/utils/got.ts](../../src/utils/got.ts)) は `useRange: true`（デフォルト）で `Range: bytes=0-...` を送っているが、Range 非対応サーバから数 MB の HTML を全文受信した場合、丸ごと `cheerio.load(body)` で DOM ツリーを構築している。

ただし以下の 2 点の設計制約がある:
1. **`getResponse` は `got<string>()` の Promise API を使っている**（[src/utils/got.ts:599-621, 689-724](../../src/utils/got.ts#L599-L621)）。Promise API は `abort` すると受信済み本文を破棄して例外にするため、受信途中で打ち切って 200 相当のレスポンスとして返すには `got.stream` への書き換えが必要となり、hedged race・proxy・curl_cffi の擬装 `Got.Response` との整合にも波及する（規模は **L** 相当）
2. **phase21.1（JSON-LD 汎用抽出）との優先順位**: WordPress / Next.js / EC サイトでは JSON-LD が `<body>` 末尾に出力されることが多いため、無条件で `</head>` 以降を捨てると phase21.1 の抽出が成り立たなくなる。**phase21.1 のフル HTML JSON-LD 抽出を優先する**

そのため、本 phase は **Step 0 で本番における「Range 非対応かつ巨大 HTML」の比率を計測して GO/NO-GO 判定** したうえで、効果が見合う段階だけを適用する 2 段階構成とする。

## ゴール

- **Step 0（事前計測・GO/NO-GO）**: 本番トラフィック（または代表 URL 群）で Range 非対応かつ `> 256 KiB` の HTML が占める割合・cheerio パース所要時間を計測し、着手可否とスコープ（段階 A のみ / 段階 B まで）を判断する
- **段階 A（cheerio 投入前の条件付きスライス、サイズ S）**: `general()` 経路で、`</head>` が存在し **かつ `<head>` 内に OGP 4 項目（`og:title` / `og:description` / `og:image` / `og:site_name`）がすでに揃っている場合のみ**、`cheerio.load()` に渡す文字列を `</head>` までに限定して CPU・メモリを削減する（OGP 欠損時は全文を保持し phase21.1 の `<body>` 末尾 JSON-LD 抽出を壊さない）
- **段階 B（`got.stream` による受信早期打ち切り、サイズ L、Step 0 で明確な帯域・レイテンシ効果がある場合のみ）**: `got.stream` への書き換えにより、Range 非対応サーバからの巨大 HTML 受信を途中打ち切り可能にする
- 本文 DOM を読むプラグイン（`amazon`, `kakuyomu`, `syosetu`, `iwara`, `nijie` 等）は従来どおり全文取得し、一切デグレさせない

## 非ゴール

- 事前計測なしに `getResponse` を全面的に `got.stream` へ書き換えること
- phase21.1 の `<body>` 末尾 JSON-LD 抽出を犠牲にすること
- `curl_cffi` / CF Proxy Worker 側でのストリーミング途中切断

## 設計詳細

### 1. Step 0: 本番計測（GO/NO-GO 基準）
- Range 非対応でフルボディが返る割合、およびそのレスポンスサイズ分布・cheerio パース時間を計測
- 判定基準:
  - Range 非対応かつ `> 256 KiB` の比率が低い（例: `< 5%`）場合 → 段階 B（`got.stream` 書き換え）は見送り、必要なら段階 A のみ実施（または本 phase 自体をクローズ）
  - 明確なボトルネックになっている場合のみ段階 B に進む

### 2. 段階 A: OGP 完備時のみ `cheerio.load` を `<head>` に限定（サイズ S）
- `general()` 経路でデコード済み `body` から `findClosingHeadIndex(body)` で `</head>` 位置を探索
- `<head>` 部分文字列に `og:title` / `og:description` / `og:image` / `og:site_name` が揃っていることを軽量確認できた場合のみ、`body.slice(0, headEndIndex + 7)` を `cheerio.load()` へ渡す
- 1 つでも欠けていれば全文を `cheerio.load()` へ渡し、phase21.1 の `<body>` 末尾 JSON-LD フォールバックを 100% 維持する

### 3. 段階 B: `got.stream` による受信打ち切り（サイズ L、Step 0 GO 時のみ）
- `getResponse` の `headOnly` 経路を `got.stream` ベースで実装し、`application/pdf` 時は自動無効化
- 受信中チャンクから `</head>` を検出した場合でも、`<head>` 内に OGP が揃っていない場合は打ち切らず全文受信にフォールバック（または `contentLengthLimit` まで受信）
- hedged race・`proxy-fallback`・`curl-cffi-fetch` の `Got.Response<string>` 契約との整合性を維持

## 実装ステップ

### Step 0: 本番計測と GO/NO-GO 判定 (S)
- [x] Range 非対応・巨大 HTML の発生率と cheerio パース時間を計測し、段階 A / 段階 B の実施可否を確定（2026-12-20、結果と判定は下の「Step 0 計測結果」）

#### Step 0 計測結果（2026-12-20）

**判定: 段階 A・段階 B とも NO-GO（本 phase は見送り）**

計測方法:
- 本番の 7 日分のログ（`journalctl -u summaly` の `incoming request`、89,738 件、URL 67,737 種、ホスト 7,453 種）から、プラグインが処理するホストを除いた汎用パスのリクエスト 65,037 件を対象にした
- リクエスト数の多い 300 ホストから 1 URL ずつ選んだ（汎用パスのリクエストの 74.5% にあたる）。本番と同じ UA と `Range` ヘッダで手元から取得し、HTML が返った 293 件をリクエスト数で重み付けして集計した
- cheerio の解析時間は、取得した本文に対する `cheerio.load()` の 3 回平均（手元の Mac）

結果:

| 項目 | 値 |
|:--|:--|
| 206（Range 対応）/ 200 | 19.0% / 66.6%（残りは 4xx など） |
| HTML の大きさ p50 / p90 / p99 | 102 KiB / 372 KiB / 1,156 KiB |
| 256 KiB 超 / 1 MiB 超 | 15.1% / 1.3% |
| cheerio 全文解析 p50 / p90 / p99 / 最大 | 2.6 ms / 8.9 ms / 33.3 ms / 95.9 ms |
| 256 KiB 超のページの全文解析 p50 / `<head>` だけの解析 p50 | 9.5 ms / 0.9 ms |
| `<head>` に OGP 4 項目が揃う（段階 A を適用できる） | 78.4% |
| JSON-LD が `</head>` より後ろにある | 16.5% |
| 取得時間 p50 / p90 | 0.27 秒 / 1.24 秒 |
| 段階 A で減る cheerio 時間 | 70.1%（1 リクエスト平均 4.3 ms → 1.3 ms） |

判定の理由:
- **前提の誤り**: 計画書は「Range 対応サーバなら先頭 64 KiB だけ返る」としていたが、`getResponse` は `Range: bytes=0-${maxSize - 1}` を送っており、`maxSize` は `contentLengthLimit`（既定 10 MiB、Misskey からは約 98 MiB）である。Range に対応したサーバーでも本文を全部受け取っている。Range の有無は受信量にほぼ関係しない
- **段階 B（`got.stream` 化、L）**: 256 KiB 超は 15.1% と「5% 未満」の基準は超えるが、1 MiB 超は 1.3% にとどまり、取得時間は TTFB が大半（p50 0.27 秒）を占める。受信を途中で打ち切っても縮むのは数百 KiB の転送だけで、L サイズの書き換え（hedged race・proxy・curl_cffi の擬装 Response との整合）に見合わない
- **段階 A（S）**: cheerio 時間は 70% 減るが、絶対値は 1 リクエストあたり約 3 ms である。本番の流量（7 日で約 9 万件、平均 0.15 件/秒）では CPU のボトルネックになっておらず、`<head>` だけを解析することで本文側の情報（JSON-LD など）を読み落とす危険を取る理由がない
- 再検討の目安: 流量が 1 桁以上増えて cheerio が CPU のボトルネックになったとき、または 1 MiB 超の HTML の比率が大きく増えたとき

### Step 1（段階 A）: `findClosingHeadIndex` と OGP 完備時限定 `cheerio` スライス (S)
- [ ] `<script>` 内文字列を誤検出しにくい `findClosingHeadIndex` を実装
- [ ] `general()` 経路で OGP 4 項目完備時のみ `<head>` 範囲を `cheerio.load` へ渡す最適化を適用
- [ ] テスト追加（OGP 完備時は `<head>` のみパース、OGP 欠損時は `<body>` 末尾 JSON-LD を正しく拾う、本文 DOM プラグインは全文取得）

### Step 2（段階 B・任意）: `got.stream` 受信打ち切り (L)
- [ ] Step 0 で GO 判定となった場合のみ、`getResponse` のストリーム打ち切りと `proxy` / `curl_cffi` / hedged race 整合を実装・テスト

### Step 3: ドキュメント・品質ゲート (S)
- [ ] `CHANGELOG.md` / `docs/Library.md` 更新・全検証通過

## 検証

- OGP 欠損かつ `<body>` 末尾に JSON-LD を持つページ（phase21.1）がデグレしないこと
- OGP 完備の巨大 HTML で `cheerio.load` の対象サイズが `<head>` 範囲に収まること
- 全既存テストが 100% パスすること

## サイズ見積もり

L（段階 B の `got.stream` 書き換えを含む全体。Step 0 計測＋段階 A のみなら S）
