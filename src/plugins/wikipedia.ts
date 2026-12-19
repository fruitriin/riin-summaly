import type Summary from '@/summary.js';
import type { GeneralScrapingOptions } from '@/general.js';
import { getJson } from '@/utils/got.js';
import { clip } from '@/utils/clip.js';

export const name = 'wikipedia';

const WIKIPEDIA_HOST_RE = /^([a-z0-9-]+)(?:\.m)?\.wikipedia\.org$/;
const WIKI_PATH_PREFIX = '/wiki/';

export function test(url: URL): boolean {
	if (!url.hostname) return false;
	return WIKIPEDIA_HOST_RE.test(url.hostname) && url.pathname.startsWith(WIKI_PATH_PREFIX) && url.pathname.length > WIKI_PATH_PREFIX.length;
}

type WikipediaPageInfo = {
	title?: unknown;
	extract?: unknown;
	missing?: unknown;
};

export async function summarize(url: URL, opts?: GeneralScrapingOptions): Promise<Summary | null> {
	const hostMatch = WIKIPEDIA_HOST_RE.exec(url.hostname);
	if (hostMatch == null) return null;
	const lang = hostMatch[1];

	// `/wiki/AC/DC` のようにスラッシュを含む記事タイトルを壊さないよう prefix 以降の全体を取る。
	// `url.pathname` はパーセントエンコード済みだが、`&` や `?` を含むタイトルのクエリインジェクションを防ぐため
	// デコード後に `encodeURIComponent` で再エンコードする。
	const rawTitle = url.pathname.slice(WIKI_PATH_PREFIX.length);
	if (rawTitle === '') return null;
	let decodedTitle: string;
	try {
		decodedTitle = decodeURIComponent(rawTitle);
	} catch {
		decodedTitle = rawTitle;
	}

	const endpoint = `https://${lang}.wikipedia.org/w/api.php?format=json&action=query&prop=extracts&exintro=&explaintext=&titles=${encodeURIComponent(decodedTitle)}`;

	const body = await getJson(endpoint, undefined, opts);
	if (typeof body !== 'object' || body === null) {
		throw new Error('fetch failed');
	}
	const query = (body as Record<string, unknown>).query;
	if (typeof query !== 'object' || query === null || !('pages' in query)) {
		throw new Error('fetch failed');
	}
	const pages = (query as Record<string, unknown>).pages;
	if (typeof pages !== 'object' || pages === null) {
		throw new Error('fetch failed');
	}
	const pageKeys = Object.keys(pages);
	if (pageKeys.length === 0) {
		throw new Error('fetch failed');
	}
	const info = (pages as Record<string, WikipediaPageInfo | undefined>)[pageKeys[0]];
	if (info == null || 'missing' in info) {
		return null;
	}

	const title = typeof info.title === 'string' && info.title !== '' ? info.title : null;
	const extract = typeof info.extract === 'string' && info.extract !== '' ? clip(info.extract, 300) : null;

	return {
		title,
		icon: 'https://wikipedia.org/static/favicon/wikipedia.ico',
		description: extract,
		thumbnail: `https://wikipedia.org/static/images/project-logos/${lang}wiki.png`,
		player: {
			url: null,
			width: null,
			height: null,
			allow: [],
		},
		sitename: 'Wikipedia',
		activityPub: null,
		fediverseCreator: null,
	};
}
