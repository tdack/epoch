import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestDatabase
} from '../testing/d1';
import { installMeta, treeInvitations, treeMemberships, users } from '../db/schema';
import type { D1Database } from '@cloudflare/workers-types';
import type { InvitationAcceptedEmail, InvitationMailer } from '../services/invitation-mailer';
import {
	ADMISSION_CACHE_TTL_MS,
	forgetAdmission,
	resetAdmissionCache,
	resolveUser,
	type ResolveOptions
} from './resolve-user';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
});
// The cache is module-level, so a sub used by one case would otherwise be served to the next.
beforeEach(() => {
	resetAdmissionCache();
});

const OWNER_EMAIL = 'owner@epoch.test';
const asOwnerless: ResolveOptions = { fallbackId: 'unused', fallbackOwnerEmail: null };

async function withOwner(email: string | null, run: () => Promise<void>) {
	if (email) await t.db.insert(installMeta).values({ installId: 'install-1', ownerEmail: email });
	try {
		await run();
	} finally {
		await t.db.delete(installMeta);
	}
}

/**
 * Counts D1 round trips: one per `batch`, and one per statement run on its own (`first`, `all`,
 * `run`, `raw`). `bind` hands back a new statement, so it is wrapped again. Kept local: the count
 * is only meaningful to the tests that assert it.
 */
function countRoundTrips(d1: D1Database): { d1: D1Database; count: () => number } {
	let total = 0;
	const wrapStatement = (statement: object): object =>
		new Proxy(statement, {
			get(target, prop, receiver) {
				const value = Reflect.get(target, prop, receiver);
				if (typeof value !== 'function') return value;
				return (...args: unknown[]) => {
					if (prop === 'first' || prop === 'all' || prop === 'run' || prop === 'raw') total++;
					const result = value.apply(target, args);
					return prop === 'bind' ? wrapStatement(result) : result;
				};
			}
		});
	const counted = new Proxy(d1, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target) as unknown;
			if (typeof value !== 'function') return value;
			return (...args: unknown[]) => {
				if (prop === 'batch') total++;
				const result = value.apply(target, args);
				return prop === 'prepare' ? wrapStatement(result) : result;
			};
		}
	});
	return { d1: counted, count: () => total };
}

async function userRowsFor(accessSub: string) {
	return t.db.select().from(users).where(eq(users.accessSub, accessSub)).all();
}

