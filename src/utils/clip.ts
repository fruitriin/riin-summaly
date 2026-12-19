import { nullOrEmpty } from './null-or-empty.js';

export function clip(s: string, max: number): string {
	if (nullOrEmpty(s)) {
		return s;
	}

	const trimmed = s.trim();
	// まず UTF-16 長で早期判定（BMP のみで構成される大半の文字列で配列化を回避）
	if (trimmed.length <= max) {
		return trimmed;
	}

	// サロゲートペア（絵文字 / 拡張漢字）を途中で切断しないようコードポイント単位で切り詰める
	const chars = Array.from(trimmed);
	if (chars.length > max) {
		return chars.slice(0, max).join('') + '...';
	}
	return trimmed;
}
