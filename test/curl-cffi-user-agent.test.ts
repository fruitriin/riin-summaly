import { describe, expect, test } from 'vitest';
import { stripUnpinnedUserAgent } from '@/utils/got.js';

describe('stripUnpinnedUserAgent', () => {
	const args = {
		url: 'https://www.yodobashi.com/product/100000001008099530/',
		headers: {
			'accept': 'text/html',
			'user-agent': 'Mozilla/5.0 (compatible; SummalyBot/5.6.0; +https://github.com/fruitriin/riin-summaly)',
			'accept-language': 'ja-JP',
		},
	};

	test('固定されていない UA は外し、ほかのヘッダは残す', () => {
		const out = stripUnpinnedUserAgent(args, false);
		expect(out.headers).toEqual({ 'accept': 'text/html', 'accept-language': 'ja-JP' });
		expect(args.headers['user-agent']).toBeDefined();
	});

	test('ヘッダ名の大文字小文字を問わず外す', () => {
		const out = stripUnpinnedUserAgent({ url: args.url, headers: { 'User-Agent': 'x', 'accept': 'a' } }, false);
		expect(out.headers).toEqual({ 'accept': 'a' });
	});

	test('プラグインが固定した UA はそのまま渡す', () => {
		const out = stripUnpinnedUserAgent(args, true);
		expect(out).toBe(args);
	});
});
