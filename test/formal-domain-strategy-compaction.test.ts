import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	DomainStrategyCache,
	type DomainStrategy,
	type DomainStrategyEntry,
} from '@/utils/domain-strategy-cache.js';

interface TraceFile {
	violated: string | null;
	states: Array<{
		action: string[];
	}>;
}

const KEY_TO_HOST: Record<string, string> = {
	k1: 'example.com',
};

const tempDirs: string[] = [];

function setupTempCacheFiles(hosts: string[] = ['example.com']) {
	const dir = mkdtempSync(join(tmpdir(), 'summaly-formal-dsc-'));
	tempDirs.push(dir);
	const bootstrapPath = join(dir, 'bootstrap.jsonl');
	const runtimePath = join(dir, 'runtime.jsonl');
	const lines = hosts.map(host => JSON.stringify({
		pathKey: host,
		strategy: 'proxy' as const,
		successCount: 1,
		consecutiveFailures: 0,
		lastSuccessAt: 1000,
		lastAttemptAt: 1000,
	}) + '\n').join('');
	writeFileSync(bootstrapPath, lines, 'utf8');
	return { bootstrapPath, runtimePath };
}

function replayTraceActions(
	trace: TraceFile,
	bootstrapPath: string,
	runtimePath: string,
): { cache: DomainStrategyCache; executed: string[] } {
	const opts = {
		bootstrapPath,
		runtimePath,
		consecutiveFailureThreshold: 2,
		compactionThreshold: 2,
	};
	let cache = new DomainStrategyCache(opts);
	const executed: string[] = [];

	for (const state of trace.states.slice(1)) {
		const [op, rawKey, rawStrategy] = state.action;
		if (op === 'RecordFailure') {
			const host = KEY_TO_HOST[rawKey];
			cache.recordFailure(host);
			executed.push(`${op}:${rawKey}`);
		} else if (op === 'RecordSuccess') {
			const host = KEY_TO_HOST[rawKey];
			cache.recordSuccess(host, rawStrategy as DomainStrategy);
			executed.push(`${op}:${rawKey}:${rawStrategy}`);
		} else if (op === 'Compact') {
			cache.forceCompaction();
			executed.push(op);
		} else if (op === 'Restart') {
			cache = new DomainStrategyCache(opts);
			executed.push(op);
		} else {
			throw new Error(`Unexpected trace action: ${JSON.stringify(state.action)}`);
		}
	}

	return { cache, executed };
}

