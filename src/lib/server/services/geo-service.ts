/**
 * Place search through Photon (ADR-078). It only ever sends the typed place text: no tree, person
 * or date. A failed lookup reads as "no suggestions", because typing a place must never break; a
 * rate limit is the one thing that reaches the client, so it knows why the suggestions stopped.
 */

import pkg from '../../../../package.json';
import { isGeocodable, normaliseGeoQuery, type GeoCandidate } from '../../shared/geo';
import type { DbClient } from '../db';
import { RateLimitedError } from '../domain/errors';
import type { AuthenticatedContext } from '../domain/identity';
import { MAX_GEO_CANDIDATES, PHOTON_PLACE_LAYERS, candidatesFromPhoton } from '../domain/photon';
import { enforceRateLimit } from '../http/rate-limit';
import { Logger } from '../logging/logger';
import { getPlatformBindings } from '../platform';
import { GeoCacheRepository } from '../repositories/geo-cache-repository';
import { UserRepository } from '../repositories/user-repository';
import { SettingsService } from './settings-service';
import { requireTreeAction } from './tree-access';

const USER_AGENT = `Epoch/${pkg.version} (+https://github.com/tdack/epoch)`;
const REQUEST_TIMEOUT_MS = 5000;
/** About two calls a second. Courtesy to a free public server, not a policy it publishes. */
const MIN_CALL_GAP_MS = 500;
/**
 * The most a search waits for its Photon turn. Past it the caller gets a 429 instead of a queued
 * request, so a slow queue fails fast rather than holding a request open.
 * @internal Also read by the throttle tests.
 */
export const MAX_GEO_WAIT_MS = REQUEST_TIMEOUT_MS;
/** The languages Photon answers in; any other value is a 400 from it. */
const PHOTON_LANGUAGES = ['en', 'de', 'fr', 'it'];

// Per isolate, so it is a courtesy and not a guarantee: another isolate has its own clock.
let nextCallAt = 0;
/**
 * The queue's end, so a test can read how far a burst pushed it.
 * @internal Tests only.
 */
export function geoNextCallAt(): number {
	return nextCallAt;
}
/**
 * Sets the queue's end back to zero, or to a given time, to start afresh.
 * @internal Tests only.
 */
export function resetGeoTurn(until = 0): void {
	nextCallAt = until;
}

/**
 * Waits for this caller's slot. A wait past `MAX_GEO_WAIT_MS` fails fast **without** moving the
 * queue, so a request that gives up leaves the turn for the next one; only a call that proceeds
 * advances it (the defect was an unbounded advance, where a burst pushed the queue for everyone).
 */
