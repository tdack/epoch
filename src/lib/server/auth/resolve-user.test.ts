import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { resolveUser, type ResolveOptions } from './resolve-user';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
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
			// The row was edited behind its back, as another isolate's write would be.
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

	it('admits a returning member in one D1 round trip', async () => {
		const member = await createTestUser(t.db, 'returning');
		await createTestTree(t.db, member);
		const identity = {
			accessSub: member.context.user.accessSub,
			email: member.context.user.email,
			name: member.context.user.name
		};
		const first = await resolveUser(t.d1, identity, asOwnerless);
		expect(first.user?.id).toBe(member.userId);

		const counting = countRoundTrips(t.d1);
		const again = await resolveUser(counting.d1, identity, asOwnerless);
		expect(again.user?.id).toBe(member.userId);
		// Owner email, pending invitations and the user row in one batch: one round trip every request.
		expect(counting.count()).toBe(1);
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

describe('admission is never cached, so a change bites on the next request', () => {
	const NOW = new Date('2026-11-20T00:00:00Z');
	async function signedInMember(label: string) {
		const member = await createTestUser(t.db, label);
		await createTestTree(t.db, member);
		const identity = {
			accessSub: member.context.user.accessSub,
			email: member.context.user.email,
			name: member.context.user.name
		};
		await resolveUser(t.d1, identity, { ...asOwnerless, now: NOW });
		return { member, identity };
	}
	const at = (offsetMs: number) => ({ ...asOwnerless, now: new Date(NOW.getTime() + offsetMs) });

	it('admits a returning member in one round trip on every request', async () => {
		const { member, identity } = await signedInMember('repeat');
		for (let i = 0; i < 2; i++) {
			const counting = countRoundTrips(t.d1);
			const again = await resolveUser(counting.d1, identity, at(1_000));
			expect(again.user).toMatchObject({ id: member.userId, isInstallOwner: false });
			expect(again.user?.isNewUser).toBeUndefined();
			expect(counting.count()).toBe(1);
		}
	});

	it('drops install ownership on the next request after a handover, a member ex-owner', async () => {
		await withOwner('first@epoch.test', async () => {
			const identity = { accessSub: 'sub-handover', email: 'first@epoch.test', name: 'First' };
			const first = await resolveUser(t.d1, identity, at(0));
			expect(first.user?.isInstallOwner).toBe(true);
			// A member too, so they stay admitted after the handover.
			await createTestTree(t.db, {
				userId: first.user!.id,
				context: { user: first.user!, correlationId: 'c' }
			});
			// The operator hands ownership over from the CLI, out of band, with no route to clear a cache.
			await t.db.update(installMeta).set({ ownerEmail: 'second@epoch.test' });
			const next = await resolveUser(t.d1, identity, at(1_000));
			expect(next.user).toMatchObject({ id: first.user!.id, isInstallOwner: false });
		});
	});

	it('turns away a non-member ex-owner on the next request after a handover', async () => {
		await withOwner('first@epoch.test', async () => {
			const identity = { accessSub: 'sub-owner-only', email: 'first@epoch.test', name: 'First' };
			// Admitted solely by owning the install, with no membership.
			expect((await resolveUser(t.d1, identity, at(0))).user?.isInstallOwner).toBe(true);
			await t.db.update(installMeta).set({ ownerEmail: 'second@epoch.test' });
			expect(await resolveUser(t.d1, identity, at(1_000))).toEqual({
				user: null,
				notAdmitted: { accessSub: 'sub-owner-only', email: 'first@epoch.test', name: 'First' }
			});
		});
	});

	it('admits a member removed from their last tree no longer, on the next request', async () => {
		const { member, identity } = await signedInMember('removed');
		await t.db.delete(treeMemberships).where(eq(treeMemberships.userId, member.userId));
		expect((await resolveUser(t.d1, identity, at(1_000))).user).toBeNull();
	});

	it('shows an invitation to a second tree on the next request', async () => {
		const { identity } = await signedInMember('second-tree');
		const treeId = await createTestTree(t.db, await createTestUser(t.db, 'inviter'));
		await t.db.insert(treeInvitations).values({
			id: crypto.randomUUID(),
			treeId,
			email: identity.email,
			role: 'viewer',
			expiresAt: new Date(NOW.getTime() + 1e9)
		});
		expect((await resolveUser(t.d1, identity, at(1_000))).user).not.toBeNull();
	});

	it('picks up a rename on the next request', async () => {
		const { identity } = await signedInMember('renamed');
		await t.db
			.update(users)
			.set({ name: 'Renamed' })
			.where(eq(users.accessSub, identity.accessSub));
		expect((await resolveUser(t.d1, identity, at(1_000))).user?.name).toBe('Renamed');
	});

	it('sees a late invitation on the very next request, and a new user is new once', async () => {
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
		expect((await resolveUser(t.d1, identity, at(1_000))).user?.isNewUser).toBe(true);
		expect((await resolveUser(t.d1, identity, at(2_000))).user?.isNewUser).toBeUndefined();
	});

	it('keeps the Access picture per request', async () => {
		const { identity } = await signedInMember('picture');
		const withPicture = await resolveUser(
			t.d1,
			{ ...identity, pictureUrl: 'https://lh3.googleusercontent.com/p' },
			at(1_000)
		);
		expect(withPicture.user?.pictureUrl).toBe('https://lh3.googleusercontent.com/p');
		expect((await resolveUser(t.d1, identity, at(2_000))).user?.pictureUrl).toBeUndefined();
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
