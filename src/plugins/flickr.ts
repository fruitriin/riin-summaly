import { createOEmbedPlugin } from '@/utils/oembed-plugin.js';

export const name = 'flickr';

const plugin = createOEmbedPlugin({
	name,
	hosts: ['www.flickr.com', 'flickr.com'],
	pathPattern: /^\/photos\/[^/]+\/\d+(?:\/|$)/i,
	endpoint: 'https://www.flickr.com/services/oembed/?format=json',
	icon: 'https://www.flickr.com/favicon.ico',
	defaultSitename: 'Flickr',
	requiredType: 'photo',
	// Flickr oEmbed は type: "photo" のためカード専用（高解像度 url を thumbnail として採用）
	allowPlayer: false,
	skipRedirectResolution: true,
});

export const skipRedirectResolution = true;
export const test = plugin.test;
export const summarize = plugin.summarize;
export const buildSummaryFromOEmbed = plugin.buildSummaryFromOEmbed;
