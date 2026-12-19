import * as cheerio from 'cheerio';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/utils/got.js', () => ({
	get: vi.fn(),
	head: vi.fn().mockRejectedValue(new Error('not mocked')),
	isExternalAgentSet: vi.fn(() => false),
	scpaping: vi.fn(),
}));

import { get, scpaping } from '@/utils/got.js';
import { resetIconCache } from '@/utils/icon-cache.js';
import { summarize, test as matchTest } from '@/plugins/twitter.js';
import { TWITTER_BOT_UA } from '@/utils/user-agents.js';

const getMock = vi.mocked(get);
const scpapingMock = vi.mocked(scpaping);

// 以下の 2 つは X が Twitterbot UA に返す <head> を縮めたもの
const NORMAL = `<head>
	<meta property="og:site_name" content="X (formerly Twitter)"/>
	<meta property="og:title" content="jack (@jack) on X"/>
	<meta property="og:description" content="just setting up my twttr"/>
	<meta property="og:image" content="https://jf.x.com/images/media-preview/20"/>
	<meta property="og:video" content="https://video.twimg.com/v.mp4"/>
	<meta name="twitter:card" content="summary_large_image"/>
	<link rel="alternate" type="application/json+oembed" href="https://publish.x.com/oembed?url=https%3A%2F%2Fx.com%2Fjack%2Fstatus%2F20"/>
	<link rel="icon" href="https://abs.twimg.com/favicons/twitter.3.ico"/>
</head>`;
const SENSITIVE = `<head>
	<meta name="rating" content="adult"/>
	<meta property="og:site_name" content="X (formerly Twitter)"/>
	<meta property="og:title" content="someone (@someone) on X"/>
	<meta property="og:description" content="Age-restricted adult content."/>
	<meta property="og:image" content="https://pbs.twimg.com/profile_images/1/a_400x400.jpg"/>
	<meta name="twitter:card" content="summary"/>
</head>`;

function respondWith(html: string) {
	scpapingMock.mockResolvedValueOnce({
		body: html,
		$: cheerio.load(html),
		response: { headers: {} },
	} as Awaited<ReturnType<typeof scpaping>>);
}

describe('twitter (X) プラグイン', () => {
	const url = new URL('https://x.com/jack/status/20');

	beforeEach(() => {
		scpapingMock.mockReset();
		getMock.mockReset();
		resetIconCache();
	});

	test('test() は (twitter|x).com/<user>/status/<id> にマッチする', () => {
		expect(matchTest(new URL('https://twitter.com/jack/status/20'))).toBe(true);
		expect(matchTest(new URL('https://x.com/jack/status/1234567890123456789'))).toBe(true);
		expect(matchTest(new URL('https://x.com/jack'))).toBe(false);
		expect(matchTest(new URL('https://mobile.twitter.com/jack/status/20'))).toBe(false);
		expect(matchTest(new URL('https://x.com/i/lists/123'))).toBe(false);
		expect(matchTest(new URL('https://example.com/x.com/jack/status/20'))).toBe(false);
	});

	test('Twitterbot UA に固定して取得し、他のオプションは引き継ぐ', async () => {
		respondWith(NORMAL);
		await summarize(url, { lang: 'ja-JP', userAgent: 'custom' });
		expect(scpapingMock).toHaveBeenCalledWith(url.href, {
			lang: 'ja-JP',
			userAgent: 'custom',
			pinnedUserAgent: TWITTER_BOT_UA,
		});
	});

	test('X の HTML にある oEmbed のリンクは取得しない (結果を使わないため)', async () => {
		respondWith(NORMAL);
		await summarize(url);
		expect(getMock).not.toHaveBeenCalled();
	});

	test('OGP から Summary を組み立て、動画があっても player は null にする', async () => {
		respondWith(NORMAL);
		expect(await summarize(url)).toMatchObject({
			title: 'jack (@jack) on X',
			description: 'just setting up my twttr',
			thumbnail: 'https://jf.x.com/images/media-preview/20',
			icon: 'https://abs.twimg.com/favicons/twitter.3.ico',
			sitename: 'X',
			sensitive: false,
			player: { url: null, width: null, height: null, allow: [] },
		});
	});

	test('rating: adult の投稿は sensitive になる', async () => {
		respondWith(SENSITIVE);
		expect(await summarize(url)).toMatchObject({
			sensitive: true,
			thumbnail: 'https://pbs.twimg.com/profile_images/1/a_400x400.jpg',
		});
	});

	test('取得エラー (存在しない投稿の 404 等) はそのまま投げる', async () => {
		scpapingMock.mockRejectedValueOnce(new Error('404 Not Found'));
		await expect(summarize(url)).rejects.toThrow('404 Not Found');
	});
});
