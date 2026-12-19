import { createOEmbedPlugin } from '@/utils/oembed-plugin.js';

export const name = 'vimeo';

const plugin = createOEmbedPlugin({
	name,
	hosts: ['vimeo.com', 'www.vimeo.com'],
	pathPattern: /^\/(?:channels\/[^/]+\/|groups\/[^/]+\/videos\/|album\/\d+\/video\/|manage\/videos\/)?\d+(?:\/[a-f0-9]+)?\/?$/i,
	endpoint: 'https://vimeo.com/api/oembed.json',
	icon: 'https://vimeo.com/favicon.ico',
	defaultSitename: 'Vimeo',
	requiredType: 'video',
	allowPlayer: true,
	allowedIframeHosts: ['player.vimeo.com'],
	skipRedirectResolution: true,
});

export const skipRedirectResolution = true;
export const test = plugin.test;
export const summarize = plugin.summarize;
export const buildSummaryFromOEmbed = plugin.buildSummaryFromOEmbed;