async function waitForTurn(): Promise<void> {
	const slot = Math.max(Date.now(), nextCallAt);
	if (slot - Date.now() > MAX_GEO_WAIT_MS)
		throw new RateLimitedError('Too many place searches; try again in a moment', 1);
	nextCallAt = slot + MIN_CALL_GAP_MS;
	const wait = slot - Date.now();
	if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

export interface GeoSearchOptions {
	/** Result language; anything Photon does not offer falls back to English. */
	lang?: string;
	/** Prefer results near here; rounded in the cache key so nearby asks share an answer. */
	latitude?: number;
	longitude?: number;
}

export interface GeoServiceOptions {
	/**
	 * The caller's id, when the search is made on their behalf: it holds them to their own share of
	 * the Photon allowance. Checked only when a search would call out, so the budget tracks calls
	 * made and not keystrokes; a search answered from the cache is never refused.
	 */
	userId?: string;
}

export class GeoService {
	private readonly cache: GeoCacheRepository;
	private readonly users: UserRepository;
	private readonly settings: SettingsService;

	constructor(
		db: DbClient,
		// Wrapped, not `fetch` itself: called as `this.fetchFn(...)`, the Workers runtime throws
		// "Illegal invocation" because `this` is not the global object.
		private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
		private readonly log: Logger = new Logger()
	) {
		this.cache = new GeoCacheRepository(db);
		this.users = new UserRepository(db);
		this.settings = new SettingsService(db);
	}

	/**
	 * Only someone who can add a place may ask: it spends the shared Photon allowance, and the
	 * route is deny-by-default like every tree route.
	 */
	async searchInTree(
		treeId: string,
		query: string,
		options: GeoSearchOptions,
		context: AuthenticatedContext
	): Promise<GeoCandidate[]> {
		await requireTreeAction(this.users, treeId, context, 'record:create');
		return this.search(query, options, { userId: context.user.id });
	}

	/**
	 * Up to eight candidates; empty when refused, switched off or unavailable. Never throws, except
	 * the 429 that holds a caller to their budget or answers when Photon's turn queue is too long:
	 * that is a rate limit, not a failed search, so it must reach the client rather than look empty.
	 */
	async search(
		query: string,
		options: GeoSearchOptions = {},
		{ userId }: GeoServiceOptions = {}
	): Promise<GeoCandidate[]> {
		const text = normaliseGeoQuery(query);
		// Each early return is logged with its reason, so an empty answer can be told apart in the
		// Worker's logs: refused text, the switch, a cached answer, or what Photon said.
		if (!isGeocodable(text)) {
			this.log.info('Place search refused', { query: text, reason: 'not geocodable' });
			return [];
		}
		try {
			const maps = await this.settings.maps();
			if (!maps.isGeocodingEnabled) {
				this.log.info('Place search refused', { query: text, reason: 'switched off' });
				return [];
			}

			const lang = PHOTON_LANGUAGES.includes(options.lang ?? '') ? options.lang! : 'en';
			const hasBias = Number.isFinite(options.latitude) && Number.isFinite(options.longitude);
			const bias = hasBias
				? `${options.latitude!.toFixed(1)},${options.longitude!.toFixed(1)}`
				: '';
			// The server is part of the key: a different Photon may answer differently.
			const key = [maps.photonUrl, text, lang, bias].join('|');

			const cached = await this.cache.find(key);
			if (cached !== null) {
				const results = JSON.parse(cached) as GeoCandidate[];
				this.log.info('Place search answered from cache', { query: text, count: results.length });
				return results;
			}

			if (userId) await this.spendUserBudget(userId);

			const url = new URL('/api', maps.photonUrl);
			url.searchParams.set('q', text);
			url.searchParams.set('limit', String(MAX_GEO_CANDIDATES));
			url.searchParams.set('lang', lang);
			for (const layer of PHOTON_PLACE_LAYERS) url.searchParams.append('layer', layer);
			if (hasBias) {
				url.searchParams.set('lat', String(options.latitude));
				url.searchParams.set('lon', String(options.longitude));
			}

			await waitForTurn();
			const response = await this.fetchFn(url, {
				headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
			});
			if (!response.ok) {
				const body = (await response.text().catch(() => '')).slice(0, 300);
				throw new Error(`Photon answered ${response.status}: ${body}`);
			}
			const json: unknown = await response.json();
			const results = candidatesFromPhoton(json);
			const features = (json as { features?: unknown } | null)?.features;
			this.log.info('Place search answered by Photon', {
				query: text,
				url: url.toString(),
				features: Array.isArray(features) ? features.length : null,
				count: results.length
			});
			// An empty answer is not kept: it may be a Photon hiccup, and kept it would hide the place forever.
			if (results.length > 0) await this.cache.save(key, JSON.stringify(results), new Date());
			return results;
		} catch (cause) {
			if (cause instanceof RateLimitedError) throw cause;
			this.log.warn('Place search failed', {
				query: text,
				reason: cause instanceof Error ? cause.message : 'unknown'
			});
			return [];
		}
	}

	/**
	 * One caller's share of the Photon allowance (ADR-066: a per-user budget needs a named binding,
	 * because a binding applies its limit to every key). Checked after the cache, so only calls that
	 * reach Photon count. A missing binding allows the call, as every limiter does in tests.
	 */
	private async spendUserBudget(userId: string): Promise<void> {
		await enforceRateLimit({
			binding: getPlatformBindings().GEO_RATE_LIMIT,
			bindingName: 'GEO_RATE_LIMIT',
			key: userId,
			message: 'Too many place searches; try again in a minute'
		});
	}
}
