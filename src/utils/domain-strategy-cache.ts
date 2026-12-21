/**
 * 経路学習キャッシュ。
 *
 * host + path prefix (1〜2 段) ごとに成功した取得経路を JSONL で永続化し、次回以降の第一候補にする。
 * - bootstrap JSONL (同梱初期データ) → runtime JSONL (環境固有・優先) の 2 段ロード
 * - lookup は specific → general 順 (`host/seg1/seg2` → `host/seg1` → `host`)
 * - N 連続失敗 (既定 3) で破棄し、閾値超過時に BG で compaction する
 *
 * 設計詳細: `docs/knowhow/domain-strategy-cache.md`
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';

/**
 * 学習結果の JSONL は、ユーザーが投稿した URL のホストとパスの先頭を含むので、実行ユーザーだけが読めるようにする
 * (SQLite キャッシュと同じ 0600)。mode が効くのはファイルを作るときだけで、既存のファイルは compaction で置き換わったときに 0600 になる。
 */
const RUNTIME_FILE_MODE = 0o600;
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserRenderOutcomeRecord } from '@/utils/browser-render-fallback.js';

/** 学習対象の取得経路。`scpaping` の各取得経路に対応する。 */
export type DomainStrategy = 'default' | 'fallback_ua' | 'proxy' | 'curl_cffi' | 'home_relay';

const VALID_STRATEGIES: ReadonlySet<string> = new Set<DomainStrategy>([
	'default',
	'fallback_ua',
	'proxy',
	'curl_cffi',
	'home_relay',
]);

export interface DomainStrategyEntry {
	/** lookup key: 例 "amazon.co.jp" / "amazon.co.jp/dp" / "amazon.co.jp/dp/B0XXX" */
	pathKey: string;
	strategy: DomainStrategy;
	/** 連続成功回数 (= 信頼度) */
	successCount: number;
	/** 連続失敗回数。`consecutiveFailureThreshold` 以上で破棄 */
	consecutiveFailures: number;
	/** 最後に成功した unix ms */
	lastSuccessAt: number;
	/** 最後に試行した unix ms */
	lastAttemptAt: number;
}

export interface DomainStrategyCacheConfig {
	/** in-memory LRU の上限エントリ数 (default 5000) */
	maxEntries?: number;
	/** リポ同梱の bootstrap JSONL パス。指定があれば起動時に 1 回ロード */
	bootstrapPath?: string;
	/** runtime JSONL パス。指定があれば起動時にロード + 学習更新で append + compaction の対象 */
	runtimePath?: string;
	/** N 連続失敗で破棄 (default 3) */
	consecutiveFailureThreshold?: number;
	/** runtime JSONL の累積行数がこれを超えたら BG 圧縮 (default 1000) */
	compactionThreshold?: number;
}

/**
 * `DomainStrategyCache` コンストラクタの内部・テスト向け拡張オプション。
 * 公開 API (`DomainStrategyCacheConfig` / `SummalyOptions.domainStrategyCache`) には出さない。
 */
export interface DomainStrategyCacheInternalOptions extends DomainStrategyCacheConfig {
	/** 破棄済みマークを compaction 後も保持する上限件数 (default 1000) */
	maxTombstones?: number;
	/** 破棄済みマークを compaction 後も保持する期間 ms (default 30 日) */
	tombstoneTtlMs?: number;
	/** 時刻取得関数 (テスト用、default Date.now) */
	now?: () => number;
}

/**
 * `SummalyOptions.domainStrategyCache` の型 (TOML config 由来の値を運ぶ)。
 * `enabled === true` なら summaly レイヤで `DomainStrategyCache` を 1 つ作って共有する想定。
 *
 * `DomainStrategyCacheConfig` との違いは `enabled` フラグの有無のみ。インスタンス化時に
 * このオプションから `DomainStrategyCacheConfig` に詰め替える。
 */
export interface DomainStrategyCacheOptions extends DomainStrategyCacheConfig {
	enabled: boolean;
}

