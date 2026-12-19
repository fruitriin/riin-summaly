import { describe, test } from 'vitest';
import { RuleTester } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import { commentHygienePlugin } from '../scripts/eslint-plugin-comment-hygiene.mjs';

RuleTester.describe = describe;
RuleTester.it = test;
RuleTester.itOnly = test.only;

const ruleTester = new RuleTester({
	languageOptions: {
		parser: tsParser,
		ecmaVersion: 'latest',
		sourceType: 'module',
	},
});

const repeatLineComments = (count: number): string =>
	Array.from({ length: count }, (_, i) => `// line ${i + 1}`).join('\n');

const repeatBlockLines = (count: number): string =>
	['/*', ...Array.from({ length: count }, (_, i) => ` * line ${i + 1}`), ' */'].join('\n');

const repeatJsdocLines = (count: number): string =>
	['/**', ...Array.from({ length: count }, (_, i) => ` * doc ${i + 1}`), ' */'].join('\n');

ruleTester.run(
	'comment-hygiene/no-worklog-markers',
	commentHygienePlugin.rules['no-worklog-markers'] as Parameters<RuleTester['run']>[1],
	{
		valid: [
			'// キャッシュ汚染を防ぐためリセット後に旧 in-flight の書込を抑止する',
			'// (phase14)',
			'// (phase14 Step 4)',
			'// 詳細は docs/plans/phase14-domain-strategy-cache.md 参照',
			'// R-18 判定',
			'// UTF-8 デコード',
			'// H-264 コーデックでエンコードする',
			'// foo-W-1-bar 識別子',
			'// Step 1: URL をパースしてホスト名を検証する',
			'/* 詳細は docs/knowhow/embed-endpoint-design.md 参照 */',
		],
		invalid: [
			{
				code: '// W-1 review feedback\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
			{
				code: '// (S-3)\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
			{
				code: '/* PR #2 review */\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
			{
				code: '// followup #4\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
			{
				code: '// Step 2b 後半 の設計修正\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
			{
				code: '// Step 3 で配備\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
			{
				code: '// phase14 で追加\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
			{
				code: '// phase18 変更: 旧 -> 新\nconst a = 1;',
				errors: [{ messageId: 'worklog' }],
			},
		],
	},
);

ruleTester.run(
	'comment-hygiene/no-history-narrative',
	commentHygienePlugin.rules['no-history-narrative'] as Parameters<RuleTester['run']>[1],
	{
		valid: [
			'// 現在の仕様では 10 MiB を上限とする',
			'/** @deprecated 後方互換のため型のみ残置 */',
			`// 以前は${'あ'.repeat(5000)}である`,
		],
		invalid: [
			{
				code: '// 以前は X だったが Y に変えた\nconst a = 1;',
				errors: [{ messageId: 'history' }],
			},
			{
				code: '// 旧仕様: foo\nconst a = 1;',
				errors: [{ messageId: 'history' }],
			},
			{
				code: '// 旧実装: bar\nconst a = 1;',
				errors: [{ messageId: 'history' }],
			},
			{
				code: '// 診断エンドポイントは廃止済\nconst a = 1;',
				errors: [{ messageId: 'history' }],
			},
			{
				code: '// phase18 以降は不要\nconst a = 1;',
				errors: [{ messageId: 'history' }],
			},
			{
				code: '// **phase21 変更**: 旧→新\nconst a = 1;',
				errors: [{ messageId: 'history' }],
			},
		],
	},
);

ruleTester.run(
	'comment-hygiene/no-multiple-phase-refs',
	commentHygienePlugin.rules['no-multiple-phase-refs'] as Parameters<RuleTester['run']>[1],
	{
		valid: [
			'// phase 参照なし',
			'// (phase14) 同一 phase の再掲 (phase14)',
			'// 設計索引 (phase14)\n// 詳細は docs/plans/phase13.1-syosetu-embed.md 参照',
			'// https://example.com/phase1/phase2',
			'// (phase14) 参照 https://example.com/phase18/notes',
			'// (phase14)\n\n// (phase18)\nconst a = 1;',
		],
		invalid: [
			{
				code: '// phase15.3\n// phase15.5\nconst a = 1;',
				errors: [{ messageId: 'multiple' }],
			},
			{
				code: '/* phase11.9 から phase18 へ移行 */\nconst a = 1;',
				errors: [{ messageId: 'multiple' }],
			},
		],
	},
);

ruleTester.run(
	'comment-hygiene/max-block-lines',
	commentHygienePlugin.rules['max-block-lines'] as Parameters<RuleTester['run']>[1],
	{
		valid: [
			`${repeatLineComments(15)}\nconst a = 1;`,
			`const a = 1; // x\n${repeatLineComments(15)}\nconst b = 2;`,
			Array.from({ length: 20 }, (_, i) => `const x${i} = ${i}; // inline`).join('\n'),
			[
				'/**',
				...Array.from({ length: 15 }, (_, i) => ` * body ${i + 1}`),
				' * ```ts',
				' * const ex1 = 1;',
				' * const ex2 = 2;',
				' * const ex3 = 3;',
				' * ```',
				' * @param a desc',
				' * @param b desc',
				' * @returns result',
				' */',
				'export function f(a: number, b: number) { return a + b; }',
			].join('\n'),
			'// eslint-disable-next-line no-console\nconsole.log(1);',
		],
		invalid: [
			{
				code: `${repeatLineComments(16)}\nconst a = 1;`,
				errors: [{ messageId: 'tooLong' }],
			},
			{
				code: `${repeatBlockLines(16)}\nconst a = 1;`,
				errors: [{ messageId: 'tooLong' }],
			},
			{
				code: `${repeatJsdocLines(21)}\nexport const a = 1;`,
				errors: [{ messageId: 'tooLong' }],
			},
			{
				code: `${repeatLineComments(6)}\nconst a = 1;`,
				options: [{ maxLines: 5 }],
				errors: [{ messageId: 'tooLong' }],
			},
		],
	},
);
