/**
 * Worker 側の対象 URL 検証（https 限定・userinfo 拒否・非公開 IP / 内部ホスト拒否）。
 * Workers ランタイムには任意の DNS 解決 API がないため、リテラル IP と予約済みホスト名をここで弾く。
 */

export type UrlValidationResult =
	| { ok: true; url: URL }
	| { ok: false; reason: string };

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

function ipv4ToUint32(ip: string): number | null {
	const parts = ip.split('.');
	if (parts.length !== 4) return null;
	let out = 0;
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return null;
		out = ((out << 8) | n) >>> 0;
	}
	return out;
}

function inIpv4Cidr(addr: number, baseIp: string, prefixLen: number): boolean {
	const base = ipv4ToUint32(baseIp);
	if (base === null) return false;
	if (prefixLen === 0) return true;
	const mask = (0xffffffff << (32 - prefixLen)) >>> 0;
	return (addr & mask) === (base & mask);
}

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.31.196.0', 24],
	['192.52.193.0', 24],
	['192.88.99.0', 24],
	['192.168.0.0', 16],
	['192.175.48.0', 24],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4],
];

function isPublicIpv4(addr: number): boolean {
	for (const [base, prefix] of BLOCKED_IPV4_CIDRS) {
		if (inIpv4Cidr(addr, base, prefix)) return false;
	}
	return true;
}

function expandIpv6(raw: string): number[] | null {
	const zoneStripped = raw.split('%')[0];
	if (zoneStripped === '') return null;

	// ::ffff:192.0.2.1 のような末尾 IPv4 表記を 2 つの hextet へ変換
	let normalized = zoneStripped;
	const lastColon = normalized.lastIndexOf(':');
	if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
		const tail = normalized.slice(lastColon + 1);
		const v4 = ipv4ToUint32(tail);
		if (v4 === null) return null;
		const hi = ((v4 >>> 16) & 0xffff).toString(16);
		const lo = (v4 & 0xffff).toString(16);
		normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = normalized.split('::');
	if (halves.length > 2) return null;

	const parseGroup = (part: string): number[] | null => {
		if (part === '') return [];
		const tokens = part.split(':');
		const nums: number[] = [];
		for (const token of tokens) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
			nums.push(Number.parseInt(token, 16));
		}
		return nums;
	};

	if (halves.length === 1) {
		const groups = parseGroup(halves[0]);
		return groups !== null && groups.length === 8 ? groups : null;
	}

	const left = parseGroup(halves[0]);
	const right = parseGroup(halves[1]);
	if (left === null || right === null) return null;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return null;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPublicIpv6(groups: number[]): boolean {
	const g0 = groups[0];
	const g1 = groups[1];
	const g2 = groups[2];
	const g3 = groups[3];
	const g4 = groups[4];
	const g5 = groups[5];
	const g6 = groups[6];
	const g7 = groups[7];

	// ::/96 (unspecified / loopback / deprecated IPv4-compatible IPv6 含む)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
		return false;
	}
	// ::ffff:0:0/96 (IPv4-mapped IPv6)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
		const embedded = ((g6 << 16) | g7) >>> 0;
		return isPublicIpv4(embedded);
	}
	// ::ffff:0:0:0/96 (RFC 6145 IPv4-translated IPv6)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
		return false;
	}
	// 64:ff9b::/96 (NAT64 well-known prefix)
	if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
		return false;
	}
	// 64:ff9b:1::/48 (NAT64 local-use prefix)
	if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
		return false;
	}
	// 100::/64 (discard-only)
	if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
	// 2001::/23 (IETF protocol assignments: Teredo / benchmarking / AMT / AS112-v6 / ORCHID / Drone Remote ID)
	if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return false;
	// 2001:10::/28 (ORCHID)
	if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false;
	// 2001:20::/28 (ORCHIDv2)
	if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false;
	// 2001:db8::/32 (documentation)
	if (g0 === 0x2001 && g1 === 0x0db8) return false;
	// 2001::/32 (Teredo)
	if (g0 === 0x2001 && g1 === 0x0000) return false;
	// 2002::/16 (6to4)
	if (g0 === 0x2002) return false;
	// 2620:4f:8000::/48 (RFC 7534 Direct Delegation AS112-v6)
	if (g0 === 0x2620 && g1 === 0x004f && g2 === 0x8000) return false;
	// 3fff::/20 (RFC 9637 documentation)
	if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false;
	// 5f00::/16 (RFC 9602 SRv6)
	if (g0 === 0x5f00) return false;
	// fc00::/7 (ULA)
	if ((g0 & 0xfe00) === 0xfc00) return false;
	// fe80::/10 (link-local)
	if ((g0 & 0xffc0) === 0xfe80) return false;
	// fec0::/10 (deprecated site-local)
	if ((g0 & 0xffc0) === 0xfec0) return false;
	// ff00::/8 (multicast)
	if ((g0 & 0xff00) === 0xff00) return false;

	return true;
}

export function validateTargetUrl(raw: string): UrlValidationResult {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return { ok: false, reason: 'invalid target url' };
	}

	if (parsed.protocol !== 'https:') {
		return { ok: false, reason: 'https only' };
	}
	if (parsed.username !== '' || parsed.password !== '') {
		return { ok: false, reason: 'userinfo not allowed' };
	}

	let host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
	if (host.startsWith('[') && host.endsWith(']')) {
		host = host.slice(1, -1);
	}
	if (host === '') {
		return { ok: false, reason: 'empty hostname' };
	}
	if (BLOCKED_HOSTNAMES.has(host)) {
		return { ok: false, reason: 'blocked hostname' };
	}
	for (const suffix of BLOCKED_HOSTNAME_SUFFIXES) {
		if (host.endsWith(suffix)) {
			return { ok: false, reason: 'blocked hostname suffix' };
		}
	}

	const ipv4 = ipv4ToUint32(host);
	if (ipv4 !== null) {
		if (!isPublicIpv4(ipv4)) {
			return { ok: false, reason: 'non-public ipv4' };
		}
		return { ok: true, url: parsed };
	}

	if (host.includes(':')) {
		const ipv6 = expandIpv6(host);
		if (ipv6 === null) {
			return { ok: false, reason: 'invalid ipv6 literal' };
		}
		if (!isPublicIpv6(ipv6)) {
			return { ok: false, reason: 'non-public ipv6' };
		}
		return { ok: true, url: parsed };
	}

	return { ok: true, url: parsed };
}
