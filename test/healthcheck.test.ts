/**
 * 起動時 healthcheck (phase16.4) の単体テスト。
 */

import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { checkCurlCffiDaemonHealth, checkProxyReachability, runConfigHealthchecks } from '../bin/healthcheck.js';
import type { ParsedConfig } from '../bin/config-loader.js';

function emptyConfig(): ParsedConfig {
	return { server: {}, summaly: {} };
}

describe('runConfigHealthchecks — proxy', () => {
	test('placeholder URL `<your>.workers.dev` で起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.proxyFallback = {
			enabled: true,
			url: 'https://summaly-proxy.<your>.workers.dev',
			secret: 'real-secret',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/scraping\.proxy\.url が placeholder/);
	});

	test('placeholder secret `...` で起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.proxyFallback = {
			enabled: true,
			url: 'https://real-proxy.workers.dev',
			secret: '...',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/scraping\.proxy\.secret が placeholder/);
	});

	test('placeholder secret `<...>` 形式でも起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.proxyFallback = {
			enabled: true,
			url: 'https://real-proxy.workers.dev',
			secret: '<your-shared-secret>',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/scraping\.proxy\.secret が placeholder/);
	});

	test('実値設定なら通過', () => {
		const cfg = emptyConfig();
		cfg.summaly.proxyFallback = {
			enabled: true,
			url: 'https://real-proxy.workers.dev',
			secret: 'real-shared-secret',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});

	test('proxyFallback 未設定なら何もチェックしない', () => {
		const cfg = emptyConfig();
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});
});

describe('runConfigHealthchecks — curl_cffi', () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), 'summaly-healthcheck-'));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	test('placeholder projectDir `/path/to/...` で起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '/path/to/summaly/tools/curl-cffi-fetcher',
			uvPath: 'uv',
			impersonate: 'chrome120',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/curl_cffi\.projectDir が placeholder/);
	});

	test('存在しない projectDir で起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '/nonexistent/dir/' + Date.now(),
			uvPath: 'uv',
			impersonate: 'chrome120',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/projectDir が存在しません/);
	});

	test('uvPath が PATH に無い + 実行不可で起動失敗', () => {
		const cfg = emptyConfig();
		const subDir = join(tmpDir, 'curl-cffi-fetcher');
		mkdirSync(subDir);
		cfg.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: subDir,
			uvPath: '/nonexistent/uv-binary-' + Date.now(),
			impersonate: 'chrome120',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/uv が実行できません|uv 実行で例外/);
	});

	test('projectDir がディレクトリではなくファイルの場合は起動失敗', () => {
		const cfg = emptyConfig();
		const filePath = join(tmpDir, 'not-a-dir');
		writeFileSync(filePath, 'hello', 'utf8');
		cfg.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: filePath,
			uvPath: 'uv',
			impersonate: 'chrome120',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/ディレクトリではありません/);
	});

	test('fake uv が `run --no-sync fetch --help` で非 0 終了したら起動失敗', () => {
		const cfg = emptyConfig();
		const subDir = join(tmpDir, 'curl-cffi-fetcher');
		mkdirSync(subDir);
		const fakeUv = join(tmpDir, 'fake-uv.sh');
		writeFileSync(fakeUv, '#!/bin/sh\necho "venv missing" >&2\nexit 1\n', 'utf8');
		chmodSync(fakeUv, 0o755);
		cfg.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: subDir,
			uvPath: fakeUv,
			impersonate: 'chrome120',
			timeoutMs: 30000,
		};
		expect(() => runConfigHealthchecks(cfg)).toThrow(/uv run --no-sync fetch --help/);
	});

	test('curlCffiFallback 未設定なら何もチェックしない', () => {
		const cfg = emptyConfig();
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});

	test('enabled = false なら何もチェックしない (placeholder でも通過)', () => {
		const cfg = emptyConfig();
		cfg.summaly.curlCffiFallback = {
			enabled: false,
			projectDir: '/path/to/x',
			uvPath: '/nonexistent/uv',
			impersonate: 'chrome120',
			timeoutMs: 30000,
		} as never;
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});
});

describe('runConfigHealthchecks — embed', () => {
	test('placeholder publicUrl で起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.embedConfig = { enabled: true, allowedPlugins: ['syosetu'], frameAncestors: ['*'] };
		cfg.summaly.embedBaseUrl = 'https://summaly.<your-domain>.com';
		expect(() => runConfigHealthchecks(cfg)).toThrow(/embed\.publicUrl が placeholder/);
	});

	test('実 publicUrl 設定なら通過', () => {
		const cfg = emptyConfig();
		cfg.summaly.embedConfig = { enabled: true, allowedPlugins: ['syosetu'], frameAncestors: ['*'] };
		cfg.summaly.embedBaseUrl = 'https://summaly.example.com';
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});

	test('embed.enabled = true + publicUrl 未設定 は warning のみで起動は通る', () => {
		const cfg = emptyConfig();
		cfg.summaly.embedConfig = { enabled: true, allowedPlugins: ['syosetu'], frameAncestors: ['*'] };
		cfg.summaly.embedBaseUrl = undefined;
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});

	test('embed.enabled = false なら何もチェックしない', () => {
		const cfg = emptyConfig();
		cfg.summaly.embedConfig = { enabled: false, allowedPlugins: [], frameAncestors: [] };
		cfg.summaly.embedBaseUrl = 'https://summaly.<placeholder>.com';
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});
});

