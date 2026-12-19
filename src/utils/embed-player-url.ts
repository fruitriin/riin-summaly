/**
 * `renderEmbed` 対応プラグインの `Summary.player.url` を summaly の `/embed` エンドポイントに向ける
 * URL を組み立てるコア共通ヘルパ。
 *
 * `embedBaseUrl` (= config の `[embed].publicUrl`) が設定されていれば
 * `<embedBaseUrl>/embed?url=<encodeURIComponent(原 URL)>` を返し、未設定なら null (= player 無効、
 * card style のみ)。末尾スラッシュは複数含めて除去する (`/\/+$/` で `//embed` を防止)。
 */
export function composeEmbedPlayerUrl(url: URL, embedBaseUrl: string | undefined): string | null {
	if (embedBaseUrl == null || embedBaseUrl === '') return null;
	return `${embedBaseUrl.replace(/\/+$/, '')}/embed?url=${encodeURIComponent(url.href)}`;
}
