/**
 * TOML ベースの設定ファイル loader。
 *
 * `parseTomlConfig(path)` で TOML を読み、`SummalyOptions` と `[server]` 設定にマッピングする。
 * 不正値・未知キーは起動時に `ConfigError` / `TypeError` / `RangeError` で fail-fast する。
 * スキーマ詳細は `config.example.toml` 参照。
 */

import { readFileSync } from 'node:fs';
import ipaddr from 'ipaddr.js';
import { parse as parseToml } from 'smol-toml';
import type { SummalyOptions } from '../src/index.js';
import { DEFAULT_FALLBACK_RETRY_CATEGORIES } from '../src/utils/got.js';
import { DEFAULT_PROXY_TIMEOUT_MS, resolveProxySecret } from '../src/utils/proxy-fallback.js';
import {
	DEFAULT_CURL_CFFI_IMPERSONATE,
	DEFAULT_CURL_CFFI_TIMEOUT_MS,
	resolveCurlCffiDaemonSecret,
} from '../src/utils/curl-cffi-fetch.js';
import {
	DEFAULT_HOME_RELAY_IMPERSONATE,
	DEFAULT_HOME_RELAY_TIMEOUT_MS,
	isAllowedHomeRelayUrl,
	resolveHomeRelaySecret,
} from '../src/utils/home-relay.js';
import {
	DEFAULT_BROWSER_RENDER_DAILY_SECONDS,
	DEFAULT_BROWSER_RENDER_FETCH_ERROR_DAILY_SECONDS,
	DEFAULT_BROWSER_RENDER_TIMEOUT_MS,
	isPublicIpAddress,
	resolveBrowserRenderSecret,
} from '../src/utils/browser-render-fallback.js';
import { FACEBOOK_BOT_UA } from '../src/utils/user-agents.js';

export interface ServerOptions {
	host?: string;
	port?: number;
}

export interface ParsedConfig {
	server: ServerOptions;
	summaly: SummalyOptions;
}

class ConfigError extends Error {
	override readonly name = 'ConfigError';
}

type Toml = unknown;

function isObject(v: Toml): v is Record<string, Toml> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function expectTable(v: Toml, section: string): Record<string, Toml> {
	if (!isObject(v)) {
		throw new TypeError(`config: \`[${section}]\` must be a table`);
	}
	return v;
}

function readBoolean(obj: Record<string, Toml>, prop: string, key: string): boolean | undefined {
	const v = obj[prop];
	if (v === undefined) return undefined;
	if (typeof v !== 'boolean') {
		throw new TypeError(`config: \`${key}\` must be a boolean, got ${typeof v}`);
	}
	return v;
}

function readString(obj: Record<string, Toml>, prop: string, key: string): string | undefined {
	const v = obj[prop];
	if (v === undefined) return undefined;
	if (typeof v !== 'string') {
		throw new TypeError(`config: \`${key}\` must be a string, got ${typeof v}`);
	}
	return v;
}

function readNonEmptyString(obj: Record<string, Toml>, prop: string, key: string, detail?: string): string | undefined {
	const raw = readString(obj, prop, key);
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (trimmed === '') {
		throw new RangeError(detail ?? `config: \`${key}\` must not be empty when specified`);
	}
	return trimmed;
}

function readNumber(obj: Record<string, Toml>, prop: string, key: string): number | undefined {
	const v = obj[prop];
	if (v === undefined) return undefined;
	if (typeof v !== 'number') {
		throw new TypeError(`config: \`${key}\` must be a number, got ${typeof v}`);
	}
	return v;
}

function readNonNegativeNumber(obj: Record<string, Toml>, prop: string, key: string): number | undefined {
	const v = readNumber(obj, prop, key);
	if (v === undefined) return undefined;
	if (!Number.isFinite(v) || v < 0) {
		throw new RangeError(`config: \`${key}\` must be a non-negative finite number, got ${v}`);
	}
	return v;
}

function readPositiveInteger(obj: Record<string, Toml>, prop: string, key: string): number | undefined {
	const v = readNumber(obj, prop, key);
	if (v === undefined) return undefined;
	if (!Number.isInteger(v) || v < 1) {
		throw new RangeError(`config: \`${key}\` must be a positive integer, got ${v}`);
	}
	return v;
}

function readNonNegativeInteger(obj: Record<string, Toml>, prop: string, key: string): number | undefined {
	const v = readNumber(obj, prop, key);
	if (v === undefined) return undefined;
	if (!Number.isInteger(v) || v < 0) {
		throw new RangeError(`config: \`${key}\` must be a non-negative integer, got ${v}`);
	}
	return v;
}

