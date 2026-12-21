import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { debuglog } from 'node:util';
import got, * as Got from 'got';
import ipaddr from 'ipaddr.js';
import type { IPv4, IPv6 } from 'ipaddr.js';
import type { BrowserRenderNegativeRecord, BrowserRenderNegativeStore } from '@/utils/browser-render-negative-store.js';
import { getEffectiveAgent, isExternalAgentSet } from '@/utils/got.js';

export interface BrowserRenderConfig {
	enabled: boolean;
	url: string;
	secret: string;
	timeoutMs: number;
	dailyBrowserSeconds: number;
	fetchErrorDailyBrowserSeconds?: number;
}

/**
 * `thin`: 通常の経路の結果が薄かった / `fetch_error`: 通常の経路が取得エラーで終わった /
 * `direct`: 安定して救えるホストで、通常の経路を試さずに描画した (予算は取得エラー側から使う)
 */
export type BrowserRenderTrigger = 'thin' | 'fetch_error' | 'direct';

/** 直行するか、直行中に通常の経路を先に試すか (`probe`)、どちらでもないか */
export type BrowserRenderDirectMode = 'direct' | 'probe' | 'none';

export type BrowserRenderOutcome = 'rescued' | 'unrescuable' | 'failed' | 'skipped';

export type BrowserRenderFetchErrorSkipReason =
	| 'invalid_host'
	| 'negative_host'
	| 'fetch_error_first'
	| 'fetch_error_interval';

export type BrowserRenderFetchErrorDecision =
	| { allow: true }
	| { allow: false; reason: BrowserRenderFetchErrorSkipReason };

export type BrowserRenderAttemptSkipReason =
	| 'negative_host'
	| 'rate_limited'
	| 'daily_budget'
	| 'fetch_error_budget';

export type BrowserRenderFailureReason =
	| BrowserRenderFetchErrorSkipReason
	| BrowserRenderAttemptSkipReason
	| 'host_lock_wait_timeout'
	| 'invalid_target_url'
	| 'queue_full'
	| 'queue_wait_timeout'
	| 'skipped_before_execute'
	| 'job_timeout'
	| 'dns_timeout'
	| 'dns_rejected'
	| 'request_error'
	| 'response_too_large'
	| 'daily_limit_exceeded'
	| 'http_error'
	| 'invalid_json'
	| 'missing_head_html'
	| 'final_url_rejected'
	| 'unexpected_error';

/** 描画できたのに救えなかった理由 */
export type BrowserRenderUnrescuableReason = 'empty_head' | 'parse_failed' | 'no_summary' | 'thin_result' | 'no_rich_content';

export type BrowserRenderOutcomeReason =
	| BrowserRenderFailureReason
	| BrowserRenderUnrescuableReason
	| 'normal_path_recovered'
	| 'unknown';

/** 救えなかったときに、Worker が返した head の手がかり (head 本体と URL は出さない) */
export interface BrowserRenderHeadSummary {
	bytes: number;
	/** `<title>` の先頭 80 文字 */
	title: string;
	/** head にあった og タグ (title・description・image のうち) */
	og: string[];
}

export interface BrowserRenderOutcomeRecord {
	trigger: BrowserRenderTrigger;
	outcome: BrowserRenderOutcome;
	reason?: BrowserRenderOutcomeReason;
	status?: number;
	browserMs?: number;
	error?: string;
	shared?: boolean;
	/** 一致したプラグインの名前。一致なし、または名前のない外部プラグインなら付けない */
	plugin?: string;
	/** 直行中のホストで、通常の経路が戻ったかを先に確かめた要求 */
	probe?: boolean;
	/** 救えなかったときの head の手がかり */
	head?: BrowserRenderHeadSummary;
}

export interface BrowserRenderResult {
	status: number;
	finalUrl: string;
	headHtml: string;
	browserMs: number;
}

export interface BrowserRenderFailureLog {
	reason: BrowserRenderFailureReason;
	status?: number;
	error?: string;
	/** Worker への HTTP 要求を送出したあとの失敗かどうか */
	workerCalled?: boolean;
}

export interface BrowserRenderFetchOptions {
	now?: () => number;
	skipDnsCheck?: boolean;
	maxQueueWaitMs?: number;
	dnsTimeoutMs?: number;
	dnsLookup?: (hostname: string) => Promise<Array<{ address: string }>>;
	onFailureLog?: (info: BrowserRenderFailureLog) => void;
	trigger?: BrowserRenderTrigger;
}

export const DEFAULT_BROWSER_RENDER_TIMEOUT_MS = 15_000;
export const DEFAULT_BROWSER_RENDER_DAILY_SECONDS = 480;
export const DEFAULT_BROWSER_RENDER_FETCH_ERROR_DAILY_SECONDS = 180;
export const BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS = 10 * 60 * 1000;
export const BROWSER_RENDER_FETCH_ERROR_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;
/** 救えなかった回数ごとに TTL を 4 倍にする (1 日 → 4 日 → 16 日 → 上限 30 日)。 */
export const BROWSER_RENDER_UNRESCUABLE_TTL_FACTOR = 4;
export const MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES = 512 * 1024;
export const DEFAULT_BROWSER_RENDER_MAX_QUEUE_WAIT_MS = 3_000;
/** 取得エラーのあとの描画でこの回数続けて救えたら、Browser Run に直行する */
export const BROWSER_RENDER_DIRECT_ENTER_STREAK = 2;
/** 直行中でも、この間隔ごとに 1 件だけ通常の経路を先に試す */
export const BROWSER_RENDER_DIRECT_PROBE_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_BROWSER_RENDER_DNS_TIMEOUT_MS = 2_000;
export const MAX_BROWSER_RENDER_QUEUE_DEPTH = 3;

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 10_000;
const MIN_RATE_LIMIT_COOLDOWN_MS = 1_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 60_000;
const MAX_NEGATIVE_CACHE_ENTRIES = 2_000;

