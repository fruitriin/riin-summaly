import { lookup } from 'node:dns/promises';
import got, * as Got from 'got';
import ipaddr from 'ipaddr.js';
import type { IPv4, IPv6 } from 'ipaddr.js';
import { getEffectiveAgent, isExternalAgentSet } from '@/utils/got.js';
import { generateHmacSignature } from '@/utils/proxy-fallback.js';

export interface BrowserRenderConfig {
	enabled: boolean;
	url: string;
	secret: string;
	timeoutMs: number;
	dailyBrowserSeconds: number;
}

export interface BrowserRenderResult {
	status: number;
	finalUrl: string;
	headHtml: string;
	browserMs: number;
}

export interface BrowserRenderFetchOptions {
	now?: () => number;
	skipDnsCheck?: boolean;
}

export const DEFAULT_BROWSER_RENDER_TIMEOUT_MS = 15_000;
export const DEFAULT_BROWSER_RENDER_DAILY_SECONDS = 480;
export const DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES = 512 * 1024;

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 10_000;
const MIN_RATE_LIMIT_COOLDOWN_MS = 1_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_NEGATIVE_CACHE_ENTRIES = 2_000;
const MAX_QUEUE_DEPTH = 16;

const BLOCKED_HOSTNAMES = new Set([
	'localhost',
	'metadata.google.internal',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
	'.localhost',
	'.local',
	'.internal',
	'.home.arpa',
];

interface DailyUsageState {
	utcDate: string;
	usedMs: number;
	dailyExhausted: boolean;
}

let dailyUsage: DailyUsageState = {
	utcDate: '',
	usedMs: 0,
	dailyExhausted: false,
};

let rateLimitedUntil = 0;
let queuedCount = 0;
let serialQueue: Promise<void> = Promise.resolve();
const inFlightByUrl = new Map<string, Promise<BrowserRenderResult | null>>();
const negativeHostCache = new Map<string, number>();

function getUtcDateString(nowMs: number): string {
	return new Date(nowMs).toISOString().slice(0, 10);
}

function ensureDailyUsageCurrent(nowMs: number): DailyUsageState {
	const today = getUtcDateString(nowMs);
	if (dailyUsage.utcDate !== today) {
		dailyUsage = {
			utcDate: today,
			usedMs: 0,
			dailyExhausted: false,
		};
	}
	return dailyUsage;
}

function isPrivateIpAllowed(): boolean {
	return process.env.SUMMALY_ALLOW_PRIVATE_IP === 'true' || isExternalAgentSet();
}

/**
 * `SUMMALY_BROWSER_RENDER_SECRET` 環境変数を最優先し、未設定時のみ TOML の `secret` を返す。
 */
export function resolveBrowserRenderSecret(configSecret?: string): string {
	const envSecret = process.env.SUMMALY_BROWSER_RENDER_SECRET;
	if (envSecret != null && envSecret !== '') return envSecret;
	if (configSecret != null && configSecret !== '') return configSecret;
	return '';
}

/**
 * IP リテラルが public unicast か検証する（IPv4-mapped IPv6 展開・NAT64 拒否を含む）。
 */
export function isPublicIpAddress(rawIp: string): boolean {
	let parsed: IPv4 | IPv6;
	try {
		parsed = ipaddr.parse(rawIp);
	} catch {
		return false;
	}
	if (parsed.kind() === 'ipv6') {
		const v6 = parsed as IPv6;
		if (v6.isIPv4MappedAddress()) {
			parsed = v6.toIPv4Address();
		} else {
			const p = v6.parts;
			// 64:ff9b::/96 (NAT64 well-known) と 64:ff9b:1::/48 (NAT64 local-use) を拒否
			if (p[0] === 0x0064 && p[1] === 0xff9b && p[2] === 0 && p[3] === 0 && p[4] === 0 && p[5] === 0) {
				return false;
			}
			if (p[0] === 0x0064 && p[1] === 0xff9b && p[2] === 0x0001) {
				return false;
			}
		}
	}
	return parsed.range() === 'unicast';
}

function normalizeHost(hostname: string): string {
	let host = hostname.toLowerCase().replace(/\.+$/, '');
	if (host.startsWith('[') && host.endsWith(']')) {
		host = host.slice(1, -1);
	}
	return host;
}

function isBlockedHostname(host: string): boolean {
	if (host === '' || BLOCKED_HOSTNAMES.has(host)) return true;
	for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
		if (host.endsWith(suffix)) return true;
	}
	return false;
}

