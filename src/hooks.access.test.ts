/**
 * The Access hook end to end against a real D1: `sveltekit-cf-access` verifies a signed token, then
 * Epoch's own membership decides who is admitted. Only the certs endpoint is faked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { clearJwksCache } from 'sveltekit-cf-access';
import {
	TEST_ENV,
	certsFetch,
	generateSigningKeys,
	signToken,
	type TestKeys
} from 'sveltekit-cf-access/testing';
import {
	addTestMember,
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestDatabase
} from '#lib/server/testing/d1.js';
import { treeMemberships, users } from '#lib/server/db/schema/index.js';

const bindings: Record<string, unknown> = { ...TEST_ENV };
vi.mock('#lib/server/platform.js', () => ({ getPlatformBindings: () => bindings }));

import { handle } from './hooks.server';
import { GET as listMembers } from './routes/api/trees/[id]/members/+server';

const ORIGIN = 'https://epoch.test';

let t: TestDatabase;
let keys: TestKeys;
beforeAll(async () => {
	t = await createTestDatabase();
	bindings.DB = t.d1;
	keys = await generateSigningKeys();
	vi.stubGlobal('fetch', (await certsFetch(keys)).fetch);
});
afterAll(async () => {
	vi.unstubAllGlobals();
	await t.dispose();
});
beforeEach(() => {
	clearJwksCache();
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

interface Call {
	method?: string;
	headers?: Record<string, string>;
	/** Stands in for the route; defaults to a plain 200. */
	route?: (event: never) => Response | Promise<Response>;
}

async function request(path: string, { method = 'GET', headers = {}, route }: Call = {}) {
	const resolve = vi.fn(route ?? (async () => new Response('ok')));
	const request = new Request(`${ORIGIN}${path}`, { method, headers });
	const event = {
		url: new URL(request.url),
		request,
		locals: {},
		params: {},
		isDataRequest: false,
		cookies: { get: () => undefined },
		platform: undefined
	};
	const response = await handle({ event, resolve } as unknown as Parameters<typeof handle>[0]);
	return { response, resolve, locals: event.locals as App.Locals };
}

async function tokenFor(sub: string, email: string) {
	return { 'cf-access-jwt-assertion': await signToken(keys, { sub, email }) };
}

async function member(label: string) {
	const actor = await createTestUser(t.db, label);
	const [row] = await t.db.select().from(users).where(eq(users.id, actor.userId));
	return { actor, headers: await tokenFor(row.accessSub, row.email) };
}

describe('Access hook with Epoch membership', () => {
	it('answers 403 to a verified person Epoch has never admitted, and creates no account', async () => {
		const headers = await tokenFor('sub-stranger', 'stranger@epoch.test');
		const { response, resolve, locals } = await request('/api/trees', { headers });
		expect(response.status).toBe(403);
		expect(resolve).not.toHaveBeenCalled();
		expect(locals.access).toMatchObject({ kind: 'user', email: 'stranger@epoch.test' });
		expect(await t.db.select().from(users).where(eq(users.accessSub, 'sub-stranger'))).toEqual([]);
	});

	it('cuts off a removed member on their next request, though their token is still valid', async () => {
		const { actor, headers } = await member('removed');
		await createTestTree(t.db, actor);
		expect((await request('/api/trees', { headers })).response.status).toBe(200);

		await t.db.delete(treeMemberships).where(eq(treeMemberships.userId, actor.userId));
		const after = await request('/api/trees', { headers });
		expect(after.response.status).toBe(403);
		expect(after.resolve).not.toHaveBeenCalled();
	});

	it('enforces the tree role on a protected endpoint: the owner lists members, a viewer cannot', async () => {
		const owner = await member('owner');
		const viewer = await member('viewer');
		const treeId = await createTestTree(t.db, owner.actor);
		await addTestMember(t.db, treeId, viewer.actor, 'viewer');
		const route = (event: never) =>
			listMembers({ ...(event as object), params: { id: treeId } } as never);
		const path = `/api/trees/${treeId}/members`;

		expect((await request(path, { headers: owner.headers, route })).response.status).toBe(200);
		expect((await request(path, { headers: viewer.headers, route })).response.status).toBe(403);
	});

	it('refuses a cross-origin POST from a signed-in member before any route runs', async () => {
		const { actor, headers } = await member('csrf');
		await createTestTree(t.db, actor);
		for (const origin of ['https://evil.example', undefined]) {
			const { response, resolve } = await request('/api/trees', {
				method: 'POST',
				headers: { ...headers, ...(origin && { origin }), 'content-type': 'application/json' }
			});
			expect(response.status).toBe(403);
			expect(resolve).not.toHaveBeenCalled();
		}
		const sameOrigin = await request('/api/trees', {
			method: 'POST',
			headers: { ...headers, origin: ORIGIN }
		});
		expect(sameOrigin.resolve).toHaveBeenCalled();
	});

	it('refuses a token signed for another Access application', async () => {
		const { headers } = await member('other-aud');
		const wrongAud = {
			'cf-access-jwt-assertion': await signToken(keys, {
				sub: 'x',
				email: 'x@epoch.test',
				aud: 'another-app'
			})
		};
		expect((await request('/login', { headers: wrongAud })).response.status).toBe(401);
		expect((await request('/login', { headers })).response.status).not.toBe(401);
	});

	it('refuses a signed token that has no expiry', async () => {
		const noExpiry = {
			'cf-access-jwt-assertion': await signToken(keys, {
				sub: 'x',
				email: 'x@epoch.test',
				expiresAt: null
			})
		};
		expect((await request('/login', { headers: noExpiry })).response.status).toBe(401);
	});
});
