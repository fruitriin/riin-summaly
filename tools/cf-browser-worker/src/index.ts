/**
 * summaly Browser Run フォールバック Worker。
 *
 * 1. GET /health: 無認証・最小固定応答で疎通確認に応答
 * 2. POST /render: JSON ボディ {"url": "<対象 URL>"}（最大 8 KiB）を受け取り、
 *    生バイト列への HMAC-SHA256 + ±5 分時刻窓 + URL ガード + Durable Objects 予約制日次上限を検証し、
 *    Cloudflare Browser Run quickAction("content") で取得した HTML からメタデータタグのみを抽出して返す。
 *    対象 URL が Cloudflare のログにリクエスト URL として残らないよう、GET /render とクエリは 403 で拒否する。
 *
 * waitForSelector は使わない（OGP 不在ページで 422 code 6002 になり HTML が返らないため）。
 */

import { extractHeadMetadata } from './extract-head';
import { BrowserQuotaDO, type QuotaReserveResult } from './quota-do';
import type {
	BrowserBinding,
	BrowserQuickActionPayload,
	DurableObjectNamespaceLike,
	DurableObjectStubLike,
	WorkerExportedHandler,
} from './types';
import { validateTargetUrl } from './url-guard';

export { BrowserQuotaDO };
export type { BrowserBinding, BrowserQuickActionPayload };

export interface Env {
	SHARED_SECRET: string;
	BROWSER: BrowserBinding;
	BROWSER_QUOTA: DurableObjectNamespaceLike;
	TIMESTAMP_WINDOW_MS?: string;
	DAILY_BROWSER_SECONDS?: string;
	MAX_HEAD_BYTES?: string;
	GOTO_TIMEOUT_MS?: string;
	MAX_CONCURRENCY?: string;
}

const DEFAULT_TIMESTAMP_WINDOW_MS = 300_000;
const DEFAULT_DAILY_BROWSER_SECONDS = 480;
const DEFAULT_MAX_HEAD_BYTES = 131_072;
const DEFAULT_GOTO_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_RATE_LIMIT_RETRY_AFTER_SEC = 10;
const CONCURRENCY_RETRY_AFTER_SEC = 5;
const MAX_REQUEST_BODY_BYTES = 8 * 1024;
const EXPLICIT_DAILY_LIMIT_PATTERN = /browser time limit exceeded|daily browser time/i;
const RATE_LIMIT_TEXT_PATTERN = /rate limit exceeded/i;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

let cachedHmacSecret: string | undefined;
let cachedHmacKey: CryptoKey | undefined;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	const parsed = Number.parseInt(raw ?? '', 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Workers Logs は console 出力の各行にリクエスト URL を付けて保存する。リクエスト URL に何が
 * 入っているか分からない要求（クエリ付き・未知のパス）は、ログを 1 行も出さずに拒否する。
 */
function forbiddenWithoutLog(): Response {
	return new Response('forbidden', {
		status: 403,
		headers: {
			'content-type': 'text/plain',
			'cache-control': 'no-store',
			'x-summaly-browser': '1',
		},
	});
}

function forbidden(reason: string): Response {
	console.log('[forbidden]', reason);
	return new Response('forbidden', {
		status: 403,
		headers: {
			'content-type': 'text/plain',
			'cache-control': 'no-store',
			'x-summaly-browser': '1',
		},
	});
}

/**
 * 描画の結果を 1 行ログに出す。Workers Logs で発火回数とブラウザ時間を数えるため。
 * 対象 URL は POST ボディで受け取ってここにも出さない（例外 message にも含まれうるため出さない）。
 */
function logResult(payload: unknown, status: number): void {
	const p = (typeof payload === 'object' && payload !== null ? payload : {}) as { error?: unknown; browser_ms?: unknown };
	console.log(JSON.stringify({
		event: 'browser_render_result',
		status,
		error: typeof p.error === 'string' ? p.error : null,
		browser_ms: typeof p.browser_ms === 'number' ? p.browser_ms : null,
	}));
}

function jsonResponse(payload: unknown, status: number): Response {
	logResult(payload, status);
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			'content-type': 'application/json',
			'cache-control': 'no-store',
			'x-summaly-browser': '1',
		},
	});
}

