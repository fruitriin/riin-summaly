VERDICT: REQUEST_CHANGES

対象: fix/phase24.6-browser-render-same-host-serialize（riin-summaly...6ccba88）
手元の検証: typecheck / eslint / build OK、テスト 1063 passed / 1 skipped（3 回連続）
コードレビュー（サブエージェント）: 排他の正しさを一時テストで確認（同じホストで 6 件、途中のタイムアウト・例外があっても同時実行は最大 1・FIFO・Map の掃除）。排他を外すと新しいテストが thin・fetch_error とも落ちる
デグレ確認（サブエージェント。phase21〜23 の実装セッションはアーカイブ済みのため）: phase24.3 の設計意図 4 項目と phase23.2 の各条件は保たれている。ただし下記のデグレあり。merge-tree 衝突なし

## High（デグレ）
- D-1: URL 単位の重複排除（inFlightByUrl）が効かなくなった。ホスト単位の排他が fetchBrowserRenderHead より前にかかるので、同じ URL の 2 件目は排他で待ち、1 件目の結果を共有できない。一時テストで、変更前は Worker 1 回・2 件とも救済、変更後は Worker が速いと 2 回（予算二重）、遅いと 2 件目が排他待ちタイムアウトで救済されない。Fastify の inFlightDedup（既定 true）で多くは防がれるが、ライブラリ利用・inFlightDedup=false・別の短縮 URL が同じ actualUrl になる場合に当たる

## Low
- L-1: 排他待ちのタイムアウトがログに残らない（onTimeout を本体が使っていない）
- L-2: serialQueue 実行直前の再判定が executeRenderRequest 冒頭の判定と重複
- L-3: 排他の単体テストが同時実行しないことを確かめていない

## Info（対応しない）
- 排他待ちのタイムアウトで取得エラーの 1 回目の記録が抜けるケース（まれで影響は 2 回目からの描画が 1 回分遅れるだけ）
- thin にも排他を適用したことで、救えるホストの 2 件目が先行の解析待ちで見送られる範囲がわずかに広がる（計画の意図の範囲内）
- secret / url が空のとき firstErrorAt を記録しなくなった（ライブラリ利用時のみ。むしろ正しい）
