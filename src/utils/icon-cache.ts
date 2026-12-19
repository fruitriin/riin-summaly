import { LRUCache } from 'lru-cache';

export type CachedIcon = {
	href: string;
	contentType: string | undefined;
};

export const ICON_CACHE_MAX_ENTRIES = 1000;
export const ICON_CACHE_SUCCESS_TTL_MS = 3_600_000;
export const ICON_CACHE_FAILURE_TTL_MS = 600_000;

export type IconCacheOptions = {
	maxEntries?: number;
	successTtlMs?: number;
	failureTtlMs?: number;
};

type IconCacheEntry = {
	value: CachedIcon | null;
};

function cloneIcon(value: CachedIcon | null): CachedIcon | null {
	return value != null ? { ...value } : null;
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
 * 成功・失敗 (`null`) で TTL を分けるため、コンストラクタに既定 TTL を渡さず `set()` ごとに指定する。
 * `{ value }` ラッパで負キャッシュの `null` と未登録の `undefined` を区別する。
 * 外部 agent 切替時などの `reset()` 後に古い in-flight が完了しても汚染しないよう generation で守る。
 */
export class IconCache {
	private readonly cache: LRUCache<string, IconCacheEntry>;
	private readonly successTtlMs: number;
	private readonly failureTtlMs: number;
	private readonly inFlight = new Map<string, Promise<CachedIcon | null>>();
	private generation = 0;

	constructor(options: IconCacheOptions = {}) {
		this.cache = new LRUCache<string, IconCacheEntry>({
			max: options.maxEntries ?? ICON_CACHE_MAX_ENTRIES,
		});
		this.successTtlMs = options.successTtlMs ?? ICON_CACHE_SUCCESS_TTL_MS;
		this.failureTtlMs = options.failureTtlMs ?? ICON_CACHE_FAILURE_TTL_MS;
	}

	async get(targetUrl: string, fetcher: () => Promise<CachedIcon | null>): Promise<CachedIcon | null> {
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
			try {
				result = cloneIcon(await fetcher());
			} catch {
				result = null;
			}
			// reset() 後に完了した旧 in-flight は新キャッシュと新 inFlight を触らない
			if (gen === this.generation) {
				const ttl = result != null ? this.successTtlMs : this.failureTtlMs;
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
	fetcher: () => Promise<CachedIcon | null>,
): Promise<CachedIcon | null> {
	return defaultIconCache.get(targetUrl, fetcher);
}

/** `setAgent()` 切替時やテスト隔離用に favicon キャッシュを空にする */
export function resetIconCache(): void {
	defaultIconCache.reset();
}