afterEach(async () => {
	// forceCompaction() を呼んでも recordFailure() が予約した setImmediate が残るため完了を待つ
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe('formal: DomainStrategyCache compaction (DSC-COMPACT-001)', () => {
	test('control: compaction を挟まない再起動では破棄済み bootstrap エントリは復活しない', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
		};
		const cache1 = new DomainStrategyCache(opts);
		cache1.recordFailure('example.com');
		cache1.recordFailure('example.com');
		expect(cache1.lookup('https://example.com/')).toBeUndefined();

		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://example.com/')).toBeUndefined();
	});

	test('regression (TLC 反例再生): compaction + 再起動後も破棄済み bootstrap エントリは復活しない', () => {
		const tracePath = join(
			import.meta.dirname,
			'..',
			'formal',
			'domain-strategy-compaction',
			'traces',
			'current-resurrection.json',
		);
		const trace = JSON.parse(readFileSync(tracePath, 'utf8')) as TraceFile;
		expect(trace.violated).toBe('NoBootstrapResurrection');

		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const { cache, executed } = replayTraceActions(trace, bootstrapPath, runtimePath);
		expect(executed).toEqual(['RecordFailure:k1', 'RecordFailure:k1', 'Compact', 'Restart']);

		expect(cache.lookup('https://example.com/')).toBeUndefined();
		if (process.platform !== 'win32') {
			expect(statSync(runtimePath).mode & 0o777).toBe(0o600);
		}
	});

	test('regression (自動 compaction): 閾値到達の recordFailure が setImmediate compaction を発火しても復活しない', async () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 2,
		};
		const cache1 = new DomainStrategyCache(opts);
		cache1.recordFailure('example.com');
		cache1.recordFailure('example.com');
		expect(cache1.lookup('https://example.com/')).toBeUndefined();

		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});

		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://example.com/')).toBeUndefined();
	});

	test('recordSuccess による解除: 破棄後の成功が compaction + 再起動で維持され、古いマークは残らない', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
		};
		const cache1 = new DomainStrategyCache(opts);
		cache1.recordFailure('example.com');
		cache1.recordFailure('example.com');
		expect(cache1.lookup('https://example.com/')).toBeUndefined();

		cache1.recordSuccess('example.com', 'default');
		cache1.forceCompaction();

		const lines = readFileSync(runtimePath, 'utf8').split('\n').filter(Boolean);
		expect(lines.length).toBe(1);
		const entry = JSON.parse(lines[0]) as DomainStrategyEntry;
		expect(entry.strategy).toBe('default');
		expect(entry.consecutiveFailures).toBe(0);

		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://example.com/')?.entry.strategy).toBe('default');
	});

	test('host 昇格による解除: 破棄後の host 昇格が compaction + 再起動で古いマークに打ち消されない', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
		};
		const cache1 = new DomainStrategyCache(opts);
		cache1.recordFailure('example.com');
		cache1.recordFailure('example.com');
		expect(cache1.lookup('https://example.com/')).toBeUndefined();

		cache1.recordSuccess('example.com/a', 'curl_cffi');
		cache1.recordSuccess('example.com/b', 'curl_cffi');
		cache1.recordSuccess('example.com/c', 'curl_cffi');
		expect(cache1.lookup('https://example.com/')?.entry.strategy).toBe('curl_cffi');

		cache1.forceCompaction();
		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://example.com/')?.entry.strategy).toBe('curl_cffi');
	});

	test('保持期間上限 (tombstoneTtlMs): 期限超過マークは compaction で落ち、再起動時に bootstrap が復活する', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		let currentNow = 1_000_000;
		const ttlMs = 60_000;
		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
			tombstoneTtlMs: ttlMs,
			now: () => currentNow,
		};
		const cache1 = new DomainStrategyCache(opts);
		cache1.recordFailure('example.com');
		cache1.recordFailure('example.com');
		expect(cache1.lookup('https://example.com/')).toBeUndefined();

		// 期限内は compaction 後も破棄を維持
		currentNow += ttlMs - 1;
		cache1.forceCompaction();
		expect(new DomainStrategyCache(opts).lookup('https://example.com/')).toBeUndefined();

		// 期限超過後は compaction でマークが落ち、再試行のため bootstrap が復活する
		currentNow += 1;
		cache1.forceCompaction();
		expect(new DomainStrategyCache(opts).lookup('https://example.com/')?.entry.strategy).toBe('proxy');
	});

	test('件数上限 (maxTombstones): 上限超過時は最古のマークのみ落ち、最新の破棄は維持される', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles(['old.example', 'new.example']);
		let currentNow = 1_000_000;
		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
			maxTombstones: 1,
			now: () => currentNow,
		};
		const cache1 = new DomainStrategyCache(opts);
		cache1.recordFailure('old.example');
		cache1.recordFailure('old.example');
		currentNow += 1000;
		cache1.recordFailure('new.example');
		cache1.recordFailure('new.example');

		cache1.forceCompaction();
		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://new.example/')).toBeUndefined();
		expect(cache2.lookup('https://old.example/')?.entry.strategy).toBe('proxy');
	});

	test('clear(): invalidated と hostPromotion の部分票も併せてクリアされる', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
		};
		const cache1 = new DomainStrategyCache(opts);
		cache1.recordFailure('example.com');
		cache1.recordFailure('example.com');
		cache1.recordSuccess('promo.example/a', 'proxy');
		cache1.recordSuccess('promo.example/b', 'proxy');

		cache1.clear();
		cache1.forceCompaction();
		expect(readFileSync(runtimePath, 'utf8')).toBe('');

		// clear 後は再起動で bootstrap が戻り、部分票も 0 からやり直しになる
		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://example.com/')?.entry.strategy).toBe('proxy');

		cache1.recordSuccess('promo.example/c', 'proxy');
		expect(cache1.lookup('https://promo.example/z')).toBeUndefined();
	});

	test('既存 runtime JSONL 互換: 既存 DomainStrategyEntry 形式の破棄済み行も compaction をまたいで維持される', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const now = Date.now();
		writeFileSync(
			runtimePath,
			JSON.stringify({
				pathKey: 'example.com',
				strategy: 'proxy',
				successCount: 1,
				consecutiveFailures: 2,
				lastSuccessAt: now,
				lastAttemptAt: now,
			}) + '\n',
			'utf8',
		);

		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
		};
		const cache1 = new DomainStrategyCache(opts);
		expect(cache1.lookup('https://example.com/')).toBeUndefined();

		cache1.forceCompaction();
		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://example.com/')).toBeUndefined();
	});

	test('runtime JSONL が「tombstone → ライブ → tombstone」と並ぶとき破棄状態が compaction + 再起動後も維持される', () => {
		const { bootstrapPath, runtimePath } = setupTempCacheFiles();
		const now = Date.now();
		const rows: DomainStrategyEntry[] = [
			{
				pathKey: 'example.com',
				strategy: 'proxy',
				successCount: 1,
				consecutiveFailures: 2,
				lastSuccessAt: now - 3000,
				lastAttemptAt: now - 2000,
			},
			{
				pathKey: 'example.com',
				strategy: 'default',
				successCount: 1,
				consecutiveFailures: 0,
				lastSuccessAt: now - 1000,
				lastAttemptAt: now - 1000,
			},
			{
				pathKey: 'example.com',
				strategy: 'default',
				successCount: 1,
				consecutiveFailures: 2,
				lastSuccessAt: now - 1000,
				lastAttemptAt: now,
			},
		];
		writeFileSync(runtimePath, rows.map(r => JSON.stringify(r) + '\n').join(''), 'utf8');

		const opts = {
			bootstrapPath,
			runtimePath,
			consecutiveFailureThreshold: 2,
			compactionThreshold: 10,
		};
		const cache1 = new DomainStrategyCache(opts);
		expect(cache1.lookup('https://example.com/')).toBeUndefined();

		cache1.forceCompaction();
		const lines = readFileSync(runtimePath, 'utf8').split('\n').filter(Boolean);
		expect(lines.length).toBe(1);
		const compacted = JSON.parse(lines[0]) as DomainStrategyEntry;
		expect(compacted.strategy).toBe('default');
		expect(compacted.consecutiveFailures).toBe(2);

		const cache2 = new DomainStrategyCache(opts);
		expect(cache2.lookup('https://example.com/')).toBeUndefined();
	});
});