const debugLog = debuglog('summaly:browser-render');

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
	fetchErrorUsedMs: number;
	dailyExhausted: boolean;
}

let dailyUsage: DailyUsageState = {
	utcDate: '',
	usedMs: 0,
	fetchErrorUsedMs: 0,
	dailyExhausted: false,
};

let rateLimitedUntil = 0;
let queuedCount = 0;
let serialQueue: Promise<void> = Promise.resolve();
const inFlightByUrl = new Map<string, Promise<BrowserRenderResult | null>>();
const hostLocks = new Map<string, Promise<void>>();
interface CachedBrowserRenderNegativeRecord extends BrowserRenderNegativeRecord {
	tempExpiresAt: number;
}

/**
 * ホストごとのネガティブキャッシュ。期限が切れても `strikes` (救えなかった回数) は残し、
 * 次に救えなかったときの TTL の段階に使う。一時的な失敗の期限 (`tempExpiresAt`) はメモリ上だけ持ち、
 * 段階的 TTL (`expiresAt`) と分ける。件数は `MAX_NEGATIVE_CACHE_ENTRIES` で抑える。
 */
const NO_DIRECT_STATE = { rescueStreak: 0, directSince: null, normalProbeAt: null } as const;

const negativeHostCache = new Map<string, Readonly<CachedBrowserRenderNegativeRecord>>();
let negativeStore: BrowserRenderNegativeStore | null = null;
/**
 * ストアに行がなかったホスト。成功した要求のたびに SQLite を読まないため、件数を抑えて覚える。
 * 記録を書くときは `rememberNegativeRecord` が外すので、1 プロセスの中では古くならない
 */
const absentHostCache = new Set<string>();

function logFailure(info: BrowserRenderFailureLog, hook?: (info: BrowserRenderFailureLog) => void): void {
	const sanitized: BrowserRenderFailureLog = {
		reason: info.reason,
		...(info.status !== undefined ? { status: info.status } : {}),
		...(info.error !== undefined ? { error: info.error } : {}),
		...(info.workerCalled === true ? { workerCalled: true } : {}),
	};
	debugLog('skip reason=%s status=%s error=%s', sanitized.reason, sanitized.status ?? '-', sanitized.error ?? '-');
	hook?.(sanitized);
}

/**
 * 呼び出し元から失敗ログを出力する（対象 URL は含めない）。
 */
export function logBrowserRenderFailure(info: BrowserRenderFailureLog, hook?: (info: BrowserRenderFailureLog) => void): void {
	logFailure(info, hook);
}

function getUtcDateString(nowMs: number): string {
	return new Date(nowMs).toISOString().slice(0, 10);
}

function ensureDailyUsageCurrent(nowMs: number): DailyUsageState {
	const today = getUtcDateString(nowMs);
	if (dailyUsage.utcDate !== today) {
		dailyUsage = {
			utcDate: today,
			usedMs: 0,
			fetchErrorUsedMs: 0,
			dailyExhausted: false,
		};
	}
	return dailyUsage;
}

/**
 * Browser Run Worker 用の HMAC-SHA256 署名を生成する。
 * 対象 URL をクエリに載せず POST ボディで送るため、`${ts}\n` と生ボディバイト列に対して署名する。
 */
export function generateBrowserRenderSignature(secret: string, ts: number, rawBody: string | Uint8Array): string {
	const hmac = createHmac('sha256', secret);
	hmac.update(`${ts}\n`, 'utf8');
	hmac.update(rawBody);
	return hmac.digest('hex');
}

export function resolveFetchErrorLimitMs(cfg: BrowserRenderConfig): number {
	const raw = cfg.fetchErrorDailyBrowserSeconds;
	const seconds = raw !== undefined && Number.isFinite(raw) && raw >= 0
		? raw
		: Math.min(DEFAULT_BROWSER_RENDER_FETCH_ERROR_DAILY_SECONDS, cfg.dailyBrowserSeconds);
	return seconds * 1000;
}

/** 取得エラー側の予算と段階的 TTL を使う trigger か (直行は取得エラーの代わりに描画するので同じ扱いにする) */
function isFetchErrorSideTrigger(trigger: BrowserRenderTrigger): boolean {
	return trigger !== 'thin';
}

function addDailyUsageMs(nowMs: number, trigger: BrowserRenderTrigger, ms: number): void {
	if (!Number.isFinite(ms) || ms <= 0) return;
	const rounded = Math.round(ms);
	const usage = ensureDailyUsageCurrent(nowMs);
	usage.usedMs += rounded;
	if (isFetchErrorSideTrigger(trigger)) {
		usage.fetchErrorUsedMs += rounded;
	}
}

