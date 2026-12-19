/**
 * curl_cffi (libcurl-impersonate) 経路 (hedge race の challenger)。
 *
 * Vultr Tokyo IP / CF Workers IP の両方で TLS layer の bot block (HTTP/2 INTERNAL_ERROR /
 * 即時切断) に遭うサイト (yodobashi 級) を、`tools/curl-cffi-fetcher/` の Python CLI を
 * `child_process.spawn` で呼び出して TLS フィンガープリント (JA3) 偽装で取得する。
 *
 * `fetchByStrategy` から `viaCurlCffi` を直接呼び、設定で `enabled` なら hedge race の
 * challenger として並列発火する (`docs/knowhow/hedged-fallback.md` / `DEPRECATED.md`)。
 * SSRF 防御は Python 側の `assert_public_ip` が担う (phase18.1)。
 *
 * production server には `uv` (Python パッケージマネージャ) を別途インストールし、
 * `cd tools/curl-cffi-fetcher && uv sync` で依存解決しておく必要がある。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import got, * as Got from 'got';
import { StatusError } from '@/utils/status-error.js';
import {
	type GotOptions,
	DEFAULT_RESPONSE_TIMEOUT,
	DEFAULT_MAX_RESPONSE_SIZE,
	HedgeAbortedError,
	PREDECODED_UTF8,
} from '@/utils/got.js';

/**
 * curl_cffi 設定。
 *
 * - `enabled === false` なら curl_cffi 経路は無効
 *
 * hedge race ですべての https: URL に対して並列発火する (SSRF 防御は Python 側 `assert_public_ip` で実施)。
 */
export interface CurlCffiFallbackConfig {
	enabled: boolean;
	/** uv バイナリのパス。PATH 上にあれば `'uv'` で OK、無ければ絶対パス指定 */
	uvPath: string;
	/** `tools/curl-cffi-fetcher/` のパス (絶対 or process.cwd() 相対)。デーモン指定時は省略可 */
	projectDir: string;
	/** 偽装する TLS フィンガープリント (`chrome` / `firefox135` / `safari18_0` 等) */
	impersonate: string;
	/** 1 リクエスト全体のタイムアウト (ミリ秒)。spawn 起動またはデーモン往復の合計 */
	timeoutMs: number;
	/** 常駐デーモンの TCP URL (`http://127.0.0.1:8788` 等)。`socketPath` と排他 */
	daemonUrl?: string;
	/** 常駐デーモンの Unix ドメインソケットパス。`daemonUrl` と排他 */
	socketPath?: string;
	/** デーモン v2 HMAC-SHA256 認証シークレット。env `SUMMALY_CURL_CFFI_SECRET` が優先 */
	daemonSecret?: string;
}

export const DEFAULT_CURL_CFFI_TIMEOUT_MS = 30000;
export const DEFAULT_CURL_CFFI_IMPERSONATE = 'chrome';

const DAEMON_SECRET_ENV = 'SUMMALY_CURL_CFFI_SECRET';

/**
 * デーモン v2 HMAC シークレットを解決する（環境変数 `SUMMALY_CURL_CFFI_SECRET` を優先）。
 */
