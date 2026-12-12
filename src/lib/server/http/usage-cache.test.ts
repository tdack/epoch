import { describe, expect, it } from 'vitest';
import {
	cachedUsage,
	createUsageCache,
	USAGE_CACHE_MAX_ENTRIES,
	USAGE_CACHE_TTL_MS
} from './usage-cache';

describe('cachedUsage', () => {
	it('runs the factory once for requests inside the window', async () => {
		const cache = createUsageCache<number>();
		const now = 1_000;
		let calls = 0;
		const factory = async () => ++calls;
		expect(await cachedUsage(cache, 'a', now, factory)).toBe(1);
		expect(await cachedUsage(cache, 'a', now + USAGE_CACHE_TTL_MS - 1, factory)).toBe(1);
		expect(calls).toBe(1);
	});

	it('lists again once the entry expires', async () => {
		const cache = createUsageCache<number>();
		let calls = 0;
		const factory = async () => ++calls;
		expect(await cachedUsage(cache, 'a', 0, factory)).toBe(1);
		expect(await cachedUsage(cache, 'a', USAGE_CACHE_TTL_MS, factory)).toBe(2);
	});

	it('keeps separate callers apart', async () => {
		const cache = createUsageCache<string>();
		const factory = (value: string) => async () => value;
		expect(await cachedUsage(cache, 'alice|', 0, factory('alice'))).toBe('alice');
		expect(await cachedUsage(cache, 'bob|', 0, factory('bob'))).toBe('bob');
	});

	it('forgets a failed listing, so the next request tries again', async () => {
		const cache = createUsageCache<number>();
		await expect(
			cachedUsage(cache, 'a', 0, () => Promise.reject(new Error('R2 down')))
		).rejects.toThrow('R2 down');
		expect(await cachedUsage(cache, 'a', 1, async () => 7)).toBe(7);
	});

	it('stays bounded when callers never return to an entry', async () => {
		const cache = createUsageCache<number>();
		for (let i = 0; i < 600; i++) await cachedUsage(cache, `caller-${i}`, 0, async () => i);
		expect(cache.size).toBeLessThanOrEqual(USAGE_CACHE_MAX_ENTRIES);
	});
});