const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COMPACTION_THRESHOLD = 1000;
export const DEFAULT_TOMBSTONE_MAX_ENTRIES = 1000;
export const DEFAULT_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * host レベル昇格 (phase20.4): 同一 host で**異なる pathKey** が同じ非 default strategy で
 * この回数成功したら、host レベルエントリを作成する。
 *
 * 背景: pathKey が個別 ID を含む短縮 URL / per-item ドメイン (redd.it / shindanmaker.com 等) では
 * リンクごとに cache miss → 毎回 hedge race になり学習が効かない (本番実測: redd.it は proxy 勝利を
 * 224 回繰り返してもキャッシュには個別 ID 込みエントリが 1 件だけだった)。
 * 「パスが違っても同じ経路が勝つ」証拠が揃った時点で host 全体に一般化する。
 */
export const HOST_PROMOTION_THRESHOLD = 3;

/** host 昇格カウンタの in-memory 上限 (LRU 風 evict)。1 tracker ≒ 数百 byte なので十分小さい */
const HOST_PROMOTION_MAX_TRACKERS = 500;

/**
 * URL から lookup 用 pathKey を specific → general 順に生成する。
 *
 * - `https://amazon.co.jp/dp/B0XXXXXX/?ref=...` → `['amazon.co.jp/dp/B0XXXXXX', 'amazon.co.jp/dp', 'amazon.co.jp']`
 * - `https://example.com/` → `['example.com']`
 * - 不正 URL → `[]`
 *
 * **注**: `URL.hostname` は port を含まない。`groupKeyOf` (parse-failure-log) と同じ正規化方針。
 */
export function pathKeysOf(input: URL | string): string[] {
	let u: URL;
	try {
		u = input instanceof URL ? input : new URL(input);
	} catch {
		return [];
	}
	// `data:` / `file:` / `javascript:` 等のスキームは `URL.origin === 'null'` 系で hostname も
	// 空 / 不適切になるため学習対象外。http(s) のみ受け入れる。
	if (u.protocol !== 'http:' && u.protocol !== 'https:') return [];
	const host = u.hostname;
	if (host === '') return [];
	const segs = u.pathname.split('/').filter(Boolean).slice(0, 2);
	if (segs.length === 0) return [host];
	if (segs.length === 1) return [`${host}/${segs[0]}`, host];
	return [`${host}/${segs[0]}/${segs[1]}`, `${host}/${segs[0]}`, host];
}

/**
 * 任意の値が `DomainStrategyEntry` として有効かを判定する型ガード。
 * JSONL ロード時の壊れ行を弾くために使う。
 */
function isValidEntry(v: unknown): v is DomainStrategyEntry {
	if (typeof v !== 'object' || v === null) return false;
	const o = v as Record<string, unknown>;
	if (typeof o.pathKey !== 'string' || o.pathKey === '') return false;
	if (typeof o.strategy !== 'string' || !VALID_STRATEGIES.has(o.strategy)) return false;
	if (typeof o.successCount !== 'number' || !Number.isFinite(o.successCount) || o.successCount < 0) return false;
	if (typeof o.consecutiveFailures !== 'number' || !Number.isFinite(o.consecutiveFailures) || o.consecutiveFailures < 0) return false;
	if (typeof o.lastSuccessAt !== 'number' || !Number.isFinite(o.lastSuccessAt)) return false;
	if (typeof o.lastAttemptAt !== 'number' || !Number.isFinite(o.lastAttemptAt)) return false;
	return true;
}

/**
 * 経路学習キャッシュ。
 *
 * **同期 API**: `recordSuccess` / `recordFailure` は同期関数で event loop 上で原子的に完了する。
 * Fastify の async ハンドラから並行に呼ばれても `Map` の中間状態は競合しない。
 * 将来 await を入れたくなったら呼び出し側との競合を再設計する必要あり。
 *
 * **永続化**: append は `appendFileSync` (失敗は 1 度だけ stderr 警告)。compaction は
 * `setImmediate` 経由で次イベントループに defer して呼ぶが、内部処理は同期 (writeFileSync +
 * renameSync) で原子性を担保する。
 */
