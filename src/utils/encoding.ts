import * as iconv from 'iconv-lite';
import jschardet from 'jschardet';

const REG_CHARSET = /charset\s*=\s*["']?([\w-]+)/i;
// <meta> タグの中だけを見る。<script charset="UTF-8"> などほかのタグの charset 属性を拾わない
const REG_META_CHARSET = /<meta\b[^>]*?charset\s*=\s*["']?([\w-]+)/i;
// HTML の <meta charset> は通常先頭 4 KiB にあるが、インライン CSS/JS が大きい head にも対応するため
// 見つからない場合のみ 64 KiB まで拡張して再走査する
const META_FAST_SCAN_BYTES = 4096;
const META_EXTENDED_SCAN_BYTES = 65536;
// jschardet の統計判定は先頭 64 KiB で十分（10 MiB 全文解析を回避）
const CHARDET_SCAN_BYTES = 65536;

const iso2022JpDecoder = new TextDecoder('iso-2022-jp');

function asBufferView(body: Uint8Array): Buffer {
	return Buffer.isBuffer(body)
		? body
		: Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

/** 先頭バイトの BOM を判定する (WHATWG Encoding 準拠: BOM は Content-Type より優先)。 */
function detectBom(buf: Buffer): string | null {
	if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
		return 'utf-8';
	}
	if (buf.byteLength >= 2) {
		if (buf[0] === 0xff && buf[1] === 0xfe) return 'utf-16le';
		if (buf[0] === 0xfe && buf[1] === 0xff) return 'utf-16be';
	}
	return null;
}

/**
 * HTML のエンコーディングを検出する。
 * 優先順位: BOM → Content-Type の charset → <meta charset>（先頭 4 KiB、未検出時は 64 KiB）→ jschardet（先頭 64 KiB、confidence >= 0.99）→ utf-8
 */
export function detectEncoding(body: Uint8Array, contentType?: string): string {
	const buf = asBufferView(body);

	const bomEncoding = detectBom(buf);
	if (bomEncoding != null) return bomEncoding;

	if (contentType) {
		const matchHeader = REG_CHARSET.exec(contentType);
		if (matchHeader) {
			const encoding = toEncoding(matchHeader[1]);
			if (encoding != null) return encoding;
		}
	}

	// <meta charset="..."> パース（先頭 4 KiB で高速検出し、無ければ 64 KiB まで拡張）
	const fastSlice = buf.byteLength > META_FAST_SCAN_BYTES ? buf.subarray(0, META_FAST_SCAN_BYTES) : buf;
	const fastMatch = REG_META_CHARSET.exec(fastSlice.toString('latin1'));
	if (fastMatch) {
		const encoding = toEncoding(fastMatch[1]);
		if (encoding != null) return encoding;
	}
	if (buf.byteLength > META_FAST_SCAN_BYTES) {
		const extSlice = buf.byteLength > META_EXTENDED_SCAN_BYTES ? buf.subarray(0, META_EXTENDED_SCAN_BYTES) : buf;
		const extMatch = REG_META_CHARSET.exec(extSlice.toString('latin1'));
		if (extMatch) {
			const encoding = toEncoding(extMatch[1]);
			if (encoding != null) return encoding;
		}
	}

	// jschardet による統計検出（先頭 64 KiB、誤検出抑制のため confidence >= 0.99 のみ採用）
	const detectSlice = buf.byteLength > CHARDET_SCAN_BYTES ? buf.subarray(0, CHARDET_SCAN_BYTES) : buf;
	const detected = jschardet.detect(detectSlice, { minimumThreshold: 0.99 });
	if (detected.encoding) {
		const encoding = toEncoding(detected.encoding);
		if (encoding != null) return encoding;
	}

	return 'utf-8';
}

/**
 * 検出済みエンコーディングで body を UTF-8 文字列に変換する。
 * UTF-8 はネイティブ `Buffer.toString('utf8')`（先頭 BOM 除去付き）、ISO-2022-JP は標準 `TextDecoder` を使う。
 */
export function toUtf8(body: Uint8Array, encoding: string): string {
	const lower = encoding.toLowerCase();
	if (lower === 'utf-8' || lower === 'utf8') {
		const buf = asBufferView(body);
		const slice = (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
			? buf.subarray(3)
			: buf;
		return slice.toString('utf8');
	}
	if (lower === 'iso-2022-jp') {
		return iso2022JpDecoder.decode(body);
	}
	return iconv.decode(asBufferView(body), encoding);
}

function toEncoding(candidate: string): string | null {
	const lower = candidate.toLowerCase();
	// Shift-JIS 系の正規化
	if (lower === 'shift_jis' || lower === 'shift-jis' || lower === 'sjis' || lower === 'windows-31j' || lower === 'x-sjis') {
		return 'cp932';
	}
	// ISO-2022-JP は iconv-lite 未対応のため TextDecoder 経路に回す
	if (lower === 'iso-2022-jp') return 'iso-2022-jp';
	if (lower === 'utf-8' || lower === 'utf8') return 'utf-8';
	if (iconv.encodingExists(candidate)) return candidate;
	return null;
}