function readStringArray(obj: Record<string, Toml>, prop: string, key: string): string[] | undefined {
	const v = obj[prop];
	if (v === undefined) return undefined;
	if (!Array.isArray(v) || !v.every((item): item is string => typeof item === 'string')) {
		throw new TypeError(`config: \`${key}\` must be an array of strings`);
	}
	return v;
}

/**
 * セクション内の未知キーを起動失敗で検出する（smol-toml は未知キーをサイレント無視するため）。
 */
function expectKnownKeys(obj: Record<string, Toml>, allowed: readonly string[], path: string): void {
	for (const k of Object.keys(obj)) {
		if (!allowed.includes(k)) {
			throw new RangeError(
				`config: unknown key '${path}.${k}'. valid keys: ${allowed.join(', ')}. `
				+ `(削除/移動された可能性があります — DEPRECATED.md を参照してください)`,
			);
		}
	}
}

const DEFAULT_PARSE_FAILURE_LOG_JSONL_PATH = './data/parse-failures.jsonl';
const DEFAULT_PARSE_FAILURE_LOG_BLOCKED_JSONL_PATH = './data/parse-failures-blocked.jsonl';

const TOP_LEVEL_KEYS = ['server', 'summaly', 'scraping', 'plugins', 'diagnostics', 'embed'] as const;
const SERVER_KEYS = ['host', 'port'] as const;
const EMBED_KEYS = ['enabled', 'publicUrl', 'frameAncestors'] as const;
const SCRAPING_KEYS = ['fallback', 'proxy', 'curl_cffi', 'home_relay', 'browser_render', 'strategy_cache'] as const;
const SCRAPING_FALLBACK_KEYS = ['enabled', 'userAgent', 'hedgedThresholdMs', 'hedgeSuppressTtlMs'] as const;
const SCRAPING_PROXY_KEYS = ['enabled', 'url', 'secret', 'timeoutMs', 'startupCheck'] as const;
const SCRAPING_CURL_CFFI_KEYS = [
	'enabled', 'projectDir', 'uvPath', 'impersonate', 'timeoutMs',
	'daemonUrl', 'socketPath', 'daemonSecret',
] as const;
const SCRAPING_HOME_RELAY_KEYS = [
	'enabled', 'url', 'secret', 'timeoutMs', 'impersonate', 'onlyOnFallback',
] as const;
const SCRAPING_BROWSER_RENDER_KEYS = [
	'enabled', 'url', 'secret', 'timeoutMs', 'dailyBrowserSeconds', 'fetchErrorDailyBrowserSeconds',
] as const;
const SCRAPING_STRATEGY_CACHE_KEYS = [
	'enabled', 'bootstrapPath', 'runtimePath', 'maxEntries', 'consecutiveFailureThreshold', 'compactionThreshold',
] as const;
const SUMMALY_KEYS = [
	'userAgent', 'contentLengthRequired', 'useRange', 'responseTimeout', 'operationTimeout', 'contentLengthLimit',
	'cache', 'pdf',
] as const;
const SUMMALY_CACHE_KEYS = [
	'maxAge', 'errorMaxAge', 'inMemory', 'inMemoryMaxEntries', 'inFlightDedup',
	'sqlitePath', 'sqliteMaxEntries',
] as const;
const SUMMALY_PDF_KEYS = ['enabled'] as const;
const DIAGNOSTICS_KEYS = [
	'parseFailureLog',
	'parseFailureLogMaxGroups',
	'parseFailureLogSamplesPerGroup',
	'parseFailureLogJsonlPath',
	'parseFailureLogJsonlMaxBytes',
	'parseFailureLogBlockedJsonlPath',
	'parseFailureLogBlockedJsonlMaxBytes',
] as const;

/**
 * TOML 文字列をパースし、検証済みの `SummalyOptions` + `ServerOptions` を返す。
 * テストから直接呼べるよう、ファイル I/O は分離する（`parseTomlConfig` がラッパー）。
 */
export function parseTomlConfigString(toml: string): ParsedConfig {
	let parsed: Toml;
	try {
		parsed = parseToml(toml);
	} catch (e) {
		throw new ConfigError(`config: TOML parse error: ${e instanceof Error ? e.message : String(e)}`);
	}
	if (!isObject(parsed)) {
		throw new ConfigError('config: top-level must be a TOML table');
	}

	expectKnownKeys(parsed, TOP_LEVEL_KEYS, '');

	const server = parseServerSection(parsed.server);
	const summaly = parseSummalySection(parsed.summaly, parsed.plugins, parsed.diagnostics);
	parseScrapingSection(parsed.scraping, summaly);
	parseEmbedSection(parsed.embed, summaly);

	return { server, summaly };
}