export class DomainStrategyCache {
	readonly maxEntries: number;
	readonly bootstrapPath?: string;
	readonly runtimePath?: string;
	readonly consecutiveFailureThreshold: number;
	readonly compactionThreshold: number;
	readonly maxTombstones: number;
	readonly tombstoneTtlMs: number;
	private readonly now: () => number;
	private readonly map: Map<string, DomainStrategyEntry> = new Map();
	/** 破棄済みマーク (`this.map` とは排他)。compaction で落とさないよう保持し、期限・件数上限で掃除する */
	private readonly invalidated: Map<string, DomainStrategyEntry> = new Map();
	/** `appendRuntime` (per-line append) 用の連発抑制フラグ */
	private appendErrorLogged = false;
	/** `doCompact` (rewrite) 用の連発抑制フラグ。append 系と分離することで一方が抑制されても他方は通る */
	private compactErrorLogged = false;
	private compactingScheduled = false;
	/** 前回 compaction 以降に runtime JSONL へ append した行数（map.size とは独立に数えることで map.size >= compactionThreshold 時の毎リクエスト無限 compaction を防ぐ） */
	private appendsSinceCompaction = 0;
	/**
	 * host レベル昇格カウンタ (phase20.4、in-memory only)。
	 * host → 「直近の勝者 strategy と、その strategy で成功した異なる pathKey の集合」。
	 * 異 pathKey × `HOST_PROMOTION_THRESHOLD` 勝で host エントリに昇格し、tracker は削除する。
	 */
	private readonly hostPromotion = new Map<string, { strategy: DomainStrategy; distinctKeys: Set<string> }>();

	constructor(config: DomainStrategyCacheInternalOptions = {}) {
		this.maxEntries = config.maxEntries ?? DEFAULT_MAX_ENTRIES;
		if (!Number.isInteger(this.maxEntries) || this.maxEntries < 1) {
			throw new RangeError(`domainStrategyCache.maxEntries must be a positive integer, got ${this.maxEntries}`);
		}
		this.consecutiveFailureThreshold = config.consecutiveFailureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
		if (!Number.isInteger(this.consecutiveFailureThreshold) || this.consecutiveFailureThreshold < 1) {
			throw new RangeError(`domainStrategyCache.consecutiveFailureThreshold must be a positive integer, got ${this.consecutiveFailureThreshold}`);
		}
		this.compactionThreshold = config.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD;
		if (!Number.isInteger(this.compactionThreshold) || this.compactionThreshold < 1) {
			throw new RangeError(`domainStrategyCache.compactionThreshold must be a positive integer, got ${this.compactionThreshold}`);
		}
		this.maxTombstones = config.maxTombstones ?? DEFAULT_TOMBSTONE_MAX_ENTRIES;
		if (!Number.isInteger(this.maxTombstones) || this.maxTombstones < 1) {
			throw new RangeError(`domainStrategyCache.maxTombstones must be a positive integer, got ${this.maxTombstones}`);
		}
		this.tombstoneTtlMs = config.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
		if (!Number.isFinite(this.tombstoneTtlMs) || this.tombstoneTtlMs <= 0) {
			throw new RangeError(`domainStrategyCache.tombstoneTtlMs must be a positive finite number, got ${this.tombstoneTtlMs}`);
		}
		this.now = config.now ?? Date.now;
		this.bootstrapPath = config.bootstrapPath;
		this.runtimePath = config.runtimePath;

		// bootstrap → runtime の順にロード (runtime 優先で上書き)
		if (this.bootstrapPath != null) this.loadJsonl(this.bootstrapPath, 'bootstrap');
		if (this.runtimePath != null) {
			const loadedRuntimeLines = this.loadJsonl(this.runtimePath, 'runtime');
			// 起動時点で既に重複履歴が多く溜まっていた場合のみ次回 append で compaction が効くよう差分を初期値にする
			this.appendsSinceCompaction = Math.max(0, loadedRuntimeLines - (this.map.size + this.invalidated.size));
		}
	}