function extractBrowserMsFromText(rawText: string): number {
	try {
		const parsed = JSON.parse(rawText) as { browser_ms?: unknown };
		if (typeof parsed.browser_ms === 'number' && Number.isFinite(parsed.browser_ms) && parsed.browser_ms > 0) {
			return Math.round(parsed.browser_ms);
		}
	} catch {
		// JSON 以外の応答では経過時間を下限見積もりとして使う
	}
	return 0;
}

function resolveChargedBrowserMs(rawText: string | null, elapsedMs: number): number {
	if (rawText !== null) {
		const reported = extractBrowserMsFromText(rawText);
		if (reported > 0) return reported;
	}
	return Math.max(0, Math.round(elapsedMs));
}

function recordWorkerFailureNegative(
	hostname: string,
	nowMs: number,
	trigger: BrowserRenderTrigger,
	isQuotaUnavailable = false,
): void {
	if (!isQuotaUnavailable && isFetchErrorSideTrigger(trigger)) {
		// trigger を渡さず 1 日から伸ばす: Worker の失敗はブラウザ時間を使いきることがあり、描画できた結果の見送り (1 時間から) より重く扱う
		markBrowserRenderHostUnrescuable(hostname, nowMs);
		return;
	}
	markBrowserRenderHostNegative(hostname, nowMs, DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS);
}

