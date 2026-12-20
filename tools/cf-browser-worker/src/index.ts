/**
 * summaly Browser Run フォールバック Worker。
 *
 * 1. GET /health: 無認証・最小固定応答で疎通確認に応答
 * 2. GET /render?url=<encoded>: HMAC-SHA256 + ±5 分時刻窓 + URL ガード + Durable Objects 日次上限を検証し、
 *    Cloudflare Browser Run quickAction("content") で取得した HTML からメタデータタグのみを抽出して返す。
 *
 * waitForSelector は使わない（OGP 不在ページで 422 code 6002 になり HTML が返らないため）。
 */

import { extractHeadMetadata } from './extract-head';
import { BrowserQuotaDO, type QuotaCheckResult } from './quota-do';
import { validateTargetUrl } from './url-guard';

export { BrowserQuotaDO };

export interface BrowserQuickActionPayload {
	url: string;
	rejectResourceTypes?: string[];
	gotoOptions?: {
		waitUntil?: 'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2';
		timeout?: number;
	};
}

export interface BrowserBinding {
	quickAction(action: 'content', payload: BrowserQuickActionPayload): Promise<Response>;
}

export interface Env {
	SHARED_SECRET: string;
	BROWSER: BrowserBinding;
	BROWSER_QUOTA: DurableObjectNamespace;
	TIMESTAMP_WINDOW_MS?: string;
	DAILY_BROWSER_SECONDS?: string;
	MAX_HEAD_BYTES?: string;
}

const DEFAULT_TIMESTAMP_WINDOW_MS = 300_000;
const DEFAULT_DAILY_BROWSER_SECONDS = 480;
const DEFAULT_MAX_HEAD_BYTES = 131_072;
const DEFAULT_RATE_LIMIT_RETRY_AFTER_SEC = 10;
const DAILY_QUOTA_PATTERN = /daily|monthly|allowance|quota/i;
const TEXT_ENCODER = new TextEncoder();

let cachedHmacSecret: string | undefined;
let cachedHmacKey: CryptoKey | undefined;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	const parsed = Number.parseInt(raw ?? '', 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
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

function jsonResponse(payload: unknown, status: number): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			'content-type': 'application/json',
			'cache-control': 'no-store',
			'x-summaly-browser': '1',
		},
	});
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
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
	const sig = await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(message));
	return [...new Uint8Array(sig)]
		.map(b => b.toString(16).padStart(2, '0'))
		.join('');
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

function pickSafeFinalUrl(candidate: unknown, fallback: string): string {
	if (typeof candidate !== 'string' || candidate === '') return fallback;
	const check = validateTargetUrl(candidate);
	return check.ok ? check.url.href : fallback;
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method !== 'GET') {
			return forbidden('method not allowed');
		}

		const reqUrl = new URL(request.url);
		if (reqUrl.pathname === '/health') {
			return new Response(JSON.stringify({ ok: true, service: 'summaly-browser' }), {
				status: 200,
				headers: {
					'content-type': 'application/json',
					'cache-control': 'no-store',
				},
			});
		}

		if (reqUrl.pathname !== '/render') {
			return forbidden('not found');
		}

		const targetParam = reqUrl.searchParams.get('url');
		const sigHeader = request.headers.get('x-summaly-sig');
		const tsHeader = request.headers.get('x-summaly-ts');
		if (targetParam === null || sigHeader === null || tsHeader === null) {
			return forbidden('missing required parameters');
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
		const expected = await hmacSha256Hex(env.SHARED_SECRET, `${targetParam}\n${ts}`);
		if (!constantTimeEqual(expected, sigHeader)) {
			return forbidden('signature mismatch');
		}

		const validated = validateTargetUrl(targetParam);
		if (!validated.ok) {
			return forbidden(validated.reason);
		}
		const target = validated.url;

		const utcDate = new Date(now).toISOString().slice(0, 10);
		const dailyLimitMs = parsePositiveInt(env.DAILY_BROWSER_SECONDS, DEFAULT_DAILY_BROWSER_SECONDS) * 1000;
		const quotaId = env.BROWSER_QUOTA.idFromName('global');
		const quotaStub = env.BROWSER_QUOTA.get(quotaId);

		const checkRes = await quotaStub.fetch('https://quota/check', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ date: utcDate, limitMs: dailyLimitMs }),
		});
		const checkData = await checkRes.json() as QuotaCheckResult;
		if (!checkData.allowed) {
			return jsonResponse({
				error: 'daily_limit_exceeded',
				used_ms: checkData.used_ms,
				limit_ms: checkData.limit_ms,
				utc_date: checkData.utc_date,
			}, 429);
		}

		const startedAt = Date.now();
		let browserRes: Response;
		try {
			browserRes = await env.BROWSER.quickAction('content', {
				url: target.href,
				rejectResourceTypes: ['image', 'font', 'media'],
				gotoOptions: { waitUntil: 'domcontentloaded' },
			});
		} catch (e) {
			const elapsed = Math.max(0, Date.now() - startedAt);
			if (elapsed > 0) {
				await quotaStub.fetch('https://quota/record', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ date: utcDate, addMs: elapsed, limitMs: dailyLimitMs }),
				});
			}
			const message = e instanceof Error ? e.message : 'browser render exception';
			return jsonResponse({
				error: 'browser_render_failed',
				message,
				browser_ms: elapsed,
			}, 502);
		}

		const browserMs = parseBrowserMsUsed(browserRes, Date.now() - startedAt);
		if (browserMs > 0) {
			await quotaStub.fetch('https://quota/record', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ date: utcDate, addMs: browserMs, limitMs: dailyLimitMs }),
			});
		}

		if (browserRes.status === 429) {
			const errBody = await browserRes.text().catch(() => '');
			if (DAILY_QUOTA_PATTERN.test(errBody)) {
				return jsonResponse({
					error: 'daily_limit_exceeded',
					used_ms: checkData.used_ms + browserMs,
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

		const contentType = (browserRes.headers.get('content-type') ?? '').toLowerCase();
		let rawHtml = '';
		let finalUrl = pickSafeFinalUrl(browserRes.headers.get('x-browser-final-url'), target.href);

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
			rawHtml = payload.result;
			finalUrl = pickSafeFinalUrl(payload.meta?.finalUrl, finalUrl);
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
} satisfies ExportedHandler<Env>;
