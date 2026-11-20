import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import { getDb } from '../db';
import type { AuthenticatedContext } from '../domain/identity';
import { RequestReads } from '../domain/request-reads';
import { UnauthorizedError } from '../domain/errors';
import { addTestMember, createTestDatabase, createTestTree, createTestUser } from '../testing/d1';
import type { TestActor, TestDatabase } from '../testing/d1';
import { TreeRepository } from '../repositories/tree-repository';
import { UserRepository } from '../repositories/user-repository';
import { MemberService } from './member-service';
import { OverviewService } from './overview-service';
import { PrivacyService } from './privacy-service';
import { requireTreeScope } from './tree-access';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
});

/** Every statement that reached D1, so a test can say how many reads a request made. */
function countingD1(d1: D1Database): { d1: D1Database; statements: string[] } {
	const statements: string[] = [];
	const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement =>
		new Proxy(statement, {
			get(target, property) {
				if (property === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), sql);
				if (property === 'first' || property === 'all' || property === 'run' || property === 'raw')
					return (...args: unknown[]) => {
						statements.push(sql);
						return (target[property] as (...a: unknown[]) => unknown)(...args);
					};
				return Reflect.get(target, property, target);
			}
		});
	const sqlOf = new WeakMap<object, string>();
	const counting = new Proxy(d1, {
		get(target, property) {
			if (property === 'prepare')
				return (sql: string) => {
					const prepared = wrap(target.prepare(sql), sql);
					sqlOf.set(prepared, sql);
					return prepared;
				};
			if (property === 'batch')
				return (batch: D1PreparedStatement[]) => {
					// A batch is one round trip, but each statement in it is a read or a write of its own.
					for (const item of batch) statements.push(sqlOf.get(item) ?? '(batch statement)');
					return target.batch(batch);
				};
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});
	return { d1: counting, statements };
}

const isMembershipRead = (sql: string) => /^select .* from "tree_memberships"/i.test(sql);
const isSettingsRead = (sql: string) => /max_alive_years/.test(sql);

function repositories(d1: D1Database) {
	const db = getDb(d1);
	return { users: new UserRepository(db), trees: new TreeRepository(db), db };
}

async function setup(role: 'viewer' | 'editor' = 'viewer') {
	const owner = await createTestUser(t.db);
	const treeId = await createTestTree(t.db, owner);
	const guest = await createTestUser(t.db);
	await addTestMember(t.db, treeId, guest, role);
	return { owner, guest, treeId };
}

describe('requireTreeScope with a shared request memo', () => {
	it('reads membership and settings three times without it, once with it', async () => {
		const { guest, treeId } = await setup();

		const fresh = countingD1(t.d1);
		const plain = repositories(fresh.d1);
		for (let i = 0; i < 3; i++)
			await requireTreeScope(plain.users, plain.trees, treeId, guest.context, 'tree:view');
		expect(fresh.statements.filter(isMembershipRead)).toHaveLength(3);
		expect(fresh.statements.filter(isSettingsRead)).toHaveLength(3);

		const shared = countingD1(t.d1);
		const memo = repositories(shared.d1);
		const context: AuthenticatedContext = { ...guest.context, reads: new RequestReads() };
		// Parallel, as the tree layout runs its services, so the in-flight read is shared too.
		const scopes = await Promise.all(
			[0, 1, 2].map(() => requireTreeScope(memo.users, memo.trees, treeId, context, 'tree:view'))
		);
		expect(shared.statements.filter(isMembershipRead)).toHaveLength(1);
		console.log(
			'SHARED',
			shared.statements.filter(isSettingsRead).length,
			fresh.statements.length,
			shared.statements.length,
			fresh.statements.filter(isMembershipRead).length,
			shared.statements.filter(isMembershipRead).length
		);
		expect(scopes[1]).toEqual(scopes[0]);
	});

	it('answers the same scope with and without the memo', async () => {
		const { guest, treeId } = await setup();
		const { users, trees } = repositories(t.d1);
		const now = new Date('2026-01-01T00:00:00Z');
		const without = await requireTreeScope(users, trees, treeId, guest.context, 'tree:view', now);
		const withMemo = await requireTreeScope(
			users,
			trees,
			treeId,
			{ ...guest.context, reads: new RequestReads() },
			'tree:view',
			now
		);
		expect(withMemo).toEqual(without);
	});

	it('still refuses an action the role does not allow, from the memoised role', async () => {
		const { guest, treeId } = await setup('viewer');
		const { users, trees } = repositories(t.d1);
		const context = { ...guest.context, reads: new RequestReads() };
		await requireTreeScope(users, trees, treeId, context, 'tree:view');
		await expect(
			requireTreeScope(users, trees, treeId, context, 'tree:manage_members')
		).rejects.toBeInstanceOf(UnauthorizedError);
	});

	it('refuses a stranger every time', async () => {
		const { treeId } = await setup();
		const stranger = await createTestUser(t.db);
		const { users, trees } = repositories(t.d1);
		const context = { ...stranger.context, reads: new RequestReads() };
		for (let i = 0; i < 2; i++)
			await expect(
				requireTreeScope(users, trees, treeId, context, 'tree:view')
			).rejects.toBeInstanceOf(UnauthorizedError);
	});
});