export function isBrowserRenderFetchErrorEnabled(cfg: BrowserRenderConfig): boolean {
	return resolveFetchErrorLimitMs(cfg) > 0;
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
 * IP リテラルが public unicast か検証する（IPv4-mapped IPv6 展開・NAT64 / 6to4 / 予約域拒否を含む）。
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
			// ::/96 (unspecified / loopback / IPv4-compatible IPv6 含む)
			if (p[0] === 0 && p[1] === 0 && p[2] === 0 && p[3] === 0 && p[4] === 0 && p[5] === 0) {
				return false;
			}
			// 64:ff9b::/96 (NAT64 well-known) と 64:ff9b:1::/48 (NAT64 local-use)
			if (p[0] === 0x0064 && p[1] === 0xff9b && p[2] === 0 && p[3] === 0 && p[4] === 0 && p[5] === 0) {
				return false;
			}
			if (p[0] === 0x0064 && p[1] === 0xff9b && p[2] === 0x0001) {
				return false;
			}
			// 2001:10::/28 (ORCHID) と 2001:20::/28 (ORCHIDv2)
			if (p[0] === 0x2001 && ((p[1] & 0xfff0) === 0x0010 || (p[1] & 0xfff0) === 0x0020)) {
				return false;
			}
			// fec0::/10 (deprecated site-local)
			if ((p[0] & 0xffc0) === 0xfec0) {
				return false;
			}
		}
	} else {
		const o = (parsed as IPv4).octets;
		// 192.88.99.0/24 (6to4 relay anycast)
		if (o[0] === 192 && o[1] === 88 && o[2] === 99) {
			return false;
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

/**
 * 救えなかったホストを再起動後も覚えておくストアを登録する。登録したストアの close は呼び出し側の責任とする。
 * ストアはモジュールで 1 つだけで、1 プロセスから使う前提とする (複数プロセスで同じファイルを共有すると、
 * メモリ上の記録が優先されるため、ほかのプロセスが書いた回数を反映しない)。
 */
export function setBrowserRenderNegativeStore(store: BrowserRenderNegativeStore): void {
	negativeStore = store;
	absentHostCache.clear();
}

/** `store` がいま登録されているストアのときだけ外す。別の Fastify インスタンスのストアを外さないため。 */
export function clearBrowserRenderNegativeStore(store: BrowserRenderNegativeStore): void {
	if (negativeStore === store) negativeStore = null;
}

function lookupNegativeRecord(key: string): Readonly<CachedBrowserRenderNegativeRecord> | undefined {
	const cached = negativeHostCache.get(key);
	if (cached !== undefined) {
		// 参照のたびに末尾へ移し、よく当たる記録を追い出しにくくする
		negativeHostCache.delete(key);
		negativeHostCache.set(key, cached);
		return cached;
	}
	if (absentHostCache.has(key)) return undefined;
	const stored = negativeStore?.lookup(key) ?? null;
	if (stored === 'error') return undefined;
	if (stored == null) {
		if (negativeStore != null) {
			if (absentHostCache.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
				const oldest = absentHostCache.values().next().value;
				if (oldest !== undefined) absentHostCache.delete(oldest);
			}
			absentHostCache.add(key);
		}
		return undefined;
	}
	const hydrated: Readonly<CachedBrowserRenderNegativeRecord> = { ...stored, tempExpiresAt: 0 };
	rememberNegativeRecord(key, hydrated);
	return hydrated;
}

function rememberNegativeRecord(key: string, record: Readonly<CachedBrowserRenderNegativeRecord>): void {
	absentHostCache.delete(key);
	if (negativeHostCache.has(key)) {
		negativeHostCache.delete(key);
	} else if (negativeHostCache.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
		const oldest = negativeHostCache.keys().next().value;
		if (oldest !== undefined) negativeHostCache.delete(oldest);
	}
	negativeHostCache.set(key, record);
}

function isRecordNegative(record: Readonly<CachedBrowserRenderNegativeRecord> | undefined, nowMs: number): boolean {
	return record !== undefined && (nowMs < record.expiresAt || nowMs < record.tempExpiresAt);
}

export function isBrowserRenderHostNegative(hostname: string, nowMs = Date.now()): boolean {
	return isRecordNegative(lookupNegativeRecord(normalizeHost(hostname)), nowMs);
}

/**
 * Worker の失敗など、一時的な理由でホストを短時間外す。救えなかった回数は増やさず、ストアにも書かない。
 */
export function markBrowserRenderHostNegative(
	hostname: string,
	nowMs = Date.now(),
	ttlMs = DEFAULT_BROWSER_RENDER_FAILURE_NEGATIVE_TTL_MS,
): void {
	const key = normalizeHost(hostname);
	if (key === '') return;
	const existing = lookupNegativeRecord(key);
	rememberNegativeRecord(key, {
		expiresAt: existing?.expiresAt ?? 0,
		tempExpiresAt: Math.max(existing?.tempExpiresAt ?? 0, nowMs + ttlMs),
		strikes: existing?.strikes ?? 0,
		firstErrorAt: existing?.firstErrorAt ?? null,
		rescuedAt: existing?.rescuedAt ?? null,
		rescueStreak: existing?.rescueStreak ?? 0,
		directSince: existing?.directSince ?? null,
		normalProbeAt: existing?.normalProbeAt ?? null,
	});
}

/**
 * 取得エラー側 (`fetch_error`・`direct`) で初めて救えなかったときの見送り期間。
 * WAF が一時的に別のページ (チャレンジ画面など) を返すことがあるため、1 回目だけ短くする
 */
export const BROWSER_RENDER_FETCH_ERROR_FIRST_UNRESCUABLE_TTL_MS = 60 * 60 * 1000;

/** 救えなかった回数ごとの見送り期間。取得エラー側は 1 時間 → 1 日 → 4 日 → 16 日 → 30 日、thin は 1 日から */
function unrescuableTtlMs(strikes: number, trigger: BrowserRenderTrigger): number {
	const step = isFetchErrorSideTrigger(trigger) ? strikes - 1 : strikes;
	if (step <= 0) return BROWSER_RENDER_FETCH_ERROR_FIRST_UNRESCUABLE_TTL_MS;
	return Math.min(
		DEFAULT_BROWSER_RENDER_NEGATIVE_TTL_MS * BROWSER_RENDER_UNRESCUABLE_TTL_FACTOR ** (step - 1),
		MAX_BROWSER_RENDER_UNRESCUABLE_TTL_MS,
	);
}

/**
 * 描画しても中身が取れなかったホストを外す。救えなかった回数に応じて TTL を伸ばし、ストアにも書く。
 * 戻り値は設定した TTL (ミリ秒)。
 *
 * 回数を増やすのは、前の段階的 TTL の期限が切れているときだけにする。同じホストの URL がキューに並んで
 * 続けて描画されたとき、1 回の事象で TTL の段階が 2 段進まないようにするため。
 */
export function markBrowserRenderHostUnrescuable(
	hostname: string,
	nowMs = Date.now(),
	trigger: BrowserRenderTrigger = 'thin',
): number {
	const key = normalizeHost(hostname);
	if (key === '') return 0;
	const existing = lookupNegativeRecord(key);
	const stillActive = existing !== undefined && existing.strikes > 0 && nowMs < existing.expiresAt;
	if (stillActive) {
		// 1 プロセス内の通常の順序では通らず、SQLite の既存行に残った firstErrorAt を消すための防御
		if (existing.firstErrorAt !== null || existing.rescueStreak !== 0 || existing.directSince !== null) {
			const persisted: BrowserRenderNegativeRecord = {
				expiresAt: existing.expiresAt,
				strikes: existing.strikes,
				firstErrorAt: null,
				rescuedAt: existing.rescuedAt,
				...NO_DIRECT_STATE,
			};
			rememberNegativeRecord(key, { ...persisted, tempExpiresAt: existing.tempExpiresAt });
			negativeStore?.put(key, persisted, nowMs);
		}
		return existing.expiresAt - nowMs;
	}
	const strikes = (existing?.strikes ?? 0) + 1;
	const ttlMs = unrescuableTtlMs(strikes, trigger);
	const persisted: BrowserRenderNegativeRecord = {
		expiresAt: Math.max(existing?.expiresAt ?? 0, nowMs + ttlMs),
		strikes,
		firstErrorAt: null,
		rescuedAt: existing?.rescuedAt ?? null,
		...NO_DIRECT_STATE,
	};
	rememberNegativeRecord(key, { ...persisted, tempExpiresAt: existing?.tempExpiresAt ?? 0 });
	negativeStore?.put(key, persisted, nowMs);
	if (existing?.directSince != null) debugLog('direct render stopped: unrescuable');
	debugLog('unrescuable host strikes=%d ttl_ms=%d', strikes, ttlMs);
	return ttlMs;
}

/**
 * 描画で救えたホストの「救えなかった回数」を 0 に戻し、救済済み時刻を記録する。
 * 期限は残す: 同じホストのほかの URL が並行して救えなかった場合に、その期限まで消して描画を再開しないため。
 *
 * 取得エラーのあとの描画 (`fetch_error`) で救えたときは続けて救えた回数を増やし、
 * `BROWSER_RENDER_DIRECT_ENTER_STREAK` に届いたら直行を始める。thin と直行の描画は回数を変えない。
 */
export function recordBrowserRenderRescue(hostname: string, trigger: BrowserRenderTrigger, nowMs = Date.now()): void {
	const key = normalizeHost(hostname);
	if (key === '') return;
	const existing = lookupNegativeRecord(key);
	const expiresAt = existing !== undefined && nowMs < existing.expiresAt ? existing.expiresAt : 0;
	const tempExpiresAt = existing !== undefined && nowMs < existing.tempExpiresAt ? existing.tempExpiresAt : 0;
	const prevStreak = existing?.rescueStreak ?? 0;
	// 直行の描画は回数を変えない: probe の成功で直行をやめた直後に、並行していた直行の描画が返って直行へ戻らないため
	const rescueStreak = trigger === 'fetch_error' ? prevStreak + 1 : prevStreak;
	let directSince = existing?.directSince ?? null;
	if (directSince === null && rescueStreak >= BROWSER_RENDER_DIRECT_ENTER_STREAK) {
		directSince = nowMs;
		debugLog('direct render started streak=%d', rescueStreak);
	}
	const persisted: BrowserRenderNegativeRecord = {
		expiresAt,
		strikes: 0,
		firstErrorAt: null,
		rescuedAt: nowMs,
		rescueStreak,
		directSince,
		normalProbeAt: directSince === null ? null : existing?.normalProbeAt ?? null,
	};
	rememberNegativeRecord(key, { ...persisted, tempExpiresAt });
	negativeStore?.put(key, persisted, nowMs);
}

/** thin のあとの描画で救えたときと同じ更新をする (続けて救えた回数は変えない) */
export function clearBrowserRenderHostStrikes(hostname: string, nowMs = Date.now()): void {
	recordBrowserRenderRescue(hostname, 'thin', nowMs);
}

/**
 * 通常の経路 (プラグインまたは汎用) が薄くない結果を返したとき、続けて救えた回数と直行の状態を消す。
 * 記録のないホストでは何も書かない。
 */
export function recordBrowserRenderNormalSuccess(hostname: string, nowMs = Date.now()): void {
	const key = normalizeHost(hostname);
	if (key === '') return;
	const existing = lookupNegativeRecord(key);
	if (existing === undefined || (existing.rescueStreak === 0 && existing.directSince === null)) return;
	if (existing.directSince !== null) debugLog('direct render stopped: normal path recovered');
	const persisted: BrowserRenderNegativeRecord = {
		expiresAt: existing.expiresAt,
		strikes: existing.strikes,
		firstErrorAt: existing.firstErrorAt,
		rescuedAt: existing.rescuedAt,
		...NO_DIRECT_STATE,
	};
	rememberNegativeRecord(key, { ...persisted, tempExpiresAt: existing.tempExpiresAt });
	negativeStore?.put(key, persisted, nowMs);
}

/**
 * このホストの要求を Browser Run に直行させるか。直行中で、前回通常の経路を試してから
 * `BROWSER_RENDER_DIRECT_PROBE_INTERVAL_MS` たっていれば、`probe` を返して試した時刻を先に記録する
 * (並行する要求は `direct` になり、通常の経路を試すのは 1 件だけになる)。ネガティブキャッシュ中は `none`。
 */
export function shouldRenderDirect(hostname: string, nowMs = Date.now()): BrowserRenderDirectMode {
	const key = normalizeHost(hostname);
	if (key === '') return 'none';
	const existing = lookupNegativeRecord(key);
	if (existing === undefined || existing.directSince === null) return 'none';
	if (isRecordNegative(existing, nowMs)) return 'none';
	const lastNormalAt = existing.normalProbeAt ?? existing.directSince;
	if (nowMs - lastNormalAt < BROWSER_RENDER_DIRECT_PROBE_INTERVAL_MS) return 'direct';
	const persisted: BrowserRenderNegativeRecord = {
		expiresAt: existing.expiresAt,
		strikes: existing.strikes,
		firstErrorAt: existing.firstErrorAt,
		rescuedAt: existing.rescuedAt,
		rescueStreak: existing.rescueStreak,
		directSince: existing.directSince,
		normalProbeAt: nowMs,
	};
	rememberNegativeRecord(key, { ...persisted, tempExpiresAt: existing.tempExpiresAt });
	negativeStore?.put(key, persisted, nowMs);
	return 'probe';
}

/**
 * 取得エラーが起きたホストを記録し、今回の失敗で Browser Run を試行してよいか返す。
 * 単発ホストで枠を消費しないよう、未救済ホストは初回失敗から一定間隔以上空いた 2 回目以降のみ許可する。
 * `firstErrorRenders` (`browserRenderOnFetchError` を宣言したプラグインの URL) は 1 回目から許可する。
 */
export function recordBrowserRenderFetchError(
	hostname: string,
	nowMs = Date.now(),
	options?: { firstErrorRenders?: boolean },
): BrowserRenderFetchErrorDecision {
	const key = normalizeHost(hostname);
	if (key === '') return { allow: false, reason: 'invalid_host' };
	const existing = lookupNegativeRecord(key);
	if (isRecordNegative(existing, nowMs)) return { allow: false, reason: 'negative_host' };
	if (existing?.rescuedAt != null || options?.firstErrorRenders === true) return { allow: true };

	const firstErrorAt = existing?.firstErrorAt ?? null;
	if (firstErrorAt === null || nowMs - firstErrorAt >= BROWSER_RENDER_FETCH_ERROR_WINDOW_MS) {
		const persisted: BrowserRenderNegativeRecord = {
			expiresAt: existing?.expiresAt ?? 0,
			strikes: existing?.strikes ?? 0,
			firstErrorAt: nowMs,
			rescuedAt: null,
			rescueStreak: existing?.rescueStreak ?? 0,
			directSince: existing?.directSince ?? null,
			normalProbeAt: existing?.normalProbeAt ?? null,
		};
		rememberNegativeRecord(key, { ...persisted, tempExpiresAt: existing?.tempExpiresAt ?? 0 });
		negativeStore?.put(key, persisted, nowMs);
		return { allow: false, reason: 'fetch_error_first' };
	}
	// 10 分未満の連続失敗で firstErrorAt を上書きすると、毎分失敗するホストが永遠に 2 回目へ到達しない
	if (nowMs - firstErrorAt < BROWSER_RENDER_FETCH_ERROR_MIN_INTERVAL_MS) {
		return { allow: false, reason: 'fetch_error_interval' };
	}
	return { allow: true };
}

export function getBrowserRenderDailyUsage(nowMs = Date.now()): DailyUsageState {
	return { ...ensureDailyUsageCurrent(nowMs) };
}

export function resetBrowserRenderState(): void {
	dailyUsage = { utcDate: '', usedMs: 0, fetchErrorUsedMs: 0, dailyExhausted: false };
	rateLimitedUntil = 0;
	queuedCount = 0;
	serialQueue = Promise.resolve();
	inFlightByUrl.clear();
	hostLocks.clear();
	negativeHostCache.clear();
	absentHostCache.clear();
}

/**
 * ホスト単位の排他ロックを取得して `fn` を実行する。
 * 同じホストで先行処理が進行中なら完了を待ち、`waitTimeoutMs` を超えたら `fn` を実行せず `null` を返す。
 * 例外やタイムアウトが起きても先行処理の完了後に必ずロックを解放し、他ホストの処理はブロックしない。
 */
export async function withBrowserRenderHostLock<T>(
	hostname: string,
	waitTimeoutMs: number,
	fn: () => Promise<T>,
	onTimeout?: () => void,
): Promise<T | null> {
	const key = normalizeHost(hostname);
	if (key === '') return await fn();

	const prev = hostLocks.get(key);
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const tail = prev !== undefined ? prev.then(() => current) : current;
	hostLocks.set(key, tail);

	const cleanupTail = (): void => {
		if (hostLocks.get(key) === tail) {
			hostLocks.delete(key);
		}
	};

	if (prev !== undefined) {
		if (waitTimeoutMs <= 0) {
			release();
			void tail.finally(cleanupTail);
			onTimeout?.();
			return null;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const acquired = await Promise.race([
			prev.then(() => true),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), waitTimeoutMs);
			}),
		]);
		if (timer !== undefined) clearTimeout(timer);
		if (!acquired) {
			// タイムアウトした待機者は即座に自分のスロットを解放し、先行完了後に後続へ引き継ぐ
			release();
			void tail.finally(cleanupTail);
			onTimeout?.();
			return null;
		}
	}

	try {
		return await fn();
	} finally {
		release();
		cleanupTail();
	}
}

