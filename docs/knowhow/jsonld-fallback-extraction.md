# 汎用パスの JSON-LD フォールバック抽出

`parseGeneral()` は OGP・Twitter Card・標準メタで欠けた `title` / `description` / `thumbnail` / `sitename` を、`src/utils/json-ld.ts` の `extractJsonLdFallback($)` で補う。設計は [docs/plans/phase21.1-jsonld-fallback-extraction.md](../plans/phase21.1-jsonld-fallback-extraction.md) を参照。

## 敵対的な JSON-LD への備え

- **再帰する関数はすべて深さの上限を持つ**。ノードを集める `collect()` だけでなく、値を取り出すヘルパ（`image` や `publisher` の配列をたどる関数）も再帰する。`JSON.parse` は深い入れ子をそのまま通すので、2 万段の入れ子配列（約 40 KB）でもバイト長の上限（256 KiB）をすり抜け、`RangeError: Maximum call stack size exceeded` になる
- **フォールバック処理は全体を try/catch で包み、失敗したら空の結果を返す**。補助の機能の例外で本体（そのページの要約）を失敗させない
- **画像 URL は候補の段階で http(s) 以外を外し、次の候補へ進む**。最後に一度だけ検証して捨てる作りだと、`thumbnailUrl: "javascript:x"` が有効な `image` を押しのけ、結果として favicon に落ちる。スキームを読む前にタブ・改行を除く（WHATWG URL は解析時に除くので、`java\tscript:` が素通りする）
- 相対 URL はページ URL で解決してから使うので、抽出段階では通し、`general.ts` で解決した後に http(s) かどうかを最終確認する
- `__proto__` などのキーは `JSON.parse` では自身のプロパティになるだけで、`@id` の対応表を `Map` にしておけばプロトタイプ汚染は起きない

## 実装の小技

- tsconfig が `noImplicitReturns: true` なので、cheerio の `.each()` のコールバックで `return false` を使って早期に止めると TS7030 になる。`for (const el of $('...').toArray())` と `break` / `continue` で書く
- OGP がそろったページでは JSON-LD をパースしないよう、`getJsonLd()` を遅延評価して結果を覚えておく