describe('a change in the same request, and across requests', () => {
	const scopeOf = (actor: TestActor, treeId: string, reads?: RequestReads) => {
		const { users, trees } = repositories(t.d1);
		return requireTreeScope(
			users,
			trees,
			treeId,
			reads ? { ...actor.context, reads } : actor.context,
			'tree:view'
		);
	};

	it('sees a role change made through the same context at once', async () => {
		const { owner, guest, treeId } = await setup('viewer');
		const members = new MemberService(t.db);
		const reads = new RequestReads();
		const ownerContext = { ...owner.context, reads };
		expect((await scopeOf(owner, treeId, reads)).role).toBe('owner');
		// The viewer's own role is memoised in the same request that then promotes them.
		const asViewer = { ...guest, context: { ...guest.context, reads } };
		expect((await scopeOf(asViewer, treeId, reads)).role).toBe('viewer');
		const member = (await members.list(treeId, ownerContext)).members.find(
			(m) => m.userId === guest.userId
		)!;
		await members.changeRole(
			treeId,
			guest.userId,
			{ role: 'editor', version: member.version },
			ownerContext
		);
		expect((await scopeOf(asViewer, treeId, reads)).role).toBe('editor');
	});

	it('sees a withdrawn private-people grant at once, in the same context', async () => {
		const { owner, guest, treeId } = await setup('viewer');
		const members = new MemberService(t.db);
		const reads = new RequestReads();
		const ownerContext = { ...owner.context, reads };
		const asGuest = { ...guest, context: { ...guest.context, reads } };
		await members.setCanSeePrivate(treeId, guest.userId, true, ownerContext);
		expect((await scopeOf(asGuest, treeId, reads)).isRestricted).toBe(false);
		await members.setCanSeePrivate(treeId, guest.userId, false, ownerContext);
		expect((await scopeOf(asGuest, treeId, reads)).isRestricted).toBe(true);
	});

	it('sees a removed member as locked out at once, in the same context', async () => {
		const { owner, guest, treeId } = await setup('viewer');
		const members = new MemberService(t.db);
		const reads = new RequestReads();
		const ownerContext = { ...owner.context, reads };
		const asGuest = { ...guest, context: { ...guest.context, reads } };
		await scopeOf(asGuest, treeId, reads);
		const member = (await members.list(treeId, ownerContext)).members.find(
			(m) => m.userId === guest.userId
		)!;
		await members.remove(treeId, guest.userId, member.version, ownerContext);
		await expect(scopeOf(asGuest, treeId, reads)).rejects.toBeInstanceOf(UnauthorizedError);
	});

	it('sees changed tree settings at once, in the same context', async () => {
		const { owner, treeId } = await setup();
		const reads = new RequestReads();
		const ownerContext = { ...owner.context, reads };
		expect((await scopeOf(owner, treeId, reads)).shouldShowPrivateStructure).toBe(false);
		await new PrivacyService(t.db).updateSettings(
			treeId,
			{ shouldShowPrivateStructure: true },
			ownerContext
		);
		expect((await scopeOf(owner, treeId, reads)).shouldShowPrivateStructure).toBe(true);
	});

	it('never carries a membership from one request to the next', async () => {
		const { owner, guest, treeId } = await setup('viewer');
		const members = new MemberService(t.db);
		const first = new RequestReads();
		expect((await scopeOf(guest, treeId, first)).role).toBe('viewer');

		// Another request, with its own memo, changes the role.
		const member = (await members.list(treeId, owner.context)).members.find(
			(m) => m.userId === guest.userId
		)!;
		await members.changeRole(
			treeId,
			guest.userId,
			{ role: 'manager', version: member.version },
			{ ...owner.context, reads: new RequestReads() }
		);
		expect((await scopeOf(guest, treeId, new RequestReads())).role).toBe('manager');

		// And removes them: the next request, memo or none, is refused.
		const changed = (await members.list(treeId, owner.context)).members.find(
			(m) => m.userId === guest.userId
		)!;
		await members.remove(treeId, guest.userId, changed.version, owner.context);
		await expect(scopeOf(guest, treeId, new RequestReads())).rejects.toBeInstanceOf(
			UnauthorizedError
		);
		await expect(scopeOf(guest, treeId)).rejects.toBeInstanceOf(UnauthorizedError);
	});
});

describe('OverviewService.load with a shared request memo', () => {
	it('reads the tree settings once with the memo, not once per service without it', async () => {
		const { guest, treeId } = await setup();

		// Without a memo the scope check, the living cutoff and the nested services each read them.
		const fresh = countingD1(t.d1);
		const without = await new OverviewService(getDb(fresh.d1)).load(treeId, guest.context);
		expect(fresh.statements.filter(isSettingsRead)).toHaveLength(3);

		const shared = countingD1(t.d1);
		const context: AuthenticatedContext = { ...guest.context, reads: new RequestReads() };
		const withMemo = await new OverviewService(getDb(shared.d1)).load(treeId, context);
		expect(shared.statements.filter(isSettingsRead)).toHaveLength(1);
		expect(shared.statements.length).toBeLessThan(fresh.statements.length);
		expect(withMemo).toEqual(without);
	});

	it('reads the settings once for the calendar too', async () => {
		const { guest, treeId } = await setup();
		const shared = countingD1(t.d1);
		const context: AuthenticatedContext = { ...guest.context, reads: new RequestReads() };
		await new OverviewService(getDb(shared.d1)).calendar(treeId, context);
		expect(shared.statements.filter(isSettingsRead)).toHaveLength(1);
	});
});