function canAttemptRender(
	hostname: string,
	cfg: BrowserRenderConfig,
	nowMs: number,
	trigger: BrowserRenderTrigger,
): BrowserRenderAttemptSkipReason | null {
	if (isBrowserRenderHostNegative(hostname, nowMs)) return 'negative_host';
	if (nowMs < rateLimitedUntil) return 'rate_limited';
	const usage = ensureDailyUsageCurrent(nowMs);
	const limitMs = cfg.dailyBrowserSeconds * 1000;
	if (usage.dailyExhausted || usage.usedMs >= limitMs) return 'daily_budget';
	if (isFetchErrorSideTrigger(trigger)) {
		const errorLimitMs = resolveFetchErrorLimitMs(cfg);
		if (errorLimitMs === 0 || usage.fetchErrorUsedMs >= errorLimitMs) return 'fetch_error_budget';
	}
	return null;
}

async function checkDnsPublicWithTimeout(
	hostname: string,
	skipDnsCheck: boolean,
	timeoutMs: number,
	customLookup?: (host: string) => Promise<Array<{ address: string }>>,
): Promise<'ok' | 'timeout' | 'rejected'> {
	if (skipDnsCheck || isPrivateIpAllowed()) return 'ok';
	const host = normalizeHost(hostname);
	if (ipaddr.isValid(host)) {
		return isPublicIpAddress(host) ? 'ok' : 'rejected';
	}
	if (timeoutMs <= 0) return 'timeout';

	let timer: ReturnType<typeof setTimeout> | undefined;
	const lookupPromise = (customLookup ?? (h => lookup(h, { all: true })))(host)
		.then((records) => {
			if (records.length === 0) return 'rejected' as const;
			return records.every(r => isPublicIpAddress(r.address)) ? 'ok' as const : 'rejected' as const;
		})
		.catch(() => 'rejected' as const);

	const timeoutPromise = new Promise<'timeout'>((resolve) => {
		timer = setTimeout(() => resolve('timeout'), timeoutMs);
	});

	try {
		return await Promise.race([lookupPromise, timeoutPromise]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function extractErrorField(rawText: string): string | undefined {
	try {
		const parsed = JSON.parse(rawText) as { error?: unknown };
		return typeof parsed.error === 'string' && parsed.error !== '' ? parsed.error : undefined;
	} catch {
		return undefined;
	}
}

async function executeRenderRequest(
	parsedTarget: URL,
	cfg: BrowserRenderConfig,
	jobDeadline: number,
	nowFn: () => number,
	options?: BrowserRenderFetchOptions,
): Promise<BrowserRenderResult | null> {
	const skipDnsCheck = options?.skipDnsCheck ?? false;
	const dnsTimeoutMs = options?.dnsTimeoutMs ?? DEFAULT_BROWSER_RENDER_DNS_TIMEOUT_MS;
	const logHook = options?.onFailureLog;
	const trigger: BrowserRenderTrigger = options?.trigger ?? 'thin';

	const beforeDnsNow = nowFn();

	const remainingBeforeDns = jobDeadline - beforeDnsNow;
	if (remainingBeforeDns <= 0) {
		logFailure({ reason: 'job_timeout' }, logHook);
		return null;
	}

	const dnsResult = await checkDnsPublicWithTimeout(
		parsedTarget.hostname,
		skipDnsCheck,
		Math.min(dnsTimeoutMs, remainingBeforeDns),
		options?.dnsLookup,
	);
	if (dnsResult !== 'ok') {
		logFailure({ reason: dnsResult === 'timeout' ? 'dns_timeout' : 'dns_rejected' }, logHook);
		return null;
	}

	const ts = nowFn();
	const remainingForHttp = jobDeadline - ts;
	if (remainingForHttp <= 0) {
		logFailure({ reason: 'job_timeout' }, logHook);
		return null;
	}

	const bodyBytes = Buffer.from(JSON.stringify({ url: parsedTarget.href }), 'utf8');
	const sig = generateBrowserRenderSignature(cfg.secret, ts, bodyBytes);
	const endpoint = `${cfg.url.replace(/\/+$/, '')}/render`;
	const abortController = new AbortController();
	const deadlineTimer = setTimeout(() => {
		abortController.abort(new Error('browser render deadline exceeded'));
	}, remainingForHttp);

	const reqStartedAt = Date.now();
	let response: Got.Response<Uint8Array<ArrayBuffer>>;
	try {
		const req = got(endpoint, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'content-length': String(bodyBytes.byteLength),
				'x-summaly-sig': sig,
				'x-summaly-ts': String(ts),
			},
			body: bodyBytes,
			timeout: { request: remainingForHttp },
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
		const failNow = nowFn();
		const elapsedMs = Math.max(0, Date.now() - reqStartedAt);
		addDailyUsageMs(failNow, trigger, elapsedMs);
		recordWorkerFailureNegative(parsedTarget.hostname, failNow, trigger);
		logFailure({ reason: 'request_error', workerCalled: true }, logHook);
		return null;
	} finally {
		clearTimeout(deadlineTimer);
	}

	const afterNow = nowFn();
	const elapsedMs = Math.max(0, Date.now() - reqStartedAt);
	if (response.rawBody.byteLength > DEFAULT_BROWSER_RENDER_MAX_RESPONSE_BYTES) {
		addDailyUsageMs(afterNow, trigger, elapsedMs);
		recordWorkerFailureNegative(parsedTarget.hostname, afterNow, trigger);
		logFailure({ reason: 'response_too_large', status: response.statusCode, workerCalled: true }, logHook);
		return null;
	}

	const rawText = Buffer.from(
		response.rawBody.buffer,
		response.rawBody.byteOffset,
		response.rawBody.byteLength,
	).toString('utf8');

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
			logFailure({ reason: 'daily_limit_exceeded', status: 429, error: errorKind, workerCalled: true }, logHook);
		} else {
			const rawCooldown = retryAfterSec !== undefined ? retryAfterSec * 1000 : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
			const clamped = Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.max(MIN_RATE_LIMIT_COOLDOWN_MS, rawCooldown));
			rateLimitedUntil = afterNow + clamped;
			logFailure({ reason: 'rate_limited', status: 429, error: errorKind || undefined, workerCalled: true }, logHook);
		}
		return null;
	}

	if (response.statusCode !== 200) {
		const errorKind = extractErrorField(rawText);
		const isQuotaUnavailable = response.statusCode === 503 && errorKind === 'quota_unavailable';
		if (!isQuotaUnavailable) {
			addDailyUsageMs(afterNow, trigger, resolveChargedBrowserMs(rawText, elapsedMs));
		}
		recordWorkerFailureNegative(parsedTarget.hostname, afterNow, trigger, isQuotaUnavailable);
		logFailure({ reason: 'http_error', status: response.statusCode, error: errorKind, workerCalled: true }, logHook);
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
		addDailyUsageMs(afterNow, trigger, elapsedMs);
		recordWorkerFailureNegative(parsedTarget.hostname, afterNow, trigger);
		logFailure({ reason: 'invalid_json', status: response.statusCode, workerCalled: true }, logHook);
		return null;
	}

	const browserMs = resolveChargedBrowserMs(rawText, elapsedMs);
	addDailyUsageMs(afterNow, trigger, browserMs);

	if (typeof payload.head_html !== 'string') {
		recordWorkerFailureNegative(parsedTarget.hostname, afterNow, trigger);
		logFailure({ reason: 'missing_head_html', status: response.statusCode, workerCalled: true }, logHook);
		return null;
	}

	// Worker が返した final_url が非空で検証に失敗した場合、本文ごと破棄する
	let finalUrl = parsedTarget.href;
	if (typeof payload.final_url === 'string' && payload.final_url.trim() !== '') {
		const validatedFinal = validateBrowserRenderTargetUrl(payload.final_url);
		if (validatedFinal === null) {
			recordWorkerFailureNegative(parsedTarget.hostname, afterNow, trigger);
			logFailure({ reason: 'final_url_rejected', status: response.statusCode, workerCalled: true }, logHook);
			return null;
		}
		finalUrl = validatedFinal.href;
	}

	const status = typeof payload.status === 'number' && Number.isFinite(payload.status) ? payload.status : 200;

	return {
		status,
		finalUrl,
		headHtml: payload.head_html,
		browserMs,
	};
}

