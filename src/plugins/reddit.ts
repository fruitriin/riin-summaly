import { createOEmbedPlugin } from '@/utils/oembed-plugin.js';

export const name = 'reddit';

const plugin = createOEmbedPlugin({
	name,
	hosts: ['www.reddit.com', 'reddit.com', 'old.reddit.com'],
	pathPattern: /^\/r\/[^/]+\/comments\/[^/]+(?:\/[^/]*)?\/?$/i,
	endpoint: 'https://www.reddit.com/oembed',
	icon: 'https://www.reddit.com/favicon.ico',
	defaultSitename: 'Reddit',
	requiredType: 'rich',
	// Reddit oEmbed は blockquote + script 形式のためカード専用として返す
	allowPlayer: false,
	skipRedirectResolution: true,
});

export const skipRedirectResolution = true;
export const test = plugin.test;
export const summarize = plugin.summarize;
export const buildSummaryFromOEmbed = plugin.buildSummaryFromOEmbed;