export function resolveCurlCffiDaemonSecret(configSecret?: string): string | undefined {
	const envSecret = process.env[DAEMON_SECRET_ENV]?.trim();
	if (envSecret) return envSecret;
	const trimmed = configSecret?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * デーモン専用 v2 HMAC-SHA256 署名ヘッダを生成する。
 * 署名対象: `${method}\n${path}\n${ts}\n${nonce}\n${sha256Hex(rawBody)}`
 */
export function signDaemonRequest(
	method: string,
	path: string,
	rawBody: string,
	secret: string,
	ts: number = Date.now(),
	nonce: string = randomBytes(16).toString('hex'),
): Record<string, string> {
	const tsStr = String(ts);
	const bodyHash = createHash('sha256').update(rawBody, 'utf8').digest('hex');
	const canonical = `${method.toUpperCase()}\n${path}\n${tsStr}\n${nonce}\n${bodyHash}`;
	const sig = createHmac('sha256', secret).update(canonical, 'utf8').digest('hex');
	return {
		'x-summaly-ts': tsStr,
		'x-summaly-nonce': nonce,
		'x-summaly-sig': sig,
	};
}

/**
 * got 向けのデーモン接続 URL と `enableUnixSockets` フラグを組み立てる。
 * got は `unix://` スキーム非対応のため、`http://unix:${socketPath}:${path}` 形式に変換する。
 */
export function buildDaemonEndpoint(
	cfg: Pick<CurlCffiFallbackConfig, 'daemonUrl' | 'socketPath'>,
	endpointPath: '/fetch' | '/health',
): { url: string; enableUnixSockets: boolean } {
	if (cfg.socketPath != null && cfg.socketPath !== '') {
		return {
			url: `http://unix:${cfg.socketPath}:${endpointPath}`,
			enableUnixSockets: true,
		};
	}
	const base = (cfg.daemonUrl ?? '').replace(/\/+$/, '');
	return {
		url: `${base}${endpointPath}`,
		enableUnixSockets: false,
	};
}

/**
 * CLI レスポンスの JSON 形式 (`tools/curl-cffi-fetcher/src/curl_cffi_fetcher/fetch.py` の出力)。
 */
type CurlCffiCliResponse =
	| {
		status: number;
		final_url: string;
		content_type: string;
		headers: Record<string, string>;
		body: string;
	}
	| {
		error: string;
		category: 'timeout' | 'network' | 'tls' | 'setup' | 'content_too_large' | 'invalid_url' | 'ssrf_blocked' | 'other';
	};

/**
 * CLI / デーモン応答の JSON を検証し、`Got.Response<string>` 形式に整形する共通ヘルパ。
 */
export function formatCurlCffiResponse(
	cliResult: CurlCffiCliResponse,
	args: GotOptions,
	maxBytes: number,
	label = 'curl_cffi',
): Got.Response<string> {
	if ('error' in cliResult) {
		// `ssrf_blocked` は categorizeError 側で Private IP rejected として分類されるメッセージに揃える
		if (cliResult.category === 'ssrf_blocked') {
			throw new Error(`Private IP rejected: ${cliResult.error}`);
		}
		throw new Error(`${label} (${cliResult.category}): ${cliResult.error}`);
	}

	if (cliResult.status >= 400) {
		throw new StatusError(
			`${cliResult.status} (via ${label})`,
			cliResult.status,
			`${label} error`,
		);
	}

	if (args.typeFilter != null) {
		const ct = cliResult.content_type;
		if (ct === '' || !ct.match(args.typeFilter)) {
			throw new Error(`Rejected by type filter ${ct} (via ${label})`);
		}
	}

	// Python 側で既にデコード済みの文字列を UTF-8 として扱い、二重デコードを避ける
	const rawBody = Buffer.from(cliResult.body, 'utf8');
	if (rawBody.byteLength > maxBytes) {
		throw new Error(`maxSize exceeded (${rawBody.byteLength} > ${maxBytes}) on response (via ${label})`);
	}

	let resolvedUrl = args.url;
	if (cliResult.final_url !== '') {
		try {
			const parsed = new URL(cliResult.final_url);
			if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
				resolvedUrl = cliResult.final_url;
			}
		} catch {
			// 不正な URL は無視
		}
	}

	return {
		[PREDECODED_UTF8]: true,
		body: cliResult.body,
		rawBody,
		headers: cliResult.headers,
		statusCode: cliResult.status,
		statusMessage: '',
		url: resolvedUrl,
		ip: undefined,
	} as unknown as Got.Response<string>;
}

/**
 * `tools/curl-cffi-fetcher/` の Python CLI を `uv run fetch <url>` で起動し、
 * stdout の JSON をパースして `Got.Response<string>` 形式で返す。
 *
 * セキュリティ:
 * - `spawn` を `shell: false` (デフォルト) で呼ぶため shell injection の経路は無い
 * - URL は呼出側で `new URL()` で検証済み + 本関数で `https:` 限定
 * - SSRF 防御は Python 側 `assert_public_ip` で実施 (DNS rebinding partial 対応 + redirect 後最終 URL 再検証)
 * - `--impersonate` 値は `cfg.impersonate` (config 由来、外部入力ではない)
 * - 子プロセスの timeout は `cfg.timeoutMs` で SIGKILL 強制終了
 *
 * phase18 hedge race の challenger 経路として `fetchByStrategy` から呼ばれる。
 * `externalSignal` (hedge race 勝者確定後 cancellation) で subprocess を SIGKILL。
 */
