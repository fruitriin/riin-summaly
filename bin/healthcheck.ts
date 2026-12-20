/**
 * 起動時 healthcheck。
 *
 * `[scraping.proxy]` / `[scraping.curl_cffi]` / `[embed]` の `enabled = true` 時、
 * 設定値が placeholder のままだったり実体が存在しない (uv が PATH に無い、projectDir が無い等)
 * 場合を起動時に fail-fast で検出する。
 *
 * **設計方針**:
 * - `config.example.toml` では `enabled = false` でも有効化時に必須なキー (`url` / `secret` /
 *   `projectDir` / `uvPath`) を **コメント無しの placeholder 値** で書いておく。
 *   これにより運用者が `enabled = true` にするだけで「次に何を埋めるべきか」が一目で分かる。
 * - placeholder のまま `enabled = true` にしても起動失敗 (DNS 解決失敗 / spawn 失敗を待たない)。
 * - エラーメッセージで具体的な対処を案内 (どこを直すか + 関連ドキュメントへのリンク)。
 *
 * library mode (= `summaly()` 直接呼び出し) では走らない。`bin/summaly-server.ts` の起動シーケンスで
 * `parseTomlConfig` 直後に 1 回呼ぶ。
 */

import { statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import got from 'got';
import { buildDaemonEndpoint } from '../src/utils/curl-cffi-fetch.js';
import type { ParsedConfig } from './config-loader.js';

/** placeholder と判定する文字列パターン (`<your>` / `<...>` / `<anything>` 形式) */
const PLACEHOLDER_PATTERN = /<[^>]+>/;

/**
 * `enabled = true` 時の各セクションの設定値を検証し、placeholder / 実体不在を fail-fast で検出する。
 * proxy の実 HTTP 疎通テスト (Worker が deploy されているか) は別タスクで対応 (TODO.md phase16.6)。
 */
export function runConfigHealthchecks(config: ParsedConfig): void {
	checkProxy(config);
	checkCurlCffi(config);
	checkHomeRelay(config);
	checkBrowserRender(config);
	checkEmbed(config);
	checkSqliteCache(config);
}

function checkBrowserRender(config: ParsedConfig): void {
	const cfg = config.summaly.browserRender;
	if (cfg === undefined || !cfg.enabled) return;

	if (PLACEHOLDER_PATTERN.test(cfg.url)) {
		throw new Error(
			`config: scraping.browser_render.url が placeholder のままです: ${cfg.url}\n`
			+ `  対処: tools/cf-browser-worker/README.md に従って Worker をデプロイし、https URL を `
			+ `[scraping.browser_render].url に設定してください`,
		);
	}
	if (cfg.secret === '' || cfg.secret === '...' || PLACEHOLDER_PATTERN.test(cfg.secret)) {
		throw new Error(
			`config: scraping.browser_render.secret が placeholder のままです\n`
			+ `  対処: env SUMMALY_BROWSER_RENDER_SECRET に Worker 側 SHARED_SECRET と同じ値を設定してください`,
		);
	}
}

function checkHomeRelay(config: ParsedConfig): void {
	const cfg = config.summaly.homeRelay;
	if (cfg === undefined || !cfg.enabled) return;

	if (PLACEHOLDER_PATTERN.test(cfg.url)) {
		throw new Error(
			`config: scraping.home_relay.url が placeholder のままです: ${cfg.url}\n`
			+ `  対処: docs/SETUP.md に従って自宅リレーを構築し、https: または Tailscale 範囲 (100.64.0.0/10 / *.ts.net) の `
			+ `URL を [scraping.home_relay].url に設定してください`,
		);
	}
	if (cfg.secret === '' || cfg.secret === '...' || PLACEHOLDER_PATTERN.test(cfg.secret)) {
		throw new Error(
			`config: scraping.home_relay.secret が placeholder のままです\n`
			+ `  対処: env SUMMALY_HOME_RELAY_SECRET に自宅側 fetch-daemon のシークレットと同じ値を設定してください`,
		);
	}
}

function checkSqliteCache(config: ParsedConfig): void {
	const sqlitePath = config.summaly.sqliteCachePath;
	if (sqlitePath === undefined) return;

	if (sqlitePath.includes('/path/to/') || PLACEHOLDER_PATTERN.test(sqlitePath)) {
		throw new Error(
			`config: summaly.cache.sqlitePath が placeholder のままです: ${sqlitePath}\n`
			+ `  対処: 永続キャッシュを置く実ファイルパス (例: /var/cache/summaly/cache.sqlite) を設定するか、`
			+ `sqlitePath をコメントアウトして無効化してください`,
		);
	}
}

function checkProxy(config: ParsedConfig): void {
	const cfg = config.summaly.proxyFallback;
	if (cfg === undefined || !cfg.enabled) return;

	if (PLACEHOLDER_PATTERN.test(cfg.url)) {
		throw new Error(
			`config: scraping.proxy.url が placeholder のままです: ${cfg.url}\n`
			+ `  対処: tools/cf-proxy-worker/README.md に従って Worker を deploy し、deploy 後の URL を `
			+ `[scraping.proxy].url に設定してください`,
		);
	}
	// secret は config-loader 段で「未設定で起動失敗」を担保済だが、placeholder 文字列も検出
	if (cfg.secret === '...' || PLACEHOLDER_PATTERN.test(cfg.secret)) {
		throw new Error(
			`config: scraping.proxy.secret が placeholder のままです\n`
			+ `  対処: env SUMMALY_PROXY_SECRET に Worker 側 SHARED_SECRET と同じ値を設定してください`,
		);
	}
}

function checkCurlCffi(config: ParsedConfig): void {
	const cfg = config.summaly.curlCffiFallback;
	if (cfg === undefined || !cfg.enabled) return;

	const hasDaemonUrl = cfg.daemonUrl !== undefined && cfg.daemonUrl !== '';
	const hasSocketPath = cfg.socketPath !== undefined && cfg.socketPath !== '';
	if (hasDaemonUrl && hasSocketPath) {
		throw new Error('config: scraping.curl_cffi.daemonUrl と socketPath は排他指定です');
	}
	if (hasDaemonUrl && PLACEHOLDER_PATTERN.test(cfg.daemonUrl as string)) {
		throw new Error(
			`config: scraping.curl_cffi.daemonUrl が placeholder のままです: ${cfg.daemonUrl}\n`
			+ `  対処: fetch-daemon の待ち受け URL (例: http://127.0.0.1:8788) を設定してください`,
		);
	}
	if (hasSocketPath && ((cfg.socketPath as string).includes('/path/to/') || PLACEHOLDER_PATTERN.test(cfg.socketPath as string))) {
		throw new Error(
			`config: scraping.curl_cffi.socketPath が placeholder のままです: ${cfg.socketPath}\n`
			+ `  対処: fetch-daemon の Unix ドメインソケットパス (例: /run/summaly/curl-cffi.sock) を設定してください`,
		);
	}
	if (cfg.daemonSecret !== undefined && (cfg.daemonSecret === '...' || PLACEHOLDER_PATTERN.test(cfg.daemonSecret))) {
		throw new Error(
			`config: scraping.curl_cffi.daemonSecret が placeholder のままです\n`
			+ `  対処: env SUMMALY_CURL_CFFI_SECRET にデーモン側 SUMMALY_DAEMON_SECRET と同じ値を設定するか、`
			+ `未認証運用なら daemonSecret を削除してください`,
		);
	}
	// デーモンモード時は起動時の uv spawn 検証をスキップし、checkCurlCffiDaemonHealth() で疎通確認する
	if (hasDaemonUrl || hasSocketPath) return;

	// placeholder 検出 (config.example.toml の `/path/to/...` を吸収)
	if (cfg.projectDir.includes('/path/to/') || PLACEHOLDER_PATTERN.test(cfg.projectDir)) {
		throw new Error(
			`config: scraping.curl_cffi.projectDir が placeholder のままです: ${cfg.projectDir}\n`
			+ `  対処: tools/curl-cffi-fetcher/ の絶対パス (例: /home/user/summaly/tools/curl-cffi-fetcher) を設定してください`,
		);
	}
	// 存在確認（単一 statSync で TOCTOU と二重 syscall を回避）
	let st;
	try {
		st = statSync(cfg.projectDir);
	} catch {
		throw new Error(
			`config: scraping.curl_cffi.projectDir が存在しません: ${cfg.projectDir}\n`
			+ `  対処: tools/curl-cffi-fetcher/ ディレクトリの絶対パスを設定し、`
			+ `\`cd <projectDir> && uv sync\` で依存をインストールしてください`,
		);
	}
	if (!st.isDirectory()) {
		throw new Error(`config: scraping.curl_cffi.projectDir はディレクトリではありません: ${cfg.projectDir}`);
	}

	// `uv run --no-sync fetch --help` 1 回で uv 実行可能性 + venv / curl_cffi 依存 + entry point をまとめて検証
	// (--no-sync で起動時の意図せぬネットワーク同期・venv 改変を防止)
	let helpResult;
	try {
		helpResult = spawnSync(cfg.uvPath, ['run', '--no-sync', 'fetch', '--help'], {
			encoding: 'utf-8',
			cwd: cfg.projectDir,
			timeout: 15000,
		});
	} catch (e) {
		throw new Error(
			`config: scraping.curl_cffi.uvPath での uv 実行で例外: ${cfg.uvPath}\n`
			+ `  詳細: ${e instanceof Error ? e.message : String(e)}\n`
			+ `  cwd: ${cfg.projectDir}`,
		);
	}
	if (helpResult.error) {
		const errCode = (helpResult.error as NodeJS.ErrnoException).code;
		if (errCode === 'ETIMEDOUT') {
			throw new Error(
				`config: scraping.curl_cffi の \`uv run --no-sync fetch --help\` がタイムアウト (15s) しました: cwd=${cfg.projectDir}\n`
				+ `  詳細: ${helpResult.error.message}`,
			);
		}
		throw new Error(
			`config: scraping.curl_cffi.uvPath で uv が実行できません: ${cfg.uvPath}\n`
			+ `  詳細: ${helpResult.error.message}\n`
			+ `  対処: uv (https://docs.astral.sh/uv/) をインストールし、PATH 上の実体パスを uvPath に設定してください`,
		);
	}
	if (helpResult.status !== 0) {
		const stderr = (helpResult.stderr ?? '').slice(0, 800);
		throw new Error(
			`config: scraping.curl_cffi で \`uv run --no-sync fetch --help\` が失敗: cwd=${cfg.projectDir}\n`
			+ `  exit code: ${helpResult.status}\n`
			+ `  stderr (先頭 800 字): ${stderr}\n`
			+ `  対処の候補:\n`
			+ `    (a) \`cd ${cfg.projectDir} && uv sync\` で依存をインストール\n`
			+ `    (b) tools/curl-cffi-fetcher/pyproject.toml の \`[project.scripts]\` に fetch entry point があるか確認\n`
			+ `    (c) projectDir パスが本当に tools/curl-cffi-fetcher を指しているか確認`,
		);
	}
}

function checkEmbed(config: ParsedConfig): void {
	const embed = config.summaly.embedConfig;
	if (embed === undefined || !embed.enabled) return;

	// placeholder URL 検出 (例: `https://summaly.<your-domain>.com` の `<...>` パターン)
	const baseUrl = config.summaly.embedBaseUrl;
	if (baseUrl !== undefined && PLACEHOLDER_PATTERN.test(baseUrl)) {
		throw new Error(
			`config: embed.publicUrl が placeholder のままです: ${baseUrl}\n`
			+ `  対処: summaly が外部公開されている https URL (Misskey から到達可能なもの) を設定してください`,
		);
	}
	// publicUrl 未設定だが enabled = true → 警告のみ (起動は通す。embed 機能は実質無効になるが、
	// `[embed].enabled = false` への切り替えを促す)
	if (baseUrl === undefined) {
		process.stderr.write(
			`[summaly][embed] enabled = true ですが publicUrl 未設定です。`
			+ `player.url が組み立てられないため embed 機能は実質無効です。\n`,
		);
	}
}

const DEFAULT_PROXY_HEALTHCHECK_TIMEOUT_MS = 5000;

function extractErrorCode(err: unknown, depth = 0): string | undefined {
	if (depth > 4 || typeof err !== 'object' || err === null) return undefined;
	const rec = err as { code?: unknown; cause?: unknown; errors?: unknown };
	if (typeof rec.code === 'string' && rec.code !== '') return rec.code;
	if (Array.isArray(rec.errors)) {
		for (const inner of rec.errors) {
			const code = extractErrorCode(inner, depth + 1);
			if (code !== undefined) return code;
		}
	}
	return extractErrorCode(rec.cause, depth + 1);
}

function isSummalyProxyHealthResponse(body: string): boolean {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return false;
	}
	if (typeof parsed !== 'object' || parsed === null) return false;
	return (parsed as { service?: unknown }).service === 'summaly-proxy';
}

