import * as cheerio from 'cheerio';
import type Summary from '@/summary.js';
import { PLAYER_ALLOW_OEMBED } from '@/utils/player-allow.js';

function parsePositiveDimension(primary: string | undefined, fallback: unknown): number | null {
	if (primary !== undefined && primary !== '') {
		const trimmed = primary.trim();
		// パーセンテージ指定 (例: Spotify の width="100%") は固定高さモードにするため意図的に null
		if (trimmed.endsWith('%')) return null;
		const numericStr = trimmed.endsWith('px') ? trimmed.slice(0, -2).trim() : trimmed;
		const n = Number(numericStr);
		if (Number.isFinite(n) && n > 0) return n;
	}
	if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0) {
		return fallback;
	}
	if (typeof fallback === 'string' && fallback !== '') {
		const trimmed = fallback.trim();
		if (trimmed.endsWith('%')) return null;
		const numericStr = trimmed.endsWith('px') ? trimmed.slice(0, -2).trim() : trimmed;
		const n = Number(numericStr);
		if (Number.isFinite(n) && n > 0) return n;
	}
	return null;
}

export interface OEmbedSummaryOptions {
	requiredType?: string;
	icon: string;
	defaultSitename: string;
	useProviderName?: boolean;
}

/**
 * oEmbed JSON レスポンス（YouTube / Spotify 等）から共通ロジックで `Summary` を組み立てる。
 * - 単一 `<iframe>` の `https:` `src` を厳格検証
 * - `width`/`height` は 0 以下や `"152px"` / `"100%"` を適切に扱い、数値の `o.width`/`o.height` へフォールバック
 */
export function buildSummaryFromOEmbedResponse(
	oEmbed: unknown,
	opts: OEmbedSummaryOptions,
): Summary | null {
	if (typeof oEmbed !== 'object' || oEmbed === null) return null;
	const o = oEmbed as Record<string, unknown>;
	if (opts.requiredType !== undefined && o.type !== opts.requiredType) return null;
	if (typeof o.html !== 'string') return null;

	const $ = cheerio.load(o.html);
	const iframe = $('iframe');
	if (iframe.length !== 1) return null;
	const playerUrlRaw = iframe.attr('src');
	if (typeof playerUrlRaw !== 'string') return null;
	try {
		if (new URL(playerUrlRaw).protocol !== 'https:') return null;
	} catch {
		return null;
	}

	const width = parsePositiveDimension(iframe.attr('width'), o.width);
	const height = parsePositiveDimension(iframe.attr('height'), o.height);

	const thumbnail = typeof o.thumbnail_url === 'string' ? o.thumbnail_url : null;
	const title = typeof o.title === 'string' ? o.title : null;
	const sitename = (opts.useProviderName && typeof o.provider_name === 'string')
		? o.provider_name
		: opts.defaultSitename;

	return {
		title,
		icon: opts.icon,
		description: null,
		thumbnail,
		player: {
			url: playerUrlRaw,
			width,
			height,
			allow: [...PLAYER_ALLOW_OEMBED],
		},
		sitename,
		activityPub: null,
		fediverseCreator: null,
	};
}
