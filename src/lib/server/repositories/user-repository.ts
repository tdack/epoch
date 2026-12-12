import type { DbClient } from '../db';
import {
	personMarks,
	researchTasks,
	treeInvitations,
	treeMemberships,
	trees,
	userSettings,
	users
} from '../db/schema';
import type { AccessIdentity, UserIdentity, TreeMembership } from '../domain/identity';
import type { TreeRole } from '../../shared/roles';
import { LeaveBlockedError } from '../domain/errors';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { InstallRepository } from './install-repository';
import { MemberRepository, memberLabel, type JoinedInvitation } from './member-repository';
import { chunkIds } from './param-chunks';

/**
 * A `failIf` guard aborts its batch by inserting nulls into `change_log`, so the write fails on the
 * NOT NULL constraint and the batch rolls back. This is how that failure is recognised.
 */
const GUARD_FAILURE = /NOT NULL constraint failed: change_log\./;

export class UserRepository {
	constructor(private db: DbClient) {}

	/**
	 * The user for who Access says someone is, or null when Epoch does not admit them (ADR-034).
	 * Admitted means the install owner, someone holding any membership, or someone with an unexpired
	 * invitation, which is redeemed here: a person invited to a tree takes it up the next time they are
	 * seen, not only the first (ADR-016).
	 *
	 * `isInstallOwner` is computed here because it is how an owner with no membership is admitted,
	 * but it is never trusted from the admission cache: `resolveUser` re-reads `install_meta` on every
	 * request and overwrites it, because ownership moves out-of-band (`tools/setup`) with no route to
	 * clear a cache, so a cached copy would let a handed-over owner act as install owner for the TTL.
	 *
	 * Admission is decided before anything is written, so a stranger Access lets through leaves no
	 * `users` row behind: their address is personal data Epoch has no use for. A known user who no
	 * longer holds a membership keeps their row (change history points at it) but is not updated.
	 *
	 * Pending invitations and the user row are read in one batch, so a returning member costs one D1
	 * round trip instead of four; this runs on every signed-in request. A new user has no membership,
	 * so looking membership up through their (not yet existing) row is the same answer as by `sub`.
	 * The owner email is read on its own (`findInstallOwnerEmail`) or passed in, since it is needed
	 * even on a cache hit where nothing else here runs.
	 *
	 * @param fallbackOwnerEmail Who owns the install while `install_meta` has no row; null for none.
	 */
	async admitFromAccess(
		identity: AccessIdentity,
		fallbackOwnerEmail: string | null,
		now: Date,
		installOwnerEmail?: string | null
	): Promise<(UserIdentity & { isInstallOwner: boolean; joined: JoinedInvitation[] }) | null> {
		const members = new MemberRepository(this.db);
		const ownerEmail =
			installOwnerEmail === undefined
				? await this.findInstallOwnerEmail(fallbackOwnerEmail)
				: installOwnerEmail;
		const [pending, userRows] = await this.db.batch([
			members.pendingQuery(identity.email, now),
			this.db
				.select({
					id: users.id,
					accessSub: users.accessSub,
					email: users.email,
					name: users.name,
					// "users"."id" is spelled out: drizzle prints a lone column unqualified, and inside this
					// subquery a bare `id` would mean the membership's own.
					hasMembership: sql<number>`exists (select 1 from ${treeMemberships} where ${treeMemberships.userId} = "users"."id")`
				})
				.from(users)
				.where(eq(users.accessSub, identity.accessSub))
				.limit(1)
		]);
		const isInstallOwner =
			ownerEmail !== null && identity.email.trim().toLowerCase() === ownerEmail;
		const existing = userRows[0];
		const isAdmitted = isInstallOwner || pending.length > 0 || existing?.hasMembership === 1;
		if (!isAdmitted) return null;

		const user = await this.upsertUser(identity, existing);
		const joined = await members.redeem(user, pending, now);
		return {
			...user,
			joined,
			isInstallOwner,
			...(identity.pictureUrl && { pictureUrl: identity.pictureUrl })
		};
	}