	/**
	 * URL に最も specific にマッチするエントリを返す。
	 * ヒットしなければ undefined。
	 */
	lookup(url: URL | string): { entry: DomainStrategyEntry; hitKey: string } | undefined {
		const keys = pathKeysOf(url);
		for (const key of keys) {
			const entry = this.map.get(key);
			if (entry !== undefined) {
				return { entry, hitKey: key };
			}
		}
		return undefined;
	}

	/**
	 * pathKey に成功を記録する。
	 *
	 * - 既存エントリと strategy が同じ → `successCount++`、`consecutiveFailures = 0`
	 * - 既存エントリと strategy が違う、または新規 → 新しい strategy に切り替えて再カウント
	 *
	 * 永続化: runtime JSONL に append。
	 */
	recordSuccess(pathKey: string, strategy: DomainStrategy): void {
		const now = this.now();
		this.invalidated.delete(pathKey);
		const existing = this.map.get(pathKey);
		const entry: DomainStrategyEntry = (existing != null && existing.strategy === strategy)
			? {
				pathKey,
				strategy,
				successCount: existing.successCount + 1,
				consecutiveFailures: 0,
				lastSuccessAt: now,
				lastAttemptAt: now,
			}
			: {
				pathKey,
				strategy,
				successCount: 1,
				consecutiveFailures: 0,
				lastSuccessAt: now,
				lastAttemptAt: now,
			};
		this.upsert(entry);
		this.appendRuntime(entry);
		this.maybePromoteHost(pathKey, strategy, now);
	}

	/**
	 * host レベル昇格の判定 (phase20.4)。`recordSuccess` から呼ばれる。
	 *
	 * - `pathKey === host` (既に host レベル) は追跡不要 — 部分票も無意味になるので破棄する
	 * - `default` は昇格しない (cache miss 時の champion がそもそも default なので host エントリの価値がない)
	 * - 同一 pathKey の再勝利はカウントしない (「パスが違っても同じ経路が勝つ」証拠のみ数える)
	 * - strategy が変わったら tracker をリセット (直近の勝ち筋だけを信じる)
	 *
	 * **前提**: `pathKey` は `pathKeysOf` が返す形式 (`host` / `host/seg1` / `host/seg1/seg2`) であること。
	 * 別形式の文字列を直接渡すと `split('/')[0]` の host 導出が意図とずれる。
	 */
	private maybePromoteHost(pathKey: string, strategy: DomainStrategy, now: number): void {
		const host = pathKey.split('/')[0];
		if (host === '' || host === pathKey) {
			// bare host URL の直接成功等。host エントリ自体が記録された以上、部分票は不要
			this.hostPromotion.delete(host);
			return;
		}
		if (strategy === 'default') {
			this.hostPromotion.delete(host);
			return;
		}
		if (this.map.has(host)) return; // 既に host エントリがある (bootstrap 由来等) なら追跡不要

		let tracker = this.hostPromotion.get(host);
		if (tracker == null || tracker.strategy !== strategy) {
			tracker = { strategy, distinctKeys: new Set() };
		}
		tracker.distinctKeys.add(pathKey);
		// delete → set で挿入順を最新化 (LRU 風 evict の対象になりにくくする)
		this.hostPromotion.delete(host);
		this.hostPromotion.set(host, tracker);
		while (this.hostPromotion.size > HOST_PROMOTION_MAX_TRACKERS) {
			const oldest = this.hostPromotion.keys().next().value;
			if (oldest == null) break;
			this.hostPromotion.delete(oldest);
		}

		if (tracker.distinctKeys.size >= HOST_PROMOTION_THRESHOLD) {
			const entry: DomainStrategyEntry = {
				pathKey: host,
				strategy,
				successCount: 1,
				consecutiveFailures: 0,
				lastSuccessAt: now,
				lastAttemptAt: now,
			};
			this.invalidated.delete(host);
			this.upsert(entry);
			this.appendRuntime(entry); // 既存の JSONL 永続化・invalidate 機構にそのまま乗る
			this.hostPromotion.delete(host);
		}
	}

