import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/utils/got.js', () => ({
	getJson: vi.fn(),
}));
vi.mock('@/general.js', () => ({
	general: vi.fn(),
}));

import { general } from '@/general.js';
import { getJson } from '@/utils/got.js';
import { StatusError } from '@/utils/status-error.js';
import {
	buildOEmbedEndpointUrl,
	buildSummaryFromOEmbedResponse,
	createOEmbedPlugin,
} from '@/utils/oembed-plugin.js';

const getJsonMock = vi.mocked(getJson);
const generalMock = vi.mocked(general);
import * as vimeo from '@/plugins/vimeo.js';
import * as soundcloud from '@/plugins/soundcloud.js';
import * as speakerdeck from '@/plugins/speakerdeck.js';
import * as reddit from '@/plugins/reddit.js';
import * as flickr from '@/plugins/flickr.js';

describe('oembed-plugin factory (phase21.4)', () => {
	test('非 https: endpoint は初期化時に throw する', () => {
		expect(() => createOEmbedPlugin({
			name: 'bad-http',
			hosts: ['example.com'],
			pathPattern: /^\/item\//,
			endpoint: 'http://example.com/oembed',
			icon: 'https://example.com/favicon.ico',
			defaultSitename: 'Example',
			allowedIframeHosts: ['embed.example.com'],
		})).toThrow(/https:/);
	});

	test('allowPlayer 有効で allowedIframeHosts が未指定・空なら初期化時に throw する', () => {
		expect(() => createOEmbedPlugin({
			name: 'missing-hosts',
			hosts: ['example.com'],
			pathPattern: /^\/item\//,
			endpoint: 'https://example.com/oembed',
			icon: 'https://example.com/favicon.ico',
			defaultSitename: 'Example',
		})).toThrow(/allowedIframeHosts/);

		expect(() => createOEmbedPlugin({
			name: 'empty-hosts',
			hosts: ['example.com'],
			pathPattern: /^\/item\//,
			endpoint: 'https://example.com/oembed',
			icon: 'https://example.com/favicon.ico',
			defaultSitename: 'Example',
			allowPlayer: true,
			allowedIframeHosts: [],
		})).toThrow(/allowedIframeHosts/);
	});

	test('buildOEmbedEndpointUrl は既存クエリ（format=json 等）を保持して url を付与する', () => {
		const built = buildOEmbedEndpointUrl(
			'https://soundcloud.com/oembed?format=json',
			new URL('https://soundcloud.com/forss/flickermood'),
		);
		const parsed = new URL(built);
		expect(parsed.origin + parsed.pathname).toBe('https://soundcloud.com/oembed');
		expect(parsed.searchParams.get('format')).toBe('json');
		expect(parsed.searchParams.get('url')).toBe('https://soundcloud.com/forss/flickermood');
	});

	test('allowedIframeHosts に一致しない iframe src・userinfo・非標準ポート・非 https:・複数 iframe を拒否し、有効時は正規化 href を返す', () => {
		const baseOpts = {
			requiredType: 'video' as const,
			icon: 'https://vimeo.com/favicon.ico',
			defaultSitename: 'Vimeo',
			allowedIframeHosts: ['player.vimeo.com'],
		};
		for (const badSrc of [
			'https://evil.example/video/1',
			'http://player.vimeo.com/video/1',
			'https://user:pw@player.vimeo.com/video/1',
			'https://player.vimeo.com:8443/video/1',
			'https://player.vimeo.com@evil.com/video/1',
			'https://player.vimeo.com.evil.com/video/1',
		]) {
			expect(buildSummaryFromOEmbedResponse({
				type: 'video',
				title: 'Bad',
				html: `<iframe src="${badSrc}" width="480" height="270"></iframe>`,
			}, baseOpts)).toBeNull();
		}

		expect(buildSummaryFromOEmbedResponse({
			type: 'video',
			title: 'Multiple iframes',
			html: '<iframe src="https://player.vimeo.com/video/1"></iframe><iframe src="https://player.vimeo.com/video/2"></iframe>',
		}, baseOpts)).toBeNull();

		const normalized = buildSummaryFromOEmbedResponse({
			type: 'video',
			title: 'Valid',
			html: '<iframe src="https://player.vimeo.com/video/1?app_id=123#t=1" width="480" height="270"></iframe>',
		}, baseOpts);
		expect(normalized?.player.url).toBe('https://player.vimeo.com/video/1?app_id=123#t=1');
	});

	test('thumbnail_url は http(s) のみ採用し javascript: / data: は null にする', () => {
		const opts = {
			requiredType: 'video' as const,
			icon: 'https://vimeo.com/favicon.ico',
			defaultSitename: 'Vimeo',
			allowedIframeHosts: ['player.vimeo.com'],
		};
		for (const badThumb of ['javascript:alert(1)', 'data:image/png;base64,AAA']) {
			const summary = buildSummaryFromOEmbedResponse({
				type: 'video',
				title: 'Video',
				thumbnail_url: badThumb,
				html: '<iframe src="https://player.vimeo.com/video/1" width="480" height="270"></iframe>',
			}, opts);
			expect(summary?.thumbnail).toBeNull();
		}
	});

	describe('summarize の general() フォールバックと SSRF エラー再 throw', () => {
		const fallbackSummary = {
			title: 'Fallback Title',
			icon: 'https://vimeo.com/favicon.ico',
			description: 'Fallback Desc',
			thumbnail: null,
			player: { url: null, width: null, height: null, allow: [] },
			sitename: 'Vimeo',
			activityPub: null,
			fediverseCreator: null,
		};

		beforeEach(() => {
			getJsonMock.mockReset();
			generalMock.mockReset();
			generalMock.mockResolvedValue(fallbackSummary);
		});

		test('getJson が 404 / 403 で reject した場合は general(url, opts) へフォールバックする', async () => {
			const url = new URL('https://vimeo.com/76979871');
			const opts = { lang: 'ja' };

			getJsonMock.mockRejectedValueOnce(new StatusError('404 Not Found', 404, 'Not Found'));
			expect(await vimeo.summarize(url, opts)).toEqual(fallbackSummary);
			expect(generalMock).toHaveBeenLastCalledWith(url, opts);

			getJsonMock.mockRejectedValueOnce(new StatusError('403 Forbidden', 403, 'Forbidden'));
			expect(await vimeo.summarize(url, opts)).toEqual(fallbackSummary);
			expect(generalMock).toHaveBeenLastCalledWith(url, opts);
			expect(generalMock).toHaveBeenCalledTimes(2);
		});

		test('type 不一致で buildSummaryFromOEmbed が null を返した場合は general(url, opts) へフォールバックする', async () => {
			const url = new URL('https://vimeo.com/76979871');
			const opts = { lang: 'en' };
			getJsonMock.mockResolvedValueOnce({ type: 'link', title: 'Not a video' });

			expect(await vimeo.summarize(url, opts)).toEqual(fallbackSummary);
			expect(generalMock).toHaveBeenCalledTimes(1);
			expect(generalMock).toHaveBeenCalledWith(url, opts);
		});

		test('Private IP / Invalid IP のエラーはフォールバックせず再 throw する', async () => {
			const url = new URL('https://vimeo.com/76979871');

			const privateErr = new StatusError('Private IP rejected 127.0.0.1', 400, 'Private IP Rejected');
			getJsonMock.mockRejectedValueOnce(privateErr);
			await expect(vimeo.summarize(url)).rejects.toBe(privateErr);

			const invalidIpErr = new StatusError('Invalid IP ::1', 500, 'Invalid IP');
			getJsonMock.mockRejectedValueOnce(invalidIpErr);
			await expect(vimeo.summarize(url)).rejects.toBe(invalidIpErr);

			expect(generalMock).not.toHaveBeenCalled();
		});
	});

	test('allowPlayer: false で blockquote+script 型をカード化し、空レスポンスは null を返す', () => {
		const opts = {
			requiredType: 'rich' as const,
			icon: 'https://www.reddit.com/favicon.ico',
			defaultSitename: 'Reddit',
			allowPlayer: false,
		};
		expect(buildSummaryFromOEmbedResponse({
			type: 'rich',
			title: 'Hello',
			author_name: 'alice',
			html: '<blockquote class="reddit-embed-bq">text</blockquote><script src="https://embed.reddit.com/widgets.js"></script>',
		}, opts)).toEqual({
			title: 'Hello',
			icon: 'https://www.reddit.com/favicon.ico',
			description: 'alice',
			thumbnail: null,
			player: { url: null, width: null, height: null, allow: [] },
			sitename: 'Reddit',
			activityPub: null,
			fediverseCreator: null,
		});

		expect(buildSummaryFromOEmbedResponse({
			type: 'rich',
			html: '<blockquote class="reddit-embed-bq"></blockquote>',
		}, opts)).toBeNull();
	});
});