	/**
	 * The install owner's address, `install_meta`'s row or the fallback, lower-cased; null for neither.
	 * Read fresh on every signed-in request: ownership is handed over out-of-band from the operator's
	 * CLI, never through a route that could clear a cache, so this is never cached with the rest of
	 * admission (a stale owner would keep install-wide admin for the TTL). `resolveUser` reads it once
	 * and hands the answer to `admitFromAccess`, so admission does not read `install_meta` twice.
	 *
	 * @param fallbackOwnerEmail Who owns the install while `install_meta` has no row; null for none.
	 */
	async findInstallOwnerEmail(fallbackOwnerEmail: string | null): Promise<string | null> {
		return (
			(await new InstallRepository(this.db).findOwnerEmail()) ??
			fallbackOwnerEmail?.trim().toLowerCase() ??
			null
		);
	}

	/** Whether the tree is the install's public one (ADR-041). One primary-key read. */
	async isTreePublic(treeId: string): Promise<boolean> {
		const row = await this.db
			.select({ isPublic: trees.isPublic })
			.from(trees)
			.where(eq(trees.id, treeId))
			.get();
		return row?.isPublic === true;
	}

	/** Whether this person holds a membership in any tree: what lets a member start a tree of their own. */
	async hasAnyMembership(userId: string): Promise<boolean> {
		const row = await this.db
			.select({ id: treeMemberships.id })
			.from(treeMemberships)
			.where(eq(treeMemberships.userId, userId))
			.limit(1)
			.get();
		return row !== undefined;
	}

	/** @param existing The row already read for this `sub`, so the common case needs no second read. */
	private async upsertUser(
		identity: AccessIdentity,
		existing: Pick<UserIdentity, 'id' | 'accessSub' | 'email' | 'name'> | undefined
	): Promise<UserIdentity> {
		if (existing) {
			// The name is only a starting value from Access: the person can change it on their profile,
			// and syncing it here would undo that on the next request. Email stays Access's to say.
			const name = existing.name || identity.name || null;
			if (existing.email !== identity.email || existing.name !== name) {
				await this.db
					.update(users)
					.set({ email: identity.email, name, updatedAt: new Date() })
					.where(eq(users.id, existing.id));
			}
			return {
				id: existing.id,
				accessSub: existing.accessSub,
				email: identity.email,
				name
			};
		}

		const newUserId = crypto.randomUUID();
		const newUser = {
			id: newUserId,
			accessSub: identity.accessSub,
			email: identity.email,
			name: identity.name || null,
			createdAt: new Date(),
			updatedAt: new Date()
		};

		// Two first requests can both miss the select above; the loser's insert hits the UNIQUE
		// access_sub and must adopt the winner's row instead of failing.
		const inserted = await this.db
			.insert(users)
			.values(newUser)
			.onConflictDoNothing({ target: users.accessSub })
			.returning({ id: users.id });
		if (inserted.length === 0) {
			const winner = await this.db
				.select()
				.from(users)
				.where(eq(users.accessSub, identity.accessSub))
				.get();
			if (!winner) throw new Error('User row vanished after a conflicting insert');
			return {
				id: winner.id,
				accessSub: winner.accessSub,
				email: winner.email,
				name: winner.name
			};
		}

		return {
			id: newUserId,
			accessSub: identity.accessSub,
			email: identity.email,
			name: identity.name || null,
			isNewUser: true
		};
	}

	async findById(userId: string): Promise<UserIdentity | null> {
		const user = await this.db.select().from(users).where(eq(users.id, userId)).get();
		if (!user) return null;
		return {
			id: user.id,
			accessSub: user.accessSub,
			email: user.email,
			name: user.name
		};
	}

	/** The columns the profile page and header read; null for an id that is no user. */
	async findProfile(userId: string): Promise<{
		email: string;
		name: string | null;
		avatarKey: string | null;
		updatedAt: Date;
	} | null> {
		const row = await this.db
			.select({
				email: users.email,
				name: users.name,
				avatarKey: users.avatarKey,
				updatedAt: users.updatedAt
			})
			.from(users)
			.where(eq(users.id, userId))
			.get();
		return row ? { ...row, updatedAt: row.updatedAt ?? new Date(0) } : null;
	}

