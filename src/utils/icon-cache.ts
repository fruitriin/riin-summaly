import { LRUCache } from 'lru-cache';
import { StatusError } from '@/utils/status-error.js';

export type CachedIcon = {
	href: string;
	contentType: string | undefined;
};

export type IconFetchResult =
	| { value: CachedIcon; transient?: false }
	| { value: null; transient: boolean };

export const ICON_CACHE_MAX_ENTRIES = 1000;
export const ICON_CACHE_SUCCESS_TTL_MS = 3_600_000;
export const ICON_CACHE_FAILURE_TTL_MS = 600_000;
export const ICON_CACHE_TRANSIENT_FAILURE_TTL_MS = 60_000;

export type IconCacheOptions = {
	maxEntries?: number;
	successTtlMs?: number;
	failureTtlMs?: number;
	transientFailureTtlMs?: number;
};

type IconCacheEntry = {
	value: CachedIcon | null;
};

function cloneIcon(value: CachedIcon | null): CachedIcon | null {
	return value != null ? { ...value } : null;
}

/**
 * favicon 検証失敗が一時的障害（タイムアウト・ネットワークエラー・408・429・5xx）か判定する。
 * 恒久的な 4xx（408・429 を除く）のみ false を返し、長期ネガティブキャッシュの対象とする。
 */
export function isTransientIconError(err: unknown): boolean {
	return !(err instanceof StatusError && err.isPermanentError);
}

/**
 * favicon 検証キャッシュのキーを正規化する。
 * フラグメントのみ除去し、`origin + pathname + search`（`?v=2` 等のバージョン文字列）を保持する。
 * 不正 URL は throw せずそのまま返す。
 */
export function normalizeIconCacheKey(targetUrl: string): string {
	try {
		const parsed = new URL(targetUrl);
		parsed.hash = '';
		return parsed.href;
	} catch {
		return targetUrl;
	}
}

/**
 * favicon `HEAD` 検証結果の軽量 LRU キャッシュ（in-flight 共有付き）。
 * 成功・恒久失敗 (`null`, 4xx)・一時失敗 (`null`, 408/429/5xx/タイムアウト等) で TTL を分けるため、
 * コンストラクタに既定 TTL を渡さず `set()` ごとに指定する。
 * `{ value }` ラッパで負キャッシュの `null` と未登録の `undefined` を区別する。
 * 外部 agent 切替時などの `reset()` 後に古い in-flight が完了しても汚染しないよう generation で守る。
 * 環境変数 `SUMMALY_ALLOW_PRIVATE_IP` の実行中の切り替えには追従しない（必要時は `resetIconCache()` で明示リセットする）。
 */
export class IconCache {
	private readonly cache: LRUCache<string, IconCacheEntry>;
	private readonly successTtlMs: number;
	private readonly failureTtlMs: number;
	private readonly transientFailureTtlMs: number;
	private readonly inFlight = new Map<string, Promise<CachedIcon | null>>();
	private generation = 0;

	constructor(options: IconCacheOptions = {}) {
		this.cache = new LRUCache<string, IconCacheEntry>({
			max: options.maxEntries ?? ICON_CACHE_MAX_ENTRIES,
		});
		this.successTtlMs = options.successTtlMs ?? ICON_CACHE_SUCCESS_TTL_MS;
		this.failureTtlMs = options.failureTtlMs ?? ICON_CACHE_FAILURE_TTL_MS;
		this.transientFailureTtlMs = options.transientFailureTtlMs ?? ICON_CACHE_TRANSIENT_FAILURE_TTL_MS;
	}

	async get(targetUrl: string, fetcher: () => Promise<IconFetchResult>): Promise<CachedIcon | null> {
		const key = normalizeIconCacheKey(targetUrl);

		const hit = this.cache.get(key);
		if (hit !== undefined) {
			return cloneIcon(hit.value);
		}

		const pending = this.inFlight.get(key);
		if (pending !== undefined) {
			return cloneIcon(await pending);
		}

		const gen = this.generation;
		const promise = (async (): Promise<CachedIcon | null> => {
			let result: CachedIcon | null;
			let transient = false;
			try {
				const fetched = await fetcher();
				if (fetched.value == null) {
					result = null;
					transient = fetched.transient;
				} else {
					result = cloneIcon(fetched.value);
					transient = false;
				}
			} catch {
				result = null;
				transient = true;
			}
			// reset() 後に完了した旧 in-flight は新キャッシュと新 inFlight を触らない
			if (gen === this.generation) {
				const ttl = result != null
					? this.successTtlMs
					: (transient ? this.transientFailureTtlMs : this.failureTtlMs);
				this.cache.set(key, { value: result }, { ttl });
				this.inFlight.delete(key);
			}
			return result;
		})();

		this.inFlight.set(key, promise);
		return cloneIcon(await promise);
	}

	reset(): void {
		this.generation++;
		this.cache.clear();
		this.inFlight.clear();
	}

	get size(): number {
		return this.cache.size;
	}
}

const defaultIconCache = new IconCache();

export function getCachedIcon(
	targetUrl: string,
	fetcher: () => Promise<IconFetchResult>,
): Promise<CachedIcon | null> {
	return defaultIconCache.get(targetUrl, fetcher);
}

/** `setAgent()` 切替時やテスト隔離用に favicon キャッシュを空にする */
export function resetIconCache(): void {
	defaultIconCache.reset();
}
