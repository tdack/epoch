/**
 * A read-through cache for `MediaService.usage`, which lists the whole R2 bucket: a billed Class A
 * operation per 1,000 objects, run once per Files page load and once per file change thereafter. One
 * cached answer per caller for a few seconds collapses a page's refresh and an impatient reload into
 * one listing without showing a figure that is meaningfully stale (the upload quota is enforced
 * against its own live read and does not depend on this).
 *
 * Per isolate, so a fleet of isolates each caches separately; the bound is what stops a caller who
 * opens many tabs or changes trees from growing it without limit. The caller must not be part of a
 * shared cache key (such as the Cache API's path key): another member would then be served their
 * figures.
 *
 * A function rather than a module-level singleton so each test starts empty; the route module keeps
 * the one instance by holding the factory's result.
 */
export type UsageCache<V> = Map<string, { value: Promise<V>; expiresAt: number }>;

export const USAGE_CACHE_TTL_MS = 10_000;
const USAGE_CACHE_MAX_ENTRIES = 500;
export { USAGE_CACHE_MAX_ENTRIES };

export function createUsageCache<V>(): UsageCache<V> {
	return new Map();
}

/**
 * `factory`'s value for `key`, reused while it is younger than `ttlMs`. The promise is cached, not
 * its result, so two requests that miss together share one listing. The oldest entry is evicted at
 * the bound.
 */
export async function cachedUsage<V>(
	cache: UsageCache<V>,
	key: string,
	now: number,
	factory: () => Promise<V>
): Promise<V> {
	const hit = cache.get(key);
	if (hit && hit.expiresAt > now) return hit.value;
	if (cache.size >= USAGE_CACHE_MAX_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	const value = factory();
	cache.set(key, { value, expiresAt: now + USAGE_CACHE_TTL_MS });
	try {
		return await value;
	} catch (cause) {
		// A failed listing is not remembered: the next request should try again rather than replay it.
		cache.delete(key);
		throw cause;
	}
}