/**
 * Browser Run Worker からメタデータ HTML を取得する。
 * 全リクエストを直列化し、キュー待ち時間上限とジョブ全体タイムアウトを強制する。
 * 上限超過・429・通信失敗・URL ガード違反はすべて例外を投げず `null` で静かにスキップする。
 */
export async function fetchBrowserRenderHead(
	targetUrl: string,
	cfg: BrowserRenderConfig,
	options?: BrowserRenderFetchOptions,
): Promise<BrowserRenderResult | null> {
	if (!cfg.enabled || cfg.secret === '' || cfg.url === '') return null;
	const parsedTarget = validateBrowserRenderTargetUrl(targetUrl);
	if (parsedTarget === null) {
		logFailure({ reason: 'invalid_target_url' }, options?.onFailureLog);
		return null;
	}

	const nowFn = options?.now ?? Date.now;
	const trigger: BrowserRenderTrigger = options?.trigger ?? 'thin';
	const enqueuedAt = nowFn();
	const skipReason = canAttemptRender(parsedTarget.hostname, cfg, enqueuedAt, trigger);
	if (skipReason !== null) {
		logFailure({ reason: skipReason }, options?.onFailureLog);
		return null;
	}

	const key = parsedTarget.href;
	const existing = inFlightByUrl.get(key);
	if (existing !== undefined) {
		return await existing;
	}

	if (queuedCount >= MAX_BROWSER_RENDER_QUEUE_DEPTH) {
		logFailure({ reason: 'queue_full' }, options?.onFailureLog);
		return null;
	}
	queuedCount++;

	const maxQueueWaitMs = Math.min(
		options?.maxQueueWaitMs ?? DEFAULT_BROWSER_RENDER_MAX_QUEUE_WAIT_MS,
		cfg.timeoutMs,
	);
	const jobDeadline = enqueuedAt + cfg.timeoutMs;

	let settled = false;
	let cancelled = false;
	let released = false;
	let waitTimer: ReturnType<typeof setTimeout> | undefined;
	let resolveTask!: (val: BrowserRenderResult | null) => void;

	const taskPromise = new Promise<BrowserRenderResult | null>((resolve) => {
		resolveTask = resolve;
	});
	inFlightByUrl.set(key, taskPromise);

	const cleanupSlot = (): void => {
		if (waitTimer !== undefined) {
			clearTimeout(waitTimer);
			waitTimer = undefined;
		}
		if (!released) {
			released = true;
			queuedCount = Math.max(0, queuedCount - 1);
			inFlightByUrl.delete(key);
		}
	};

	const finish = (val: BrowserRenderResult | null): void => {
		if (settled) return;
		settled = true;
		cleanupSlot();
		resolveTask(val);
	};

	waitTimer = setTimeout(() => {
		if (settled) return;
		cancelled = true;
		logFailure({ reason: 'queue_wait_timeout' }, options?.onFailureLog);
		finish(null);
	}, maxQueueWaitMs);

	serialQueue = serialQueue.then(async () => {
		if (cancelled || settled) return;
		// 実行開始時点では待ち時間タイマーを解除し、以後はジョブ全体締切で制御する
		if (waitTimer !== undefined) {
			clearTimeout(waitTimer);
			waitTimer = undefined;
		}
		const beforeExecSkip = canAttemptRender(parsedTarget.hostname, cfg, nowFn(), trigger);
		if (beforeExecSkip !== null) {
			logFailure({ reason: 'skipped_before_execute', error: beforeExecSkip }, options?.onFailureLog);
			finish(null);
			return;
		}
		try {
			const res = await executeRenderRequest(parsedTarget, cfg, jobDeadline, nowFn, options);
			finish(res);
		} catch {
			logFailure({ reason: 'unexpected_error' }, options?.onFailureLog);
			finish(null);
		}
	});

	return await taskPromise;
}
