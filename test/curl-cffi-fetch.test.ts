/**
 * src/utils/curl-cffi-fetch.ts の単体テスト + 統合テスト (phase12.5)。
 *
 * spawn 経由の挙動は **Node.js で書かれた fake CLI スクリプト** を tmp ディレクトリに置いて
 * `uvPath` に指定することで mock する。`uv run fetch <url>` と同じ argv 形で呼ばれるため、
 * 実際の `uv` が無くても spawn 〜 stdout JSON パース 〜 Got.Response 整形のフローを exercise できる。
 *
 * gating ロジック (enabled / categories / domains / protocol) の検証は、
 * 1 段目の `getResponseWithProxyFallback` を実 HTTP に依存させないため、
 * `.invalid` ドメインで「DNS 失敗 → 原エラー伝播」だけ確認する。
 */

import { describe, expect, test, beforeEach, afterEach } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
	viaCurlCffi,
	pickOverrideHeaders,
	signDaemonRequest,
	buildDaemonEndpoint,
	type CurlCffiFallbackConfig,
} from '@/utils/curl-cffi-fetch.js';
import { StatusError } from '@/utils/status-error.js';
import { HedgeAbortedError, type GotOptions } from '@/utils/got.js';

let tmpDir: string;
let mockScript: string;

beforeEach(() => {
	tmpDir = mkdtempSync(path.join(tmpdir(), 'curl-cffi-test-'));
	mockScript = path.join(tmpDir, 'mock-cli.mjs');
});

