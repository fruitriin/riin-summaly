/**
 * 自宅回線リレー経路（`home_relay`）。
 *
 * データセンター IP 全般を拒否するサイトに対し、運用者宅の `fetch-daemon` を
 * Tailscale または Cloudflare Tunnel 経由で呼び出す。
 * HMAC 署名は `curl-cffi-fetch.ts` の v2 実装（`viaCurlCffiDaemon` / `signDaemonRequest`）を共有し、
 * URL は暗号化経路（`https:` または Tailscale `100.64.0.0/10` / `*.ts.net` の `http:`）に限定する。
 */

import ipaddr from 'ipaddr.js';
import type * as Got from 'got';
import {
	DEFAULT_RESPONSE_TIMEOUT,
	DEFAULT_MAX_RESPONSE_SIZE,
	type GotOptions,
} from '@/utils/got.js';
import {
	DEFAULT_CURL_CFFI_IMPERSONATE,
	formatCurlCffiResponse,
	pickOverrideHeaders,
	viaCurlCffiDaemon,
} from '@/utils/curl-cffi-fetch.js';

export interface HomeRelayConfig {
	enabled: boolean;
	/** 自宅リレーのベース URL（`https:` または Tailscale `http:`） */
	url: string;
	/** v2 HMAC-SHA256 共有シークレット（env `SUMMALY_HOME_RELAY_SECRET` 優先） */
	secret: string;
	/** リクエスト全体のタイムアウト（ミリ秒） */
	timeoutMs: number;
	/** 偽装する TLS フィンガープリント */
	impersonate: string;
	/** true なら他経路全滅時 (非 final error) のみ Stage 2 で発火し、経路学習キャッシュに記録しない (既定 true) */
	onlyOnFallback?: boolean;
}

export const DEFAULT_HOME_RELAY_TIMEOUT_MS = 30000;
export const DEFAULT_HOME_RELAY_IMPERSONATE = DEFAULT_CURL_CFFI_IMPERSONATE;

const HOME_RELAY_SECRET_ENV = 'SUMMALY_HOME_RELAY_SECRET';

/**
 * 自宅リレー用の v2 HMAC シークレットを解決する（環境変数 `SUMMALY_HOME_RELAY_SECRET` 優先）。
 */
export function resolveHomeRelaySecret(configSecret?: string): string {
	const envSecret = process.env[HOME_RELAY_SECRET_ENV]?.trim();
	if (envSecret) return envSecret;
	const trimmed = configSecret?.trim();
	return trimmed ? trimmed : '';
}

/**
 * ホスト名が Tailscale の閉域アドレス（`100.64.0.0/10` または `*.ts.net`）に該当するか判定する。
 */
export function isTailscaleHttpHost(hostname: string): boolean {
	const lower = hostname.trim().toLowerCase();
	const stripped = lower.startsWith('[') && lower.endsWith(']')
		? lower.slice(1, -1)
		: lower;
	if (stripped.endsWith('.ts.net') && stripped.length > '.ts.net'.length) {
		return true;
	}
	if (!ipaddr.isValid(stripped)) return false;
	const parsed = ipaddr.parse(stripped);
	return parsed.kind() === 'ipv4' && parsed.range() === 'carrierGradeNat';
}

/**
 * `home_relay.url` が暗号化経路（`https:` または Tailscale `http:`）を満たすか検証する。
 * HMAC は改ざん防止のみで URL・本文を暗号化しないため、平文インターネット経路を拒否する。
 */
export function isAllowedHomeRelayUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return { ok: false, reason: 'must be a valid URL' };
	}
	if (parsed.username !== '' || parsed.password !== '') {
		return { ok: false, reason: 'must not contain credentials' };
	}
	if (parsed.protocol === 'https:') {
		return { ok: true, url: parsed };
	}
	if (parsed.protocol === 'http:' && isTailscaleHttpHost(parsed.hostname)) {
		return { ok: true, url: parsed };
	}
	return {
		ok: false,
		reason: 'must use https: or Tailscale http: (100.64.0.0/10 or *.ts.net) so URL and body are encrypted in transit',
	};
}

/**
 * 自宅リレー（`fetch-daemon --home-relay`）経由で URL を取得し、`Got.Response<string>` を返す。
 */
export async function viaHomeRelay(
	args: GotOptions,
	cfg: HomeRelayConfig,
	externalSignal?: AbortSignal,
): Promise<Got.Response<string>> {
	// ライブラリ利用で config-loader を通らない場合にも平文インターネット経路を拒否する
	const urlCheck = isAllowedHomeRelayUrl(cfg.url);
	if (!urlCheck.ok) {
		throw new Error(`home_relay invalid url: ${urlCheck.reason}`);
	}
	if (cfg.secret === '') {
		throw new Error('home_relay requires a non-empty secret');
	}
	const maxBytes = args.contentLengthLimit ?? DEFAULT_MAX_RESPONSE_SIZE;
	const responseTimeoutSec = (args.responseTimeout ?? DEFAULT_RESPONSE_TIMEOUT) / 1000;
	const effectiveTimeoutMs = Math.min(cfg.timeoutMs, args.operationTimeout ?? cfg.timeoutMs);
	const overrideHeaders = pickOverrideHeaders(args.headers);

	const cliResult = await viaCurlCffiDaemon(
		args.url,
		{
			enabled: true,
			uvPath: '',
			projectDir: '',
			impersonate: cfg.impersonate,
			timeoutMs: cfg.timeoutMs,
			daemonUrl: cfg.url,
			daemonSecret: cfg.secret,
		},
		responseTimeoutSec,
		maxBytes,
		overrideHeaders,
		externalSignal,
		effectiveTimeoutMs,
		{ label: 'home_relay', explicitSecret: cfg.secret },
	);

	return formatCurlCffiResponse(cliResult, args, maxBytes, 'home_relay');
}