describe('resolveUser', () => {
	it('creates a first-time user once when two requests race', async () => {
		await withOwner(OWNER_EMAIL, async () => {
			const identity = { accessSub: 'sub-race', email: OWNER_EMAIL, name: 'Racer' };
			const [a, b] = await Promise.all([
				resolveUser(t.d1, identity, asOwnerless),
				resolveUser(t.d1, identity, asOwnerless)
			]);
			expect(a.user?.id).toBe(b.user?.id);
			expect(await userRowsFor('sub-race')).toHaveLength(1);
		});
	});

	it('upserts the owner by the stable sub: the same sub is the same user, and the email follows', async () => {
		await withOwner(OWNER_EMAIL, async () => {
			const first = await resolveUser(
				t.d1,
				{ accessSub: 'sub-resolve', email: OWNER_EMAIL, name: 'A' },
				asOwnerless
			);
			const again = await resolveUser(
				t.d1,
				{ accessSub: 'sub-resolve', email: 'Owner@Epoch.test', name: 'B' },
				asOwnerless
			);
			expect(again.user?.id).toBe(first.user?.id);
			expect(again.user).toMatchObject({
				accessSub: 'sub-resolve',
				email: 'Owner@Epoch.test',
				// Access's name only seeds the row; a later one must not overwrite it.
				name: 'A',
				isInstallOwner: true
			});
			expect(first.user?.id).not.toBe('unused');
		});
	});

	it('keeps a name the person edited, and fills one that was never set', async () => {
		await withOwner(OWNER_EMAIL, async () => {
			const first = await resolveUser(
				t.d1,
				{ accessSub: 'sub-name', email: OWNER_EMAIL, name: 'From Access' },
				asOwnerless
			);
			expect(first.user?.isNewUser).toBe(true);
			await t.db.update(users).set({ name: 'My Own Name' }).where(eq(users.accessSub, 'sub-name'));
			const again = await resolveUser(
				t.d1,
				{ accessSub: 'sub-name', email: OWNER_EMAIL, name: 'From Access' },
				asOwnerless
			);
			expect(again.user?.name).toBe('My Own Name');
			expect(again.user?.isNewUser).toBeUndefined();
			await t.db.update(users).set({ name: null }).where(eq(users.accessSub, 'sub-name'));
			// The row was edited behind the cache's back, as another isolate's write would be.
			resetAdmissionCache();
			await resolveUser(
				t.d1,
				{ accessSub: 'sub-name', email: OWNER_EMAIL, name: 'From Access' },
				asOwnerless
			);
			expect((await userRowsFor('sub-name'))[0]?.name).toBe('From Access');
		});
	});

	it('carries the Access picture on the request without storing it', async () => {
		await withOwner(OWNER_EMAIL, async () => {
			const admission = await resolveUser(
				t.d1,
				{
					accessSub: 'sub-pic',
					email: OWNER_EMAIL,
					name: 'P',
					pictureUrl: 'https://lh3.googleusercontent.com/a'
				},
				asOwnerless
			);
			expect(admission.user?.pictureUrl).toBe('https://lh3.googleusercontent.com/a');
			expect(JSON.stringify(await userRowsFor('sub-pic'))).not.toContain('googleusercontent');
		});
	});

	it('admits a returning member in one D1 round trip, plus the never-cached owner check', async () => {
		const member = await createTestUser(t.db, 'returning');
		await createTestTree(t.db, member);
		const identity = {
			accessSub: member.context.user.accessSub,
			email: member.context.user.email,
			name: member.context.user.name
		};
		const first = await resolveUser(t.d1, identity, asOwnerless);
		expect(first.user?.id).toBe(member.userId);

		// Measuring the read itself, not the cache the first call just filled.
		resetAdmissionCache();
		const counting = countRoundTrips(t.d1);
		const again = await resolveUser(counting.d1, identity, asOwnerless);
		expect(again.user?.id).toBe(member.userId);
		// Admission is one batched read, plus the `install_meta` owner read that is never cached so an
		// ownership handover bites at once (it used to be four reads in a row before they were batched).
		expect(counting.count()).toBe(2);
	});

	it('turns a stranger away and stores nothing about them', async () => {
		await withOwner(OWNER_EMAIL, async () => {
			const admission = await resolveUser(
				t.d1,
				{ accessSub: 'sub-stranger', email: 'stranger@epoch.test', name: 'S' },
				asOwnerless
			);
			expect(admission).toEqual({
				user: null,
				notAdmitted: { accessSub: 'sub-stranger', email: 'stranger@epoch.test', name: 'S' }
			});
			expect(await userRowsFor('sub-stranger')).toEqual([]);
		});
	});

	it('admits an invitee, redeeming the invitation on this request', async () => {
		const treeId = await createTestTree(t.db, await createTestUser(t.db, 'inviter'));
		await t.db.insert(treeInvitations).values({
			id: crypto.randomUUID(),
			treeId,
			email: 'invitee@epoch.test',
			role: 'viewer',
			expiresAt: new Date(Date.now() + 1e9)
		});
		const invitee = await resolveUser(
			t.d1,
			{ accessSub: 'sub-invitee', email: 'Invitee@Epoch.test' },
			asOwnerless
		);
		expect(invitee.user).toMatchObject({ email: 'Invitee@Epoch.test', isInstallOwner: false });
		// The invitation is spent, so the membership is what admits them from now on.
		const later = await resolveUser(
			t.d1,
			{ accessSub: 'sub-invitee', email: 'invitee@epoch.test' },
			asOwnerless
		);
		expect(later.user?.id).toBe(invitee.user?.id);
	});

	it('with no install_meta row, has no owner unless the dev bypass names one', async () => {
		const outside = await resolveUser(
			t.d1,
			{ accessSub: 'sub-first', email: 'first@epoch.test' },
			asOwnerless
		);
		expect(outside.user).toBeNull();
		expect(await userRowsFor('sub-first')).toEqual([]);

		const dev = await resolveUser(
			t.d1,
			{ accessSub: 'sub-dev', email: 'developer@epoch.local' },
			{ fallbackId: 'x', fallbackOwnerEmail: 'developer@epoch.local' }
		);
		expect(dev.user?.isInstallOwner).toBe(true);
	});

	it('lets the install_meta row, not the dev bypass, decide the owner once setup has written it', async () => {
		await withOwner(OWNER_EMAIL, async () => {
			const dev = await resolveUser(
				t.d1,
				{ accessSub: 'sub-dev-after-setup', email: 'developer@epoch.local' },
				{ fallbackId: 'x', fallbackOwnerEmail: 'developer@epoch.local' }
			);
			expect(dev.user).toBeNull();
		});
	});

	it('uses the identity as it is, under the fallback id, when no database is bound', async () => {
		expect(
			await resolveUser(
				undefined,
				{ accessSub: 'sub', email: 'e@epoch.test', name: 'N' },
				{ fallbackId: 'dev-user-id', fallbackOwnerEmail: null }
			)
		).toEqual({
			user: { id: 'dev-user-id', accessSub: 'sub', email: 'e@epoch.test', name: 'N' },
			notAdmitted: null
		});
	});
});

