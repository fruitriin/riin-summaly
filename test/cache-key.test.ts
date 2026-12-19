import { describe, expect, test } from 'vitest';
import { buildCacheKey, normalizeUrlForCacheKey, stripTrackingParams } from '@/utils/cache-key.js';

describe('cache-key (phase21.2)', () => {
	describe('stripTrackingParams', () => {
		test('utm_* とグローバル除外対象パラメータを大小文字非区別で除去する', () => {
			const input = 'https://example.com/article?id=42&utm_source=x&UTM_CAMPAIGN=spring&fbclid=abc&gclid=1&dclid=2&gbraid=3&wbraid=4&yclid=5&msclkid=6&mc_cid=7&mc_eid=8&igshid=9&_hsenc=10&_hsmi=11#sec';
			expect(stripTrackingParams(input)).toBe('https://example.com/article?id=42#sec');
		});

		test('トラッキングパラメータが無い場合は元文字列をそのまま返す（再エンコード・順序変更しない）', () => {
			const input = 'https://example.com/page?b=2&a=1#frag';
			expect(stripTrackingParams(input)).toBe(input);
		});

		test('除外後も残パラメータの順序とハッシュを維持する', () => {
			const input = 'https://example.com/page?b=2&utm_source=news&a=1#frag';
			expect(stripTrackingParams(input)).toBe('https://example.com/page?b=2&a=1#frag');
		});

		test('トラッキングパラメータ除外時に残パラメータの生表記（flag / / / ~* / %20）を書き換えない', () => {
			expect(stripTrackingParams('https://example.com/?flag&utm_source=x'))
				.toBe('https://example.com/?flag');
			expect(stripTrackingParams('https://example.com/?path=/a/b&fbclid=1'))
				.toBe('https://example.com/?path=/a/b');
			expect(stripTrackingParams('https://example.com/?q=a~b*c&gclid=1'))
				.toBe('https://example.com/?q=a~b*c');
			expect(stripTrackingParams('https://example.com/?q=hello%20world&utm_source=x'))
				.toBe('https://example.com/?q=hello%20world');
			expect(stripTrackingParams('https://example.com/?q=hello+world&utm_source=x'))
				.toBe('https://example.com/?q=hello+world');
			expect(stripTrackingParams('https://example.com/?%75tm_source=x&id=1'))
				.toBe('https://example.com/?id=1');
		});

		test('YouTube / Spotify のホスト限定パラメータのみ除去し v 等を保持する', () => {
			expect(stripTrackingParams('https://www.youtube.com/watch?v=abc123&si=xyz&feature=share&pp=1'))
				.toBe('https://www.youtube.com/watch?v=abc123');
			expect(stripTrackingParams('https://m.youtube.com/watch?v=abc123&si=xyz'))
				.toBe('https://m.youtube.com/watch?v=abc123');
			expect(stripTrackingParams('https://youtu.be/abc123?si=xyz&t=12'))
				.toBe('https://youtu.be/abc123?t=12');
			expect(stripTrackingParams('https://open.spotify.com/track/123?si=xyz&feature=foo&pp=bar'))
				.toBe('https://open.spotify.com/track/123');
		});

		test('X / Twitter のホスト限定パラメータを除去する', () => {
			expect(stripTrackingParams('https://x.com/user/status/1?s=20&t=tok&ref_src=twsrc&ref_url=https://a.example'))
				.toBe('https://x.com/user/status/1');
			expect(stripTrackingParams('https://twitter.com/user/status/1?s=46&t=tok'))
				.toBe('https://twitter.com/user/status/1');
			expect(stripTrackingParams('https://mobile.twitter.com/user/status/1?s=20&t=tok'))
				.toBe('https://mobile.twitter.com/user/status/1');
		});

		test('Shazam の referrer を除去する', () => {
			expect(stripTrackingParams('https://www.shazam.com/track/123/foo?referrer=share'))
				.toBe('https://www.shazam.com/track/123/foo');
			expect(stripTrackingParams('https://shazam.com/track/123/foo?referrer=share'))
				.toBe('https://shazam.com/track/123/foo');
		});

		test('汎用サイトではホスト限定パラメータ（s / t / si / feature / pp / referrer）を保持する', () => {
			const input = 'https://example.com/search?s=keyword&t=123&si=abc&feature=home&pp=2&referrer=foo&id=42';
			expect(stripTrackingParams(input)).toBe(input);
		});

		test('不正 URL は throw せずそのまま返す', () => {
			expect(stripTrackingParams('not-a-url')).toBe('not-a-url');
		});
	});

	describe('normalizeUrlForCacheKey', () => {
		test('フラグメント除去・トラッキング除外・残クエリのキーソートを行う', () => {
			const a = normalizeUrlForCacheKey('https://example.com/post?b=2&utm_source=a&a=1#s1');
			const b = normalizeUrlForCacheKey('https://example.com/post?a=1&fbclid=xyz&b=2#s2');
			expect(a).toBe('https://example.com/post?a=1&b=2');
			expect(b).toBe(a);
		});

		test('同一ホストで意味のあるクエリが異なる場合は別結果になる', () => {
			const a = normalizeUrlForCacheKey('https://example.com/search?s=apple');
			const b = normalizeUrlForCacheKey('https://example.com/search?s=orange');
			expect(a).not.toBe(b);
		});

		test('不正 URL は throw せずそのまま返す', () => {
			expect(normalizeUrlForCacheKey('::invalid::')).toBe('::invalid::');
		});
	});

	describe('buildCacheKey', () => {
		test('lang の有無・違いで別キーになる', () => {
			const base = 'https://example.com/post?utm_source=a&id=1';
			const kNone = buildCacheKey(base);
			const kJa = buildCacheKey(base, 'ja');
			const kEn = buildCacheKey(base, 'en');
			expect(kNone).toBe('https://example.com/post?id=1\0');
			expect(kJa).toBe('https://example.com/post?id=1\0ja');
			expect(kEn).toBe('https://example.com/post?id=1\0en');
			expect(kNone).not.toBe(kJa);
			expect(kJa).not.toBe(kEn);
		});

		test('不正 URL は null を返す', () => {
			expect(buildCacheKey('not-a-url', 'ja')).toBeNull();
		});
	});
});