afterEach(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

function writeMockCli(script: string) {
	writeFileSync(mockScript, script);
	chmodSync(mockScript, 0o755);
}

function makeConfig(overrides: Partial<CurlCffiFallbackConfig> = {}): CurlCffiFallbackConfig {
	return {
		enabled: true,
		uvPath: mockScript,
		projectDir: tmpDir,
		impersonate: 'chrome120',
		timeoutMs: 5000,
		...overrides,
	};
}

function makeArgs(overrides: Partial<GotOptions> = {}): GotOptions {
	return {
		url: 'https://example.com/page',
		method: 'GET',
		headers: { 'user-agent': 'SummalyBot' },
		typeFilter: /^(text\/html|application\/xhtml\+xml)/,
		...overrides,
	};
}

describe('viaCurlCffi (spawn 経由 CLI 呼び出しの直接テスト)', () => {
	test('成功: fake CLI が status 200 + HTML を返す → Got.Response<string> 形式に整形される', async () => {
		writeMockCli(`#!/usr/bin/env node
const url = process.argv[3] ?? '';
console.log(JSON.stringify({
	status: 200,
	final_url: url,
	content_type: 'text/html;charset=UTF-8',
	headers: { 'content-type': 'text/html;charset=UTF-8', 'x-test-header': 'curl-cffi-mock' },
	body: '<html><title>Mock OK</title></html>',
}));
`);
		const res = await viaCurlCffi(makeArgs({ url: 'https://example.com/test-success' }), makeConfig());
		expect(res.statusCode).toBe(200);
		expect(res.body).toContain('<title>Mock OK</title>');
		expect(res.headers['content-type']).toBe('text/html;charset=UTF-8');
		expect(res.headers['x-test-header']).toBe('curl-cffi-mock');
		expect(res.url).toBe('https://example.com/test-success');
		// ip は curl_cffi 経由のため undefined
		expect(res.ip).toBeUndefined();
	});

	test('CLI が argv に impersonate / timeout / max-bytes を受け取る (spawn 引数の検証)', async () => {
		// 全 argv を再エコーする mock
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({
	status: 200,
	final_url: 'https://example.com/x',
	content_type: 'text/html',
	headers: { 'content-type': 'text/html', 'x-argv': process.argv.slice(2).join('|') },
	body: '<html></html>',
}));
`);
		const cfg = makeConfig({ impersonate: 'firefox120', timeoutMs: 8000 });
		const args = makeArgs({ url: 'https://example.com/x', responseTimeout: 15000, contentLengthLimit: 2 * 1024 * 1024 });
		const res = await viaCurlCffi(args, cfg);
		const argv = res.headers['x-argv'] as string;
		// argv 順: 'run', 'fetch', URL, '--impersonate', 'firefox120', '--timeout', '15', '--max-bytes', '2097152', '--header', 'user-agent:SummalyBot'
		// 末尾の --header は makeArgs() のデフォルト `headers: { 'user-agent': 'SummalyBot' }` が
		// `pickOverrideHeaders` の allowlist (`user-agent`) を通って CLI に渡されることを示す。
		expect(argv).toBe('run|fetch|https://example.com/x|--impersonate|firefox120|--timeout|15|--max-bytes|2097152|--header|user-agent:SummalyBot');
	});

	test('CLI が status >= 400 を返したら StatusError', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({
	status: 503,
	final_url: process.argv[3] ?? '',
	content_type: 'text/html',
	headers: {},
	body: 'Service Unavailable',
}));
`);
		await expect(viaCurlCffi(makeArgs(), makeConfig())).rejects.toBeInstanceOf(StatusError);
	});

	test('CLI がエラー JSON (timeout category) を返したら Error', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({ error: 'Connection timed out', category: 'timeout' }));
`);
		await expect(viaCurlCffi(makeArgs(), makeConfig())).rejects.toThrow(/curl_cffi.*timeout.*Connection timed out/);
	});

	test('content_type が typeFilter に合わない場合は reject', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({
	status: 200,
	final_url: process.argv[3] ?? '',
	content_type: 'application/octet-stream',
	headers: { 'content-type': 'application/octet-stream' },
	body: 'binary garbage',
}));
`);
		await expect(viaCurlCffi(makeArgs(), makeConfig())).rejects.toThrow(/Rejected by type filter.*via curl_cffi/);
	});

	test('CLI が malformed JSON を吐いたら Error', async () => {
		writeMockCli(`#!/usr/bin/env node
process.stdout.write('not a json');
`);
		await expect(viaCurlCffi(makeArgs(), makeConfig())).rejects.toThrow(/curl_cffi: malformed JSON/);
	});

	test('uv バイナリが存在しないと spawn が ENOENT で失敗 → 詳細メッセージ付きで throw', async () => {
		const cfg = makeConfig({ uvPath: '/nonexistent/uv-binary-not-here' });
		await expect(viaCurlCffi(makeArgs(), cfg)).rejects.toThrow(/curl_cffi spawn failed.*uv が未インストール/);
	});

	test('final_url が CLI から返されたら url に反映される', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({
	status: 200,
	final_url: 'https://www.example.com/redirected',
	content_type: 'text/html',
	headers: { 'content-type': 'text/html' },
	body: '<html></html>',
}));
`);
		const res = await viaCurlCffi(makeArgs({ url: 'https://example.com/start' }), makeConfig());
		expect(res.url).toBe('https://www.example.com/redirected');
	});

	test('final_url が不正な URL なら無視して args.url を維持', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({
	status: 200,
	final_url: 'not-a-url',
	content_type: 'text/html',
	headers: { 'content-type': 'text/html' },
	body: '<html></html>',
}));
`);
		const res = await viaCurlCffi(makeArgs({ url: 'https://example.com/start' }), makeConfig());
		expect(res.url).toBe('https://example.com/start');
	});

	test('複数 --header が argv に追加される (Accept + Accept-Language の同時指定)', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({
	status: 200,
	final_url: 'https://example.com/api',
	content_type: 'application/json',
	headers: { 'content-type': 'application/json', 'x-argv': process.argv.slice(2).join('|') },
	body: '{}',
}));
`);
		const args = makeArgs({
			url: 'https://example.com/api',
			headers: {
				accept: 'application/json',
				'accept-language': 'ja',
				'user-agent': 'SummalyBot',
			},
			typeFilter: /^application\/(?:json|.*\+json)/,
		});
		const res = await viaCurlCffi(args, makeConfig());
		const argv = res.headers['x-argv'] as string;
		expect(argv).toContain('--header|accept:application/json');
		expect(argv).toContain('--header|accept-language:ja');
		expect(argv).toContain('--header|user-agent:SummalyBot');
	});

	test('allowlist 外のヘッダ (Range / Content-Type 等) は CLI に渡らない', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({
	status: 200,
	final_url: 'https://example.com/api',
	content_type: 'application/json',
	headers: { 'content-type': 'application/json', 'x-argv': process.argv.slice(2).join('|') },
	body: '{}',
}));
`);
		const args = makeArgs({
			url: 'https://example.com/api',
			headers: {
				accept: 'application/json',
				range: 'bytes=0-1024',
				'content-type': 'text/plain',
				'x-custom': 'foo',
			},
			typeFilter: /^application\/(?:json|.*\+json)/,
		});
		const res = await viaCurlCffi(args, makeConfig());
		const argv = res.headers['x-argv'] as string;
		expect(argv).toContain('--header|accept:application/json');
		expect(argv).not.toContain('range:');
		expect(argv).not.toContain('content-type:');
		expect(argv).not.toContain('x-custom:');
	});

	test('externalSignal が既に aborted の場合は spawn せず HedgeAbortedError を throw', async () => {
		const ac = new AbortController();
		ac.abort();
		const cfg = makeConfig({ uvPath: '/nonexistent/should-not-spawn' });
		await expect(viaCurlCffi(makeArgs(), cfg, ac.signal)).rejects.toBeInstanceOf(HedgeAbortedError);
	});

	test('実行中に externalSignal で abort されたら HedgeAbortedError で子プロセス終了', async () => {
		writeMockCli(`#!/usr/bin/env node
setTimeout(() => {}, 30000);
`);
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 50);
		await expect(viaCurlCffi(makeArgs(), makeConfig({ timeoutMs: 10000 }), ac.signal))
			.rejects.toBeInstanceOf(HedgeAbortedError);
	});

	test('timeoutMs 超過で子プロセスを SIGKILL して timeout エラー', async () => {
		writeMockCli(`#!/usr/bin/env node
setTimeout(() => {}, 30000);
`);
		await expect(viaCurlCffi(makeArgs(), makeConfig({ timeoutMs: 80 })))
			.rejects.toThrow(/curl_cffi spawn timeout/);
	});

	test('CLI が ssrf_blocked エラー JSON を返したら Private IP rejected として throw', async () => {
		writeMockCli(`#!/usr/bin/env node
console.log(JSON.stringify({ error: 'non-public ip 100.64.0.1', category: 'ssrf_blocked' }));
`);
		await expect(viaCurlCffi(makeArgs(), makeConfig()))
			.rejects.toThrow(/Private IP rejected/);
	});

	test('stdout が上限サイズを超過したら maxSize exceeded で中断', async () => {
		writeMockCli(`#!/usr/bin/env node
process.stdout.write(JSON.stringify({
	status: 200,
	final_url: 'https://example.com/big',
	content_type: 'text/html',
	headers: { 'content-type': 'text/html' },
	body: 'x'.repeat(200000),
}));
`);
		// maxBytes = 1000 → stdout 上限 = 1000 + 64 KiB = 66536 bytes → 200KB 出力は超過で即中断
		await expect(viaCurlCffi(makeArgs({ contentLengthLimit: 1000 }), makeConfig()))
			.rejects.toThrow(/maxSize exceeded/);
	});

	test('マルチバイト UTF-8 が stdout チャンク境界で分割されても文字化けしない', async () => {
		writeMockCli(`#!/usr/bin/env node
const payload = Buffer.from(JSON.stringify({
	status: 200,
	final_url: 'https://example.com/jp',
	content_type: 'text/html; charset=utf-8',
	headers: { 'content-type': 'text/html; charset=utf-8' },
	body: '<html><title>日本語絵文字テスト🎉🚀</title></html>',
}), 'utf8');
// 1 バイトずつ書いて UTF-8 マルチバイト文字を強制的にチャンク分割
for (let i = 0; i < payload.length; i += 2) {
	process.stdout.write(payload.subarray(i, i + 2));
}
`);
		const res = await viaCurlCffi(makeArgs(), makeConfig());
		expect(res.body).toContain('日本語絵文字テスト🎉🚀');
	});
});

