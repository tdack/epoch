import { and, eq, getTableColumns, gt, inArray, lt, sql, type SQL } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import type { DbClient } from '../db';
import {
	changeLog,
	personMarks,
	researchTasks,
	treeInvitations,
	treeMemberships,
	trees,
	users
} from '../db/schema';
import type { TreeRole } from '../../shared/roles';
import { ValidationError } from '../domain/errors';

/**
 * A `failIf` guard aborts its batch by inserting nulls into `change_log`, so the write fails on the
 * NOT NULL constraint and the batch rolls back. This is how that failure is recognised.
 */
const GUARD_FAILURE = /NOT NULL constraint failed: change_log\./;

export interface MemberRow {
	userId: string;
	email: string;
	name: string | null;
	role: TreeRole;
	version: number;
	selfPersonId: string | null;
	canSeePrivate: boolean;
}

/** An invitation that made its holder a member, for telling whoever sent it. */
export interface JoinedInvitation {
	treeId: string;
	role: TreeRole;
	invitedBy: string | null;
}

export interface InvitationRow {
	id: string;
	treeId: string;
	email: string;
	role: TreeRole;
	expiresAt: Date;
}

/**
 * The tree's own owners other than this row: a change that would leave none is refused in the
 * statement itself, not checked first, so two owners demoting each other at once cannot both pass.
 */
const keepsAnOwner = (treeId: string) =>
	sql`(select count(*) from tree_memberships o where o.tree_id = ${treeId} and o.role = 'owner') > 1`;

/** A membership change for the audit log (ADR-075): who did it, and what it says. Never undoable. */
export interface MembershipLogEntry {
	treeId: string;
	actorId: string;
	kind:
		| 'change_member_role'
		| 'remove_member'
		| 'invite_member'
		| 'withdraw_invitation'
		| 'set_member_person'
		| 'set_member_private_access'
		| 'join_tree'
		| 'leave_epoch'
		| 'leave_tree';
	summary: string;
	correlationId?: string | null;
}

/**
 * The audit log is read by editors, who may not see members' addresses (a manager's view), so an
 * entry names a person and never their email.
 */
export function memberLabel(member: { name?: string | null }): string {
	return member.name?.trim() || 'a member with no name set';
}

export class MemberRepository {
	constructor(private db: DbClient) {}

	async listMembers(treeId: string): Promise<MemberRow[]> {
		const rows = await this.db
			.select({
				userId: treeMemberships.userId,
				email: users.email,
				name: users.name,
				role: treeMemberships.role,
				version: treeMemberships.version,
				selfPersonId: treeMemberships.selfPersonId,
				canSeePrivate: treeMemberships.canSeePrivate
			})
			.from(treeMemberships)
			.innerJoin(users, eq(users.id, treeMemberships.userId))
			.where(eq(treeMemberships.treeId, treeId));
		return rows as MemberRow[];
	}

	async getMember(treeId: string, userId: string): Promise<MemberRow | null> {
		const rows = await this.db
			.select({
				userId: treeMemberships.userId,
				email: users.email,
				name: users.name,
				role: treeMemberships.role,
				version: treeMemberships.version,
				selfPersonId: treeMemberships.selfPersonId,
				canSeePrivate: treeMemberships.canSeePrivate
			})
			.from(treeMemberships)
			.innerJoin(users, eq(users.id, treeMemberships.userId))
			.where(and(eq(treeMemberships.treeId, treeId), eq(treeMemberships.userId, userId)));
		return (rows[0] as MemberRow | undefined) ?? null;
	}

	/**
	 * Set a member's role if their version is still `expectedVersion` and the change leaves the tree
	 * an owner. False means one of those failed; the caller reads the row to say which. A different
	 * role also withdraws the private-people grant (ADR-015), so demoting an editor back to viewer
	 * cannot revive a decision the manager made about the old role.
	 */
	async changeRole(
		treeId: string,
		userId: string,
		role: TreeRole,
		expectedVersion: number,
		now: Date,
		log?: MembershipLogEntry
	): Promise<boolean> {
		const update = this.db
			.update(treeMemberships)
			.set({
				role,
				canSeePrivate: sql`case when ${treeMemberships.role} = ${role} then ${treeMemberships.canSeePrivate} else 0 end`,
				version: sql`${treeMemberships.version} + 1`,
				updatedAt: now
			})
			.where(
				and(
					eq(treeMemberships.treeId, treeId),
					eq(treeMemberships.userId, userId),
					eq(treeMemberships.version, expectedVersion),
					sql`(${treeMemberships.role} <> 'owner' or ${role} = 'owner' or ${keepsAnOwner(treeId)})`
				)
			)
			.returning({ id: treeMemberships.id });
		if (!log) return (await update).length > 0;
		const [changed] = await this.db.batch([update, this.logIfChanged(log)]);
		return changed.length > 0;
	}