	async updateName(userId: string, name: string, now: Date): Promise<void> {
		await this.db.update(users).set({ name, updatedAt: now }).where(eq(users.id, userId));
	}

	/** Also bumps `updated_at`, which is the avatar URL's cache-busting version. */
	async setAvatarKey(userId: string, avatarKey: string | null, now: Date): Promise<void> {
		await this.db.update(users).set({ avatarKey, updatedAt: now }).where(eq(users.id, userId));
	}

	/** Whether two people are members of at least one tree in common. */
	async sharesTree(userId: string, otherUserId: string): Promise<boolean> {
		const other = alias(treeMemberships, 'other_membership');
		const row = await this.db
			.select({ id: treeMemberships.id })
			.from(treeMemberships)
			.innerJoin(other, eq(other.treeId, treeMemberships.treeId))
			.where(and(eq(treeMemberships.userId, userId), eq(other.userId, otherUserId)))
			.limit(1)
			.get();
		return row !== undefined;
	}

	async getMembership(treeId: string, userId: string): Promise<TreeMembership | null> {
		const member = await this.db
			.select()
			.from(treeMemberships)
			.where(and(eq(treeMemberships.treeId, treeId), eq(treeMemberships.userId, userId)))
			.get();

		// Not a member means no access. This used to make the first caller the owner of any tree with
		// no members, so once a second person could sign in they would have taken every ownerless tree;
		// ownership is now assigned by `tree-repository.create` or by hand (ADR-015, Phase 4 migration).
		if (!member) return null;

		return {
			id: member.id,
			treeId: member.treeId,
			userId: member.userId,
			role: member.role as TreeRole,
			selfPersonId: member.selfPersonId,
			canSeePrivate: member.canSeePrivate,
			createdAt: member.createdAt || new Date(),
			updatedAt: member.updatedAt || new Date()
		};
	}

	async addMembership(treeId: string, userId: string, role: TreeRole): Promise<TreeMembership> {
		const id = crypto.randomUUID();
		const now = new Date();
		await this.db.insert(treeMemberships).values({
			id,
			treeId,
			userId,
			role,
			createdAt: now,
			updatedAt: now
		});

		return {
			id,
			treeId,
			userId,
			role,
			selfPersonId: null,
			canSeePrivate: false,
			createdAt: now,
			updatedAt: now
		};
	}

	/** The trees where this person is an owner and no one else is. */
	async soleOwnerTrees(userId: string): Promise<{ id: string; name: string }[]> {
		const other = alias(treeMemberships, 'other_owner');
		return this.db
			.select({ id: trees.id, name: trees.name })
			.from(treeMemberships)
			.innerJoin(trees, eq(trees.id, treeMemberships.treeId))
			.where(
				and(
					eq(treeMemberships.userId, userId),
					eq(treeMemberships.role, 'owner'),
					sql`not exists (select 1 from tree_memberships ${other} where ${other.treeId} = ${treeMemberships.treeId} and ${other.role} = 'owner' and ${other.userId} <> ${userId})`
				)
			);
	}

	/** Each tree the person belongs to with its other owners: what the farewell email lists, read before the memberships go. */
	async treesWithOwners(
		userId: string
	): Promise<{ name: string; owners: { name: string | null; email: string }[] }[]> {
		const mine = await this.db
			.select({ id: trees.id, name: trees.name })
			.from(treeMemberships)
			.innerJoin(trees, eq(trees.id, treeMemberships.treeId))
			.where(eq(treeMemberships.userId, userId));
		if (mine.length === 0) return [];
		const owners: { treeId: string; name: string | null; email: string }[] = [];
		// Chunked: D1 binds at most 100 parameters per statement, and a person in more than 90 trees
		// would exceed that in one `inArray`.
		for (const part of chunkIds(
			mine.map((tree) => tree.id),
			90
		)) {
			const batch = await this.db
				.select({ treeId: treeMemberships.treeId, name: users.name, email: users.email })
				.from(treeMemberships)
				.innerJoin(users, eq(users.id, treeMemberships.userId))
				.where(
					and(
						inArray(treeMemberships.treeId, part),
						eq(treeMemberships.role, 'owner'),
						ne(treeMemberships.userId, userId)
					)
				);
			owners.push(...batch);
		}
		return mine.map((tree) => ({
			name: tree.name,
			owners: owners
				.filter((owner) => owner.treeId === tree.id)
				.map(({ name, email }) => ({ name, email }))
		}));
	}