/**
 * 起動時に proxy Worker の `GET /health` へ実疎通確認を行う。
 * DNS / 接続拒否・応答形式不一致など明確な設定ミスのみ起動失敗させ、
 * 旧 Worker (404/403) や一時障害 (timeout / 5xx) は警告を出して起動を継続する。
 */
export async function checkProxyReachability(
	config: ParsedConfig,
	options?: { timeoutMs?: number },
): Promise<void> {
	const cfg = config.summaly.proxyFallback;
	if (cfg === undefined || !cfg.enabled || cfg.startupCheck === false) return;

	const healthUrl = `${cfg.url.replace(/\/+$/, '')}/health`;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_PROXY_HEALTHCHECK_TIMEOUT_MS;
	const guidance = `  対処: [scraping.proxy].url と tools/cf-proxy-worker/README.md のデプロイ手順を確認してください`
		+ ` (確認をスキップするには startupCheck = false を設定)`;

	let res;
	try {
		res = await got(healthUrl, {
			method: 'GET',
			timeout: { request: timeoutMs },
			retry: { limit: 0 },
			followRedirect: false,
			throwHttpErrors: false,
			responseType: 'text',
		});
	} catch (e) {
		const code = extractErrorCode(e);
		const detail = e instanceof Error ? e.message : String(e);
		if (code === 'ENOTFOUND' || code === 'ECONNREFUSED') {
			throw new Error(
				`config: scraping.proxy.url への接続に失敗しました (${code}): ${healthUrl}\n`
				+ `  詳細: ${detail}\n`
				+ guidance,
			);
		}
		process.stderr.write(
			`[summaly][proxy] 起動時ヘルスチェックに到達できませんでしたが起動を継続します: ${healthUrl}\n`
			+ `  詳細: ${detail}\n`
			+ `${guidance}\n`,
		);
		return;
	}

	if (res.statusCode === 200) {
		if (!isSummalyProxyHealthResponse(res.body)) {
			throw new Error(
				`config: scraping.proxy.url の /health 応答が summaly-proxy の形式と一致しません: ${healthUrl}\n`
				+ guidance,
			);
		}
		return;
	}

	if (res.statusCode === 404 || res.statusCode === 403) {
		process.stderr.write(
			`[summaly][proxy] /health が HTTP ${res.statusCode} を返しました。`
			+ `/health 未対応の旧 Worker がデプロイされている可能性があります: ${healthUrl}\n`
			+ `  対処: tools/cf-proxy-worker/README.md に従って再デプロイし、誤った URL でない場合は [scraping.proxy].url も確認してください\n`,
		);
		return;
	}

	process.stderr.write(
		`[summaly][proxy] /health が HTTP ${res.statusCode} を返しましたが起動を継続します: ${healthUrl}\n`
		+ `${guidance}\n`,
	);
}