	/**
	 * Set who a member is in the tree. Leaves `version` alone, like the member's own setting, so a
	 * role change the screen is proposing does not turn stale. A `log` is written in the same batch.
	 */
	async setPerson(
		treeId: string,
		userId: string,
		personId: string | null,
		log?: MembershipLogEntry
	): Promise<boolean> {
		const update = this.db
			.update(treeMemberships)
			.set({ selfPersonId: personId })
			.where(and(eq(treeMemberships.treeId, treeId), eq(treeMemberships.userId, userId)))
			.returning({ id: treeMemberships.id });
		if (!log) return (await update).length > 0;
		const [changed] = await this.db.batch([update, this.logIfChanged(log)]);
		return changed.length > 0;
	}

	/** Grant or withdraw sight of private people. Leaves `version` alone, like `setPerson`. */
	async setCanSeePrivate(
		treeId: string,
		userId: string,
		canSeePrivate: boolean,
		log?: MembershipLogEntry
	): Promise<boolean> {
		const update = this.db
			.update(treeMemberships)
			.set({ canSeePrivate })
			.where(and(eq(treeMemberships.treeId, treeId), eq(treeMemberships.userId, userId)))
			.returning({ id: treeMemberships.id });
		if (!log) return (await update).length > 0;
		const [changed] = await this.db.batch([update, this.logIfChanged(log)]);
		return changed.length > 0;
	}

	/**
	 * Remove a member under the same two conditions as `changeRole`. Their tasks stay and become
	 * unassigned in the same batch, and only if the removal happened (ADR-029).
	 */
	async remove(
		treeId: string,
		userId: string,
		expectedVersion: number,
		log: MembershipLogEntry
	): Promise<boolean> {
		const [removed] = await this.db.batch([
			this.db
				.delete(treeMemberships)
				.where(
					and(
						eq(treeMemberships.treeId, treeId),
						eq(treeMemberships.userId, userId),
						eq(treeMemberships.version, expectedVersion),
						sql`(${treeMemberships.role} <> 'owner' or ${keepsAnOwner(treeId)})`
					)
				)
				.returning({ id: treeMemberships.id }),
			this.logIfChanged(log),
			this.unassignTasksOfFormerMember(treeId, userId)
		]);
		return removed.length > 0;
	}

	/**
	 * A member leaves one tree on their own say-so, so there is no `expectedVersion`. The last-owner
	 * guard stays inside the delete for the same reason as in `remove`. Their tasks are unassigned and
	 * their favourites and recents for this tree dropped, only if the membership really went.
	 */
	async leave(treeId: string, userId: string, log: MembershipLogEntry): Promise<boolean> {
		const [removed] = await this.db.batch([
			this.db
				.delete(treeMemberships)
				.where(
					and(
						eq(treeMemberships.treeId, treeId),
						eq(treeMemberships.userId, userId),
						sql`(${treeMemberships.role} <> 'owner' or ${keepsAnOwner(treeId)})`
					)
				)
				.returning({ id: treeMemberships.id }),
			this.logIfChanged(log),
			this.unassignTasksOfFormerMember(treeId, userId),
			this.db
				.delete(personMarks)
				.where(
					and(
						eq(personMarks.treeId, treeId),
						eq(personMarks.userId, userId),
						sql`not exists (select 1 from tree_memberships m where m.tree_id = ${treeId} and m.user_id = ${userId})`
					)
				)
		]);
		return removed.length > 0;
	}

	private unassignTasksOfFormerMember(treeId: string, userId: string) {
		return this.db
			.update(researchTasks)
			.set({ assigneeId: null })
			.where(
				and(
					eq(researchTasks.treeId, treeId),
					eq(researchTasks.assigneeId, userId),
					sql`not exists (select 1 from tree_memberships m where m.tree_id = ${treeId} and m.user_id = ${userId})`
				)
			);
	}

	async getTreeName(treeId: string): Promise<string | null> {
		const rows = await this.db
			.select({ name: trees.name })
			.from(trees)
			.where(eq(trees.id, treeId))
			.limit(1);
		return rows[0]?.name ?? null;
	}