function parseServerSection(raw: Toml): ServerOptions {
	if (raw === undefined) return {};
	const t = expectTable(raw, 'server');
	expectKnownKeys(t, SERVER_KEYS, 'server');

	const out: ServerOptions = {};
	const host = readNonEmptyString(
		t,
		'host',
		'server.host',
		'config: `server.host` must not be empty (use "127.0.0.1" or "0.0.0.0" explicitly)',
	);
	if (host !== undefined) out.host = host;

	const port = readNumber(t, 'port', 'server.port');
	if (port !== undefined) {
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new RangeError(`config: \`server.port\` must be an integer in [1, 65535], got ${port}`);
		}
		out.port = port;
	}
	return out;
}

/**
 * `[embed]` セクションを処理し、`SummalyOptions.embedBaseUrl` / `embedConfig` にマップする。
 * `allowedPlugins` は `src/index.ts` 側で `renderEmbed` 実装 × `[plugins].allowed` から auto-fill される。
 */
function parseEmbedSection(rawEmbed: Toml, summaly: SummalyOptions): void {
	if (rawEmbed === undefined) return;
	const t = expectTable(rawEmbed, 'embed');
	expectKnownKeys(t, EMBED_KEYS, 'embed');

	const enabled = readBoolean(t, 'enabled', 'embed.enabled') ?? true;
	if (!enabled) {
		summaly.embedConfig = { enabled: false, allowedPlugins: [], frameAncestors: [] };
		return;
	}

	let frameAncestors: string[] = ['*'];
	const rawAncestors = readStringArray(t, 'frameAncestors', 'embed.frameAncestors');
	if (rawAncestors !== undefined) {
		if (rawAncestors.length === 0) {
			throw new RangeError('config: `embed.frameAncestors` must not be empty (use ["*"] explicitly for 全許可)');
		}
		// CSP ヘッダインジェクション防御: 各要素を厳格な origin-only (`origin === parsed.origin`) で検証
		for (const origin of rawAncestors) {
			if (origin === '*' || origin === '\'self\'' || origin === '\'none\'') continue;
			let parsed: URL;
			try {
				parsed = new URL(origin);
			} catch {
				throw new RangeError(`config: \`embed.frameAncestors\` contains invalid value "${origin}" (must be a URL, "*", "'self'", or "'none'")`);
			}
			if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
				throw new RangeError(`config: \`embed.frameAncestors\` "${origin}" must use http(s): scheme`);
			}
			if (origin !== parsed.origin) {
				throw new RangeError(`config: \`embed.frameAncestors\` "${origin}" must be origin only (no path / query / fragment / credentials)`);
			}
		}
		frameAncestors = rawAncestors;
	}

	if (frameAncestors.includes('*')) {
		process.stderr.write(
			'[summaly][embed] frameAncestors = ["*"] が設定されています。' +
			'商用運用では Misskey インスタンスのオリジンに明示制限することを推奨します\n',
		);
	}

	summaly.embedConfig = { enabled: true, allowedPlugins: [], frameAncestors };

	const publicUrl = readNonEmptyString(t, 'publicUrl', 'embed.publicUrl');
	if (publicUrl !== undefined) {
		let parsed: URL;
		try {
			parsed = new URL(publicUrl);
		} catch {
			throw new RangeError(`config: \`embed.publicUrl\` must be a valid URL, got "${publicUrl}"`);
		}
		if (parsed.protocol !== 'https:') {
			throw new RangeError(`config: \`embed.publicUrl\` must use https: scheme, got "${parsed.protocol}"`);
		}
		summaly.embedBaseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
	}
}

function parseScrapingSection(rawScraping: Toml, out: SummalyOptions): void {
	if (rawScraping === undefined) return;
	const t = expectTable(rawScraping, 'scraping');
	expectKnownKeys(t, SCRAPING_KEYS, 'scraping');

	parseScrapingFallbackSection(t.fallback, out);
	parseProxySection(t.proxy, out);
	parseCurlCffiSection(t['curl_cffi'], out);
	parseHomeRelaySection(t['home_relay'], out);
	parseBrowserRenderSection(t['browser_render'], out);
	parseStrategyCacheSection(t['strategy_cache'], out);
}

function parseScrapingFallbackSection(rawFallback: Toml, out: SummalyOptions): void {
	if (rawFallback === undefined) return;
	const t = expectTable(rawFallback, 'scraping.fallback');
	expectKnownKeys(t, SCRAPING_FALLBACK_KEYS, 'scraping.fallback');

	const hedgedThresholdMs = readNonNegativeNumber(t, 'hedgedThresholdMs', 'scraping.fallback.hedgedThresholdMs');
	if (hedgedThresholdMs !== undefined) out.hedgedThresholdMs = hedgedThresholdMs;

	const hedgeSuppressTtlMs = readNonNegativeNumber(t, 'hedgeSuppressTtlMs', 'scraping.fallback.hedgeSuppressTtlMs');
	if (hedgeSuppressTtlMs !== undefined) out.hedgeSuppressTtlMs = hedgeSuppressTtlMs;

	const enabled = readBoolean(t, 'enabled', 'scraping.fallback.enabled') ?? true;
	if (!enabled) return;

	const ua = readNonEmptyString(
		t,
		'userAgent',
		'scraping.fallback.userAgent',
		'config: `scraping.fallback.userAgent` must not be empty when fallback is enabled',
	);
	out.fallbackUserAgent = ua ?? FACEBOOK_BOT_UA;
	out.fallbackRetryCategories = DEFAULT_FALLBACK_RETRY_CATEGORIES;
}