describe('runConfigHealthchecks — sqliteCachePath', () => {
	test('placeholder `<...>` 形式で起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.sqliteCachePath = '/var/cache/<your>/cache.sqlite';
		expect(() => runConfigHealthchecks(cfg)).toThrow(/summaly\.cache\.sqlitePath が placeholder/);
	});

	test('placeholder `/path/to/...` 形式で起動失敗', () => {
		const cfg = emptyConfig();
		cfg.summaly.sqliteCachePath = '/path/to/cache.sqlite';
		expect(() => runConfigHealthchecks(cfg)).toThrow(/summaly\.cache\.sqlitePath が placeholder/);
	});

	test('実パスなら通過', () => {
		const cfg = emptyConfig();
		cfg.summaly.sqliteCachePath = '/var/cache/summaly/cache.sqlite';
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});

	test('sqliteCachePath 未設定なら何もチェックしない', () => {
		const cfg = emptyConfig();
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});
});

describe('checkProxyReachability', () => {
	let app: FastifyInstance | undefined;
	let stderrSpy: ReturnType<typeof vi.spyOn>;
	let stderrOutput: string;
	const pendingTimers: ReturnType<typeof setTimeout>[] = [];

	beforeEach(() => {
		stderrOutput = '';
		stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
			stderrOutput += typeof chunk === 'string' ? chunk : chunk.toString();
			return true;
		});
	});

	afterEach(async () => {
		for (const t of pendingTimers.splice(0)) clearTimeout(t);
		stderrSpy.mockRestore();
		if (app !== undefined) {
			await app.close();
			app = undefined;
		}
	});

	async function startServer(setup: (server: FastifyInstance) => void): Promise<string> {
		const server = Fastify();
		setup(server);
		const address = await server.listen({ host: '127.0.0.1', port: 0 });
		app = server;
		return address;
	}

	function proxyConfig(url: string, overrides?: { enabled?: boolean; startupCheck?: boolean }): ParsedConfig {
		const cfg = emptyConfig();
		cfg.summaly.proxyFallback = {
			enabled: overrides?.enabled ?? true,
			url,
			secret: 'test-secret',
			timeoutMs: 30000,
			startupCheck: overrides?.startupCheck ?? true,
		};
		return cfg;
	}

	test('200 かつ service=summaly-proxy で通過（末尾スラッシュも正規化）', async () => {
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => {
				return reply.code(200).send({ ok: true, service: 'summaly-proxy' });
			});
		});
		await expect(checkProxyReachability(proxyConfig(`${baseUrl}/`))).resolves.toBeUndefined();
		expect(stderrOutput).toBe('');
	});

	test('200 だが service 不一致なら起動失敗', async () => {
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => {
				return reply.code(200).send({ ok: true, service: 'other-service' });
			});
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl))).rejects.toThrow(
			/summaly-proxy の形式と一致しません.*\/health/,
		);
	});

	test('200 だが JSON でなければ起動失敗', async () => {
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => {
				return reply.code(200).type('text/html').send('<html>not json</html>');
			});
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl))).rejects.toThrow(
			/summaly-proxy の形式と一致しません.*\/health/,
		);
	});

	test('404 は旧 Worker の可能性があるため警告のみで継続', async () => {
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => reply.code(404).send('not found'));
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl))).resolves.toBeUndefined();
		expect(stderrOutput).toContain('HTTP 404');
		expect(stderrOutput).toContain(`${baseUrl}/health`);
		expect(stderrOutput).toContain('tools/cf-proxy-worker/README.md');
	});

	test('403 は旧 Worker の可能性があるため警告のみで継続', async () => {
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => reply.code(403).send('forbidden'));
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl))).resolves.toBeUndefined();
		expect(stderrOutput).toContain('HTTP 403');
		expect(stderrOutput).toContain(`${baseUrl}/health`);
		expect(stderrOutput).toContain('tools/cf-proxy-worker/README.md');
	});

	test('5xx は一時障害とみなして警告のみで継続', async () => {
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => reply.code(503).send('unavailable'));
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl))).resolves.toBeUndefined();
		expect(stderrOutput).toContain('HTTP 503');
		expect(stderrOutput).toContain(`${baseUrl}/health`);
	});

	test('接続拒否 (ECONNREFUSED) は起動失敗', async () => {
		const baseUrl = await startServer(() => {});
		await app!.close();
		app = undefined;

		await expect(checkProxyReachability(proxyConfig(baseUrl))).rejects.toThrow(/ECONNREFUSED/);
	});

	test('タイムアウトは警告のみで継続', async () => {
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => {
				await new Promise<void>((resolve) => {
					pendingTimers.push(setTimeout(resolve, 300));
				});
				return reply.code(200).send({ ok: true, service: 'summaly-proxy' });
			});
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl), { timeoutMs: 80 })).resolves.toBeUndefined();
		expect(stderrOutput).toContain(`${baseUrl}/health`);
		expect(stderrOutput).toContain('起動を継続します');
	});

	test('startupCheck = false なら通信しない', async () => {
		let hits = 0;
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => {
				hits++;
				return reply.code(500).send('should not be called');
			});
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl, { startupCheck: false }))).resolves.toBeUndefined();
		expect(hits).toBe(0);
		expect(stderrOutput).toBe('');
	});

	test('enabled = false なら通信しない', async () => {
		let hits = 0;
		const baseUrl = await startServer((server) => {
			server.get('/health', async (_req, reply) => {
				hits++;
				return reply.code(500).send('should not be called');
			});
		});
		await expect(checkProxyReachability(proxyConfig(baseUrl, { enabled: false }))).resolves.toBeUndefined();
		expect(hits).toBe(0);
		expect(stderrOutput).toBe('');
	});
});