	async isMemberEmail(treeId: string, email: string): Promise<boolean> {
		const rows = await this.db
			.select({ id: treeMemberships.id })
			.from(treeMemberships)
			.innerJoin(users, eq(users.id, treeMemberships.userId))
			.where(and(eq(treeMemberships.treeId, treeId), sql`lower(${users.email}) = ${email}`))
			.limit(1);
		return rows.length > 0;
	}

	async listInvitations(treeId: string): Promise<InvitationRow[]> {
		return (await this.db
			.select()
			.from(treeInvitations)
			.where(eq(treeInvitations.treeId, treeId))) as InvitationRow[];
	}

	/** Drop this tree's invitations that lapsed before `cutoff`; later ones still show as expired. */
	async deleteExpiredBefore(treeId: string, cutoff: Date): Promise<void> {
		await this.db
			.delete(treeInvitations)
			.where(and(eq(treeInvitations.treeId, treeId), lt(treeInvitations.expiresAt, cutoff)));
	}

	async getInvitation(treeId: string, invitationId: string): Promise<InvitationRow | null> {
		const rows = await this.db
			.select()
			.from(treeInvitations)
			.where(and(eq(treeInvitations.treeId, treeId), eq(treeInvitations.id, invitationId)));
		return (rows[0] as InvitationRow | undefined) ?? null;
	}

	/**
	 * One pending offer per tree and address. Inviting again replaces the offer and restarts the
	 * clock, but only when the offer's role is one the actor may replace and the address is not a
	 * member; otherwise nothing is written and null comes back. An address that is already a member
	 * is refused by a guard in the same batch, so an offer is never written beside a membership.
	 *
	 * @param replaceableRoles The roles whose offer an actor may replace; a stricter offer stands.
	 */
	async upsertInvitation(
		invitation: InvitationRow & { invitedBy: string; now: Date },
		log: MembershipLogEntry,
		replaceableRoles: TreeRole[]
	): Promise<InvitationRow | null> {
		const membershipExists = sql`exists (select 1 from tree_memberships m join users u on u.id = m.user_id where m.tree_id = ${invitation.treeId} and lower(u.email) = ${invitation.email})`;
		const upsert = this.db
			.insert(treeInvitations)
			.values({
				id: invitation.id,
				treeId: invitation.treeId,
				email: invitation.email,
				role: invitation.role,
				invitedBy: invitation.invitedBy,
				expiresAt: invitation.expiresAt,
				createdAt: invitation.now
			})
			.onConflictDoUpdate({
				target: [treeInvitations.treeId, treeInvitations.email],
				set: {
					role: invitation.role,
					invitedBy: invitation.invitedBy,
					expiresAt: invitation.expiresAt,
					createdAt: invitation.now
				},
				setWhere: and(
					inArray(treeInvitations.role, replaceableRoles),
					sql`not exists (select 1 from tree_memberships m join users u on u.id = m.user_id where m.tree_id = ${treeInvitations.treeId} and lower(u.email) = ${treeInvitations.email})`
				)
			})
			.returning();
		try {
			const [_, rows] = await this.db.batch([
				this.failIf(membershipExists),
				upsert,
				this.logIfChanged(log)
			]);
			return (rows[0] as InvitationRow | undefined) ?? null;
		} catch (error) {
			const message = `${(error as Error)?.message ?? ''} ${(error as { cause?: Error })?.cause?.message ?? ''}`;
			if (GUARD_FAILURE.test(message)) {
				throw new ValidationError('That person is already a member; change their role instead');
			}
			throw error;
		}
	}

	async deleteInvitation(
		treeId: string,
		invitationId: string,
		log: MembershipLogEntry
	): Promise<void> {
		await this.db.batch([
			this.db
				.delete(treeInvitations)
				.where(and(eq(treeInvitations.treeId, treeId), eq(treeInvitations.id, invitationId))),
			this.logIfChanged(log)
		]);
	}

	/** Every unexpired invitation to this address, in any tree. */
	async pendingFor(email: string, now: Date) {
		return this.pendingQuery(email, now);
	}

	/** The unexecuted `pendingFor` read, for a caller that sends it in a batch with others. */
	pendingQuery(email: string, now: Date) {
		return this.db
			.select()
			.from(treeInvitations)
			.where(
				and(
					eq(treeInvitations.email, email.trim().toLowerCase()),
					gt(treeInvitations.expiresAt, now)
				)
			);
	}