/**
 * `[scraping.proxy]` セクションを処理し、`SummalyOptions.proxyFallback` にマップする。
 * シークレットは `process.env.SUMMALY_PROXY_SECRET` → `[scraping.proxy].secret` の順で解決し、未設定なら起動失敗。
 */
function parseProxySection(rawProxy: Toml, out: SummalyOptions): void {
	if (rawProxy === undefined) return;
	const t = expectTable(rawProxy, 'scraping.proxy');
	expectKnownKeys(t, SCRAPING_PROXY_KEYS, 'scraping.proxy');

	const enabled = readBoolean(t, 'enabled', 'scraping.proxy.enabled') ?? false;
	if (!enabled) return;

	const url = readString(t, 'url', 'scraping.proxy.url')?.trim();
	if (url === undefined) {
		throw new RangeError('config: `scraping.proxy.url` is required when scraping.proxy.enabled = true');
	}
	// `<your>` 等の placeholder は後段 healthcheck.ts で具体的な対処メッセージを出せるよう、
	// URL 構文チェック時のみ仮ホストに置換して検証する
	let parsedProxyUrl: URL;
	try {
		parsedProxyUrl = new URL(url.replace(/<[^>]+>/g, 'placeholder'));
	} catch {
		throw new RangeError('config: `scraping.proxy.url` must be a valid http(s) URL');
	}
	if (parsedProxyUrl.protocol !== 'https:' && parsedProxyUrl.protocol !== 'http:') {
		throw new RangeError('config: `scraping.proxy.url` must be a valid http(s) URL');
	}

	const configSecret = readString(t, 'secret', 'scraping.proxy.secret');
	const secret = resolveProxySecret(configSecret);
	if (secret === '') {
		throw new RangeError(
			'config: scraping.proxy.enabled = true ですが secret が未設定です。'
			+ ' 環境変数 SUMMALY_PROXY_SECRET または `[scraping.proxy].secret` のいずれかを設定してください',
		);
	}

	const timeoutMs = readPositiveInteger(t, 'timeoutMs', 'scraping.proxy.timeoutMs') ?? DEFAULT_PROXY_TIMEOUT_MS;
	const startupCheck = readBoolean(t, 'startupCheck', 'scraping.proxy.startupCheck') ?? true;
	out.proxyFallback = {
		enabled: true,
		url,
		secret,
		timeoutMs,
		startupCheck,
	};
}

function isLoopbackDaemonHost(hostname: string): boolean {
	const normalized = hostname.toLowerCase();
	if (normalized === 'localhost') return true;
	const stripped = normalized.startsWith('[') && normalized.endsWith(']')
		? normalized.slice(1, -1)
		: normalized;
	if (!ipaddr.isValid(stripped)) return false;
	return ipaddr.parse(stripped).range() === 'loopback';
}

/**
 * `[scraping.curl_cffi]` セクションを処理し、`SummalyOptions.curlCffiFallback` にマップする。
 */
