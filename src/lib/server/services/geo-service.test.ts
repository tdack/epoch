import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeRateLimit } from '../testing/fake-rate-limit';

// The geocoder's rate-limit binding is read from the platform env; tests supply their own.
const geoLimiter = new FakeRateLimit(1_000_000);
vi.mock('../platform', () => ({ getPlatformBindings: () => ({ GEO_RATE_LIMIT: geoLimiter }) }));

import { UnauthorizedError } from '../domain/errors';
import { Logger } from '../logging/logger';
import { addTestMember, createTestDatabase, createTestTree, createTestUser } from '../testing/d1';
import type { TestDatabase } from '../testing/d1';
import { GeoService, MAX_GEO_WAIT_MS, geoNextCallAt, resetGeoTurn } from './geo-service';
import type { PlatformBindings } from '../platform';
import { SettingsService } from './settings-service';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
});

const PHOTON = {
	features: [
		{
			geometry: { coordinates: [143.85, -37.56] },
			properties: {
				osm_type: 'R',
				osm_id: 1,
				osm_value: 'city',
				name: 'Ballarat',
				country: 'Australia'
			}
		}
	]
};
const answer = () => Response.json(PHOTON);
const quiet = new Logger();

describe('GeoService.search', () => {
	it('fetches once with the Epoch user agent, then serves the repeat from the cache', async () => {
		const fetchFn = vi.fn(async () => answer());
		const service = new GeoService(t.db, fetchFn as unknown as typeof fetch, quiet);
		const first = await service.search('  Ballarat  ');
		const second = await service.search('ballarat');
		expect(first).toHaveLength(1);
		expect(second).toEqual(first);
		expect(fetchFn).toHaveBeenCalledTimes(1);
		const [url, init] = fetchFn.mock.calls[0] as unknown as [URL, RequestInit];
		expect(url.origin).toBe('https://photon.komoot.io');
		expect(url.searchParams.get('q')).toBe('ballarat');
		expect((init.headers as Record<string, string>)['User-Agent']).toMatch(
			/^Epoch\/\S+ \(\+https:\/\/github\.com\/tdack\/epoch\)$/
		);
	});

	it('does not call out for short text or a street address', async () => {
		const fetchFn = vi.fn(async () => answer());
		const service = new GeoService(t.db, fetchFn as unknown as typeof fetch, quiet);
		expect(await service.search('ab')).toEqual([]);
		expect(await service.search('12 High Street')).toEqual([]);
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it('returns nothing and does not call out when the owner has switched geocoding off', async () => {
		const owner = await createTestUser(t.db, 'geo-owner');
		const context = { ...owner.context, user: { ...owner.context.user, isInstallOwner: true } };
		await new SettingsService(t.db).updateSite({ maps: { isGeocodingEnabled: false } }, context);
		const fetchFn = vi.fn(async () => answer());
		const service = new GeoService(t.db, fetchFn as unknown as typeof fetch, quiet);
		expect(await service.search('Melbourne')).toEqual([]);
		expect(fetchFn).not.toHaveBeenCalled();
		await new SettingsService(t.db).updateSite({ maps: null }, context);
	});

	it('returns nothing, and caches nothing, when Photon fails', async () => {
		const failing = vi.fn(async () => new Response('no', { status: 503 }));
		const service = new GeoService(t.db, failing as unknown as typeof fetch, quiet);
		expect(await service.search('Geelong')).toEqual([]);
		const working = vi.fn(async () => answer());
		const retry = new GeoService(t.db, working as unknown as typeof fetch, quiet);
		expect(await retry.search('Geelong')).toHaveLength(1);
		expect(working).toHaveBeenCalledTimes(1);
	});

	it('calls the global fetch with the global `this`, as the Workers runtime requires', async () => {
		const strictFetch = vi.fn(function (this: unknown) {
			if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
			return Promise.resolve(answer());
		});
		vi.stubGlobal('fetch', strictFetch);
		try {
			expect(await new GeoService(t.db, undefined, quiet).search('Warrnambool')).toHaveLength(1);
			expect(strictFetch).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('does not keep an empty answer, so the place is asked again', async () => {
		const empty = vi.fn(async () => Response.json({ features: [] }));
		const service = new GeoService(t.db, empty as unknown as typeof fetch, quiet);
		expect(await service.search('Nowhere Creek')).toEqual([]);
		expect(await service.search('Nowhere Creek')).toEqual([]);
		expect(empty).toHaveBeenCalledTimes(2);
	});

	it('survives a fetch that throws', async () => {
		const throwing = vi.fn(async () => {
			throw new Error('network down');
		});
		const service = new GeoService(t.db, throwing as unknown as typeof fetch, quiet);
		expect(await service.search('Bendigo')).toEqual([]);
	});
});

describe('GeoService.searchInTree', () => {
	it('lets a contributor search and refuses a viewer and a stranger', async () => {
		const owner = await createTestUser(t.db, 'tree-owner');
		const treeId = await createTestTree(t.db, owner);
		const viewer = await createTestUser(t.db, 'viewer');
		await addTestMember(t.db, treeId, viewer, 'viewer');
		const stranger = await createTestUser(t.db, 'stranger');
		const fetchFn = vi.fn(async () => answer());
		const service = new GeoService(t.db, fetchFn as unknown as typeof fetch, quiet);

		expect(await service.searchInTree(treeId, 'Ballarat', {}, owner.context)).toHaveLength(1);
		await expect(
			service.searchInTree(treeId, 'Ballarat', {}, viewer.context)
		).rejects.toBeInstanceOf(UnauthorizedError);
		await expect(
			service.searchInTree(treeId, 'Ballarat', {}, stranger.context)
		).rejects.toBeInstanceOf(UnauthorizedError);
	});
});

describe('Photon courtesy throttle', () => {
	const uncached = () =>
		vi.fn(async () => {
			await new Promise((resolve) => setTimeout(resolve, 50));
			return answer();
		});

	it('stops one user burst at the wait limit instead of pushing the shared queue past it', async () => {
		resetGeoTurn();
		// Twenty requests arrive together: more than the limit lets wait (eight seconds of turns
		// against a five-second cap). The burst cannot push the queue past the cap; the rest are
		// refused, promptly, with no wait of their own.
		const started = Date.now();
		const outcomes = await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				new GeoService(t.db, uncached() as unknown as typeof fetch, quiet)
					.search(`burst ${i}`)
					.then(
						() => 'answered',
						(e: { code?: string }) => e.code
					)
			)
		);
		expect(outcomes.length).toBe(20);
		expect(outcomes).toContain('RATE_LIMITED');
		expect(outcomes).toContain('answered');
		// The queue's end is one turn past the last accepted call, which is why past the cap is refused.
		expect(geoNextCallAt() - started).toBeLessThanOrEqual(MAX_GEO_WAIT_MS + 1_000);
	}, 30_000);

	it('advances the queue only for a call that proceeds, and never past the limit', async () => {
		// A caller that would wait past the limit is refused and leaves the turn untouched.
		resetGeoTurn(Date.now() + MAX_GEO_WAIT_MS + 500);
		const end = geoNextCallAt();
		const refused = new GeoService(t.db, uncached() as unknown as typeof fetch, quiet)
			.search('refused town')
			.then(
				() => 'answered',
				(e: { code?: string }) => e.code
			);
		expect(await refused).toBe('RATE_LIMITED');
		expect(geoNextCallAt()).toBe(end);
		resetGeoTurn();
	}, 15_000);

	it('holds each user to their own share, so one user over budget does not refuse another', async () => {
		resetGeoTurn();
		// Every key gets its own budget, so a third call for user A is refused and user B is not.
		const limited = new FakeRateLimit(1_000_000);
		const spend = vi.spyOn(limited, 'limit').mockImplementation(async ({ key }) => ({
			success: key !== 'GEO_RATE_LIMIT|user-a' || ++userACalls <= 2
		}));
		let userACalls = 0;
		vi.spyOn(await import('../platform'), 'getPlatformBindings').mockReturnValue({
			GEO_RATE_LIMIT: limited
		} as unknown as PlatformBindings);
		const service = new GeoService(t.db, uncached() as unknown as typeof fetch, quiet);
		// Two calls spend this user's budget; the third is refused before it reaches the queue.
		expect(await service.search('mine one', {}, { userId: 'user-a' })).toHaveLength(1);
		expect(await service.search('mine two', {}, { userId: 'user-a' })).toHaveLength(1);
		await expect(service.search('mine three', {}, { userId: 'user-a' })).rejects.toMatchObject({
			code: 'RATE_LIMITED',
			status: 429
		});
		expect(await service.search('yours one', {}, { userId: 'user-b' })).toHaveLength(1);
		expect(spend).toHaveBeenCalledWith({ key: 'GEO_RATE_LIMIT|user-b' });
	}, 15_000);
});