/**
 * `curl_cffi` デーモンモード有効時に `GET /health` で疎通確認する。
 * 未起動や異常応答時は起動時 fail-fast で対処手順を案内する。
 */
export async function checkCurlCffiDaemonHealth(config: ParsedConfig): Promise<void> {
	const cfg = config.summaly.curlCffiFallback;
	if (cfg === undefined || !cfg.enabled) return;
	const hasDaemon = (cfg.daemonUrl !== undefined && cfg.daemonUrl !== '')
		|| (cfg.socketPath !== undefined && cfg.socketPath !== '');
	if (!hasDaemon) return;

	const endpoint = buildDaemonEndpoint(cfg, '/health');
	try {
		const res = await got.get(endpoint.url, {
			enableUnixSockets: endpoint.enableUnixSockets,
			timeout: { request: 5000 },
			retry: { limit: 0 },
			followRedirect: false,
			throwHttpErrors: false,
		});
		if (res.statusCode !== 200) {
			throw new Error(`HTTP ${res.statusCode}`);
		}
		const body = JSON.parse(res.body) as { ok?: unknown };
		if (body.ok !== true) {
			throw new Error(`unexpected /health payload: ${res.body.slice(0, 200)}`);
		}
	} catch (e) {
		const target = cfg.socketPath ?? cfg.daemonUrl ?? '';
		throw new Error(
			`config: scraping.curl_cffi デーモンのヘルスチェック (/health) に失敗しました: ${target}\n`
			+ `  詳細: ${e instanceof Error ? e.message : String(e)}\n`
			+ `  対処: tools/curl-cffi-fetcher/ で \`uv run fetch-daemon\` が起動しているか、`
			+ `daemonUrl / socketPath が正しいか確認してください`,
		);
	}
}