	/**
	 * Removes everything that ties the person to Epoch except the `users` row, in one batch: the
	 * `users` row stays so the change log still names them. Memberships, settings and marks would
	 * cascade from a user delete anyway; they are listed because the row is not deleted. Pending
	 * invitations go too, or admission would take the person straight back. Tasks they were assigned
	 * become unassigned, as when a member is removed (ADR-029).
	 *
	 * A person who is the only owner of a tree cannot leave: a guard in the batch refuses the whole
	 * departure, so none of it is half done, and the error names the trees to hand over.
	 */
	async leave(
		user: { id: string; email: string; name?: string | null },
		now: Date,
		correlationId: string | null = null
	): Promise<void> {
		const userId = user.id;
		const members = new MemberRepository(this.db);
		// The last-owner check is read at write time, inside the batch, not before it: checked before,
		// two co-owners leaving at once would both pass and leave the tree ownerless.
		const soleOwnerGuard = sql`exists (select 1 from tree_memberships m where m.user_id = ${userId} and m.role = 'owner'
			and not exists (select 1 from tree_memberships o where o.tree_id = m.tree_id and o.role = 'owner' and o.user_id <> ${userId}))`;
		const memberships = await this.db
			.select({ treeId: treeMemberships.treeId })
			.from(treeMemberships)
			.where(eq(treeMemberships.userId, userId));
		// One delete per tree, each followed by its own log entry, so every tree's log says who left.
		const departures = memberships.flatMap(({ treeId }) => [
			this.db
				.delete(treeMemberships)
				.where(and(eq(treeMemberships.treeId, treeId), eq(treeMemberships.userId, userId))),
			members.logIfChanged({
				treeId,
				actorId: userId,
				kind: 'leave_epoch',
				summary: `${memberLabel(user)} left Epoch`,
				correlationId
			})
		]);
		try {
			await this.db.batch([
				members.failIf(soleOwnerGuard),
				this.db.delete(userSettings).where(eq(userSettings.userId, userId)),
				...departures,
				// Catches a membership added after the read above; it is gone too, if unlogged.
				this.db.delete(treeMemberships).where(eq(treeMemberships.userId, userId)),
				this.db.delete(personMarks).where(eq(personMarks.userId, userId)),
				this.db
					.delete(treeInvitations)
					.where(eq(treeInvitations.email, user.email.trim().toLowerCase())),
				this.db
					.update(researchTasks)
					.set({ assigneeId: null })
					.where(eq(researchTasks.assigneeId, userId)),
				this.db.update(users).set({ avatarKey: null, updatedAt: now }).where(eq(users.id, userId))
			]);
		} catch (error) {
			const message = `${(error as Error)?.message ?? ''} ${(error as { cause?: Error })?.cause?.message ?? ''}`;
			// The guard aborts the batch with a constraint failure, so the refusal is recognised by its
			// message and reported as the 409 the profile page already handles.
			if (GUARD_FAILURE.test(message)) {
				const soleOwnerTrees = await this.soleOwnerTrees(userId);
				const names = soleOwnerTrees.map((tree) => tree.name).join(', ');
				throw new LeaveBlockedError(
					`You are the only owner of ${names || 'a tree'}. Make someone else an owner first.`,
					{ isInstallOwner: false, soleOwnerTrees }
				);
			}
			throw error;
		}
	}
}