describe('runConfigHealthchecks / checkCurlCffiDaemonHealth — curl_cffi daemon', () => {
	let servers: Server[] = [];
	let sockDir: string;

	beforeEach(() => {
		sockDir = mkdtempSync(join(tmpdir(), 'hc-'));
	});

	afterEach(async () => {
		for (const s of servers) {
			await new Promise<void>(resolve => s.close(() => resolve()));
		}
		servers = [];
		rmSync(sockDir, { recursive: true, force: true });
	});

	test('daemonUrl / socketPath の placeholder と排他違反を起動失敗で検出', () => {
		const cfgBoth = emptyConfig();
		cfgBoth.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			daemonUrl: 'http://127.0.0.1:8788',
			socketPath: '/run/summaly/curl-cffi.sock',
		};
		expect(() => runConfigHealthchecks(cfgBoth)).toThrow(/排他/);

		const cfgUrlPlaceholder = emptyConfig();
		cfgUrlPlaceholder.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			daemonUrl: 'http://<host>:8788',
		};
		expect(() => runConfigHealthchecks(cfgUrlPlaceholder)).toThrow(/daemonUrl が placeholder/);

		const cfgSockPlaceholder = emptyConfig();
		cfgSockPlaceholder.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			socketPath: '/path/to/curl-cffi.sock',
		};
		expect(() => runConfigHealthchecks(cfgSockPlaceholder)).toThrow(/socketPath が placeholder/);

		const cfgSecretDots = emptyConfig();
		cfgSecretDots.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			daemonUrl: 'http://127.0.0.1:8788',
			daemonSecret: '...',
		};
		expect(() => runConfigHealthchecks(cfgSecretDots)).toThrow(/daemonSecret が placeholder/);

		const cfgSecretAngle = emptyConfig();
		cfgSecretAngle.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			socketPath: '/run/summaly/curl-cffi.sock',
			daemonSecret: '<your-daemon-secret>',
		};
		expect(() => runConfigHealthchecks(cfgSecretAngle)).toThrow(/daemonSecret が placeholder/);
	});

	test('TCP および UDS の /health が 200 { ok: true } なら通過', async () => {
		const tcpServer = http.createServer((req, res) => {
			if (req.url === '/health') {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			res.writeHead(404).end();
		});
		servers.push(tcpServer);
		const daemonUrl = await new Promise<string>((resolve) => {
			tcpServer.listen(0, '127.0.0.1', () => {
				const addr = tcpServer.address() as AddressInfo;
				resolve(`http://127.0.0.1:${addr.port}`);
			});
		});

		const cfgTcp = emptyConfig();
		cfgTcp.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			daemonUrl,
		};
		await expect(checkCurlCffiDaemonHealth(cfgTcp)).resolves.toBeUndefined();

		const sockPath = join(sockDir, 'd.sock');
		const unixServer = http.createServer((_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: true }));
		});
		servers.push(unixServer);
		await new Promise<void>((resolve) => unixServer.listen(sockPath, () => resolve()));

		const cfgUnix = emptyConfig();
		cfgUnix.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			socketPath: sockPath,
		};
		await expect(checkCurlCffiDaemonHealth(cfgUnix)).resolves.toBeUndefined();
	});

	test('/health が 500 または { ok: false } の場合は失敗', async () => {
		const badServer = http.createServer((_req, res) => {
			res.writeHead(500, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: false }));
		});
		servers.push(badServer);
		const daemonUrl = await new Promise<string>((resolve) => {
			badServer.listen(0, '127.0.0.1', () => {
				const addr = badServer.address() as AddressInfo;
				resolve(`http://127.0.0.1:${addr.port}`);
			});
		});
		const cfg = emptyConfig();
		cfg.summaly.curlCffiFallback = {
			enabled: true,
			projectDir: '',
			uvPath: 'uv',
			impersonate: 'chrome',
			timeoutMs: 5000,
			daemonUrl,
		};
		await expect(checkCurlCffiDaemonHealth(cfg)).rejects.toThrow(/ヘルスチェック/);
	});
});