	/**
	 * pathKey に失敗を記録する。
	 *
	 * - 既存エントリ無し → no-op (失敗を記録する対象が無い)
	 * - 既存エントリあり → `consecutiveFailures++`
	 *   - 閾値以上になったらエントリ破棄 (in-memory から delete + 破棄済みマーク保持 + JSONL append)
	 *
	 * **注**: append が I/O エラーで失敗してもメモリ上の破棄済みマーク (`invalidated`) は残るため、
	 * 次の compaction が成功すれば破棄が永続化される。compaction 成功前にプロセスが再起動した場合のみ
	 * bootstrap の値が復元されうるが、連続失敗状況下では再び閾値到達で破棄が試みられる。
	 */
	recordFailure(pathKey: string): void {
		const existing = this.map.get(pathKey);
		if (existing == null) return;
		const now = this.now();
		const newConsecutive = existing.consecutiveFailures + 1;
		const entry: DomainStrategyEntry = {
			...existing,
			consecutiveFailures: newConsecutive,
			lastAttemptAt: now,
		};
		if (newConsecutive >= this.consecutiveFailureThreshold) {
			// 閾値到達 — in-memory から削除して破棄済みマークを保持し、JSONL にも追記して
			// 次回起動時や compaction 後も bootstrap の値を打ち消し続ける。
			this.map.delete(pathKey);
			this.recordTombstone(entry, now);
			this.appendRuntime(entry);
		} else {
			this.upsert(entry);
			this.appendRuntime(entry);
		}
	}

	/** 全エントリを `lastAttemptAt` 降順で返す (テスト・dev サーバ表示用)。 */
	snapshot(): DomainStrategyEntry[] {
		return Array.from(this.map.values())
			.sort((a, b) => b.lastAttemptAt - a.lastAttemptAt);
	}

	get size(): number {
		return this.map.size;
	}

	clear(): void {
		this.map.clear();
		this.invalidated.clear();
		this.hostPromotion.clear();
	}

	private recordTombstone(entry: DomainStrategyEntry, now: number): void {
		this.invalidated.delete(entry.pathKey);
		this.invalidated.set(entry.pathKey, entry);
		this.pruneTombstones(now);
	}

	private pruneTombstones(now: number): void {
		for (const [key, entry] of this.invalidated) {
			if (now - entry.lastAttemptAt >= this.tombstoneTtlMs) {
				this.invalidated.delete(key);
			}
		}
		while (this.invalidated.size > this.maxTombstones) {
			const oldest = this.invalidated.keys().next().value;
			if (oldest === undefined) break;
			this.invalidated.delete(oldest);
		}
	}

	/** 強制 compaction (テスト用)。通常は append 回数で自動発火する。 */
	forceCompaction(): void {
		this.doCompact();
	}

	/**
	 * Map の挿入順を最新化する LRU 風 upsert。
	 * 上限超過時は最古キーから捨てる。
	 */
	private upsert(entry: DomainStrategyEntry): void {
		this.map.delete(entry.pathKey);
		this.map.set(entry.pathKey, entry);
		while (this.map.size > this.maxEntries) {
			const oldest = this.map.keys().next().value;
			if (oldest === undefined) break;
			this.map.delete(oldest);
		}
	}

