import ipaddr from 'ipaddr.js';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { isPublicIpAddress, validateBrowserRenderTargetUrl } from '@/utils/browser-render-fallback.js';
import { validateTargetUrl } from '../tools/cf-browser-worker/src/url-guard.js';

let prevAllowPrivateIp: string | undefined;

beforeEach(() => {
	prevAllowPrivateIp = process.env.SUMMALY_ALLOW_PRIVATE_IP;
	delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
});

afterEach(() => {
	if (prevAllowPrivateIp === undefined) {
		delete process.env.SUMMALY_ALLOW_PRIVATE_IP;
	} else {
		process.env.SUMMALY_ALLOW_PRIVATE_IP = prevAllowPrivateIp;
	}
});

interface BoundaryCase {
	label: string;
	ip: string;
	expectedPublic: boolean;
}

describe('formal: browser-render IP guard (IPGUARD-WORKER-001 / IPGUARD-MAPPED-001)', () => {
	test('contract: 192.88.99.1 と ::ffff:192.88.99.1 は両系とも拒否される', () => {
		expect(isPublicIpAddress('192.88.99.1')).toBe(false);
		expect(isPublicIpAddress('::ffff:192.88.99.1')).toBe(false);
		expect(validateBrowserRenderTargetUrl('https://192.88.99.1/')).toBeNull();
		expect(validateBrowserRenderTargetUrl('https://[::ffff:192.88.99.1]/')).toBeNull();
		expect(validateTargetUrl('https://192.88.99.1/').ok).toBe(false);
		expect(validateTargetUrl('https://[::ffff:192.88.99.1]/').ok).toBe(false);
	});

	test('regression (IPGUARD-WORKER-001): 旧不一致の 12 予約 IP 域を summaly・Worker とも拒否する', () => {
		const previouslyMismatched = [
			'https://[::ffff:0:127.0.0.1]/',
			'https://[::ffff:0:169.254.169.254]/',
			'https://[3fff::1]/',
			'https://[2001:2::1]/',
			'https://[2001:3::1]/',
			'https://[2001:4:112::1]/',
			'https://[2620:4f:8000::1]/',
			'https://[2001:30::1]/',
			'https://[5f00::1]/',
			'https://192.175.48.1/',
			'https://192.31.196.1/',
			'https://192.52.193.1/',
		];

		for (const url of previouslyMismatched) {
			expect(validateBrowserRenderTargetUrl(url), `summaly should block ${url}`).toBeNull();
			expect(validateTargetUrl(url).ok, `worker should block ${url}`).toBe(false);
		}
	});

	test('parity (IPv4 + IPv4-mapped): 全 18 予約 CIDR の境界内側・外側と代表公開 IPv4 で両系が一致する', () => {
		const ipv4Cases: BoundaryCase[] = [
			// 0.0.0.0/8
			{ label: '0/8 start', ip: '0.0.0.0', expectedPublic: false },
			{ label: '0/8 end', ip: '0.255.255.255', expectedPublic: false },
			{ label: '0/8 after', ip: '1.0.0.0', expectedPublic: true },
			// 10.0.0.0/8
			{ label: '10/8 before', ip: '9.255.255.255', expectedPublic: true },
			{ label: '10/8 start', ip: '10.0.0.0', expectedPublic: false },
			{ label: '10/8 end', ip: '10.255.255.255', expectedPublic: false },
			{ label: '10/8 after', ip: '11.0.0.0', expectedPublic: true },
			// 100.64.0.0/10
			{ label: 'cgnat before', ip: '100.63.255.255', expectedPublic: true },
			{ label: 'cgnat start', ip: '100.64.0.0', expectedPublic: false },
			{ label: 'cgnat end', ip: '100.127.255.255', expectedPublic: false },
			{ label: 'cgnat after', ip: '100.128.0.0', expectedPublic: true },
			// 127.0.0.0/8
			{ label: 'loopback before', ip: '126.255.255.255', expectedPublic: true },
			{ label: 'loopback start', ip: '127.0.0.0', expectedPublic: false },
			{ label: 'loopback end', ip: '127.255.255.255', expectedPublic: false },
			{ label: 'loopback after', ip: '128.0.0.0', expectedPublic: true },
			// 169.254.0.0/16
			{ label: 'link-local before', ip: '169.253.255.255', expectedPublic: true },
			{ label: 'link-local start', ip: '169.254.0.0', expectedPublic: false },
			{ label: 'link-local end', ip: '169.254.255.255', expectedPublic: false },
			{ label: 'link-local after', ip: '169.255.0.0', expectedPublic: true },
			// 172.16.0.0/12
			{ label: '172.16/12 before', ip: '172.15.255.255', expectedPublic: true },
			{ label: '172.16/12 start', ip: '172.16.0.0', expectedPublic: false },
			{ label: '172.16/12 end', ip: '172.31.255.255', expectedPublic: false },
			{ label: '172.16/12 after', ip: '172.32.0.0', expectedPublic: true },
			// 192.0.0.0/24
			{ label: '192.0.0/24 before', ip: '191.255.255.255', expectedPublic: true },
			{ label: '192.0.0/24 start', ip: '192.0.0.0', expectedPublic: false },
			{ label: '192.0.0/24 end', ip: '192.0.0.255', expectedPublic: false },
			{ label: '192.0.0/24 after', ip: '192.0.1.0', expectedPublic: true },
			// 192.0.2.0/24
			{ label: 'test-net-1 before', ip: '192.0.1.255', expectedPublic: true },
			{ label: 'test-net-1 start', ip: '192.0.2.0', expectedPublic: false },
			{ label: 'test-net-1 end', ip: '192.0.2.255', expectedPublic: false },
			{ label: 'test-net-1 after', ip: '192.0.3.0', expectedPublic: true },
			// 192.31.196.0/24 (AS112)
			{ label: 'as112-a before', ip: '192.31.195.255', expectedPublic: true },
			{ label: 'as112-a start', ip: '192.31.196.0', expectedPublic: false },
			{ label: 'as112-a end', ip: '192.31.196.255', expectedPublic: false },
			{ label: 'as112-a after', ip: '192.31.197.0', expectedPublic: true },
			// 192.52.193.0/24 (AMT)
			{ label: 'amt before', ip: '192.52.192.255', expectedPublic: true },
			{ label: 'amt start', ip: '192.52.193.0', expectedPublic: false },
			{ label: 'amt end', ip: '192.52.193.255', expectedPublic: false },
			{ label: 'amt after', ip: '192.52.194.0', expectedPublic: true },
			// 192.88.99.0/24 (6to4 relay)
			{ label: '6to4-relay before', ip: '192.88.98.255', expectedPublic: true },
			{ label: '6to4-relay start', ip: '192.88.99.0', expectedPublic: false },
			{ label: '6to4-relay end', ip: '192.88.99.255', expectedPublic: false },
			{ label: '6to4-relay after', ip: '192.88.100.0', expectedPublic: true },
			// 192.168.0.0/16
			{ label: '192.168/16 before', ip: '192.167.255.255', expectedPublic: true },
			{ label: '192.168/16 start', ip: '192.168.0.0', expectedPublic: false },
			{ label: '192.168/16 end', ip: '192.168.255.255', expectedPublic: false },
			{ label: '192.168/16 after', ip: '192.169.0.0', expectedPublic: true },
			// 192.175.48.0/24 (Direct Delegation AS112)
			{ label: 'as112-b before', ip: '192.175.47.255', expectedPublic: true },
			{ label: 'as112-b start', ip: '192.175.48.0', expectedPublic: false },
			{ label: 'as112-b end', ip: '192.175.48.255', expectedPublic: false },
			{ label: 'as112-b after', ip: '192.175.49.0', expectedPublic: true },
			// 198.18.0.0/15
			{ label: 'benchmark before', ip: '198.17.255.255', expectedPublic: true },
			{ label: 'benchmark start', ip: '198.18.0.0', expectedPublic: false },
			{ label: 'benchmark end', ip: '198.19.255.255', expectedPublic: false },
			{ label: 'benchmark after', ip: '198.20.0.0', expectedPublic: true },
			// 198.51.100.0/24
			{ label: 'test-net-2 before', ip: '198.51.99.255', expectedPublic: true },
			{ label: 'test-net-2 start', ip: '198.51.100.0', expectedPublic: false },
			{ label: 'test-net-2 end', ip: '198.51.100.255', expectedPublic: false },
			{ label: 'test-net-2 after', ip: '198.51.101.0', expectedPublic: true },
			// 203.0.113.0/24
			{ label: 'test-net-3 before', ip: '203.0.112.255', expectedPublic: true },
			{ label: 'test-net-3 start', ip: '203.0.113.0', expectedPublic: false },
			{ label: 'test-net-3 end', ip: '203.0.113.255', expectedPublic: false },
			{ label: 'test-net-3 after', ip: '203.0.114.0', expectedPublic: true },
			// 224.0.0.0/4
			{ label: 'multicast before', ip: '223.255.255.255', expectedPublic: true },
			{ label: 'multicast start', ip: '224.0.0.0', expectedPublic: false },
			{ label: 'multicast end', ip: '239.255.255.255', expectedPublic: false },
			// 240.0.0.0/4
			{ label: 'reserved start', ip: '240.0.0.0', expectedPublic: false },
			{ label: 'broadcast', ip: '255.255.255.255', expectedPublic: false },
			// 代表公開 IPv4
			{ label: 'public cloudflare', ip: '1.1.1.1', expectedPublic: true },
			{ label: 'public google', ip: '8.8.8.8', expectedPublic: true },
			{ label: 'public example', ip: '93.184.216.34', expectedPublic: true },
		];

		const mismatches: Array<{ case: string; host: string; expected: boolean; summaly: boolean; worker: boolean }> = [];
		for (const c of ipv4Cases) {
			for (const host of [c.ip, `[::ffff:${c.ip}]`]) {
				const summalyOk = validateBrowserRenderTargetUrl(`https://${host}/`) !== null;
				const workerOk = validateTargetUrl(`https://${host}/`).ok;
				if (summalyOk !== c.expectedPublic || workerOk !== c.expectedPublic) {
					mismatches.push({
						case: c.label,
						host,
						expected: c.expectedPublic,
						summaly: summalyOk,
						worker: workerOk,
					});
				}
			}
		}

		expect(mismatches).toEqual([]);
	});

	test('parity (IPv6): 全 15 予約域の境界内側・外側と代表公開 IPv6 で両系が一致する', () => {
		const ipv6Cases: BoundaryCase[] = [
			// ::/96
			{ label: 'unspecified', ip: '::', expectedPublic: false },
			{ label: 'loopback', ip: '::1', expectedPublic: false },
			{ label: 'v4-compat end', ip: '::ffff:ffff', expectedPublic: false },
			{ label: '::/96 after', ip: '0:0:0:0:0:1::', expectedPublic: true },
			// ::ffff:0:0:0/96 (RFC 6145)
			{ label: 'rfc6145 before', ip: '::fffe:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'rfc6145 start', ip: '::ffff:0:0.0.0.0', expectedPublic: false },
			{ label: 'rfc6145 loopback', ip: '::ffff:0:127.0.0.1', expectedPublic: false },
			{ label: 'rfc6145 end', ip: '::ffff:0:255.255.255.255', expectedPublic: false },
			{ label: 'rfc6145 after', ip: '::ffff:1:0:0', expectedPublic: true },
			// 64:ff9b::/96
			{ label: 'nat64 before', ip: '64:ff9a:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'nat64 start', ip: '64:ff9b::', expectedPublic: false },
			{ label: 'nat64 end', ip: '64:ff9b::ffff:ffff', expectedPublic: false },
			{ label: 'nat64 after', ip: '64:ff9b::1:0:0', expectedPublic: true },
			// 64:ff9b:1::/48
			{ label: 'nat64-local before', ip: '64:ff9b:0:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'nat64-local start', ip: '64:ff9b:1::', expectedPublic: false },
			{ label: 'nat64-local end', ip: '64:ff9b:1:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: 'nat64-local after', ip: '64:ff9b:2::', expectedPublic: true },
			// 100::/64
			{ label: 'discard before', ip: 'ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'discard start', ip: '100::', expectedPublic: false },
			{ label: 'discard end', ip: '100::ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: 'discard after', ip: '100:0:0:1::', expectedPublic: true },
			// 2001::/23
			{ label: '2001/23 before', ip: '2000:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: '2001/23 start', ip: '2001::', expectedPublic: false },
			{ label: '2001:2/48', ip: '2001:2::1', expectedPublic: false },
			{ label: '2001:3/32', ip: '2001:3::1', expectedPublic: false },
			{ label: '2001:4:112/48', ip: '2001:4:112::1', expectedPublic: false },
			{ label: '2001:10/28', ip: '2001:10::1', expectedPublic: false },
			{ label: '2001:20/28', ip: '2001:20::1', expectedPublic: false },
			{ label: '2001:30/28', ip: '2001:30::1', expectedPublic: false },
			{ label: '2001/23 end', ip: '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: '2001/23 after', ip: '2001:200::', expectedPublic: true },
			// 2001:db8::/32
			{ label: 'doc-db8 before', ip: '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'doc-db8 start', ip: '2001:db8::', expectedPublic: false },
			{ label: 'doc-db8 end', ip: '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: 'doc-db8 after', ip: '2001:db9::', expectedPublic: true },
			// 2002::/16
			{ label: '6to4 before', ip: '2001:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: '6to4 start', ip: '2002::', expectedPublic: false },
			{ label: '6to4 end', ip: '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: '6to4 after', ip: '2003::', expectedPublic: true },
			// 2620:4f:8000::/48 (AS112-v6)
			{ label: 'as112-v6 before', ip: '2620:4f:7fff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'as112-v6 start', ip: '2620:4f:8000::', expectedPublic: false },
			{ label: 'as112-v6 end', ip: '2620:4f:8000:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: 'as112-v6 after', ip: '2620:4f:8001::', expectedPublic: true },
			// 3fff::/20 (RFC 9637)
			{ label: 'doc-3fff before', ip: '3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'doc-3fff start', ip: '3fff::', expectedPublic: false },
			{ label: 'doc-3fff end', ip: '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: 'doc-3fff after', ip: '3fff:1000::', expectedPublic: true },
			// 5f00::/16 (SRv6)
			{ label: 'srv6 before', ip: '5eff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'srv6 start', ip: '5f00::', expectedPublic: false },
			{ label: 'srv6 end', ip: '5f00:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: 'srv6 after', ip: '5f01::', expectedPublic: true },
			// fc00::/7
			{ label: 'ula before', ip: 'fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'ula start', ip: 'fc00::', expectedPublic: false },
			{ label: 'ula end', ip: 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			{ label: 'ula after', ip: 'fe00::', expectedPublic: true },
			// fe80::/10
			{ label: 'link-local-v6 before', ip: 'fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: true },
			{ label: 'link-local-v6 start', ip: 'fe80::', expectedPublic: false },
			{ label: 'link-local-v6 end', ip: 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			// fec0::/10
			{ label: 'site-local start', ip: 'fec0::', expectedPublic: false },
			{ label: 'site-local end', ip: 'feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			// ff00::/8
			{ label: 'multicast-v6 start', ip: 'ff00::', expectedPublic: false },
			{ label: 'multicast-v6 end', ip: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expectedPublic: false },
			// 代表公開 IPv6
			{ label: 'public cloudflare v6', ip: '2606:4700:4700::1111', expectedPublic: true },
			{ label: 'public google v6', ip: '2001:4860:4860::8888', expectedPublic: true },
		];

		const mismatches: Array<{ case: string; ip: string; expected: boolean; summaly: boolean; worker: boolean }> = [];
		for (const c of ipv6Cases) {
			const url = `https://[${c.ip}]/`;
			const summalyOk = validateBrowserRenderTargetUrl(url) !== null;
			const workerOk = validateTargetUrl(url).ok;
			if (summalyOk !== c.expectedPublic || workerOk !== c.expectedPublic) {
				mismatches.push({
					case: c.label,
					ip: c.ip,
					expected: c.expectedPublic,
					summaly: summalyOk,
					worker: workerOk,
				});
			}
		}

		expect(mismatches).toEqual([]);
	});

	test('parity (dynamic SpecialRanges): ipaddr.js の全 SpecialRanges 境界で Worker と summaly の判定が一致する', () => {
		const isCidrTuple = (value: unknown): value is [ipaddr.IPv4 | ipaddr.IPv6, number] =>
			Array.isArray(value)
			&& value.length === 2
			&& (value[0] instanceof ipaddr.IPv4 || value[0] instanceof ipaddr.IPv6)
			&& typeof value[1] === 'number';

		const extractRanges = <T extends ipaddr.IPv4 | ipaddr.IPv6>(
			proto: object,
			guard: (addr: ipaddr.IPv4 | ipaddr.IPv6) => addr is T,
		): Array<{ name: string; addr: T; prefixLen: number }> => {
			const record = proto as Record<string, unknown>;
			const specialRanges = record['SpecialRanges'];
			if (typeof specialRanges !== 'object' || specialRanges === null) return [];
			const out: Array<{ name: string; addr: T; prefixLen: number }> = [];
			for (const [name, raw] of Object.entries(specialRanges as Record<string, unknown>)) {
				const entries = isCidrTuple(raw) ? [raw] : (Array.isArray(raw) ? raw : []);
				for (const item of entries) {
					if (isCidrTuple(item) && guard(item[0])) {
						out.push({ name, addr: item[0], prefixLen: item[1] });
					}
				}
			}
			return out;
		};

		const cidrBounds = (value: bigint, bits: number, prefixLen: number): bigint[] => {
			const maxVal = (1n << BigInt(bits)) - 1n;
			const hostBits = BigInt(bits - prefixLen);
			const hostMask = hostBits === 0n ? 0n : (1n << hostBits) - 1n;
			const start = value & (maxVal ^ hostMask);
			const end = start | hostMask;
			const candidates = [start, end];
			if (start > 0n) candidates.push(start - 1n);
			if (end < maxVal) candidates.push(end + 1n);
			return candidates;
		};

		const toBigIntV4 = (addr: ipaddr.IPv4): bigint =>
			addr.octets.reduce((acc, octet) => (acc << 8n) | BigInt(octet), 0n);

		const fromBigIntV4 = (value: bigint): string => [
			Number((value >> 24n) & 0xffn),
			Number((value >> 16n) & 0xffn),
			Number((value >> 8n) & 0xffn),
			Number(value & 0xffn),
		].join('.');

		const toBigIntV6 = (addr: ipaddr.IPv6): bigint =>
			addr.parts.reduce((acc, part) => (acc << 16n) | BigInt(part), 0n);

		const fromBigIntV6 = (value: bigint): string => {
			const parts: string[] = [];
			for (let i = 7; i >= 0; i--) {
				parts.push(((value >> BigInt(i * 16)) & 0xffffn).toString(16));
			}
			return parts.join(':');
		};

		const v4Ranges = extractRanges(ipaddr.IPv4.prototype, (a): a is ipaddr.IPv4 => a instanceof ipaddr.IPv4);
		const v6Ranges = extractRanges(ipaddr.IPv6.prototype, (a): a is ipaddr.IPv6 => a instanceof ipaddr.IPv6);
		expect(v4Ranges.length).toBeGreaterThan(0);
		expect(v6Ranges.length).toBeGreaterThan(0);

		const mismatches: Array<{ range: string; host: string; summaly: boolean; worker: boolean }> = [];

		for (const r of v4Ranges) {
			for (const bound of cidrBounds(toBigIntV4(r.addr), 32, r.prefixLen)) {
				const ip = fromBigIntV4(bound);
				for (const host of [ip, `[::ffff:${ip}]`]) {
					const url = `https://${host}/`;
					const summalyOk = validateBrowserRenderTargetUrl(url) !== null;
					const workerOk = validateTargetUrl(url).ok;
					if (summalyOk !== workerOk) {
						mismatches.push({ range: `v4:${r.name}/${r.prefixLen}`, host, summaly: summalyOk, worker: workerOk });
					}
				}
			}
		}

		for (const r of v6Ranges) {
			for (const bound of cidrBounds(toBigIntV6(r.addr), 128, r.prefixLen)) {
				const host = `[${fromBigIntV6(bound)}]`;
				const url = `https://${host}/`;
				const summalyOk = validateBrowserRenderTargetUrl(url) !== null;
				const workerOk = validateTargetUrl(url).ok;
				if (summalyOk !== workerOk) {
					mismatches.push({ range: `v6:${r.name}/${r.prefixLen}`, host, summaly: summalyOk, worker: workerOk });
				}
			}
		}

		expect(mismatches).toEqual([]);
	});
});
