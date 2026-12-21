VERDICT: REQUEST_CHANGES

# phase24.8 r1 のレビュー（Antigravity）とデグレ確認（Claude のサブエージェント）

対象: fc67fec..2eecdae。修正は 47d6a77。

## Medium
- M-1（Antigravity）: `recordBrowserRenderRescue` が直行の描画でも続けて救えた回数を増やしていた。probe の成功で直行をやめた直後に、並行していた直行の描画が 2 件救えると直行へ戻る → 直行の描画では回数を変えないよう修正。テストとミュータントで確認

## Low
- L-1（Antigravity）／デグレ確認の指摘 2: `recordBrowserRenderNormalSuccess` を `browserRender` が有効なら常に呼んでいたため、宣言しないプラグインの成功で同じホストの直行が解除されていた → `fetchErrorRenderable` のときだけ呼ぶよう修正
- L-2（Antigravity）: probe 中に thin のあとの描画をしたとき `probe: true` が付かなかった → 付けるよう修正
- L-3（Antigravity）: `inFlightDedup: false` や `summaly()` の直呼びで、24 時間の境界の probe（fetch_error）と並行の直行が同じ URL で重なると、重複排除のキー（trigger ごと）が違うため共有されない。既定の Fastify モードでは起きないので記録のみ
- デグレ確認の指摘 1: 有効時、記録のないホストの成功要求のたびに SQLite を 1〜2 回読んでいた → ストアに行がなかったホストをメモリに覚えるよう修正（書くときに外す）。テストで 3 回の成功で 1 回だけ読むことを確認
- デグレ確認の指摘 3: 無効時に shouldRenderDirect を呼ばないこと、成功時の無条件呼び出しをしないことをテストが守っていなかった → ストアの get・put の回数を数えるテストを追加し、ミュータントで確認
- デグレ確認の補足: inFlight のキーから trigger を外すミュータントは既存のテストでも検知できない（phase24.6 からの既存の不足）。記録のみ

## デグレ確認の結論
phase24.3・24.6・24.7・23.2 の約束、無効時の挙動、宣言しないプラグインの挙動、v1・v2 → v3 の移行にデグレはなし（fc67fec のテストを新しい src に当てて確認）。

## r2（Antigravity）
VERDICT: APPROVE。Info として「store.get の一時的な読み取りエラーも absentHostCache に入りうる」との指摘 → ストアに `lookup`（読み取り失敗で `'error'`）を足し、失敗時は覚えないよう修正。テストを追加

## r3（Antigravity、00b1275..b8be323: 救えなかったときのログ・補助の要求の停止・最初の見送り 1 時間）
VERDICT: APPROVE。title のログは自サーバーの診断ログとして許容（検索・エラーページのタイトル先頭 80 文字が残りうる点は承知）。skipOriginAuxRequests の漏れなし、strikes の共有に破綻なし。Low: Worker の失敗では最初の見送りが 1 日のまま → 意図どおりなので注記を追加