	/**
	 * JSONL ファイルをロードして map に展開する。
	 *
	 * - **bootstrap (リポ同梱の信頼データ)**: 各行をそのまま採用するが `consecutiveFailures` は
	 *   常に 0 にリセットしてロード (bootstrap に閾値以上の失敗カウントが書かれていても誤削除しない)。
	 *   bootstrap は「同梱時点でのベスト経路」を表すスナップショットであり、過去の失敗カウントは
	 *   実行環境では意味を持たないため
	 * - **runtime (環境固有の学習履歴)**: `consecutiveFailures >= threshold` のエントリは
	 *   「破棄済みマーク」として扱い、`map` から delete する (bootstrap を打ち消し) とともに、
	 *   保持期間内のものは `invalidated` に残す。通常のライブ行は該当キーの `invalidated` を解除して `map` に反映する
	 * - 後勝ち (= ファイル末尾に近いほうが優先) で同 pathKey を上書き
	 * - 不正な行 (JSON parse 失敗 / schema 不一致) は無視
	 * - ファイル未存在は OK (no-op)
	 *
	 * 戻り値: 有効に処理した行数 (compaction 判定で使う)。
	 */
	private loadJsonl(path: string, label: 'bootstrap' | 'runtime'): number {
		let text: string;
		try {
			text = readFileSync(path, 'utf8');
		} catch (e) {
			// ENOENT は OK (空状態でスタート)
			const code = (e as NodeJS.ErrnoException).code;
			if (code === 'ENOENT') return 0;
			process.stderr.write(`[summaly][domainStrategyCache] failed to read ${label} JSONL ${path}: ${e instanceof Error ? e.message : String(e)}\n`);
			return 0;
		}
		const now = this.now();
		let count = 0;
		for (const line of text.split('\n')) {
			if (line.trim() === '') continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			if (!isValidEntry(parsed)) continue;
			count++;
			if (label === 'bootstrap') {
				// bootstrap は信頼データ。consecutiveFailures を 0 にリセットして取り込み、
				// 起動時 threshold 設定で誤って削除されるのを防ぐ。
				this.upsert({ ...parsed, consecutiveFailures: 0 });
			} else if (parsed.consecutiveFailures >= this.consecutiveFailureThreshold) {
				// runtime の閾値到達エントリは「破棄済みマーク」として扱い、bootstrap を打ち消す。
				this.map.delete(parsed.pathKey);
				if (now - parsed.lastAttemptAt < this.tombstoneTtlMs) {
					this.recordTombstone(parsed, now);
				}
			} else {
				this.invalidated.delete(parsed.pathKey);
				this.upsert(parsed);
			}
		}
		return count;
	}

	/**
	 * runtime JSONL に 1 行 append し、append 回数が閾値を超えたら compaction を schedule する。
	 *
	 * ファイル I/O エラーは 1 度だけ stderr に出して以降サイレント (連発抑制)。
	 */
	private appendRuntime(entry: DomainStrategyEntry): void {
		if (this.runtimePath == null) return;
		const line = JSON.stringify(entry) + '\n';
		try {
			// 親ディレクトリが無いと appendFileSync が失敗するため、初回だけ作成を試みる
			this.ensureDirOnce(this.runtimePath);
			appendFileSync(this.runtimePath, line, { encoding: 'utf8', mode: RUNTIME_FILE_MODE });
			this.appendsSinceCompaction++;
		} catch (e) {
			if (!this.appendErrorLogged) {
				this.appendErrorLogged = true;
				const msg = e instanceof Error ? e.message : String(e);
				process.stderr.write(`[summaly][domainStrategyCache] runtime JSONL append failed (subsequent errors suppressed): ${msg}\n`);
			}
			return;
		}
		if (this.appendsSinceCompaction >= this.compactionThreshold && !this.compactingScheduled) {
			this.compactingScheduled = true;
			setImmediate(() => this.doCompact());
		}
	}

