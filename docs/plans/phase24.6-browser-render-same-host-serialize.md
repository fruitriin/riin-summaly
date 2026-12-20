# phase24.6 — Browser Run で同じホストへの描画を、前の判定が終わるまで待たせる

## 背景

2026-12-20 の本番検証（honban-ops、記録は honban-ops の `logs/2026-12-20-summalyのphase24.4への更新.md` の「項目 7 の集計」）で見つかった問題。

- 更新後 60 分の Browser Run の描画 3 回のうち 2 回が、`www.melonbooks.co.jp` への 1 秒違いの描画だった（19:11:45 と 19:11:46）。どちらも取得エラーのあとの描画で、救えずに `browser_render_negative_v2` に strikes 1 で入った
- 原因（コードで確認）:
  - 「このホストは外してあるか」（`isBrowserRenderHostNegative`）は、`fetchBrowserRenderHead` が待ち行列に入れるとき（`canAttemptRender`）にしか見ていない
  - 「救えなかった」の記録（`markBrowserRenderHostUnrescuable`）は、描画が終わったあと、呼び出し元の `tryBrowserRenderFallback`（`src/index.ts`）が結果を解析してから行う
  - そのため、同じホストの別の URL が続けて取得エラーや thin になると、2 件目は 1 件目の判定より前に待ち行列に入り、1 件目の解析中に描画が始まる。救えないと分かるホストを続けて描画し、ブラウザ時間の予算（取得エラー側は 1 日 180 秒）を使う
- 待ち行列から実行する直前に判定し直すだけでは足りない。待ち行列は 1 件目の描画が終わった時点で次に進むが、1 件目の呼び出し元の判定（`parseGeneral` は非同期）がまだ終わっていないことがある
- phase24.3 で、同じ事象で TTL の段階が 2 段進まないようにはしたが、描画そのものの重複は残っていた

## ゴール

- 同じホストへの描画は、前の描画の判定（救えた・救えなかったの記録）が終わるまで始めない。判定が終わったら外してあるかを確かめ直し、外してあれば描画しない
- URL 単位の重複排除（`inFlightByUrl`）と、全体の直列化（`serialQueue`）、キュー待ちの上限・ジョブ全体のタイムアウトはそのまま保つ

## 設計

- `src/utils/browser-render-fallback.ts` に、ホスト単位の排他を置く（例: `withBrowserRenderHostLock(hostname, deadlineMs, fn)`。正規化したホスト名をキーにした `Map<string, Promise<void>>`）
  - 同じホストの処理が進行中なら、その完了を待つ。待つ時間は呼び出しのタイムアウト（`cfg.timeoutMs` または待ち行列の上限）の内側に収め、超えたら描画せずに `null` を返す
  - 待ち終えたら、外してあるか（と予算・レート制限）を確かめ直し、外してあれば描画しない
  - 例外が出ても、必ず排他を解放する（finally）。解放のし忘れで、そのホストの描画が止まり続けないこと
- `src/index.ts` の `tryBrowserRenderFallback` は、`recordBrowserRenderFetchError` の判定から、描画・解析・`markBrowserRenderHostUnrescuable` / `clearBrowserRenderHostStrikes` までを、この排他の中で行う。thin と取得エラーの両方に適用する
- あわせて、`serialQueue` から実行する直前にも `canAttemptRender` を確かめ直す（待っている間に日次の予算を使い切った・レート制限に入った場合に描画しない）。この判定で見送ったときは、待ち時間だけ数え、予算は使わない
- 同じ URL の重複（`inFlightByUrl`）は今のまま。同じ URL の 2 件目は 1 件目の結果を共有する

## 実装ステップ

1. `src/utils/browser-render-fallback.ts` にホスト単位の排他を追加し、`serialQueue` の実行直前の再判定を足す
2. `src/index.ts` の `tryBrowserRenderFallback` を排他の中で実行する
3. テスト
   - 同じホストの別の URL を 2 件ほぼ同時に描画させ、1 件目が救えなかった場合に 2 件目は Worker を呼ばないこと（取得エラーと thin の両方）
   - 1 件目が救えた場合は、2 件目も描画すること（救えたホストの別ページは描画してよい）
   - 別のホストは互いに待たないこと
   - 1 件目が例外・タイムアウトで終わっても排他が解放され、次の描画ができること
   - 排他を待つ時間がタイムアウトを超えたら、描画せずに null を返すこと
   - 待っている間に日次の予算を使い切ったら、実行直前の再判定で見送ること
   - 既存の race テスト（`test/browser-render-negative-race.test.ts`）が通ること
4. 形式検証の成果物（`formal/browser-render-negative/`）のモデルの範囲に、描画の重複が入っていないことを LEDGER の「範囲と限界」に 1 行書く（モデルは変えなくてよい）
5. CHANGELOG（unreleased）に追記する

## 検証

`pnpm typecheck` / `pnpm eslint` / `pnpm build` / `SKIP_NETWORK_TEST=true pnpm test`

## 運用者の作業

summaly 本体の更新と再起動だけ。Worker・設定・SQLite の変更はない。phase24.5 と一緒に反映してよい（phase24.5 のデプロイがまだなら、Worker → summaly の順は phase24.5 のとおり）。

## 完了状況（2026-12-20）

- 実装: Antigravity（80a55a9・6ccba88・3c1ae98）、レビューとマージ: Claude
- ホスト単位の排他 withBrowserRenderHostLock（FIFO、待ちのタイムアウトは host_lock_wait_timeout をログに出して描画しない、finally で解放）を src/utils/browser-render-fallback.ts に置き、src/index.ts の tryBrowserRenderFallback の判定から記録までをその中で行う
- r1 のデグレ確認で、URL 単位の重複排除が排他の後ろに回って効かなくなっていたことが分かった（同じ URL の 2 件目が排他で待ち、Worker を 2 回呼ぶか救済されない）。r2 で、tryBrowserRenderFallback の単位で trigger と URL をキーに進行中の結果を排他より前で共有する形にした。共有側には結果を複製して返す
- 実行直前の canAttemptRender の判定は serialQueue の実行直前の 1 か所にまとめた（skipped_before_execute）
- 既存の race テストの j2 は fetchBrowserRenderHead を直接呼ぶ形に変えた。summaly() 同士では排他で割り込めなくなったため、phase24.3 の多層防御を下位の関数で確かめる位置づけになった
- 対応しなかったこと: 排他待ちのタイムアウトで取得エラーの 1 回目の記録が抜けるケース（まれで、影響は 2 回目からの描画が 1 回分遅れるだけ）
- レビュー記録: .claude/logs/review-phase24.6-r1.md（REQUEST_CHANGES）、r2.md（APPROVE）