function parseCurlCffiSection(rawCurlCffi: Toml, out: SummalyOptions): void {
	if (rawCurlCffi === undefined) return;
	const t = expectTable(rawCurlCffi, 'scraping.curl_cffi');
	expectKnownKeys(t, SCRAPING_CURL_CFFI_KEYS, 'scraping.curl_cffi');

	const enabled = readBoolean(t, 'enabled', 'scraping.curl_cffi.enabled') ?? false;
	if (!enabled) return;

	const daemonUrl = readNonEmptyString(t, 'daemonUrl', 'scraping.curl_cffi.daemonUrl');
	const socketPath = readNonEmptyString(t, 'socketPath', 'scraping.curl_cffi.socketPath');
	if (daemonUrl !== undefined && socketPath !== undefined) {
		throw new RangeError('config: `scraping.curl_cffi.daemonUrl` and `socketPath` are mutually exclusive');
	}
	if (socketPath !== undefined && socketPath.includes(':')) {
		throw new RangeError('config: `scraping.curl_cffi.socketPath` must not contain ":"');
	}
	if (daemonUrl !== undefined) {
		let parsedDaemonUrl: URL;
		try {
			parsedDaemonUrl = new URL(daemonUrl.replace(/<[^>]+>/g, 'placeholder'));
		} catch {
			throw new RangeError('config: `scraping.curl_cffi.daemonUrl` must be a valid http URL (loopback only)');
		}
		// デーモンは TLS 非対応のため http: のみ許可する
		if (parsedDaemonUrl.protocol !== 'http:') {
			throw new RangeError('config: `scraping.curl_cffi.daemonUrl` must use http: scheme (daemon does not support TLS)');
		}
		if (!/<[^>]+>/.test(daemonUrl) && !isLoopbackDaemonHost(parsedDaemonUrl.hostname)) {
			throw new RangeError(
				'config: `scraping.curl_cffi.daemonUrl` must use loopback host (127.0.0.0/8, ::1, or localhost)',
			);
		}
	}

	const hasDaemon = daemonUrl !== undefined || socketPath !== undefined;
	if (!hasDaemon && t.projectDir === undefined) {
		throw new RangeError('config: `scraping.curl_cffi.projectDir` is required when scraping.curl_cffi.enabled = true');
	}
	const projectDir = t.projectDir !== undefined
		? readNonEmptyString(
			t,
			'projectDir',
			'scraping.curl_cffi.projectDir',
			'config: `scraping.curl_cffi.projectDir` must not be empty',
		)!
		: '';

	const uvPath = readNonEmptyString(t, 'uvPath', 'scraping.curl_cffi.uvPath') ?? 'uv';
	const impersonate = readNonEmptyString(t, 'impersonate', 'scraping.curl_cffi.impersonate') ?? DEFAULT_CURL_CFFI_IMPERSONATE;
	const timeoutMs = readPositiveInteger(t, 'timeoutMs', 'scraping.curl_cffi.timeoutMs') ?? DEFAULT_CURL_CFFI_TIMEOUT_MS;
	const configDaemonSecret = readString(t, 'daemonSecret', 'scraping.curl_cffi.daemonSecret');
	const daemonSecret = resolveCurlCffiDaemonSecret(configDaemonSecret);

	out.curlCffiFallback = {
		enabled: true,
		uvPath,
		projectDir,
		impersonate,
		timeoutMs,
		...(daemonUrl !== undefined ? { daemonUrl } : {}),
		...(socketPath !== undefined ? { socketPath } : {}),
		...(daemonSecret !== undefined ? { daemonSecret } : {}),
	};
}

/**
 * `[scraping.home_relay]` セクションを処理し、`SummalyOptions.homeRelay` にマップする。
 * URL は暗号化経路 (`https:` または Tailscale `http:`) のみ許可し、secret 未設定なら起動失敗する。
 */
function parseHomeRelaySection(rawHomeRelay: Toml, out: SummalyOptions): void {
	if (rawHomeRelay === undefined) return;
	const t = expectTable(rawHomeRelay, 'scraping.home_relay');
	expectKnownKeys(t, SCRAPING_HOME_RELAY_KEYS, 'scraping.home_relay');

	const enabled = readBoolean(t, 'enabled', 'scraping.home_relay.enabled') ?? false;
	if (!enabled) return;

	const url = readNonEmptyString(t, 'url', 'scraping.home_relay.url');
	if (url === undefined) {
		throw new RangeError('config: `scraping.home_relay.url` is required when scraping.home_relay.enabled = true');
	}
	if (/<[^>]+>/.test(url)) {
		let parsedPlaceholder: URL;
		try {
			parsedPlaceholder = new URL(url.replace(/<[^>]+>/g, 'placeholder'));
		} catch {
			throw new RangeError('config: `scraping.home_relay.url` must be a valid URL');
		}
		if (parsedPlaceholder.protocol !== 'https:' && parsedPlaceholder.protocol !== 'http:') {
			throw new RangeError('config: `scraping.home_relay.url` must use https: or Tailscale http:');
		}
	} else {
		const check = isAllowedHomeRelayUrl(url);
		if (!check.ok) {
			throw new RangeError(`config: \`scraping.home_relay.url\` ${check.reason}`);
		}
	}

	const configSecret = readString(t, 'secret', 'scraping.home_relay.secret');
	const secret = resolveHomeRelaySecret(configSecret);
	if (secret === '') {
		throw new RangeError(
			'config: scraping.home_relay.enabled = true ですが secret が未設定です。'
			+ ' 環境変数 SUMMALY_HOME_RELAY_SECRET または `[scraping.home_relay].secret` のいずれかを設定してください',
		);
	}

	const timeoutMs = readPositiveInteger(t, 'timeoutMs', 'scraping.home_relay.timeoutMs') ?? DEFAULT_HOME_RELAY_TIMEOUT_MS;
	const impersonate = readNonEmptyString(t, 'impersonate', 'scraping.home_relay.impersonate') ?? DEFAULT_HOME_RELAY_IMPERSONATE;
	const onlyOnFallback = readBoolean(t, 'onlyOnFallback', 'scraping.home_relay.onlyOnFallback') ?? true;

	out.homeRelay = {
		enabled: true,
		url,
		secret,
		timeoutMs,
		impersonate,
		onlyOnFallback,
	};
}

