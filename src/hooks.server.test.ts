import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearJwksCache } from 'sveltekit-cf-access';
import { TEST_ENV, certsFetch, generateSigningKeys, signToken } from 'sveltekit-cf-access/testing';

const bindings: Record<string, unknown> = { DB: {}, ...TEST_ENV };
vi.mock('#lib/server/platform.js', () => ({ getPlatformBindings: () => bindings }));
vi.mock('#lib/server/db/schema-status.js', () => ({
	isSchemaCurrent: async () => true,
	SCHEMA_NOT_MIGRATED_CODE: 'SCHEMA_NOT_MIGRATED',
	SCHEMA_NOT_MIGRATED_MESSAGE: 'migrate'
}));
vi.mock('#lib/server/auth/resolve-user.js', () => ({ resolveUser: vi.fn() }));
vi.mock('#lib/server/services/public-tree-service.js', () => ({
	PublicTreeService: class {
		async current() {
			return { id: 'pub', slug: 'pub' };
		}
	}
}));

import { handle } from './hooks.server';
import { resolveUser } from '#lib/server/auth/resolve-user.js';
import { issuePublicPass, PUBLIC_PASS_COOKIE } from '#lib/server/auth/public-pass.js';

/** The Access header for a person, `'invalid'` for a token that fails verification, or none at all. */
let accessHeader: Record<string, string> = {};
let validToken = '';

beforeAll(async () => {
	const keys = await generateSigningKeys();
	vi.stubGlobal('fetch', (await certsFetch(keys)).fetch);
	validToken = await signToken(keys, { sub: 's', email: 'a@b.test', name: 'A' });
});

const signedIn = () => (accessHeader = { 'cf-access-jwt-assertion': validToken });
const invalidToken = () => (accessHeader = { 'cf-access-jwt-assertion': 'not.a.jwt' });

function run(path: string, cookie?: string) {
	const resolve = vi.fn(async () => new Response('ok'));
	const event = {
		url: new URL(`https://epoch.test${path}`),
		request: new Request(`https://epoch.test${path}`, { headers: accessHeader }),
		locals: {},
		isDataRequest: false,
		cookies: { get: (name: string) => (name === PUBLIC_PASS_COOKIE ? cookie : undefined) },
		platform: undefined
	};
	return { resolve, result: handle({ event, resolve } as unknown as Parameters<typeof handle>[0]) };
}

beforeEach(() => {
	clearJwksCache();
	accessHeader = {};
	vi.mocked(resolveUser).mockReset();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('handle: Access identity', () => {
	it('answers an API call with 503 when the user lookup fails', async () => {
		signedIn();
		vi.mocked(resolveUser).mockRejectedValue(new Error('D1 down'));
		const response = await run('/api/trees').result;
		expect(response.status).toBe(503);
	});

	it('lets a failed user lookup surface on a page load rather than redirecting to login', async () => {
		signedIn();
		vi.mocked(resolveUser).mockRejectedValue(new Error('D1 down'));
		await expect(run('/trees').result).rejects.toThrow('D1 down');
	});

	it('still sends a page load with an invalid token to login', async () => {
		invalidToken();
		const response = await run('/trees').result;
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toMatch(/^\/login/);
		expect(resolveUser).not.toHaveBeenCalled();
	});

	it('resolves the signed-in user from the validated identity', async () => {
		signedIn();
		vi.mocked(resolveUser).mockResolvedValue({
			user: { id: 'u', accessSub: 's', email: 'a@b.test', name: 'A' },
			notAdmitted: null
		});
		await run('/api/trees').result;
		expect(resolveUser).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ accessSub: 's', email: 'a@b.test', name: 'A' }),
			expect.anything()
		);
	});
});

describe('handle: the public tree', () => {
	it('answers 429 to an address reading the public tree too fast', async () => {
		bindings.PUBLIC_READ_RATE_LIMIT = { limit: async () => ({ success: false }) };
		try {
			const { resolve, result } = run('/api/trees/t/people');
			const response = await result;
			expect(response.status).toBe(429);
			expect(resolve).not.toHaveBeenCalled();
		} finally {
			delete bindings.PUBLIC_READ_RATE_LIMIT;
		}
	});
});

describe('handle: the public-read challenge (ADR-084)', () => {
	beforeEach(() => {
		bindings.TURNSTILE_SITE_KEY = 'site';
		bindings.TURNSTILE_SECRET = 'secret';
		return () => {
			delete bindings.TURNSTILE_SITE_KEY;
			delete bindings.TURNSTILE_SECRET;
		};
	});

	it('refuses an anonymous API read without a pass with a 403, never a 401', async () => {
		const { resolve, result } = run('/api/trees/pub/people');
		expect((await result).status).toBe(403);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('sends an anonymous page read without a pass to the challenge, keeping the address', async () => {
		const response = await run('/trees/pub/people?x=1').result;
		expect(response.status).toBe(303);
		expect(response.headers.get('location')).toBe(
			`/verify?next=${encodeURIComponent('/trees/pub/people?x=1')}`
		);
	});

	it('serves an anonymous read that carries a valid pass', async () => {
		const { resolve, result } = run('/trees/pub', await issuePublicPass('secret'));
		expect((await result).status).toBe(200);
		expect(resolve).toHaveBeenCalled();
	});

	it('refuses every anonymous read when the secret is missing', async () => {
		const pass = await issuePublicPass('secret');
		delete bindings.TURNSTILE_SECRET;
		expect((await run('/api/trees/pub/people', pass).result).status).toBe(403);
	});
});

describe('handle: the request log line (ADR-085)', () => {
	it("counts the route's D1 calls on the request's log line", async () => {
		const statement = { bind: () => statement, first: async () => null };
		const previous = bindings.DB;
		bindings.DB = { prepare: () => statement };
		try {
			signedIn();
			vi.mocked(resolveUser).mockResolvedValue({
				user: { id: 'u', accessSub: 's', email: 'a@b.test', name: 'A' },
				notAdmitted: null
			});
			const resolve = vi.fn(async (event: { platform?: { env?: { DB?: unknown } } }) => {
				const db = event.platform?.env?.DB as { prepare: (sql: string) => typeof statement };
				await db.prepare('select 1').bind().first();
				await db.prepare('select 2').first();
				return new Response('ok');
			});
			const event = {
				url: new URL('https://epoch.test/api/trees'),
				request: new Request('https://epoch.test/api/trees', { headers: accessHeader }),
				locals: {},
				isDataRequest: false,
				cookies: { get: () => undefined },
				platform: undefined
			};
			await handle({ event, resolve } as unknown as Parameters<typeof handle>[0]);
			const line = vi
				.mocked(console.log)
				.mock.calls.map((call) => String(call[0]))
				.find((text) => text.includes('"request"') || text.includes('request'));
			expect(line).toMatch(/d1RoundTrips"?:\s*2/);
			expect(line).toMatch(/d1Statements"?:\s*2/);
		} finally {
			bindings.DB = previous;
		}
	});
});