	private dirEnsured = false;
	private ensureDirOnce(path: string): void {
		if (this.dirEnsured) return;
		const dir = dirname(path);
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		} catch {
			// 既に存在 / 権限エラー等は appendFileSync 側で発覚させる
		}
		this.dirEnsured = true;
	}

	/**
	 * runtime JSONL を現在の map 内容と保持期間・件数上限内の破棄済みマーク (invalidated) で書き換える (compaction)。
	 *
	 * 同期 I/O だが、`setImmediate` 経由で defer されているため呼び出しスタックは
	 * リクエスト処理から切り離されている。`writeFileSync` で tmp に書いて `renameSync`
	 * で原子的に置き換える。
	 */
	private doCompact(): void {
		this.compactingScheduled = false;
		if (this.runtimePath == null) return;
		const now = this.now();
		this.pruneTombstones(now);
		const tmpPath = `${this.runtimePath}.tmp.${process.pid}.${now}`;
		const lines = [...this.map.values(), ...this.invalidated.values()]
			.map(e => JSON.stringify(e) + '\n')
			.join('');
		try {
			this.ensureDirOnce(this.runtimePath);
			writeFileSync(tmpPath, lines, { encoding: 'utf8', mode: RUNTIME_FILE_MODE });
			renameSync(tmpPath, this.runtimePath);
		} catch (e) {
			// `writeFileSync` は成功したが `renameSync` で失敗したケース (cross-device rename 等) を含め、
			// 残った tmp ファイルをディスクから消す (失敗しても無視 — 元の例外を優先)
			try { unlinkSync(tmpPath); } catch { /* tmp 未作成 / 権限エラー等 */ }
			if (!this.compactErrorLogged) {
				this.compactErrorLogged = true;
				const msg = e instanceof Error ? e.message : String(e);
				process.stderr.write(`[summaly][domainStrategyCache] compaction failed (subsequent errors suppressed): ${msg}\n`);
			}
		} finally {
			// rename が継続的に失敗する環境でも毎追記で compaction が再予約され続けないようカウンタをリセット
			this.appendsSinceCompaction = 0;
		}
	}
}

/**
 * リポ同梱の bootstrap JSONL の絶対パスを返す。
 *
 * `data/domain-strategy-bootstrap.jsonl` は `package.json` `files: ["built", "data", "LICENSE"]`
 * で publish 対象に含まれており、利用者の `node_modules/@misskey-dev/summaly/data/` 配下に配備される。
 *
 * **パス解決戦略**: `import.meta.url` を起点に複数の候補を `statSync` で probe する:
 * - **bundled**: `built/index.js` → `../data/domain-strategy-bootstrap.jsonl`
 * - **source dev**: `src/utils/domain-strategy-cache.ts` → `../../data/domain-strategy-bootstrap.jsonl`
 *
 * 見つからない場合 (= カスタムビルドや非標準レイアウト) は `undefined` を返す。
 * 呼出側は undefined のとき bootstrap なしで cache を初期化する。
 *
 * 設計選択: `DomainStrategyCache` コンストラクタで自動解決すると、テスト時に意図せず本ファイルが
 * ロードされて状態が汚染されるため、本関数は **明示的に呼ばれた場合のみ** デフォルトを返す。
 * Fastify auto-init (src/index.ts) では `bootstrapPath ?? getDefaultBootstrapPath()` で利用する。
 */
export function getDefaultBootstrapPath(): string | undefined {
	if (typeof import.meta.url !== 'string') return undefined;
	let here: string;
	try {
		here = fileURLToPath(import.meta.url);
	} catch {
		return undefined;
	}
	const dir = dirname(here);
	// **2 候補を順番に probe する設計**:
	// - tsdown でビルドした output ('built/index.js' or `built/<chunk>-<hash>.js`) から見ると
	//   data/ は `../data/` に位置する (publish 後の `node_modules/@misskey-dev/summaly/data/`)
	// - source dev (`src/utils/domain-strategy-cache.ts` を tsx で実行) から見ると
	//   data/ は `../../data/` に位置する (repo root の `data/`)
	// 将来 tsdown 設定で chunk が `built/chunks/` 配下に置かれるようになっても 2 番目の
	// candidate が source レイアウトでない限り fallback しないので注意 (将来配置変更時は本配列の追加が必要)。
	const candidates = [
		// bundled: built/<file> から見て ../data/...
		join(dir, '..', 'data', 'domain-strategy-bootstrap.jsonl'),
		// source dev: src/utils/domain-strategy-cache.ts から見て ../../data/...
		join(dir, '..', '..', 'data', 'domain-strategy-bootstrap.jsonl'),
	];
	for (const c of candidates) {
		try {
			const st = statSync(c);
			if (st.isFile()) return c;
		} catch {
			// ENOENT 等、次の候補を試す
		}
	}
	return undefined;
}

