# phase21.2 — キャッシュキー正規化（トラッキングパラメータ除外）

## 背景

Misskey に投稿される URL には共有ボタン由来のトラッキングクエリが付与されているケースが非常に多い:
- UTM 系: `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `utm_id`
- SNS 共有系: `fbclid`, `gclid`, `yclid`, `mc_cid`, `mc_eid`, `igshid`, `si`（YouTube / Spotify）, `ref_src`, `ref_url`
- X (Twitter) 共有系: `s`, `t`（`x.com/<user>/status/<id>?s=20&t=...`）

現在の Fastify モードのキャッシュキー（[src/index.ts](../../src/index.ts) の `buildCacheKey`）はフラグメント `#...` だけを除去しているため、**同じ記事・動画・ポストでも共有元のトラッキングクエリが違うだけで LRU キャッシュおよび in-flight dedup が MISS** し、不要な外部リクエストが発生している。

## ゴール

- 実際の取得先 URL（`summaly(url, ...)` に渡す文字列）は変更せず、**キャッシュキー生成時のみ** 定番トラッキングパラメータを除外＋残クエリのキーソートを行うことで、LRU キャッシュと in-flight dedup のヒット率を向上させる
- 意味のあるクエリパラメータ（YouTube の `v`, Amazon 以外の検索クエリ `id` / `p` / `page` 等）は一切消さない

## 非ゴール

- レスポンスの `Summary.url` 自体を書き換えること（クライアントが渡した URL との互換性を維持）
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

### 2. 設定と互換性
- デフォルト有効（外部挙動を変えずキャッシュ効率のみ改善）
- キャッシュキー衝突による誤キャッシュを避けるため、汎用除外リストは「コンテンツ識別子になり得ない広告・計測パラメータ」に厳格に絞る

## 実装ステップ

### Step 1: `src/utils/cache-key.ts` 実装 (S)
- [ ] `normalizeUrlForCacheKey(rawUrl: string)` と `buildCacheKey(rawUrl: string, lang?: string)` を実装
- [ ] `src/index.ts` の既存 `buildCacheKey` を差し替え

### Step 2: テスト・ドキュメント・品質ゲート (S)
- [ ] `test/cache-key.test.ts` に単体テスト追加（`utm_*` / `fbclid` / クエリ順序違い / ホスト限定 `si`・`s`・`t` / 汎用サイトでの `s`・`t` 保持 / 不正 URL）
- [ ] `test/index.test.ts` に「`?utm_source=a` と `?utm_source=b` が LRU HIT および in-flight `HIT-COALESCED` を共有する」統合テストを追加
- [ ] `docs/SETUP.md` / `CHANGELOG.md` を更新し、全検証通過

## 検証

- 同一記事 URL に異なる `utm_source` を付けて連続/並列リクエストした際、origin へのアクセスが 1 回のみになり `X-Cache: HIT` / `HIT-COALESCED` が返ること
- 汎用サイトの `?s=keyword` や `?t=123` が誤って同一キャッシュ扱いにならないこと

## サイズ見積もり

S（半セッションで完結可能）