/**
 * Browser Run 送信前に対象 URL を検証する。
 * `https:` 限定と userinfo 拒否は常に適用し、プライベート IP 拒否はテスト用フラグ時のみバイパスする。
 */
export function validateBrowserRenderTargetUrl(rawUrl: string): URL | null {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'https:') return null;
	if (parsed.username !== '' || parsed.password !== '') return null;

	if (!isPrivateIpAllowed()) {
		const host = normalizeHost(parsed.hostname);
		if (isBlockedHostname(host)) return null;
		if (ipaddr.isValid(host) && !isPublicIpAddress(host)) return null;
	}
	return parsed;
}

export function isBrowserRenderHostNegative(hostname: string, nowMs = Date.now()): boolean {
	const key = normalizeHost(hostname);
	const expiresAt = negativeHostCache.get(key);
	if (expiresAt === undefined) return false;
	if (nowMs >= expiresAt) {
		negativeHostCache.delete(key);
		return false;
	}
	return true;
}

export function markBrowserRenderHostNegative(
	hostname: string,
	nowMs = Date.now(),
	ttlMs = DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS,
): void {
	const key = normalizeHost(hostname);
	if (key === '') return;
	if (negativeHostCache.has(key)) {
		negativeHostCache.delete(key);
	} else if (negativeHostCache.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
		const oldest = negativeHostCache.keys().next().value;
		if (oldest !== undefined) negativeHostCache.delete(oldest);
	}
	negativeHostCache.set(key, nowMs + ttlMs);
}

export function getBrowserRenderDailyUsage(nowMs = Date.now()): DailyUsageState {
	return { ...ensureDailyUsageCurrent(nowMs) };
}

export function resetBrowserRenderState(): void {
	dailyUsage = { utcDate: '', usedMs: 0, dailyExhausted: false };
	rateLimitedUntil = 0;
	queuedCount = 0;
	serialQueue = Promise.resolve();
	inFlightByUrl.clear();
	negativeHostCache.clear();
}

function canAttemptRender(hostname: string, cfg: BrowserRenderConfig, nowMs: number): boolean {
	if (isBrowserRenderHostNegative(hostname, nowMs)) return false;
	if (nowMs < rateLimitedUntil) return false;
	const usage = ensureDailyUsageCurrent(nowMs);
	const limitMs = cfg.dailyBrowserSeconds * 1000;
	if (usage.dailyExhausted || usage.usedMs >= limitMs) return false;
	return true;
}

async function passesDnsPublicCheck(hostname: string, skipDnsCheck: boolean): Promise<boolean> {
	if (skipDnsCheck || isPrivateIpAllowed()) return true;
	const host = normalizeHost(hostname);
	if (ipaddr.isValid(host)) return isPublicIpAddress(host);
	try {
		const records = await lookup(host, { all: true });
		if (records.length === 0) return false;
		return records.every(r => isPublicIpAddress(r.address));
	} catch {
		return false;
	}
}

function pickSafeFinalUrl(candidate: unknown, fallback: string): string {
	if (typeof candidate !== 'string' || candidate === '') return fallback;
	const parsed = validateBrowserRenderTargetUrl(candidate);
	return parsed !== null ? parsed.href : fallback;
}