export async function viaCurlCffi(
	args: GotOptions,
	cfg: CurlCffiFallbackConfig,
	externalSignal?: AbortSignal,
): Promise<Got.Response<string>> {
	const maxBytes = args.contentLengthLimit ?? DEFAULT_MAX_RESPONSE_SIZE;
	const responseTimeoutSec = (args.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT) / 1000;

	const overrideHeaders = pickOverrideHeaders(args.headers);
	const useDaemon = (cfg.daemonUrl != null && cfg.daemonUrl !== '') || (cfg.socketPath != null && cfg.socketPath !== '');
	const effectiveTimeoutMs = Math.min(cfg.timeoutMs, args.operationTimeout ?? cfg.timeoutMs);
	const cliResult = useDaemon
		? await viaCurlCffiDaemon(
			args.url,
			cfg,
			responseTimeoutSec,
			maxBytes,
			overrideHeaders,
			externalSignal,
			effectiveTimeoutMs,
		)
		: await runCurlCffiCli(args.url, cfg, responseTimeoutSec, maxBytes, overrideHeaders, externalSignal);

	return formatCurlCffiResponse(cliResult, args, maxBytes, 'curl_cffi');
}

/**
 * `viaCurlCffi` から CLI へ伝えるヘッダを絞り込むホワイトリスト。
 *
 * **設計**: impersonate は Chrome / Firefox / Safari の TLS + HTTP/2 ヘッダ群を完全再現する。
 * Range / Content-Type / Accept-Encoding 等を呼出側から上書きすると、impersonate ブラウザの
 * 振る舞いと矛盾し TLS / WAF 検査で弾かれるリスクがある。一方 `Accept` (API JSON 要求) /
 * `Accept-Language` (lang 指定) / `Referer` (一部 API 必須) / `User-Agent` (SNS bot 偽装等) は
 * 呼出側の意図を尊重する必然性がある。この 4 つのみ通す。
 */
const CURL_CFFI_OVERRIDE_HEADER_ALLOWLIST = new Set([
	'accept',
	'accept-language',
	'referer',
	'user-agent',
]);

export function pickOverrideHeaders(headers: GotOptions['headers']): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [rawName, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		const name = rawName.toLowerCase();
		if (!CURL_CFFI_OVERRIDE_HEADER_ALLOWLIST.has(name)) continue;
		if (rawName.includes(':')) continue;
		if (value === '') continue;
		out[rawName] = value;
	}
	return out;
}

const activeChildProcesses = new Set<ChildProcess>();

function killProcessTree(proc: ChildProcess): void {
	if (proc.pid != null && process.platform !== 'win32') {
		try {
			// detached: true で生成したプロセスグループごと終了し、uv 配下の python 子プロセス孤児化を防ぐ
			process.kill(-proc.pid, 'SIGKILL');
			return;
		} catch {
			// 既に終了済み・権限不足等は直接 kill にフォールバック
		}
	}
	try {
		proc.kill('SIGKILL');
	} catch { /* already exited */ }
}

/**
 * 実行中の全 curl_cffi 子プロセスツリーを強制終了する（サーバの graceful shutdown 用）。
 * `detached: true` で別プロセスグループに置いているため、SIGINT / SIGTERM 時に明示的に片付ける。
 */
export function killActiveCurlCffiProcesses(): void {
	for (const proc of activeChildProcesses) {
		killProcessTree(proc);
	}
	activeChildProcesses.clear();
}

/**
 * `uv run fetch <url>` を spawn で起動し、stdout JSON をパースして返す。
 * timeoutMs を超えたら SIGKILL で強制終了する。テストで mock 可能なよう関数として export。
 */
