import pluginMisskey from '@misskey-dev/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import { commentHygienePlugin } from './scripts/eslint-plugin-comment-hygiene.mjs';

const COMMENT_HYGIENE_ERROR_RULES = {
	'comment-hygiene/no-worklog-markers': 'error',
	'comment-hygiene/no-history-narrative': 'error',
	'comment-hygiene/no-multiple-phase-refs': 'error',
	'comment-hygiene/max-block-lines': 'error',
};

//@ts-check
/** @type {import('eslint').Linter.Config[]}  */
export default [ // eslint-disable-line import/no-default-export
	// bin/ と dev/ は型チェック付き推奨ルール対象外にし、後段で comment-hygiene/* のみ適用する
	...pluginMisskey.configs['recommended'].map(config => ({
		...config,
		ignores: [...(config.ignores ?? []), 'bin/**', 'dev/**'],
	})),
	{
		ignores: [
			'**/node_modules',
			'src/@types/package.json.d.ts',
			'built',
			'vitest.config.ts',
			'tsdown.config.ts',
			'test',
			'worktrees',
			'dev/public',
			// Cloudflare Workers proxy (phase12.1) — 独立 tsconfig + workers-types を使うため
			// メイン eslint の対象外（Worker 側の lint は将来 wrangler 提供の biome に任せる想定）
			'tools',
		],
	},
	{
		files: ['src/**/*.ts', 'src/**/*.tsx'],
		plugins: {
			'comment-hygiene': commentHygienePlugin,
		},
		languageOptions: {
			parserOptions: {
				parser: tsParser,
				project: ['./tsconfig.json'],
				sourceType: 'module',
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			// 空文字でもフォールバックしたいので無効
			'@typescript-eslint/prefer-nullish-coalescing': 'off',
			...COMMENT_HYGIENE_ERROR_RULES,
		},
	},
	{
		// bin/ と dev/ には project なしの軽量パースで comment-hygiene/* ルールのみ適用する
		files: ['bin/**/*.ts', 'dev/**/*.ts'],
		plugins: {
			'comment-hygiene': commentHygienePlugin,
		},
		languageOptions: {
			parser: tsParser,
			parserOptions: {
				sourceType: 'module',
			},
		},
		rules: {
			...COMMENT_HYGIENE_ERROR_RULES,
		},
	},
	{
		files: ['**/*.js', '**/*.cjs'],
		rules: {
			'@typescript-eslint/no-var-requires': 'off',
		},
	},
	{
		// 運用者ローカル one-shot 検証スクリプト (scripts/*.mjs)。secret は env 経由で受け取る。
		// Node 環境の globals (console / process / fetch 等) を有効化。
		files: ['scripts/**/*.mjs'],
		languageOptions: {
			globals: {
				console: 'readonly',
				process: 'readonly',
				fetch: 'readonly',
				URL: 'readonly',
				URLSearchParams: 'readonly',
				AbortController: 'readonly',
				setTimeout: 'readonly',
				clearTimeout: 'readonly',
			},
		},
	},
];