function parseBrowserRenderSection(rawBrowserRender: Toml, out: SummalyOptions): void {
	if (rawBrowserRender === undefined) return;
	const t = expectTable(rawBrowserRender, 'scraping.browser_render');
	expectKnownKeys(t, SCRAPING_BROWSER_RENDER_KEYS, 'scraping.browser_render');

	const enabled = readBoolean(t, 'enabled', 'scraping.browser_render.enabled') ?? false;
	if (!enabled) return;

	const url = readNonEmptyString(t, 'url', 'scraping.browser_render.url');
	if (url === undefined) {
		throw new RangeError('config: `scraping.browser_render.url` is required when scraping.browser_render.enabled = true');
	}
	const isPlaceholder = /<[^>]+>/.test(url);
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url.replace(/<[^>]+>/g, 'placeholder'));
	} catch {
		throw new RangeError('config: `scraping.browser_render.url` must be a valid https URL');
	}
	if (parsedUrl.protocol !== 'https:') {
		throw new RangeError('config: `scraping.browser_render.url` must use https: scheme');
	}
	if (parsedUrl.username !== '' || parsedUrl.password !== '') {
		throw new RangeError('config: `scraping.browser_render.url` must not contain userinfo');
	}
	if ((parsedUrl.pathname !== '' && parsedUrl.pathname !== '/') || parsedUrl.search !== '' || parsedUrl.hash !== '') {
		throw new RangeError('config: `scraping.browser_render.url` must be origin only (no path, query, or fragment)');
	}
	if (!isPlaceholder) {
		const rawHost = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '');
		const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
		if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
			throw new RangeError('config: `scraping.browser_render.url` must not target localhost or internal hostnames');
		}
		if (ipaddr.isValid(host) && !isPublicIpAddress(host)) {
			throw new RangeError('config: `scraping.browser_render.url` must not target private or non-public IP addresses');
		}
	}

	const configSecret = readString(t, 'secret', 'scraping.browser_render.secret');
	const secret = resolveBrowserRenderSecret(configSecret);
	if (secret === '') {
		throw new RangeError(
			'config: scraping.browser_render.enabled = true ですが secret が未設定です。'
			+ ' 環境変数 SUMMALY_BROWSER_RENDER_SECRET または `[scraping.browser_render].secret` のいずれかを設定してください',
		);
	}

	const timeoutMs = readPositiveInteger(t, 'timeoutMs', 'scraping.browser_render.timeoutMs') ?? DEFAULT_BROWSER_RENDER_TIMEOUT_MS;
	const dailyBrowserSeconds = readPositiveInteger(t, 'dailyBrowserSeconds', 'scraping.browser_render.dailyBrowserSeconds')
		?? DEFAULT_BROWSER_RENDER_DAILY_SECONDS;
	const explicitFetchErrorDaily = readNonNegativeInteger(
		t,
		'fetchErrorDailyBrowserSeconds',
		'scraping.browser_render.fetchErrorDailyBrowserSeconds',
	);
	if (explicitFetchErrorDaily !== undefined && explicitFetchErrorDaily > dailyBrowserSeconds) {
		throw new RangeError(
			`config: \`scraping.browser_render.fetchErrorDailyBrowserSeconds\` (${explicitFetchErrorDaily}) `
			+ `must not exceed \`dailyBrowserSeconds\` (${dailyBrowserSeconds})`,
		);
	}
	const fetchErrorDailyBrowserSeconds = explicitFetchErrorDaily
		?? Math.min(DEFAULT_BROWSER_RENDER_FETCH_ERROR_DAILY_SECONDS, dailyBrowserSeconds);

	out.browserRender = {
		enabled: true,
		url,
		secret,
		timeoutMs,
		dailyBrowserSeconds,
		fetchErrorDailyBrowserSeconds,
	};
}

