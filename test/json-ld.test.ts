import * as cheerio from 'cheerio';
import { describe, expect, test, vi } from 'vitest';
import { parseGeneral } from '@/general.js';
import { escapeControlCharsInJsonStrings, extractJsonLdFallback } from '@/utils/json-ld.js';

describe('json-ld (phase21.1)', () => {
	describe('escapeControlCharsInJsonStrings', () => {
		test('文字列内の制御文字のみ Unicode エスケープし、構造的改行やエスケープ済み引用符を壊さない', () => {
			const raw = '{\n  "a": "line1\nline2\r\ttab\u0000",\n  "b": "quote \\"here\\" ok"\n}';
			const repaired = escapeControlCharsInJsonStrings(raw);
			expect(repaired.startsWith('{\n  "a":')).toBe(true);
			expect(JSON.parse(repaired)).toEqual({
				a: 'line1\nline2\r\ttab\u0000',
				b: 'quote "here" ok',
			});
		});
	});

	describe('extractJsonLdFallback', () => {
		test('Product / NewsArticle / VideoObject / Recipe から各フィールドを抽出する', () => {
			const productHtml = `<script type="application/ld+json">${JSON.stringify({
				'@context': 'https://schema.org',
				'@type': 'Product',
				name: 'Great Widget',
				description: 'A very useful widget',
				image: 'https://shop.example/widget.jpg',
				publisher: { '@type': 'Organization', name: 'Shop Example' },
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(productHtml))).toEqual({
				title: 'Great Widget',
				description: 'A very useful widget',
				thumbnail: 'https://shop.example/widget.jpg',
				sitename: 'Shop Example',
			});

			const newsHtml = `<script type="application/ld+json">${JSON.stringify({
				'@type': 'NewsArticle',
				headline: 'Breaking News Headline',
				name: 'Fallback Name',
				description: 'News summary',
				thumbnailUrl: 'https://news.example/thumb.jpg',
				image: 'https://news.example/full.jpg',
				publisher: { name: 'Daily News' },
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(newsHtml))).toEqual({
				title: 'Breaking News Headline',
				description: 'News summary',
				thumbnail: 'https://news.example/thumb.jpg',
				sitename: 'Daily News',
			});

			const videoHtml = `<script type="application/ld+json">${JSON.stringify({
				'@type': 'VideoObject',
				name: 'Sample Video',
				description: 'Video desc',
				thumbnailUrl: ['https://video.example/t1.jpg', 'https://video.example/t2.jpg'],
				isPartOf: { name: 'Video Site' },
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(videoHtml))).toEqual({
				title: 'Sample Video',
				description: 'Video desc',
				thumbnail: 'https://video.example/t1.jpg',
				sitename: 'Video Site',
			});

			const recipeHtml = `<script type="application/ld+json">${JSON.stringify({
				'@type': 'Recipe',
				name: 'Curry Rice',
				description: 'Spicy curry',
				image: { '@type': 'ImageObject', url: 'https://recipe.example/curry.jpg' },
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(recipeHtml))).toEqual({
				title: 'Curry Rice',
				description: 'Spicy curry',
				thumbnail: 'https://recipe.example/curry.jpg',
				sitename: undefined,
			});
		});

		test('@graph と @id 参照（1 ホップ）を解決し、ルート配列にも対応する', () => {
			const graphHtml = `<script type="application/ld+json">${JSON.stringify({
				'@context': 'https://schema.org',
				'@graph': [
					{ '@id': 'https://blog.example/#org', '@type': 'Organization', name: 'Example Blog' },
					{ '@id': 'https://blog.example/#img', '@type': 'ImageObject', contentUrl: 'https://blog.example/cover.png' },
					{
						'@type': 'WebPage',
						name: 'WebPage Fallback Title',
						description: 'WebPage desc',
						isPartOf: { '@id': 'https://blog.example/#org' },
					},
					{
						'@type': 'Article',
						headline: 'Article Primary Title',
						image: { '@id': 'https://blog.example/#img' },
						publisher: { '@id': 'https://blog.example/#org' },
					},
				],
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(graphHtml))).toEqual({
				title: 'Article Primary Title',
				description: 'WebPage desc',
				thumbnail: 'https://blog.example/cover.png',
				sitename: 'Example Blog',
			});

			const arrayHtml = `<script type="application/ld+json">${JSON.stringify([
				{ '@type': 'BreadcrumbList', name: 'Ignore me' },
				{ '@type': 'Event', name: 'Tech Conf', description: 'Annual conf', image: [{ url: 'https://conf.example/banner.jpg' }] },
			])}</script>`;
			expect(extractJsonLdFallback(cheerio.load(arrayHtml))).toEqual({
				title: 'Tech Conf',
				description: 'Annual conf',
				thumbnail: 'https://conf.example/banner.jpg',
				sitename: undefined,
			});
		});

		test('@type が配列または schema.org プレフィックス付きでも抽出し、大小文字・charset 付き type 属性に対応する', () => {
			const html = `<script type="APPLICATION/LD+JSON; charset=utf-8">${JSON.stringify({
				'@type': ['Thing', 'https://schema.org/Product'],
				name: 'Prefixed Product',
				image: [{ '@type': 'ImageObject', contentUrl: 'https://shop.example/p.png' }],
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(html))).toEqual({
				title: 'Prefixed Product',
				description: undefined,
				thumbnail: 'https://shop.example/p.png',
				sitename: undefined,
			});
		});

		test('生制御文字混入の修復パースと、不正 JSON スキップ後の後続 script 抽出に対応する', () => {
			const html = '<script type="application/ld+json">{broken json</script>'
				+ '<script type="application/ld+json">{"@type":"Article","headline":"Repaired\nTitle","description":"Line1\tLine2"}</script>';
			expect(extractJsonLdFallback(cheerio.load(html))).toEqual({
				title: 'Repaired\nTitle',
				description: 'Line1\tLine2',
				thumbnail: undefined,
				sitename: undefined,
			});
		});

		test('256 KiB 超の script と 11 個目以降の script をスキップする', () => {
			const hugePad = 'x'.repeat(256 * 1024 + 10);
			const hugeHtml = `<script type="application/ld+json">{"@type":"Article","headline":"Huge","description":"${hugePad}"}</script>`
				+ '<script type="application/ld+json">{"@type":"Article","headline":"Small Fallback"}</script>';
			expect(extractJsonLdFallback(cheerio.load(hugeHtml)).title).toBe('Small Fallback');

			const dummyScripts = Array.from({ length: 10 }, () =>
				'<script type="application/ld+json">{"@type":"BreadcrumbList"}</script>').join('');
			const eleventh = '<script type="application/ld+json">{"@type":"Article","headline":"Eleventh"}</script>';
			expect(extractJsonLdFallback(cheerio.load(dummyScripts + eleventh)).title).toBeUndefined();
		});

		test('深さ上限 (4) とノード数上限 (64) を超えた箇所を打ち切る', () => {
			// depth 0: root, 1: graph, 2: arr, 3: obj, 4: graph, 5: arr -> 超えるため無視
			const deep = {
				'@graph': [{
					'@graph': [{
						'@graph': [{ '@type': 'Article', headline: 'Too Deep' }],
					}],
				}],
			};
			expect(extractJsonLdFallback(cheerio.load(`<script type="application/ld+json">${JSON.stringify(deep)}</script>`)).title).toBeUndefined();

			const nodes = Array.from({ length: 70 }, (_, i) => (
				i === 69
					? { '@type': 'Article', headline: 'Beyond Limit' }
					: { '@type': 'BreadcrumbList', position: i }
			));
			expect(extractJsonLdFallback(cheerio.load(`<script type="application/ld+json">${JSON.stringify(nodes)}</script>`)).title).toBeUndefined();
		});

		test('深さ 2 万の入れ子 image / publisher 配列でも例外を投げない', () => {
			const depth = 20_000;
			const open = '['.repeat(depth);
			const close = ']'.repeat(depth);
			const html = `<script type="application/ld+json">{"@type":"Article","image":${open}"https://a.example/x.png"${close},"publisher":${open}"Example"${close}}</script>`;
			expect(() => extractJsonLdFallback(cheerio.load(html))).not.toThrow();
			expect(extractJsonLdFallback(cheerio.load(html))).toEqual({
				title: undefined,
				description: undefined,
				thumbnail: undefined,
				sitename: undefined,
			});
		});

		test('非 http(s) スキームの画像候補をスキップして後続の有効な画像を採用する', () => {
			const html1 = `<script type="application/ld+json">${JSON.stringify({
				'@type': 'Article',
				thumbnailUrl: 'javascript:x',
				image: 'https://a/b.png',
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(html1)).thumbnail).toBe('https://a/b.png');

			const html2 = `<script type="application/ld+json">${JSON.stringify({
				'@type': 'Article',
				image: ['data:image/png;base64,AAA', 'java\tscript:alert(1)', 'https://', 'https://a/c.png'],
			})}</script>`;
			expect(extractJsonLdFallback(cheerio.load(html2)).thumbnail).toBe('https://a/c.png');

			for (const rel of ['/img/a.png', 'sub/a.png', '//cdn.example/a.png']) {
				const relHtml = `<script type="application/ld+json">${JSON.stringify({
					'@type': 'Article',
					image: rel,
				})}</script>`;
				expect(extractJsonLdFallback(cheerio.load(relHtml)).thumbnail).toBe(rel);
			}
		});

		test('parseGeneral: 通常の <title> は上書きされず、相対 image は解決され、javascript:/data: 画像は apple-touch-icon を潰さない', async () => {
			const normalRes = {
				$: cheerio.load('<html><head><title>Normal Article Title</title>'
					+ '<meta property="og:site_name" content="Example Site">'
					+ '<script type="application/ld+json">{"@type":"Article","headline":"LD Title","image":"img/photo.jpg"}</script>'
					+ '</head><body>x</body></html>'),
				body: '',
				response: { headers: {} },
			} as unknown as Parameters<typeof parseGeneral>[1];
			const normalSummary = await parseGeneral('https://example.com/posts/123', normalRes);
			expect(normalSummary?.title).toBe('Normal Article Title');
			expect(normalSummary?.thumbnail).toBe('https://example.com/posts/img/photo.jpg');

			for (const badImage of ['javascript:alert(1)', 'data:image/png;base64,AAA']) {
				const badRes = {
					$: cheerio.load('<html><head><title>Safe</title>'
						+ '<link rel="apple-touch-icon" href="/touch.png">'
						+ `<script type="application/ld+json">${JSON.stringify({ '@type': 'Article', image: badImage })}</script>`
						+ '</head><body>x</body></html>'),
					body: '',
					response: { headers: {} },
				} as unknown as Parameters<typeof parseGeneral>[1];
				const badSummary = await parseGeneral('https://example.com/safe', badRes);
				expect(badSummary?.thumbnail).toBe('https://example.com/touch.png');
			}
		});

		test('OGP 4 項目が完備されている場合は parseGeneral() が JSON.parse を一切呼ばない', async () => {
			const html = '<html><head>'
				+ '<meta property="og:title" content="OG Title">'
				+ '<meta property="og:description" content="OG Desc">'
				+ '<meta property="og:image" content="https://example.com/og.png">'
				+ '<meta property="og:site_name" content="OG Site">'
				+ '<script type="application/ld+json">{"@type":"Article","headline":"LD Title"}</script>'
				+ '</head><body>ok</body></html>';
			const res = {
				$: cheerio.load(html),
				body: html,
				response: { headers: {} },
			} as unknown as Parameters<typeof parseGeneral>[1];

			const spy = vi.spyOn(JSON, 'parse');
			try {
				const summary = await parseGeneral('https://example.com/article', res);
				expect(summary?.title).toBe('OG Title');
				expect(summary?.description).toBe('OG Desc');
				expect(summary?.thumbnail).toBe('https://example.com/og.png');
				expect(summary?.sitename).toBe('OG Site');
				expect(spy).not.toHaveBeenCalled();
			} finally {
				spy.mockRestore();
			}
		});
	});
});