export async function runCurlCffiCli(
	url: string,
	cfg: CurlCffiFallbackConfig,
	responseTimeoutSec: number,
	maxBytes: number,
	overrideHeaders: Record<string, string> = {},
	externalSignal?: AbortSignal,
): Promise<CurlCffiCliResponse> {
	if (externalSignal?.aborted) {
		throw new HedgeAbortedError('curl_cffi aborted by external signal');
	}

	const argv = [
		'run',
		'fetch',
		url,
		'--impersonate',
		cfg.impersonate,
		'--timeout',
		String(responseTimeoutSec),
		'--max-bytes',
		String(maxBytes),
	];

	for (const [name, value] of Object.entries(overrideHeaders)) {
		argv.push('--header', `${name}:${value}`);
	}

	// JSON エスケープによる膨張（制御文字の `\u00xx` は最大 6 倍）を考慮しつつ、異常出力による OOM を防ぐ stdout 上限
	const maxStdoutBytes = Math.max(maxBytes * 6 + 1024 * 1024, 16 * 1024 * 1024);

	const { stdout, exitCode } = await new Promise<{ stdout: string; exitCode: number | null }>((resolve, reject) => {
		const proc = spawn(cfg.uvPath, argv, {
			cwd: cfg.projectDir,
			stdio: ['ignore', 'pipe', 'pipe'],
			detached: process.platform !== 'win32',
		});
		activeChildProcesses.add(proc);
		const stdoutChunks: Buffer[] = [];
		let stdoutTotalBytes = 0;

		let externalAbortListener: (() => void) | undefined;
		let settled = false;
		const settle = (fn: () => void) => {
			if (settled) return;
			settled = true;
			activeChildProcesses.delete(proc);
			clearTimeout(killTimer);
			if (externalAbortListener != null && externalSignal != null) {
				externalSignal.removeEventListener('abort', externalAbortListener);
			}
			fn();
		};

		proc.stdout.on('data', (chunk: Buffer) => {
			if (settled) return;
			stdoutTotalBytes += chunk.byteLength;
			if (stdoutTotalBytes > maxStdoutBytes) {
				killProcessTree(proc);
				settle(() => reject(new Error(`maxSize exceeded (${stdoutTotalBytes} > ${maxStdoutBytes}) on curl_cffi stdout`)));
				return;
			}
			stdoutChunks.push(chunk);
		});
		proc.stderr.on('data', () => { /* drop */ });

		const killTimer = setTimeout(() => {
			killProcessTree(proc);
			settle(() => reject(new Error(`curl_cffi spawn timeout (${cfg.timeoutMs}ms)`)));
		}, cfg.timeoutMs);

		// 外部 signal (hedge race の勝者確定後 cancellation) でプロセスグループごと SIGKILL。
		if (externalSignal != null) {
			externalAbortListener = () => {
				killProcessTree(proc);
				settle(() => reject(new HedgeAbortedError('curl_cffi aborted by external signal')));
			};
			externalSignal.addEventListener('abort', externalAbortListener, { once: true });
		}

		proc.on('error', (err) => {
			settle(() => reject(new Error(`curl_cffi spawn failed (${err.message}). uv が未インストールか、projectDir が間違っている可能性`)));
		});
		// 'exit' ではなく 'close' を待つことで stdout パイプのフラッシュ完了前に JSON が途切れるレースを防ぐ
		proc.on('close', (code) => {
			settle(() => resolve({ stdout: Buffer.concat(stdoutChunks, stdoutTotalBytes).toString('utf8'), exitCode: code }));
		});
	});

	if (stdout === '') {
		throw new Error(`curl_cffi: empty stdout (exit ${exitCode ?? '?'})`);
	}
	try {
		return JSON.parse(stdout) as CurlCffiCliResponse;
	} catch (e) {
		throw new Error(`curl_cffi: malformed JSON from CLI (exit ${exitCode ?? '?'}): ${e instanceof Error ? e.message : String(e)}`);
	}
}

/**
 * 常駐デーモン (`POST /fetch`) 経由で curl_cffi を実行し、`CurlCffiCliResponse` を返す。
 * ストリーム受信で応答バイト上限を監視し、`externalSignal` の abort を `HedgeAbortedError` に変換する。
 */
