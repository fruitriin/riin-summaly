import { createOEmbedPlugin } from '@/utils/oembed-plugin.js';

export const name = 'soundcloud';

const plugin = createOEmbedPlugin({
	name,
	hosts: ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'],
	pathPattern: /^\/(?!(?:discover|stream|upload|you|search|charts|people|terms-of-use|pages|imprint|mobile|jobs|press|pro|go|stations|messages|notifications|settings|logout|signin|signup|oembed)(?:\/|$))[^/]+\/(?!(?:likes|reposts|following|followers|albums|tracks|sets|popular-tracks|comments)\/?$)[^/]+(?:\/[^/]+)*\/?$/i,
	endpoint: 'https://soundcloud.com/oembed?format=json',
	icon: 'https://soundcloud.com/favicon.ico',
	defaultSitename: 'SoundCloud',
	requiredType: 'rich',
	allowPlayer: true,
	allowedIframeHosts: ['w.soundcloud.com'],
	skipRedirectResolution: true,
});

export const skipRedirectResolution = true;
export const test = plugin.test;
export const summarize = plugin.summarize;
export const buildSummaryFromOEmbed = plugin.buildSummaryFromOEmbed;