async function hmacSha256HexBytes(secret: string, prefix: string, rawBody: Uint8Array): Promise<string> {
	let key: CryptoKey;
	if (cachedHmacKey !== undefined && cachedHmacSecret === secret) {
		key = cachedHmacKey;
	} else {
		key = await crypto.subtle.importKey(
			'raw',
			TEXT_ENCODER.encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign'],
		);
		cachedHmacSecret = secret;
		cachedHmacKey = key;
	}
	const prefixBytes = TEXT_ENCODER.encode(prefix);
	const message = new Uint8Array(prefixBytes.byteLength + rawBody.byteLength);
	message.set(prefixBytes, 0);
	message.set(rawBody, prefixBytes.byteLength);
	const sig = await crypto.subtle.sign('HMAC', key, message);
	return [...new Uint8Array(sig)]
		.map(b => b.toString(16).padStart(2, '0'))
		.join('');
}

async function readRawBodyBytes(
	request: Request,
	maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: string }> {
	const rawLength = request.headers.get('content-length');
	if (rawLength === null || !/^\d+$/.test(rawLength.trim())) {
		return { ok: false, reason: 'missing or invalid content-length' };
	}
	const declaredLength = Number(rawLength.trim());
	if (!Number.isSafeInteger(declaredLength) || declaredLength < 0) {
		return { ok: false, reason: 'missing or invalid content-length' };
	}
	if (declaredLength > maxBytes) {
		return { ok: false, reason: 'body too large' };
	}
	if (request.body === null) {
		return declaredLength === 0
			? { ok: true, bytes: new Uint8Array(0) }
			: { ok: false, reason: 'content-length mismatch' };
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => undefined);
				return { ok: false, reason: 'body too large' };
			}
			chunks.push(value);
		}
	} catch {
		return { ok: false, reason: 'body read failed' };
	}
	if (total !== declaredLength) {
		return { ok: false, reason: 'content-length mismatch' };
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, bytes };
}

function constantTimeEqual(a: string, b: string): boolean {
	const len = Math.max(a.length, b.length);
	let diff = a.length ^ b.length;
	for (let i = 0; i < len; i++) {
		const ca = i < a.length ? a.charCodeAt(i) : 0;
		const cb = i < b.length ? b.charCodeAt(i) : 0;
		diff |= ca ^ cb;
	}
	return diff === 0;
}

function parseBrowserMsUsed(res: Response, elapsedMs: number): number {
	const header = res.headers.get('x-browser-ms-used');
	if (header !== null) {
		const parsed = Number(header);
		if (Number.isFinite(parsed) && parsed >= 0) {
			return Math.round(parsed);
		}
	}
	return Math.max(0, Math.round(elapsedMs));
}

function parseRetryAfterSeconds(res: Response): number {
	const raw = res.headers.get('retry-after');
	if (raw !== null) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return DEFAULT_RATE_LIMIT_RETRY_AFTER_SEC;
}

/**
 * 上流 429 は誤って当日中停止させないよう保守的に分類する。
 * Cloudflare の日次時間上限が明確に読み取れる場合のみ `true` を返し、迷うものは `rate_limited` に倒す。
 */
function isExplicitUpstreamDailyLimit(errBody: string): boolean {
	if (errBody.trim() === '') return false;
	if (RATE_LIMIT_TEXT_PATTERN.test(errBody)) return false;
	try {
		const parsed = JSON.parse(errBody) as { errors?: Array<{ code?: unknown; message?: unknown }> };
		if (Array.isArray(parsed.errors)) {
			// code 2001 は Cloudflare Quick Actions / REST API のレート制限
			if (parsed.errors.some(e => e?.code === 2001)) return false;
		}
	} catch {
		// プレーンテキスト応答はそのまま文言判定へ進む
	}
	return EXPLICIT_DAILY_LIMIT_PATTERN.test(errBody);
}

async function finalizeQuotaBestEffort(
	quotaStub: DurableObjectStubLike,
	params: { reservationId: string; date: string; actualMs: number; limitMs: number },
): Promise<void> {
	try {
		const res = await quotaStub.fetch('https://quota/finalize', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(params),
		});
		if (!res.ok) {
			console.error('[quota-finalize-error]', `HTTP ${res.status}`);
		}
	} catch (e) {
		console.error('[quota-finalize-error]', e instanceof Error ? e.message : String(e));
	}
}