export async function viaCurlCffiDaemon(
	url: string,
	cfg: CurlCffiFallbackConfig,
	responseTimeoutSec: number,
	maxBytes: number,
	overrideHeaders: Record<string, string> = {},
	externalSignal?: AbortSignal,
	effectiveTimeoutMs?: number,
	options?: { label?: string; explicitSecret?: string },
): Promise<CurlCffiCliResponse> {
	const label = options?.label ?? 'curl_cffi daemon';
	if (externalSignal?.aborted) {
		throw new HedgeAbortedError(`${label} aborted by external signal`);
	}

	// Node 側の中断時刻を超えてデーモンが取得を続けスロットを占有しないよう timeout を揃える
	const requestTimeoutMs = Math.min(cfg.timeoutMs, effectiveTimeoutMs ?? cfg.timeoutMs);
	const daemonTimeoutSec = Math.max(0.1, Math.min(responseTimeoutSec, requestTimeoutMs / 1000));

	const endpoint = buildDaemonEndpoint(cfg, '/fetch');
	const rawBody = JSON.stringify({
		url,
		impersonate: cfg.impersonate,
		timeout: daemonTimeoutSec,
		max_bytes: maxBytes,
		headers: overrideHeaders,
	});
	// home_relay など別シークレット体系の呼出元が SUMMALY_CURL_CFFI_SECRET で上書きされないようにする
	const secret = options?.explicitSecret !== undefined
		? options.explicitSecret
		: resolveCurlCffiDaemonSecret(cfg.daemonSecret);
	const headers: Record<string, string> = {
		'content-type': 'application/json',
		...(secret ? signDaemonRequest('POST', '/fetch', rawBody, secret) : {}),
	};

	const maxResponseBytes = Math.max(maxBytes * 6 + 1024 * 1024, 16 * 1024 * 1024);
	const ac = new AbortController();
	const abortState = { external: false };
	const onExternalAbort = () => {
		abortState.external = true;
		ac.abort();
	};
	if (externalSignal != null) {
		externalSignal.addEventListener('abort', onExternalAbort, { once: true });
	}

	try {
		const { statusCode, rawResponse } = await new Promise<{ statusCode: number; rawResponse: string }>((resolve, reject) => {
			const stream = got.stream.post(endpoint.url, {
				body: rawBody,
				headers,
				enableUnixSockets: endpoint.enableUnixSockets,
				retry: { limit: 0 },
				followRedirect: false,
				throwHttpErrors: false,
				timeout: { request: requestTimeoutMs },
				signal: ac.signal,
			});
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let respStatus = 0;
			let settled = false;
			const settle = (fn: () => void) => {
				if (settled) return;
				settled = true;
				fn();
			};

			stream.on('response', (res) => {
				respStatus = res.statusCode;
			});
			stream.on('data', (chunk: Buffer) => {
				if (settled) return;
				totalBytes += chunk.byteLength;
				if (totalBytes > maxResponseBytes) {
					ac.abort();
					settle(() => reject(new Error(`maxSize exceeded (${totalBytes} > ${maxResponseBytes}) on ${label} response`)));
					return;
				}
				chunks.push(chunk);
			});
			stream.on('error', (err) => {
				settle(() => reject(err));
			});
			stream.on('end', () => {
				settle(() => resolve({
					statusCode: respStatus,
					rawResponse: Buffer.concat(chunks, totalBytes).toString('utf8'),
				}));
			});
		});

		if (statusCode === 429) {
			throw new StatusError(`429 (${label} rate limited)`, 429, 'Too Many Requests');
		}
		if (statusCode === 503) {
			throw new Error(`${label} overloaded (503)`);
		}
		if (statusCode === 403) {
			throw new Error(`${label} authentication failed (403)`);
		}
		if (statusCode >= 400) {
			throw new Error(`${label} error (HTTP ${statusCode}): ${rawResponse.slice(0, 300)}`);
		}
		try {
			return JSON.parse(rawResponse) as CurlCffiCliResponse;
		} catch (e) {
			throw new Error(`${label}: malformed JSON: ${e instanceof Error ? e.message : String(e)}`);
		}
	} catch (err) {
		if (abortState.external || externalSignal?.aborted) {
			throw new HedgeAbortedError(`${label} aborted by external signal`);
		}
		throw err;
	} finally {
		if (externalSignal != null) {
			externalSignal.removeEventListener('abort', onExternalAbort);
		}
	}
}