describe('the admission cache', () => {
	const NOW = new Date('2026-11-20T00:00:00Z');
	async function signedInMember(label: string) {
		const member = await createTestUser(t.db, label);
		await createTestTree(t.db, member);
		const identity = {
			accessSub: member.context.user.accessSub,
			email: member.context.user.email,
			name: member.context.user.name
		};
		// The first sight is a fresh read that fills the cache.
		await resolveUser(t.d1, identity, { ...asOwnerless, now: NOW });
		return { member, identity };
	}
	const at = (offsetMs: number) => ({ ...asOwnerless, now: new Date(NOW.getTime() + offsetMs) });

	it('serves a second sign-in within the TTL with only the owner re-read, not the admission', async () => {
		const { member, identity } = await signedInMember('cached');
		const counting = countRoundTrips(t.d1);
		const again = await resolveUser(counting.d1, identity, at(ADMISSION_CACHE_TTL_MS - 1));
		expect(again.user).toMatchObject({ id: member.userId, isInstallOwner: false });
		expect(again.user?.isNewUser).toBeUndefined();
		// The admission is served from the cache; only the `install_meta` owner check reaches D1.
		expect(counting.count()).toBe(1);
	});

	it('re-reads the owner each request, so a handover drops install ownership on the next hit', async () => {
		await withOwner('first@epoch.test', async () => {
			const identity = { accessSub: 'sub-handover', email: 'first@epoch.test', name: 'First' };
			// Admitted as owner on the first request, which fills the cache for later hits.
			const first = await resolveUser(t.d1, identity, at(0));
			expect(first.user?.isInstallOwner).toBe(true);
			// A member too, so they stay admitted after the handover and the cache-hit path is exercised.
			await createTestTree(t.db, {
				userId: first.user!.id,
				context: { user: first.user!, correlationId: 'c' }
			});
			await resolveUser(t.d1, identity, at(500));
			// The operator hands ownership over from the CLI, out of band, with no route to clear a
			// cache: the old owner's cached admission must not keep `isInstallOwner` for the TTL.
			await t.db.update(installMeta).set({ ownerEmail: 'second@epoch.test' });
			const cached = await resolveUser(t.d1, identity, at(1_000));
			expect(cached.user?.isInstallOwner).toBe(false);
		});
	});

	it('reads again once the TTL has passed', async () => {
		const { identity } = await signedInMember('expired');
		const counting = countRoundTrips(t.d1);
		await resolveUser(counting.d1, identity, at(ADMISSION_CACHE_TTL_MS));
		// The stale admission is re-read (the batch), plus the owner read.
		expect(counting.count()).toBe(2);
	});

	it('never outlives the token it was computed under', async () => {
		const member = await createTestUser(t.db, 'token');
		await createTestTree(t.db, member);
		const identity = {
			accessSub: member.context.user.accessSub,
			email: member.context.user.email,
			name: member.context.user.name
		};
		await resolveUser(t.d1, identity, { ...at(0), tokenExpiresAtMs: NOW.getTime() + 5_000 });
		const counting = countRoundTrips(t.d1);
		await resolveUser(counting.d1, identity, at(5_000));
		// The token expired, so the admission is re-read (the batch), plus the owner read.
		expect(counting.count()).toBe(2);
	});

	it('reads again when Access reports a different email or name', async () => {
		const { identity } = await signedInMember('changed');
		const counting = countRoundTrips(t.d1);
		const renamed = await resolveUser(
			counting.d1,
			{ ...identity, email: `new-${identity.email}` },
			at(1_000)
		);
		expect(renamed.user?.email).toBe(`new-${identity.email}`);
		// The changed email is also written back, so more than the one read.
		expect(counting.count()).toBeGreaterThan(0);
		const before = counting.count();
		await resolveUser(
			counting.d1,
			{ ...identity, email: `new-${identity.email}`, name: 'Other' },
			at(2_000)
		);
		expect(counting.count()).toBeGreaterThan(before);
	});

	it('does not cache a refusal, so an invitation is seen on the next request', async () => {
		const identity = { accessSub: 'sub-late-invite', email: 'late-invite@epoch.test', name: 'L' };
		expect((await resolveUser(t.d1, identity, at(0))).user).toBeNull();
		const treeId = await createTestTree(t.db, await createTestUser(t.db, 'inviter'));
		await t.db.insert(treeInvitations).values({
			id: crypto.randomUUID(),
			treeId,
			email: identity.email,
			role: 'viewer',
			expiresAt: new Date(NOW.getTime() + 1e9)
		});
		const admitted = await resolveUser(t.d1, identity, at(1_000));
		expect(admitted.user).toMatchObject({ email: identity.email, isNewUser: true });
	});

	it('does not cache the request that created the row, so a new user is new once', async () => {
		const treeId = await createTestTree(t.db, await createTestUser(t.db, 'inviter'));
		const identity = { accessSub: 'sub-brand-new', email: 'brand-new@epoch.test', name: 'B' };
		await t.db.insert(treeInvitations).values({
			id: crypto.randomUUID(),
			treeId,
			email: identity.email,
			role: 'viewer',
			expiresAt: new Date(NOW.getTime() + 1e9)
		});
		expect((await resolveUser(t.d1, identity, at(0))).user?.isNewUser).toBe(true);
		const counting = countRoundTrips(t.d1);
		const second = await resolveUser(counting.d1, identity, at(1_000));
		expect(second.user?.isNewUser).toBeUndefined();
		// The invitation was spent and the row exists, so this is the admission batch plus the owner read.
		expect(counting.count()).toBe(2);
		await resolveUser(counting.d1, identity, at(2_000));
		// Then only the owner read, the admission now cached.
		expect(counting.count()).toBe(3);
	});

	it('reads again after forgetAdmission', async () => {
		const { identity } = await signedInMember('forgotten');
		forgetAdmission(identity.accessSub);
		const counting = countRoundTrips(t.d1);
		await resolveUser(counting.d1, identity, at(1_000));
		expect(counting.count()).toBe(2);
	});

	it('keeps the Access picture per request, not from the cache', async () => {
		const { identity } = await signedInMember('picture');
		const withPicture = await resolveUser(
			t.d1,
			{ ...identity, pictureUrl: 'https://lh3.googleusercontent.com/p' },
			at(1_000)
		);
		expect(withPicture.user?.pictureUrl).toBe('https://lh3.googleusercontent.com/p');
		expect((await resolveUser(t.d1, identity, at(2_000))).user?.pictureUrl).toBeUndefined();
	});

	it('is not used when no database is bound', async () => {
		const identity = { accessSub: 'sub-nodb', email: 'nodb@epoch.test', name: 'N' };
		const a = await resolveUser(undefined, identity, {
			fallbackId: 'one',
			fallbackOwnerEmail: null
		});
		const b = await resolveUser(undefined, identity, {
			fallbackId: 'two',
			fallbackOwnerEmail: null
		});
		expect([a.user?.id, b.user?.id]).toEqual(['one', 'two']);
	});
});

