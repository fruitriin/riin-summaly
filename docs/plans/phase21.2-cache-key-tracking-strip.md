# phase21.2 — キャッシュキー正規化（トラッキングパラメータ除外）

## 背景

Misskey に投稿される URL には共有ボタン由来のトラッキングクエリが付与されているケースが非常に多い:
- UTM 系: `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id`
- SNS 共有系: `fbclid`, `gclid`, `yclid`, `mc_cid`, `mc_eid`, `igshid`, `si`（YouTube / Spotify）, `ref_src`, `ref_url`
- X (Twitter) 共有系: `s`, `t`（`x.com/<user>/status/<id>?s=20&t=...`）

現在の Fastify モードのキャッシュキー（[src/index.ts:328-344](../../src/index.ts#L328-L344) の `normalizeCacheKey`）はフラグメント `#...` だけを除去しているため、**同じ記事・動画・ポストでも共有元のトラッキングクエリが違うだけで LRU キャッシュおよび in-flight dedup が MISS** し、不要な外部リクエストが発生している。

### 方針転換の理由（既存の「クエリ正規化は意図的にしない」コメントとの関係）
`src/index.ts:332-333` には第一版時点の判断として「クエリ順正規化等の過剰正規化は異なる結果を返すべき URL を同一視するリスクがあるため第一版では行わない」と記されている。
本 phase では無差別なクエリ正規化ではなく、**(1) コンテンツ識別子になり得ない広告・計測パラメータの保守的な許可リスト** と **(2) ホスト限定の既知共有パラメータ（YouTube/Spotify の `si`、X の `s`/`t` 等）** に厳格に絞ることで、誤同一視のリスクを抑えつつキャッシュ効率を改善する方針へ改める。

## ゴール

- **origin への実際の取得先 URL（`summaly(url, ...)` に渡す文字列）は一切変更しない**（トラッキングパラメータや `si` の有無で挙動・権限が変わるサイトへの影響をゼロに保つ）
- **キャッシュキー生成時のみ** 定番トラッキングパラメータを除外＋残クエリのキーソートを行い、LRU キャッシュと in-flight dedup のヒット率を向上させる
- **プライバシー保護**: キャッシュに格納・返却する `Summary.url`（最初のリクエスト者の `actualUrl` 由来）からも同一ルールでトラッキングパラメータを除去し、ユーザー A の `fbclid` / `utm_*` 等がユーザー B へのレスポンスに漏洩しないようにする
- 意味のあるクエリパラメータ（YouTube の `v`, 汎用サイトの検索クエリ `id` / `p` / `page` 等）は一切消さない

## 非ゴール

- `summaly(url, ...)` に渡す取得先 URL 自体の書き換え（origin へは呼び出し元が渡した元 URL のままアクセスする）
- サイト固有のパス正規化（例: Amazon の SEO スラッグ除去）をキャッシュ層へ持ち込むこと

## 設計詳細

### 1. 除外対象パラメータ（保守的な許可リスト方式）
`src/utils/cache-key.ts` に pure 関数 `normalizeUrlForCacheKey(rawUrl: string): string` を切り出す:
- フラグメント (`#...`) を除去（現行仕様と同一）
- クエリパラメータのうち以下を除外:
  - プレフィックス一致: `utm_*`
  - 完全一致（大小文字非区別）: `fbclid`, `gclid`, `dclid`, `gbraid`, `wbraid`, `yclid`, `msclkid`, `mc_cid`, `mc_eid`, `igshid`, `_hsenc`, `_hsmi`
  - ホスト限定除外（汎用サイトで誤爆しないように限定）:
    - `(www|m).youtube.com` / `youtu.be` / `open.spotify.com`: `si`, `feature`, `pp`
    - `(twitter|x).com`: `s`, `t`, `ref_src`, `ref_url`
    - `(www.)?shazam.com`: `referrer`
- 残ったパラメータは `searchParams.sort()` で正規化（`?b=2&a=1` と `?a=1&b=2` を同一キー化）
- 不正 URL はそのままフォールバック（throw しない）

### 2. キャッシュ格納・返却時の `Summary.url` プライバシー保護
- Fastify モードで `fetchEntry` が成功した `SummalyResult` を返す際（キャッシュ格納前）、`stripTrackingParams(summary.url)` を適用して `fbclid` / `utm_*` 等のトラッキングパラメータを落とした URL を格納・返却する（`actualUrl` のリダイレクト解決先 URL にトラッキングパラメータが残っていても他ユーザーへ漏れない）
- 一方で `summaly(url, ...)` への入力 `url` 自体は書き換えないため、origin への取得挙動は完全に維持される

### 3. 設定と互換性
- デフォルト有効（キャッシュ効率向上＋プライバシー保護）
- キャッシュキー衝突による誤キャッシュを避けるため、汎用除外リストは「コンテンツ識別子になり得ない広告・計測パラメータ」に厳格に絞る
- `src/index.ts` の旧コメント（「第一版では行わない」）を本方針に合わせて更新

## 実装ステップ

### Step 1: `src/utils/cache-key.ts` 実装 (S)
- [x] `stripTrackingParams(rawUrl: string)`・`normalizeUrlForCacheKey(rawUrl: string)`・`buildCacheKey(rawUrl: string, lang?: string)` を実装
- [x] `src/index.ts` の既存 `normalizeCacheKey` を差し替え、キャッシュ格納時の `summary.url` にも `stripTrackingParams` を適用（origin 取得時の `url` は変更しない）

### Step 2: テスト・ドキュメント・品質ゲート (S)
- [x] `test/cache-key.test.ts` に単体テスト追加（`utm_*` / `fbclid` / クエリ順序違い / ホスト限定 `si`・`s`・`t` / 汎用サイトでの `s`・`t` 保持 / 不正 URL）
- [x] `test/index.test.ts` に統合テストを追加:
  - `?utm_source=a` と `?utm_source=b` が LRU HIT および in-flight `HIT-COALESCED` を共有すること
  - origin には最初のリクエストの元クエリ付き URL がそのまま届く一方、キャッシュ返却される `summary.url` からは `fbclid` / `utm_source` が除去されていること
- [x] `docs/SETUP.md` / `CHANGELOG.md` を更新し、全検証通過

## 実装完了メモ (2026-12-20)

- r1 レビュー M-1 の指摘を受け、`stripTrackingParams` は `URLSearchParams` 再シリアライズを使わず、生クエリ文字列を `&` 分割して非該当要素を元の表記のまま再連結する方式に変更した（`?flag` / `/a/b` / `~*` / `%20` / `+` を保持し、`%75tm_source` のようなエンコード済みキーも除外）。
- r2 レビューで `VERDICT: APPROVE`（Critical/High/Medium 0 件）。Low 記録: トラッキングパラメータ削除時のみ空要素（`&&`）が詰められる（実害なし・対応不要）。

## 検証

- 同一記事 URL に異なる `utm_source` を付けて連続/並列リクエストした際、origin へのアクセスが 1 回のみになり `X-Cache: HIT` / `HIT-COALESCED` が返ること
- 汎用サイトの `?s=keyword` や `?t=123` が誤って同一キャッシュ扱いにならないこと

## サイズ見積もり

S（半セッションで完結可能）