function validateFinalUrlCandidate(
	candidate: unknown,
): { present: false } | { present: true; ok: true; href: string } | { present: true; ok: false; reason: string } {
	if (typeof candidate !== 'string' || candidate.trim() === '') {
		return { present: false };
	}
	const check = validateTargetUrl(candidate);
	if (!check.ok) {
		return { present: true, ok: false, reason: check.reason };
	}
	return { present: true, ok: true, href: check.url.href };
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const reqUrl = new URL(request.url);
		// 古い summaly の GET /render?url=... もここで止め、対象 URL をログに残させない
		if (reqUrl.search !== '' || (reqUrl.pathname !== '/health' && reqUrl.pathname !== '/render')) {
			return forbiddenWithoutLog();
		}
		if (reqUrl.pathname === '/health') {
			if (request.method !== 'GET') {
				return forbidden('method not allowed');
			}
			return new Response(JSON.stringify({ ok: true, service: 'summaly-browser' }), {
				status: 200,
				headers: {
					'content-type': 'application/json',
					'cache-control': 'no-store',
				},
			});
		}

		if (request.method !== 'POST') {
			return forbidden('method not allowed');
		}

		const sigHeader = request.headers.get('x-summaly-sig');
		const tsHeader = request.headers.get('x-summaly-ts');
		if (sigHeader === null || tsHeader === null) {
			return forbidden('missing required headers');
		}

		const ts = Number(tsHeader);
		if (!Number.isFinite(ts)) {
			return forbidden('invalid timestamp');
		}
		const windowMs = parsePositiveInt(env.TIMESTAMP_WINDOW_MS, DEFAULT_TIMESTAMP_WINDOW_MS);
		const now = Date.now();
		if (Math.abs(now - ts) > windowMs) {
			return forbidden('timestamp out of window');
		}

		if (!env.SHARED_SECRET) {
			return forbidden('missing SHARED_SECRET');
		}

		const mediaType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
		if (mediaType !== 'application/json') {
			return forbidden('invalid content-type');
		}

		const bodyResult = await readRawBodyBytes(request, MAX_REQUEST_BODY_BYTES);
		if (!bodyResult.ok) {
			return forbidden(bodyResult.reason);
		}
		const rawBytes = bodyResult.bytes;

		// JSON を解釈する前に生バイト列に対して署名を検証し、再シリアライズによる差異を防ぐ
		const expected = await hmacSha256HexBytes(env.SHARED_SECRET, `${ts}\n`, rawBytes);
		if (!constantTimeEqual(expected, sigHeader)) {
			return forbidden('signature mismatch');
		}

		let parsedBody: unknown;
		try {
			parsedBody = JSON.parse(TEXT_DECODER.decode(rawBytes));
		} catch {
			return forbidden('invalid json body');
		}
		if (
			typeof parsedBody !== 'object'
			|| parsedBody === null
			|| Array.isArray(parsedBody)
			|| typeof (parsedBody as { url?: unknown }).url !== 'string'
		) {
			return forbidden('invalid url field');
		}
		const targetParam = (parsedBody as { url: string }).url;

		const validated = validateTargetUrl(targetParam);
		if (!validated.ok) {
			return forbidden(validated.reason);
		}
		const target = validated.url;

		const utcDate = new Date(now).toISOString().slice(0, 10);
		const dailyLimitMs = parsePositiveInt(env.DAILY_BROWSER_SECONDS, DEFAULT_DAILY_BROWSER_SECONDS) * 1000;
		const gotoTimeoutMs = parsePositiveInt(env.GOTO_TIMEOUT_MS, DEFAULT_GOTO_TIMEOUT_MS);
		const maxConcurrency = parsePositiveInt(env.MAX_CONCURRENCY, DEFAULT_MAX_CONCURRENCY);
		const reserveMs = Math.min(gotoTimeoutMs, dailyLimitMs);
		const staleAfterMs = Math.max(gotoTimeoutMs * 3, 60_000);
		const reservationId = crypto.randomUUID();
		const quotaId = env.BROWSER_QUOTA.idFromName('global');
		const quotaStub = env.BROWSER_QUOTA.get(quotaId);

		let reserveData: QuotaReserveResult;
		try {
			const reserveRes = await quotaStub.fetch('https://quota/reserve', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					reservationId,
					date: utcDate,
					reserveMs,
					limitMs: dailyLimitMs,
					maxConcurrency,
					nowMs: now,
					staleAfterMs,
				}),
			});
			if (!reserveRes.ok) {
				throw new Error(`HTTP ${reserveRes.status}`);
			}
			reserveData = await reserveRes.json() as QuotaReserveResult;
		} catch (e) {
			console.error('[quota-reserve-error]', e instanceof Error ? e.message : String(e));
			return jsonResponse({ error: 'quota_unavailable' }, 503);
		}

		if (!reserveData.allowed) {
			if (reserveData.reason === 'concurrency_limit') {
				return jsonResponse({
					error: 'rate_limited',
					retry_after_sec: CONCURRENCY_RETRY_AFTER_SEC,
				}, 429);
			}
			return jsonResponse({
				error: 'daily_limit_exceeded',
				used_ms: reserveData.used_ms,
				limit_ms: reserveData.limit_ms,
				utc_date: reserveData.utc_date,
			}, 429);
		}

		const startedAt = Date.now();
		let browserRes: Response;
		try {
			browserRes = await env.BROWSER.quickAction('content', {
				url: target.href,
				rejectResourceTypes: ['image', 'font', 'media'],
				gotoOptions: { waitUntil: 'domcontentloaded', timeout: gotoTimeoutMs },
			});
		} catch (e) {
			const elapsed = Math.max(0, Date.now() - startedAt);
			await finalizeQuotaBestEffort(quotaStub, {
				reservationId,
				date: new Date().toISOString().slice(0, 10),
				actualMs: elapsed,
				limitMs: dailyLimitMs,
			});
			const message = e instanceof Error ? e.message : 'browser render exception';
			return jsonResponse({
				error: 'browser_render_failed',
				message,
				browser_ms: elapsed,
			}, 502);
		}

		const browserMs = parseBrowserMsUsed(browserRes, Date.now() - startedAt);
		await finalizeQuotaBestEffort(quotaStub, {
			reservationId,
			date: new Date().toISOString().slice(0, 10),
			actualMs: browserMs,
			limitMs: dailyLimitMs,
		});

		if (browserRes.status === 429) {
			const errBody = await browserRes.text().catch(() => '');
			if (isExplicitUpstreamDailyLimit(errBody)) {
				return jsonResponse({
					error: 'daily_limit_exceeded',
					used_ms: reserveData.used_ms - (reserveData.reserved_ms ?? 0) + browserMs,
					limit_ms: dailyLimitMs,
					utc_date: utcDate,
				}, 429);
			}
			return jsonResponse({
				error: 'rate_limited',
				retry_after_sec: parseRetryAfterSeconds(browserRes),
			}, 429);
		}

		if (!browserRes.ok) {
			return jsonResponse({
				error: 'browser_render_failed',
				upstream_status: browserRes.status,
				browser_ms: browserMs,
			}, 502);
		}

		const headerFinalCheck = validateFinalUrlCandidate(browserRes.headers.get('x-browser-final-url'));
		if (headerFinalCheck.present && !headerFinalCheck.ok) {
			return jsonResponse({
				error: 'final_url_rejected',
				reason: headerFinalCheck.reason,
				browser_ms: browserMs,
			}, 502);
		}

		const contentType = (browserRes.headers.get('content-type') ?? '').toLowerCase();
		let rawHtml = '';
		let finalUrl = headerFinalCheck.present ? headerFinalCheck.href : target.href;

		if (contentType.includes('application/json')) {
			let payload: { success?: unknown; result?: unknown; meta?: { finalUrl?: unknown } };
			try {
				payload = await browserRes.json() as { success?: unknown; result?: unknown; meta?: { finalUrl?: unknown } };
			} catch {
				return jsonResponse({
					error: 'browser_render_failed',
					message: 'invalid json response from browser binding',
					browser_ms: browserMs,
				}, 502);
			}
			if (payload.success === false || typeof payload.result !== 'string') {
				return jsonResponse({
					error: 'browser_render_failed',
					message: 'browser binding did not return html string',
					browser_ms: browserMs,
				}, 502);
			}
			const metaFinalCheck = validateFinalUrlCandidate(payload.meta?.finalUrl);
			if (metaFinalCheck.present && !metaFinalCheck.ok) {
				return jsonResponse({
					error: 'final_url_rejected',
					reason: metaFinalCheck.reason,
					browser_ms: browserMs,
				}, 502);
			}
			rawHtml = payload.result;
			if (metaFinalCheck.present) {
				finalUrl = metaFinalCheck.href;
			}
		} else {
			rawHtml = await browserRes.text();
		}

		const maxHeadBytes = parsePositiveInt(env.MAX_HEAD_BYTES, DEFAULT_MAX_HEAD_BYTES);
		const headHtml = extractHeadMetadata(rawHtml, maxHeadBytes);

		return jsonResponse({
			status: 200,
			final_url: finalUrl,
			head_html: headHtml,
			browser_ms: browserMs,
		}, 200);
	},
} satisfies WorkerExportedHandler<Env>;
