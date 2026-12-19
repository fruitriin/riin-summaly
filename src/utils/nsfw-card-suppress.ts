import type Summary from '@/summary.js';
import { composeEmbedPlayerUrl } from '@/utils/embed-player-url.js';

/**
 * NSFW プラグイン共通: card preview の抑制処理。
 *
 * `summary.sensitive === true` のとき以下を強制上書きする:
 * - `title` → `【<sitename>】<og:title>` の prefix 形式
 * - `description` → 固定文言 `【R-18】 内容を伏せています`
 * - `thumbnail` → `null` (作品サムネ非表示、`icon` は維持してサイト favicon を残す)
 * - `medias` → `undefined` (複数画像が設定されていても card に漏らさない)
 * - `player.url` → `<embedBaseUrl>/embed?url=<encoded>` (`renderEmbed` 経由でフル表示する経路)
 *
 * `summary.sensitive !== true` のとき (例: dlsite の `/comic/` セーフパス、komiflo / nijie の非対象パス) は
 * **そのまま返す**。
 *
 * 採用プラグイン: `dmm` / `dlsite` / `iwara` / `komiflo` / `nijie`。
 */
export function applyNsfwCardSuppression(
	summary: Summary,
	url: URL,
	embedBaseUrl: string | undefined,
): Summary {
	if (summary.sensitive !== true) return summary;

	const sitename = summary.sitename ?? 'site';
	const ogTitle = summary.title ?? '';
	const safeTitle = ogTitle !== '' ? `【${sitename}】${ogTitle}` : `【${sitename}】`;
	const playerUrl = composeEmbedPlayerUrl(url, embedBaseUrl);

	return {
		...summary,
		title: safeTitle,
		description: '【R-18】 内容を伏せています',
		thumbnail: null,
		medias: undefined,
		player: playerUrl != null
			? { url: playerUrl, width: 3, height: 2, allow: [] }
			: { url: null, width: null, height: null, allow: [] },
	};
}

export { composeEmbedPlayerUrl as composePlayerUrl };