	/**
	 * Turn the unexpired invitations `pendingFor` returned into memberships, then delete them. Run on
	 * each authenticated request, so a person invited to a second tree gets it on their next one. A person
	 * who is already a member keeps the role they have: an invitation never lowers one. An invitation
	 * is redeemed only if it still says what the snapshot said, so an offer that changed in between is
	 * skipped rather than applied from a stale read, and it stays pending for the next request.
	 */
	async redeem(
		user: { id: string; name?: string | null },
		pending: Awaited<ReturnType<MemberRepository['pendingFor']>>,
		now: Date
	): Promise<JoinedInvitation[]> {
		const joined: JoinedInvitation[] = [];
		const nowSeconds = Math.floor(now.getTime() / 1000);
		for (const invitation of pending) {
			const newMembershipId = crypto.randomUUID();
			const expiresAtSeconds = Math.floor(invitation.expiresAt.getTime() / 1000);
			// The membership is written only if the invitation still says what the snapshot said: same
			// id, same role, same expiry. An offer that changed in between is skipped, not applied from
			// a stale read. The values below are `tree_memberships`' columns in schema order.
			const insertSelect = (
				this.db.insert(treeMemberships) as unknown as {
					select: (query: unknown) => {
						onConflictDoNothing: () => {
							returning: (fields: unknown) => BatchItem<'sqlite'>;
						};
					};
				}
			)
				.select(
					sql`select
						${newMembershipId},
						${invitation.treeId},
						${user.id},
						${invitation.role},
						null,
						0,
						null,
						null,
						0,
						1,
						${nowSeconds},
						${nowSeconds}
					from tree_invitations
					where id = ${invitation.id} and role = ${invitation.role} and expires_at = ${expiresAtSeconds}`
				)
				.onConflictDoNothing()
				.returning({ id: treeMemberships.id });

			const [inserted] = (await this.db.batch([
				insertSelect,
				this.logIfChanged({
					treeId: invitation.treeId,
					actorId: user.id,
					kind: 'join_tree',
					summary: `${memberLabel(user)} joined as ${invitation.role}`
				}),
				// The offer goes only if it is still the one that was redeemed, so a newer offer for the
				// same address survives.
				this.db
					.delete(treeInvitations)
					.where(
						and(
							eq(treeInvitations.id, invitation.id),
							eq(treeInvitations.role, invitation.role),
							eq(treeInvitations.expiresAt, invitation.expiresAt)
						)
					)
			])) as [{ id: string }[], unknown, unknown];

			if (inserted.length > 0) {
				joined.push({
					treeId: invitation.treeId,
					role: invitation.role,
					invitedBy: invitation.invitedBy
				});
			}
		}
		return joined;
	}

	/**
	 * Appends `entry` to the change log only if the statement just before it in the batch wrote a
	 * row, so a refused or raced change leaves no entry. It must sit directly after that statement:
	 * `changes()` counts the most recent write.
	 */
	logIfChanged(entry: MembershipLogEntry) {
		const values: Partial<Record<keyof typeof changeLog.$inferInsert, unknown>> = {
			id: crypto.randomUUID(),
			treeId: entry.treeId,
			actorId: entry.actorId,
			kind: entry.kind,
			summary: entry.summary,
			changesJson: '[]',
			correlationId: entry.correlationId ?? null,
			createdAt: Date.now()
		};
		const row = sql.join(
			Object.keys(getTableColumns(changeLog)).map(
				(key) => sql`${values[key as keyof typeof values] ?? null}`
			),
			sql`, `
		);
		// `changes()` is the previous statement in the batch: log only a write that happened. Drizzle's
		// typed insert-select cannot take a raw guard, as in change-store.
		return (this.db.insert(changeLog) as unknown as { select: (query: unknown) => never }).select(
			sql`select ${row} where changes() > 0`
		);
	}

	/**
	 * Abort the batch when `condition` holds at this point in it. The insert deliberately breaks
	 * `change_log`'s NOT NULL columns, so the statement fails and the batch is rolled back: a
	 * condition read in the same transaction as the write it refuses is the only check that cannot
	 * be overtaken.
	 */
	failIf(condition: SQL) {
		const nulls = sql.join(
			Object.keys(getTableColumns(changeLog)).map(() => sql`null`),
			sql`, `
		);
		return (this.db.insert(changeLog) as unknown as { select: (query: unknown) => never }).select(
			sql`select ${nulls} where ${condition}`
		);
	}
}
