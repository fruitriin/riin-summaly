# コメント誘導の ESLint ローカルプラグイン

phase21.5 で `scripts/eslint-plugin-comment-hygiene.mjs` を追加した。CLAUDE.repo.md の「コメント・ドキュメント内の phase 番号参照ルール」（種別 A〜D）を機械的に確かめるためのもので、追加の依存はない。

## 4 ルール

| ルール | 検出するもの |
|:--|:--|
| `no-worklog-markers` | 種別 A の履歴マーカー（`phaseX.Y で追加` など）、レビュー指摘 ID（`W-1` など） |
| `no-history-narrative` | 種別 B の経緯の累積（`以前は〜`、`**phaseX.Y 変更**: 旧 → 新`） |
| `no-multiple-phase-refs` | 1 つのコメントのまとまりに phase 参照が 2 個以上あるもの |
| `max-block-lines` | 長すぎるコメント（既定 15 行、JSDoc は 20 行） |

種別 C の単独参照（`(phase14 Step 4)`）と種別 D の `docs/plans/`・`docs/knowhow/` へのパスは除外する。

## 落とし穴

- 太字の `**phaseX 変更**:` は、`変更` と `:` の間に `**` が入る。正規表現は `変更(?:\*\*)?\s*[:：]` のように閉じの `**` を許す
- 連続する `//` 行をまとめるとき、コードの行末コメントを次行からのまとまりに含めない。`sourceCode.getTokenBefore(comment)` の終了行がコメントの開始行と同じなら行末コメントとして単独で扱う
- `W-1` のような指摘 ID の検出は、数字を 1〜2 桁に絞り、前後に英数字やハイフンが続かない形にする。`\b` だけだと `H-264` や `M-1` を拾う
- URL の中の `phase1/phase2` を数えないよう、判定の前に `https?://\S+` を取り除く
- `[^\n。]*?` のような量指定子には上限を付ける。上限がないと長い 1 行で O(n²) になる
- `bin/`・`dev/` にこのルールだけを掛けるには、`pluginMisskey.configs['recommended']` の各エントリに `ignores: ['bin/**', 'dev/**']` を足す必要がある。グローバルの ignores から外すだけだと、既存の推奨ルールまで掛かる

## 運用

phase21.5 時点では `warn` で、既存コードの警告は 36 件ある（ファイル別の内訳は計画書 Step 2）。phase21.6 で既存コメントを `docs/knowhow/`・`DEPRECATED.md` へ移し、`error` に上げる。