function parseStrategyCacheSection(rawStrategyCache: Toml, out: SummalyOptions): void {
	if (rawStrategyCache === undefined) return;
	const t = expectTable(rawStrategyCache, 'scraping.strategy_cache');
	expectKnownKeys(t, SCRAPING_STRATEGY_CACHE_KEYS, 'scraping.strategy_cache');

	const enabled = readBoolean(t, 'enabled', 'scraping.strategy_cache.enabled') ?? true;
	if (!enabled) return;

	const opts: NonNullable<SummalyOptions['domainStrategyCache']> = { enabled: true };
	const bootstrapPath = readNonEmptyString(t, 'bootstrapPath', 'scraping.strategy_cache.bootstrapPath');
	if (bootstrapPath !== undefined) opts.bootstrapPath = bootstrapPath;

	const runtimePath = readNonEmptyString(t, 'runtimePath', 'scraping.strategy_cache.runtimePath');
	if (runtimePath !== undefined) opts.runtimePath = runtimePath;

	const maxEntries = readPositiveInteger(t, 'maxEntries', 'scraping.strategy_cache.maxEntries');
	if (maxEntries !== undefined) opts.maxEntries = maxEntries;

	const consecutiveFailureThreshold = readPositiveInteger(
		t,
		'consecutiveFailureThreshold',
		'scraping.strategy_cache.consecutiveFailureThreshold',
	);
	if (consecutiveFailureThreshold !== undefined) opts.consecutiveFailureThreshold = consecutiveFailureThreshold;

	const compactionThreshold = readPositiveInteger(
		t,
		'compactionThreshold',
		'scraping.strategy_cache.compactionThreshold',
	);
	if (compactionThreshold !== undefined) opts.compactionThreshold = compactionThreshold;

	out.domainStrategyCache = opts;
}