describe('pickOverrideHeaders (allowlist フィルタ)', () => {
	test('allowlist (accept / accept-language / referer / user-agent) は通す', () => {
		const result = pickOverrideHeaders({
			accept: 'application/json',
			'accept-language': 'ja',
			referer: 'https://example.com/',
			'user-agent': 'SummalyBot',
		});
		expect(result).toEqual({
			accept: 'application/json',
			'accept-language': 'ja',
			referer: 'https://example.com/',
			'user-agent': 'SummalyBot',
		});
	});

	test('allowlist 外 (Range / Content-Type / X-Custom 等) は除外', () => {
		const result = pickOverrideHeaders({
			accept: 'application/json',
			range: 'bytes=0-1024',
			'content-type': 'text/plain',
			'x-custom': 'foo',
		});
		expect(result).toEqual({ accept: 'application/json' });
	});

	test('大文字小文字を区別せず allowlist 判定', () => {
		const result = pickOverrideHeaders({
			Accept: 'application/json',
			'User-Agent': 'SummalyBot',
		});
		expect(result).toEqual({
			Accept: 'application/json',
			'User-Agent': 'SummalyBot',
		});
	});

	test('value が undefined / 空文字なら除外 (CLI 側の事故防止)', () => {
		const result = pickOverrideHeaders({
			accept: 'application/json',
			'accept-language': undefined,
			'user-agent': '',
		});
		expect(result).toEqual({ accept: 'application/json' });
	});

	test('header 名に `:` が含まれている不正値は除外 (CLI parse 衝突防止)', () => {
		const result = pickOverrideHeaders({
			'accept:weird': 'value',
			accept: 'application/json',
		});
		expect(result).toEqual({ accept: 'application/json' });
	});
});