describe('telling the inviter their invitation was taken up', () => {
	const sent: InvitationAcceptedEmail[] = [];
	const mailer = (isFailing = false): InvitationMailer => ({
		sendInvitation: async () => {},
		sendInvitationAccepted: async (accepted) => {
			if (isFailing) throw new Error('mail is down');
			sent.push(accepted);
		}
	});
	const invite = (treeId: string, email: string, invitedBy: string | null) =>
		t.db.insert(treeInvitations).values({
			id: crypto.randomUUID(),
			treeId,
			email,
			role: 'editor',
			invitedBy,
			expiresAt: new Date(Date.now() + 1e9)
		});
	const signIn = (email: string, m: InvitationMailer = mailer()) =>
		resolveUser(
			t.d1,
			{ accessSub: `sub-${email}`, email, name: 'Grace' },
			{
				...asOwnerless,
				mailer: m
			}
		);

	it('emails the inviter when the invitee really joins', async () => {
		sent.length = 0;
		const inviter = await createTestUser(t.db, 'inviter');
		const treeId = await createTestTree(t.db, inviter);
		await invite(treeId, 'joins@epoch.test', inviter.userId);
		await signIn('joins@epoch.test');
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			to: expect.stringContaining('@epoch.test'),
			inviteeName: 'Grace',
			inviteeEmail: 'joins@epoch.test',
			treeId,
			role: 'editor'
		});
	});

	it('stays quiet for an existing member, a missing inviter, or no inviter at all', async () => {
		sent.length = 0;
		const inviter = await createTestUser(t.db, 'inviter');
		const treeId = await createTestTree(t.db, inviter);
		await invite(treeId, 'member@epoch.test', inviter.userId);
		await signIn('member@epoch.test');
		sent.length = 0;
		await invite(treeId, 'member@epoch.test', inviter.userId); // already a member now
		await signIn('member@epoch.test');
		await invite(treeId, 'gone@epoch.test', crypto.randomUUID());
		await signIn('gone@epoch.test');
		await invite(treeId, 'nobody@epoch.test', null);
		await signIn('nobody@epoch.test');
		expect(sent).toEqual([]);
	});

	it('keeps the membership when the email fails', async () => {
		const inviter = await createTestUser(t.db, 'inviter');
		const treeId = await createTestTree(t.db, inviter);
		await invite(treeId, 'fails@epoch.test', inviter.userId);
		const admission = await signIn('fails@epoch.test', mailer(true));
		const rows = await t.db
			.select()
			.from(treeMemberships)
			.where(eq(treeMemberships.userId, admission.user!.id));
		expect(rows).toHaveLength(1);
	});
});