function parseSummalySection(rawSummaly: Toml, rawPlugins: Toml, rawDiagnostics: Toml): SummalyOptions {
	const out: SummalyOptions = {
		// useRange の internal default は true。明示 false で off。
		useRange: true,
	};

	const summaly = rawSummaly === undefined ? {} : expectTable(rawSummaly, 'summaly');
	expectKnownKeys(summaly, SUMMALY_KEYS, 'summaly');

	const userAgent = readString(summaly, 'userAgent', 'summaly.userAgent');
	if (userAgent !== undefined) out.userAgent = userAgent;

	const contentLengthRequired = readBoolean(summaly, 'contentLengthRequired', 'summaly.contentLengthRequired');
	if (contentLengthRequired !== undefined) out.contentLengthRequired = contentLengthRequired;

	const useRange = readBoolean(summaly, 'useRange', 'summaly.useRange');
	if (useRange !== undefined) out.useRange = useRange;

	const responseTimeout = readNonNegativeNumber(summaly, 'responseTimeout', 'summaly.responseTimeout');
	if (responseTimeout !== undefined) out.responseTimeout = responseTimeout;

	const operationTimeout = readNonNegativeNumber(summaly, 'operationTimeout', 'summaly.operationTimeout');
	if (operationTimeout !== undefined) out.operationTimeout = operationTimeout;

	const contentLengthLimit = readNonNegativeNumber(summaly, 'contentLengthLimit', 'summaly.contentLengthLimit');
	if (contentLengthLimit !== undefined) out.contentLengthLimit = contentLengthLimit;

	// [summaly.cache]
	if (summaly.cache !== undefined) {
		const c = expectTable(summaly.cache, 'summaly.cache');
		expectKnownKeys(c, SUMMALY_CACHE_KEYS, 'summaly.cache');

		const maxAge = readNonNegativeNumber(c, 'maxAge', 'summaly.cache.maxAge');
		if (maxAge !== undefined) out.cacheMaxAge = maxAge;

		const errorMaxAge = readNonNegativeNumber(c, 'errorMaxAge', 'summaly.cache.errorMaxAge');
		if (errorMaxAge !== undefined) out.cacheErrorMaxAge = errorMaxAge;

		const inMemory = readBoolean(c, 'inMemory', 'summaly.cache.inMemory');
		if (inMemory !== undefined) out.inMemoryCache = inMemory;

		const inMemoryMaxEntries = readPositiveInteger(c, 'inMemoryMaxEntries', 'summaly.cache.inMemoryMaxEntries');
		if (inMemoryMaxEntries !== undefined) out.inMemoryCacheMaxEntries = inMemoryMaxEntries;

		const inFlightDedup = readBoolean(c, 'inFlightDedup', 'summaly.cache.inFlightDedup');
		if (inFlightDedup !== undefined) out.inFlightDedup = inFlightDedup;

		const sqlitePath = readNonEmptyString(
			c,
			'sqlitePath',
			'summaly.cache.sqlitePath',
			'config: `summaly.cache.sqlitePath` must not be empty when specified',
		);
		if (sqlitePath !== undefined) out.sqliteCachePath = sqlitePath;

		const sqliteMaxEntries = readPositiveInteger(c, 'sqliteMaxEntries', 'summaly.cache.sqliteMaxEntries');
		if (sqliteMaxEntries !== undefined) out.sqliteCacheMaxEntries = sqliteMaxEntries;
	}

	// [summaly.pdf]
	if (summaly.pdf !== undefined) {
		const p = expectTable(summaly.pdf, 'summaly.pdf');
		expectKnownKeys(p, SUMMALY_PDF_KEYS, 'summaly.pdf');
		const pdfEnabled = readBoolean(p, 'enabled', 'summaly.pdf.enabled');
		if (pdfEnabled !== undefined) out.enablePdf = pdfEnabled;
	}

	// [plugins]
	if (rawPlugins !== undefined) {
		const p = expectTable(rawPlugins, 'plugins');
		for (const k of Object.keys(p)) {
			if (k === 'allowed' || isObject(p[k])) continue;
			throw new RangeError(
				`config: unknown key 'plugins.${k}'. valid keys: allowed (or '[plugins.<plugin-name>]' nested tables for future placeholder)`,
			);
		}
		const allowed = readStringArray(p, 'allowed', 'plugins.allowed');
		if (allowed !== undefined) out.allowedPlugins = allowed;
	}

	// [diagnostics]
	if (rawDiagnostics !== undefined) {
		const d = expectTable(rawDiagnostics, 'diagnostics');
		expectKnownKeys(d, DIAGNOSTICS_KEYS, 'diagnostics');

		const parseFailureLog = readBoolean(d, 'parseFailureLog', 'diagnostics.parseFailureLog');
		if (parseFailureLog !== undefined) out.parseFailureLog = parseFailureLog;

		const maxGroups = readPositiveInteger(d, 'parseFailureLogMaxGroups', 'diagnostics.parseFailureLogMaxGroups');
		if (maxGroups !== undefined) out.parseFailureLogMaxGroups = maxGroups;

		const samplesPerGroup = readPositiveInteger(
			d,
			'parseFailureLogSamplesPerGroup',
			'diagnostics.parseFailureLogSamplesPerGroup',
		);
		if (samplesPerGroup !== undefined) out.parseFailureLogSamplesPerGroup = samplesPerGroup;

		const jsonlPath = readNonEmptyString(
			d,
			'parseFailureLogJsonlPath',
			'diagnostics.parseFailureLogJsonlPath',
			'config: `diagnostics.parseFailureLogJsonlPath` must not be empty',
		);
		if (jsonlPath !== undefined) out.parseFailureLogJsonlPath = jsonlPath;

		const jsonlMaxBytes = readNonNegativeNumber(
			d,
			'parseFailureLogJsonlMaxBytes',
			'diagnostics.parseFailureLogJsonlMaxBytes',
		);
		if (jsonlMaxBytes !== undefined) out.parseFailureLogJsonlMaxBytes = jsonlMaxBytes;

		const blockedJsonlPath = readNonEmptyString(
			d,
			'parseFailureLogBlockedJsonlPath',
			'diagnostics.parseFailureLogBlockedJsonlPath',
			'config: `diagnostics.parseFailureLogBlockedJsonlPath` must not be empty',
		);
		if (blockedJsonlPath !== undefined) out.parseFailureLogBlockedJsonlPath = blockedJsonlPath;

		const blockedJsonlMaxBytes = readNonNegativeNumber(
			d,
			'parseFailureLogBlockedJsonlMaxBytes',
			'diagnostics.parseFailureLogBlockedJsonlMaxBytes',
		);
		if (blockedJsonlMaxBytes !== undefined) out.parseFailureLogBlockedJsonlMaxBytes = blockedJsonlMaxBytes;

		if (out.parseFailureLog === true) {
			const hasPath = out.parseFailureLogJsonlPath !== undefined;
			const hasBlockedPath = out.parseFailureLogBlockedJsonlPath !== undefined;
			if (hasPath !== hasBlockedPath) {
				throw new RangeError(
					'config: diagnostics.parseFailureLogJsonlPath と diagnostics.parseFailureLogBlockedJsonlPath は'
					+ ' ペアで指定するか、両方とも未指定 (デフォルトパス適用) にしてください。'
					+ ` (現在: parseFailureLogJsonlPath = ${hasPath}, parseFailureLogBlockedJsonlPath = ${hasBlockedPath})`,
				);
			}
			if (!hasPath && !hasBlockedPath) {
				out.parseFailureLogJsonlPath = DEFAULT_PARSE_FAILURE_LOG_JSONL_PATH;
				out.parseFailureLogBlockedJsonlPath = DEFAULT_PARSE_FAILURE_LOG_BLOCKED_JSONL_PATH;
			}
		}
	}

	return out;
}

/**
 * TOML ファイルを読み込み、検証済みの `SummalyOptions` + `ServerOptions` を返す。
 * 失敗時は `ConfigError` / `TypeError` / `RangeError` で fail-fast する。
 */
export function parseTomlConfig(path: string): ParsedConfig {
	let text: string;
	try {
		text = readFileSync(path, 'utf-8');
	} catch (e) {
		throw new ConfigError(`config: failed to read ${path}: ${e instanceof Error ? e.message : String(e)}`);
	}
	return parseTomlConfigString(text);
}