describe('runConfigHealthchecks — home_relay', () => {
	test('enabled = false なら placeholder でも通過する', () => {
		const cfg = emptyConfig();
		cfg.summaly.homeRelay = {
			enabled: false,
			url: 'https://home-relay.<your-domain>.com',
			secret: '...',
			timeoutMs: 30000,
			impersonate: 'chrome',
		};
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});

	test('enabled = true で placeholder URL / secret は起動失敗', () => {
		const cfgUrl = emptyConfig();
		cfgUrl.summaly.homeRelay = {
			enabled: true,
			url: 'https://home-relay.<your-domain>.com',
			secret: 'real-secret',
			timeoutMs: 30000,
			impersonate: 'chrome',
		};
		expect(() => runConfigHealthchecks(cfgUrl)).toThrow(/home_relay\.url が placeholder/);

		const cfgSecretDots = emptyConfig();
		cfgSecretDots.summaly.homeRelay = {
			enabled: true,
			url: 'https://home-relay.example.com',
			secret: '...',
			timeoutMs: 30000,
			impersonate: 'chrome',
		};
		expect(() => runConfigHealthchecks(cfgSecretDots)).toThrow(/home_relay\.secret が placeholder/);

		const cfgSecretAngle = emptyConfig();
		cfgSecretAngle.summaly.homeRelay = {
			enabled: true,
			url: 'https://home-relay.example.com',
			secret: '<your-secret>',
			timeoutMs: 30000,
			impersonate: 'chrome',
		};
		expect(() => runConfigHealthchecks(cfgSecretAngle)).toThrow(/home_relay\.secret が placeholder/);
	});

	test('実値設定なら通過', () => {
		const cfg = emptyConfig();
		cfg.summaly.homeRelay = {
			enabled: true,
			url: 'https://home-relay.example.com',
			secret: 'real-secret',
			timeoutMs: 30000,
			impersonate: 'chrome',
		};
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});
});

describe('runConfigHealthchecks — browser_render', () => {
	test('enabled = false なら placeholder でも通過する', () => {
		const cfg = emptyConfig();
		cfg.summaly.browserRender = {
			enabled: false,
			url: 'https://summaly-browser.<your>.workers.dev',
			secret: '...',
			timeoutMs: 15000,
			dailyBrowserSeconds: 480,
		};
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});

	test('enabled = true で placeholder URL / secret は起動失敗', () => {
		const cfgUrl = emptyConfig();
		cfgUrl.summaly.browserRender = {
			enabled: true,
			url: 'https://summaly-browser.<your>.workers.dev',
			secret: 'real-secret',
			timeoutMs: 15000,
			dailyBrowserSeconds: 480,
		};
		expect(() => runConfigHealthchecks(cfgUrl)).toThrow(/browser_render\.url が placeholder/);

		const cfgSecretDots = emptyConfig();
		cfgSecretDots.summaly.browserRender = {
			enabled: true,
			url: 'https://summaly-browser.example.workers.dev',
			secret: '...',
			timeoutMs: 15000,
			dailyBrowserSeconds: 480,
		};
		expect(() => runConfigHealthchecks(cfgSecretDots)).toThrow(/browser_render\.secret が placeholder/);

		const cfgSecretAngle = emptyConfig();
		cfgSecretAngle.summaly.browserRender = {
			enabled: true,
			url: 'https://summaly-browser.example.workers.dev',
			secret: '<your-secret>',
			timeoutMs: 15000,
			dailyBrowserSeconds: 480,
		};
		expect(() => runConfigHealthchecks(cfgSecretAngle)).toThrow(/browser_render\.secret が placeholder/);
	});

	test('実値設定なら通過', () => {
		const cfg = emptyConfig();
		cfg.summaly.browserRender = {
			enabled: true,
			url: 'https://summaly-browser.example.workers.dev',
			secret: 'real-secret',
			timeoutMs: 15000,
			dailyBrowserSeconds: 480,
		};
		expect(() => runConfigHealthchecks(cfg)).not.toThrow();
	});
});
