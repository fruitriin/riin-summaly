VERDICT: REQUEST_CHANGES（Low のみ）

対象: feat/phase24.7-browser-render-outcome-log（riin-summaly...47acdb5）
手元の検証: typecheck / eslint / build OK、テスト 1067 passed / 1 skipped（2 回連続）。error 欄の出どころは Worker の固定コードと canAttemptRender の enum だけ（Claude がコードで確認）
コードレビュー（サブエージェント）: 漏洩経路なし、公開 export は不変、真偽の取り違えなし、各コードパスの outcome / reason は実態と一致。ログ出力を外す・reason 固定・sanitize を外す・shared を外す mutant をテストが検知
デグレ確認（サブエージェント）: デグレなし。判定・副作用・phase24.6 の排他と重複排除・Fastify の応答と既存ログは不変。既存テストの書き換えは強化。merge-tree 衝突なし

## Low
- L-1: Worker を呼んで失敗した場合（http_error・request_error・invalid_json・missing_head_html・final_url_rejected・response_too_large・Worker の 429）も outcome: 'skipped' になり、事前の見送りと区別できない。Worker を何回呼んだか数えられないのは、このフェーズの目的（本番で数える）に響くので直す。rate_limited は事前判定と Worker の 429 で同名
- L-2: docs/SETUP.md の error 欄の説明が足りない（skipped_before_execute では見送りの理由が入る）。reason 一覧に invalid_host・unknown がない
- L-3: テストの抜け（tryBrowserRenderFallback の job_timeout、Fastify ログの error 欄、inFlightDedup: true で後続がログを出さないこと）
- L-4: BrowserRenderOutcomeRecord.reason が string

## Info（対応しない）
- ログの量: thin の MISS ごとに 1 行（negative_host を含む）。多すぎれば運用で判断する
- d.ts の JSDoc の付き方がずれる（実害なし）
- 重複排除のテストがタイミングに依存（40ms の遅延など）
- reason: 'unknown' は inFlightByUrl の共有経路だけで、ホスト単位の排他があるので実質到達しない