/**
 * 現在 active な `DomainStrategyCache` インスタンス。
 *
 * `setActiveCache` で設定する。`scpaping()` は `getActiveCache()` で取得して lookup する。
 * 設計選択: `agent` (got.ts) と同じくモジュールレベル singleton。
 *
 * - **Fastify モード**: プラグイン setup 時に `[scraping.strategy_cache].enabled = true` なら
 *   インスタンス化して `setActiveCache` を呼ぶ
 * - **ライブラリモード**: 利用者が `setActiveCache` を直接呼ぶ
 * - **テスト**: `beforeEach` / `afterEach` で `setActiveCache(undefined)` に戻して状態リセット
 */
let activeCache: DomainStrategyCache | undefined;

export function setActiveCache(cache: DomainStrategyCache | undefined): void {
	activeCache = cache;
}

export function getActiveCache(): DomainStrategyCache | undefined {
	return activeCache;
}

/**
 * `summaly()` レイヤと `scpaping()` レイヤ間で cache 記録 context を伝達する mutable side-channel。
 *
 * 設計理由: Summary の良し悪し判定 (`isThinSummary`) は `summaly()` の最後で行うが、
 * 記録すべき pathKey と成功 strategy は `scpaping()` レイヤでしか分からない。
 * そこで scpaping は cache.recordX を呼ばず、本オブジェクトに必要 context を埋めて summaly() に渡す。
 * summaly() は Summary 確定後に context を読んで適切に recordSuccess / recordFailure を呼ぶ。
 *
 * フィールド:
 * - `recordKey`: 記録対象の pathKey (cache hit があれば hitKey、cache miss なら 1-seg pathKey)
 * - `strategy`: cascade で成功した strategy (cache hit success / fast path success / cascade success)
 * - `gateFailedNeutral`: cache hit がゲート不通過だった場合 true。summaly() は record をスキップし
 *   entry を「config 復帰時の再利用候補」として温存する (neutrality 維持)
 *
 * **HTTP 層 recordSuccess を scpaping から外した理由**: HTTP success → recordSuccess
 * (consecutiveFailures=0) → Summary thin → recordFailure (consecutiveFailures=1) の循環で
 * 連続失敗カウンタが閾値に達しないのを防ぐため、Summary 層で一括判定する (`docs/knowhow/domain-strategy-cache.md`)。
 */
export type CacheRecordingState = {
	recordKey?: string;
	strategy?: DomainStrategy;
	gateFailedNeutral?: boolean;
	/** true のとき成功記録を経路学習キャッシュへ書き込まない（onlyOnFallback 時の home_relay 等） */
	skipRecordSuccess?: boolean;
	/** phase18 hedged race: 並列発火が起きたか (pino ログ用) */
	hedgeFired?: boolean;
	/** phase18 hedged race: 各経路の outcome (pino ログ用) */
	hedgeOutcomes?: Partial<Record<DomainStrategy, 'valid' | 'invalid' | 'error' | 'gate_failed' | 'aborted'>>;
	/** phase18 hedged race: 各経路の completion latency ms (pino ログ用) */
	hedgeLatencyMs?: Partial<Record<DomainStrategy, number>>;
	/**
	 * phase18.1: 各経路の失敗 error message (pino ログ用、本番診断必須)。
	 * outcomes: 'error' の strategy について「**なぜ** error か」を string で保持。
	 * 例: `{ curl_cffi: 'curl_cffi spawn failed (uv が未インストール...)', proxy: '403 Forbidden' }`
	 */
	hedgeErrors?: Partial<Record<DomainStrategy, string>>;
	/** phase20.3: このリクエストの全経路失敗で抑制エントリを新規登録した (pino ログ用) */
	hedgeSuppressRegistered?: boolean;
	/** phase20.3: 抑制登録時、全経路の失敗が 429 だった (rate limit 観測用) */
	hedgeSuppressAll429?: boolean;
	/** Browser Run の判定結果と見送り理由 (pino info ログ用) */
	browserRender?: BrowserRenderOutcomeRecord;
};