async function executeRenderRequest(
	parsedTarget: URL,
	cfg: BrowserRenderConfig,
	nowFn: () => number,
	skipDnsCheck: boolean,
): Promise<BrowserRenderResult | null> {
	const nowMs = nowFn();
	if (!canAttemptRender(parsedTarget.hostname, cfg, nowMs)) return null;
	if (!(await passesDnsPublicCheck(parsedTarget.hostname, skipDnsCheck))) return null;

	const ts = nowFn();
	const sig = generateHmacSignature(cfg.secret, parsedTarget.href, ts);
	const endpoint = `${cfg.url.replace(/\/+$/, '')}/render?url=${encodeURIComponent(parsedTarget.href)}`;
	const abortController = new AbortController();

	let response: Got.Response<Uint8Array<ArrayBuffer>>;
	try {
		const req = got(endpoint, {
			method: 'GET',
			headers: {
				'x-summaly-sig': sig,
				'x-summaly-ts': String(ts),
			},
			timeout: { request: cfg.timeoutMs },
			retry: { limit: 0 },
			followRedirect: false,
			throwHttpErrors: false,
			responseType: 'buffer',
			http2: false,
			agent: getEffectiveAgent(),
			signal: abortController.signal,
		});

		req.on('downloadProgress', (progress: Got.Progress) => {
			if (progress.transferred > DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES && progress.percent !== 1) {
				abortController.abort(new Error('browser render response too large'));
			}
		});

		response = await req;
	} catch {
		return null;
	}

	if (response.rawBody.byteLength > DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES) {
		return null;
	}

	const rawText = Buffer.from(
		response.rawBody.buffer,
		response.rawBody.byteOffset,
		response.rawBody.byteLength,
	).toString('utf8');

	const afterNow = nowFn();
	const usage = ensureDailyUsageCurrent(afterNow);

	if (response.statusCode === 429) {
		let errorKind = '';
		let retryAfterSec: number | undefined;
		try {
			const parsed = JSON.parse(rawText) as { error?: unknown; retry_after_sec?: unknown };
			if (typeof parsed.error === 'string') errorKind = parsed.error;
			if (typeof parsed.retry_after_sec === 'number' && Number.isFinite(parsed.retry_after_sec)) {
				retryAfterSec = parsed.retry_after_sec;
			}
		} catch {
			// JSON パース不可時は一時的レート制限として扱う
		}
		if (errorKind === 'daily_limit_exceeded') {
			usage.dailyExhausted = true;
		} else {
			const rawCooldown = retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
			const clamped = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, rawCooldown));
			rateLimitedUntil = afterNow + clamped;
		}
		return null;
	}

	if (response.statusCode !== 200) {
		return null;
	}

	let payload: { status?: unknown; final_url?: unknown; head_html?: unknown; browser_ms?: unknown };
	try {
		payload = JSON.parse(rawText) as {
			status?: unknown;
			final_url?: unknown;
			head_html?: unknown;
			browser_ms?: unknown;
		};
	} catch {
		return null;
	}

	if (typeof payload.head_html !== 'string') {
		return null;
	}

	const browserMs = typeof payload.browser_ms === 'number' && Number.isFinite(payload.browser_ms) && payload.browser_ms > 0
		? Math.round(payload.browser_ms)
		: 0;
	usage.usedMs += browserMs;

	const status = typeof payload.status === 'number' && Number.isFinite(payload.status) ? payload.status : 200;
	const finalUrl = pickSafeFinalUrl(payload.final_url, parsedTarget.href);

	return {
		status,
		finalUrl,
		headHtml: payload.head_html,
		browserMs,
	};
}

/**
 * Browser Run Worker からメタデータ HTML を取得する。
 * Free プランのレート制限 (1 req/10s) を尊重して全リクエストを直列化し、同一 URL は in-flight 共有する。
 * 上限超過・429・通信失敗・URL ガード違反はすべて例外を投げず `null` で静かにスキップする。
 */
export async function fetchBrowserRenderHead(
	targetUrl: string,
	cfg: BrowserRenderConfig,
	options?: BrowserRenderFetchOptions,
): Promise<BrowserRenderResult | null> {
	if (!cfg.enabled || cfg.secret === '' || cfg.url === '') return null;
	const parsedTarget = validateBrowserRenderTargetUrl(targetUrl);
	if (parsedTarget === null) return null;

	const nowFn = options?.now ?? Date.now;
	const skipDnsCheck = options?.skipDnsCheck ?? false;
	if (!canAttemptRender(parsedTarget.hostname, cfg, nowFn())) return null;

	const key = parsedTarget.href;
	const existing = inFlightByUrl.get(key);
	if (existing !== undefined) {
		return await existing;
	}

	if (queuedCount >= MAX_QUEUE_DEPTH) {
		return null;
	}
	queuedCount++;

	let resolveTask!: (val: BrowserRenderResult | null) => void;
	const taskPromise = new Promise<BrowserRenderResult | null>((resolve) => {
		resolveTask = resolve;
	});
	inFlightByUrl.set(key, taskPromise);

	serialQueue = serialQueue.then(async () => {
		try {
			const res = await executeRenderRequest(parsedTarget, cfg, nowFn, skipDnsCheck);
			resolveTask(res);
		} catch {
			resolveTask(null);
		} finally {
			queuedCount = Math.max(0, queuedCount - 1);
			inFlightByUrl.delete(key);
		}
	});

	return await taskPromise;
}