describe('oEmbed プロバイダ 5 種 (phase21.4)', () => {
	test('vimeo: URL マッチ・実レスポンス縮小フィクスチャ・不正 iframe 拒否', () => {
		expect(vimeo.skipRedirectResolution).toBe(true);
		expect(vimeo.test(new URL('https://vimeo.com/76979871'))).toBe(true);
		expect(vimeo.test(new URL('https://www.vimeo.com/76979871/abcdef1234'))).toBe(true);
		expect(vimeo.test(new URL('https://vimeo.com/channels/staffpicks/123456'))).toBe(true);
		expect(vimeo.test(new URL('https://vimeo.com/'))).toBe(false);
		expect(vimeo.test(new URL('https://vimeo.com/about'))).toBe(false);
		expect(vimeo.test(new URL('https://example.com/76979871'))).toBe(false);

		const summary = vimeo.buildSummaryFromOEmbed({
			type: 'video',
			version: '1.0',
			provider_name: 'Vimeo',
			title: 'The New Vimeo Player (You Know, For Videos)',
			author_name: 'Vimeo',
			thumbnail_url: 'https://i.vimeocdn.com/video/452001751.jpg',
			width: 480,
			height: 270,
			html: '<iframe src="https://player.vimeo.com/video/76979871?app_id=122963" width="480" height="270" frameborder="0"></iframe>',
		});
		expect(summary).toMatchObject({
			title: 'The New Vimeo Player (You Know, For Videos)',
			icon: 'https://vimeo.com/favicon.ico',
			thumbnail: 'https://i.vimeocdn.com/video/452001751.jpg',
			sitename: 'Vimeo',
			player: {
				url: 'https://player.vimeo.com/video/76979871?app_id=122963',
				width: 480,
				height: 270,
			},
		});

		expect(vimeo.buildSummaryFromOEmbed({
			type: 'video',
			title: 'Spoofed',
			html: '<iframe src="https://vimeo.com.evil.example/video/1" width="480" height="270"></iframe>',
		})).toBeNull();
	});

	test('soundcloud: URL マッチ・100% 幅レスポンス・不正 iframe 拒否', () => {
		expect(soundcloud.skipRedirectResolution).toBe(true);
		expect(soundcloud.test(new URL('https://soundcloud.com/forss/flickermood'))).toBe(true);
		expect(soundcloud.test(new URL('https://m.soundcloud.com/forss/flickermood'))).toBe(true);
		expect(soundcloud.test(new URL('https://soundcloud.com/forss/sets/album'))).toBe(true);
		expect(soundcloud.test(new URL('https://soundcloud.com/'))).toBe(false);
		expect(soundcloud.test(new URL('https://soundcloud.com/discover/sets'))).toBe(false);
		expect(soundcloud.test(new URL('https://soundcloud.com/forss/likes'))).toBe(false);
		expect(soundcloud.test(new URL('https://soundcloud.com/forss'))).toBe(false);

		const summary = soundcloud.buildSummaryFromOEmbed({
			type: 'rich',
			version: 1,
			provider_name: 'SoundCloud',
			title: 'Flickermood by Forss',
			thumbnail_url: 'https://i1.sndcdn.com/artworks-000067273316-smsiqx-t500x500.jpg',
			width: '100%',
			height: 400,
			html: '<iframe width="100%" height="400" scrolling="no" frameborder="no" src="https://w.soundcloud.com/player/?visual=true&url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&show_artwork=true"></iframe>',
		});
		expect(summary).toMatchObject({
			title: 'Flickermood by Forss',
			icon: 'https://soundcloud.com/favicon.ico',
			thumbnail: 'https://i1.sndcdn.com/artworks-000067273316-smsiqx-t500x500.jpg',
			sitename: 'SoundCloud',
			player: {
				url: 'https://w.soundcloud.com/player/?visual=true&url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&show_artwork=true',
				width: null,
				height: 400,
			},
		});

		expect(soundcloud.buildSummaryFromOEmbed({
			type: 'rich',
			title: 'Spoofed',
			html: '<iframe width="100%" height="400" src="https://evil.example/player"></iframe>',
		})).toBeNull();
	});

	test('speakerdeck: URL マッチ・数値 version / 末尾改行付き html・不正 iframe 拒否', () => {
		expect(speakerdeck.skipRedirectResolution).toBe(true);
		expect(speakerdeck.test(new URL('https://speakerdeck.com/marcoroth/sf-ruby-2026'))).toBe(true);
		expect(speakerdeck.test(new URL('https://speakerdeck.com/'))).toBe(false);
		expect(speakerdeck.test(new URL('https://speakerdeck.com/s/featured'))).toBe(false);
		expect(speakerdeck.test(new URL('https://speakerdeck.com/marcoroth/followers'))).toBe(false);
		expect(speakerdeck.test(new URL('https://speakerdeck.com/player/abc'))).toBe(false);

		const summary = speakerdeck.buildSummaryFromOEmbed({
			type: 'rich',
			version: 1,
			provider_name: 'Speaker Deck',
			title: 'Reactive Rails Views, No Rewrite Required',
			width: 710,
			height: 399,
			html: '<iframe id="talk_frame_1" src="https://speakerdeck.com/player/a104d1b5741d4422add9be80f477daf1" width="710" height="399"></iframe>\n',
		});
		expect(summary).toMatchObject({
			title: 'Reactive Rails Views, No Rewrite Required',
			icon: 'https://speakerdeck.com/favicon.ico',
			thumbnail: null,
			sitename: 'Speaker Deck',
			player: {
				url: 'https://speakerdeck.com/player/a104d1b5741d4422add9be80f477daf1',
				width: 710,
				height: 399,
			},
		});

		expect(speakerdeck.buildSummaryFromOEmbed({
			type: 'rich',
			title: 'Spoofed',
			html: '<iframe src="https://evil.example/player/1" width="710" height="399"></iframe>',
		})).toBeNull();
	});

	test('reddit: URL マッチ・blockquote カード専用出力', () => {
		expect(reddit.skipRedirectResolution).toBe(true);
		expect(reddit.test(new URL('https://www.reddit.com/r/announcements/comments/93qnm5/we_had_a_security_incident/'))).toBe(true);
		expect(reddit.test(new URL('https://old.reddit.com/r/announcements/comments/93qnm5/'))).toBe(true);
		expect(reddit.test(new URL('https://reddit.com/r/programming/comments/abc123'))).toBe(true);
		expect(reddit.test(new URL('https://www.reddit.com/'))).toBe(false);
		expect(reddit.test(new URL('https://www.reddit.com/r/announcements/'))).toBe(false);
		expect(reddit.test(new URL('https://www.reddit.com/user/spez'))).toBe(false);

		const summary = reddit.buildSummaryFromOEmbed({
			type: 'rich',
			provider_name: 'reddit',
			title: "We had a security incident. Here's what you need to know.",
			author_name: 'KeyserSosa',
			html: '<blockquote class="reddit-embed-bq"><a href="https://www.reddit.com/r/announcements/comments/93qnm5/">post</a></blockquote>',
		});
		expect(summary).toEqual({
			title: "We had a security incident. Here's what you need to know.",
			icon: 'https://www.reddit.com/favicon.ico',
			description: 'KeyserSosa',
			thumbnail: null,
			player: { url: null, width: null, height: null, allow: [] },
			sitename: 'Reddit',
			activityPub: null,
			fediverseCreator: null,
		});
	});

	test('flickr: URL マッチ・photo 型で高解像度 url を thumbnail に採用', () => {
		expect(flickr.skipRedirectResolution).toBe(true);
		expect(flickr.test(new URL('https://www.flickr.com/photos/bees/2362225867/'))).toBe(true);
		expect(flickr.test(new URL('https://flickr.com/photos/bees/2362225867/in/photostream/'))).toBe(true);
		expect(flickr.test(new URL('https://www.flickr.com/'))).toBe(false);
		expect(flickr.test(new URL('https://www.flickr.com/photos/bees/'))).toBe(false);

		const summary = flickr.buildSummaryFromOEmbed({
			type: 'photo',
			version: '1.0',
			provider_name: 'Flickr',
			title: 'Bacon Lollys',
			author_name: 'bees',
			url: 'https://live.staticflickr.com/3040/2362225867_4a87ab8baf_b.jpg',
			thumbnail_url: 'https://live.staticflickr.com/3040/2362225867_4a87ab8baf_q.jpg',
			width: 1024,
			height: 768,
			html: '<a data-flickr-embed="true"><img src="https://live.staticflickr.com/3040/2362225867_4a87ab8baf_b.jpg"></a>',
		});
		expect(summary).toEqual({
			title: 'Bacon Lollys',
			icon: 'https://www.flickr.com/favicon.ico',
			description: 'bees',
			thumbnail: 'https://live.staticflickr.com/3040/2362225867_4a87ab8baf_b.jpg',
			player: { url: null, width: null, height: null, allow: [] },
			sitename: 'Flickr',
			activityPub: null,
			fediverseCreator: null,
		});
	});
});