describe('viaCurlCffi (常駐デーモン HTTP / UDS モード)', () => {
	let servers: Server[] = [];
	let sockDir: string;

	beforeEach(() => {
		sockDir = mkdtempSync(path.join(tmpdir(), 'cf-'));
	});

	afterEach(async () => {
		for (const s of servers) {
			await new Promise<void>(resolve => s.close(() => resolve()));
		}
		servers = [];
		rmSync(sockDir, { recursive: true, force: true });
	});

	function listenTcp(handler: http.RequestListener): Promise<string> {
		const server = http.createServer(handler);
		servers.push(server);
		return new Promise((resolve) => {
			server.listen(0, '127.0.0.1', () => {
				const addr = server.address() as AddressInfo;
				resolve(`http://127.0.0.1:${addr.port}`);
			});
		});
	}

	function listenUnix(handler: http.RequestListener): Promise<string> {
		const sockPath = path.join(sockDir, 'd.sock');
		const server = http.createServer(handler);
		servers.push(server);
		return new Promise((resolve) => {
			server.listen(sockPath, () => resolve(sockPath));
		});
	}

	function readBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve) => {
			const chunks: Buffer[] = [];
			req.on('data', (c: Buffer) => chunks.push(c));
			req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		});
	}

	test('buildDaemonEndpoint は socketPath を got 形式の http://unix:<path>:/fetch に変換する', () => {
		expect(buildDaemonEndpoint({ socketPath: '/run/summaly/curl-cffi.sock' }, '/fetch')).toEqual({
			url: 'http://unix:/run/summaly/curl-cffi.sock:/fetch',
			enableUnixSockets: true,
		});
		expect(buildDaemonEndpoint({ daemonUrl: 'http://127.0.0.1:8788/' }, '/health')).toEqual({
			url: 'http://127.0.0.1:8788/health',
			enableUnixSockets: false,
		});
	});

	test('TCP デーモン経由で 200 HTML を取得し v2 HMAC 署名検証が通る', async () => {
		const secret = 'daemon-hmac-secret';
		const seenNonces = new Set<string>();
		let lastBody = '';
		const daemonUrl = await listenTcp(async (req, res) => {
			const raw = await readBody(req);
			lastBody = raw;
			const ts = String(req.headers['x-summaly-ts'] ?? '');
			const nonce = String(req.headers['x-summaly-nonce'] ?? '');
			const sig = String(req.headers['x-summaly-sig'] ?? '');
			const bodyHash = createHash('sha256').update(raw, 'utf8').digest('hex');
			const expected = createHmac('sha256', secret)
				.update(`POST\n/fetch\n${ts}\n${nonce}\n${bodyHash}`, 'utf8')
				.digest('hex');
			if (sig !== expected || seenNonces.has(nonce)) {
				res.writeHead(403, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ error: 'unauthorized', category: 'other' }));
				return;
			}
			seenNonces.add(nonce);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/final',
				content_type: 'text/html; charset=utf-8',
				headers: { 'content-type': 'text/html; charset=utf-8' },
				body: '<html><title>Daemon OK</title></html>',
			}));
		});

		const cfg = makeConfig({
			uvPath: '/nonexistent/should-not-spawn',
			daemonUrl,
			daemonSecret: secret,
		});
		const res = await viaCurlCffi(makeArgs({ url: 'https://example.com/start' }), cfg);
		expect(res.statusCode).toBe(200);
		expect(res.url).toBe('https://example.com/final');
		expect(res.body).toContain('Daemon OK');
		expect(JSON.parse(lastBody)).toMatchObject({
			url: 'https://example.com/start',
			impersonate: 'chrome120',
			headers: { 'user-agent': 'SummalyBot' },
		});

		// nonce 再送と body 改ざんは 403 で拒否される
		const signed = signDaemonRequest('POST', '/fetch', lastBody, secret, Date.now(), 'fixed-nonce');
		const postRaw = async (body: string, hdrs: Record<string, string>) => new Promise<number>((resolve) => {
			const r = http.request(`${daemonUrl}/fetch`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...hdrs },
			}, (resp) => {
				resp.resume();
				resp.on('end', () => resolve(resp.statusCode ?? 0));
			});
			r.end(body);
		});
		expect(await postRaw(lastBody, signed)).toBe(200);
		expect(await postRaw(lastBody, signed)).toBe(403);
		const fresh = signDaemonRequest('POST', '/fetch', lastBody, secret, Date.now(), 'tamper-nonce');
		expect(await postRaw(JSON.stringify({ url: 'https://evil.example/' }), fresh)).toBe(403);
	});

	test('Unix ドメインソケット経由で 200 HTML を取得できる', async () => {
		const socketPath = await listenUnix(async (req, res) => {
			await readBody(req);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/uds',
				content_type: 'text/html',
				headers: { 'content-type': 'text/html' },
				body: '<html><title>UDS OK</title></html>',
			}));
		});
		const res = await viaCurlCffi(
			makeArgs({ url: 'https://example.com/uds' }),
			makeConfig({ uvPath: '/nonexistent/should-not-spawn', socketPath }),
		);
		expect(res.statusCode).toBe(200);
		expect(res.body).toContain('UDS OK');
	});

	test('実行中に externalSignal で abort されると HedgeAbortedError を throw する', async () => {
		const daemonUrl = await listenTcp((_req, res) => {
			setTimeout(() => {
				if (!res.writableEnded) {
					res.writeHead(200, { 'content-type': 'application/json' });
					res.end(JSON.stringify({ status: 200, final_url: '', content_type: 'text/html', headers: {}, body: '' }));
				}
			}, 2000);
		});
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 30);
		await expect(viaCurlCffi(makeArgs(), makeConfig({ daemonUrl, timeoutMs: 5000 }), ac.signal))
			.rejects.toBeInstanceOf(HedgeAbortedError);
	});

	test('503 overloaded・ssrf_blocked・maxSize 超過を適切にエラー変換する', async () => {
		const url503 = await listenTcp((_req, res) => {
			res.writeHead(503, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'too many concurrent requests', category: 'overloaded' }));
		});
		await expect(viaCurlCffi(makeArgs(), makeConfig({ daemonUrl: url503 })))
			.rejects.toThrow(/overloaded \(503\)/);

		const urlSsrf = await listenTcp((_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ error: 'private IP rejected: 127.0.0.1', category: 'ssrf_blocked' }));
		});
		await expect(viaCurlCffi(makeArgs(), makeConfig({ daemonUrl: urlSsrf })))
			.rejects.toThrow(/Private IP rejected/);

		const urlBig = await listenTcp((_req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/big',
				content_type: 'text/html',
				headers: { 'content-type': 'text/html' },
				body: 'x'.repeat(20000),
			}));
		});
		await expect(viaCurlCffi(makeArgs({ contentLengthLimit: 1000 }), makeConfig({ daemonUrl: urlBig })))
			.rejects.toThrow(/maxSize exceeded/);
	});

	test('デーモンへ送る timeout を cfg.timeoutMs と operationTimeout の最小値以下に揃える', async () => {
		const seenTimeouts: number[] = [];
		const daemonUrl = await listenTcp(async (req, res) => {
			const raw = await readBody(req);
			seenTimeouts.push((JSON.parse(raw) as { timeout: number }).timeout);
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				status: 200,
				final_url: 'https://example.com/',
				content_type: 'text/html',
				headers: {},
				body: '<html>ok</html>',
			}));
		});

		await viaCurlCffi(makeArgs({ responseTimeout: 20000 }), makeConfig({ daemonUrl, timeoutMs: 3000 }));
		await viaCurlCffi(
			makeArgs({ responseTimeout: 20000, operationTimeout: 4000 }),
			makeConfig({ daemonUrl, timeoutMs: 10000 }),
		);
		expect(seenTimeouts).toEqual([3, 4]);
	});
});

// `getResponseWithCurlCffiFallback` (cascade) は廃止済み。
// gating ロジック (enabled / categories / domains / protocol) は phase18 hedge race の `fetchByStrategy`
// で `enabled` + `https:` のみに簡素化された。`fetchByStrategy` 自体のテストは hedged-fetch.test.ts に集約。
// `viaCurlCffi` 直接呼びの挙動 (HTTP-level の挙動) は本ファイルの「viaCurlCffi (spawn 経由 ...)」 describe で確認済み。
