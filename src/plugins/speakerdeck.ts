import { createOEmbedPlugin } from '@/utils/oembed-plugin.js';

export const name = 'speakerdeck';

const plugin = createOEmbedPlugin({
	name,
	hosts: ['speakerdeck.com', 'www.speakerdeck.com'],
	pathPattern: /^\/(?!(?:c|p|s|features|pricing|pro|signin|signup|about|faq|tos|privacy|blog|search|categories|users|oembed\.json|player)(?:\/|$))[^/]+\/(?!(?:followers|following|stars)\/?$)[^/]+\/?$/i,
	endpoint: 'https://speakerdeck.com/oembed.json',
	icon: 'https://speakerdeck.com/favicon.ico',
	defaultSitename: 'Speaker Deck',
	requiredType: 'rich',
	allowPlayer: true,
	allowedIframeHosts: ['speakerdeck.com'],
	skipRedirectResolution: true,
});

export const skipRedirectResolution = true;
export const test = plugin.test;
export const summarize = plugin.summarize;
export const buildSummaryFromOEmbed = plugin.buildSummaryFromOEmbed;
