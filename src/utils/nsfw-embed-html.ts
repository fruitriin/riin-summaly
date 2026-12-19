import type Summary from '@/summary.js';
import type { EmbedRenderResult } from '@/iplugin.js';
import { escapeAttr, escapeHtml } from '@/utils/escape-html.js';
import { pickHttpsUrl } from '@/utils/scaled-iframe-embed.js';

/**
 * NSFW プラグイン共通: `/embed` 用 HTML 生成。
 *
 * すべてのユーザー入力 (title / description / sitename / thumbnail) は `escapeHtml` / `escapeAttr` を通す。
 * 採用プラグイン: `dmm` / `dlsite` / `iwara` / `komiflo` / `nijie`。
 */
export function composeNsfwEmbedHtml(input: {
	title: string;
	description: string;
	thumbnail: string | null;
	sitename: string;
}): string {
	const titleSafe = escapeHtml(input.title !== '' ? input.title : '(タイトル不明)');
	const descriptionSafe = escapeHtml(input.description);
	const sitenameSafe = escapeHtml(input.sitename);
	const thumbnailSafe = pickHttpsUrl(input.thumbnail);

	return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${titleSafe}</title>
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Hiragino Kaku Gothic ProN', 'Noto Sans JP', sans-serif; padding: 1rem; line-height: 1.5; color: #222; background: #fff; overflow-y: auto; }
.title { font-size: 1.1rem; font-weight: bold; margin-bottom: 0.25rem; word-break: break-word; }
.sitename { font-size: 0.8rem; color: #888; margin-bottom: 0.75rem; }
.thumb { margin-bottom: 0.75rem; }
.thumb img { max-width: 100%; height: auto; display: block; border-radius: 4px; }
.description { font-size: 0.9rem; white-space: pre-wrap; word-break: break-word; color: #333; }
</style>
</head>
<body>
<div class="title">${titleSafe}</div>
<div class="sitename">${sitenameSafe}</div>
${thumbnailSafe != null ? `<div class="thumb"><img src="${escapeAttr(thumbnailSafe)}" alt=""></div>` : ''}
${descriptionSafe !== '' ? `<div class="description">${descriptionSafe}</div>` : ''}
</body>
</html>`;
}

/**
 * NSFW プラグイン共通: 抑制前の生 Summary から `EmbedRenderResult` を組み立てる。
 */
export function buildNsfwEmbedResult(summary: Summary, fallbackSitename: string): EmbedRenderResult {
	const body = composeNsfwEmbedHtml({
		title: summary.title ?? '',
		description: summary.description ?? '',
		thumbnail: summary.thumbnail,
		sitename: summary.sitename ?? fallbackSitename,
	});
	return { body, width: 3, height: 2 };
}

export { pickHttpsUrl as pickHttpsImage };
