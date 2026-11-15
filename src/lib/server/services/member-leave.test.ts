import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { changeLog, personMarks, researchTasks, treeMemberships } from '../db/schema';
import { NotFoundError, UnauthorizedError, ValidationError } from '../domain/errors';
import { PUBLIC_VISITOR } from '../domain/identity';
import { addTestMember, createTestDatabase, createTestTree, createTestUser } from '../testing/d1';
import type { TestActor, TestDatabase } from '../testing/d1';
import { MemberService } from './member-service';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
});

const isMember = async (treeId: string, who: TestActor) =>
	(
		await t.db
			.select({ id: treeMemberships.id })
			.from(treeMemberships)
			.where(and(eq(treeMemberships.treeId, treeId), eq(treeMemberships.userId, who.userId)))
	).length > 0;

const task = async (treeId: string, assigneeId: string) => {
	const id = crypto.randomUUID();
	await t.db.insert(researchTasks).values({ id, treeId, title: 'Find the record', assigneeId });
	return id;
};
const assignee = async (id: string) =>
	(await t.db.select().from(researchTasks).where(eq(researchTasks.id, id)))[0]!.assigneeId;

const mark = (treeId: string, who: TestActor) =>
	t.db.insert(personMarks).values({
		id: crypto.randomUUID(),
		userId: who.userId,
		treeId,
		personId: crypto.randomUUID(),
		kind: 'favorite',
		touchedAt: Date.now()
	});
const markCount = async (treeId: string, who: TestActor) =>
	(
		await t.db
			.select()
			.from(personMarks)
			.where(and(eq(personMarks.treeId, treeId), eq(personMarks.userId, who.userId)))
	).length;

describe('MemberService.leave', () => {
	it('removes only this tree, logs it, unassigns tasks and drops marks', async () => {
		const owner = await createTestUser(t.db);
		const treeId = await createTestTree(t.db, owner);
		const otherTree = await createTestTree(t.db, owner);
		const viewer = await createTestUser(t.db, 'Vera');
		await addTestMember(t.db, treeId, viewer, 'viewer');
		await addTestMember(t.db, otherTree, viewer, 'viewer');
		const here = await task(treeId, viewer.userId);
		const there = await task(otherTree, viewer.userId);
		await mark(treeId, viewer);
		await mark(otherTree, viewer);

		await new MemberService(t.db).leave(treeId, viewer.context);

		expect(await isMember(treeId, viewer)).toBe(false);
		expect(await isMember(otherTree, viewer)).toBe(true);
		expect(await assignee(here)).toBeNull();
		expect(await assignee(there)).toBe(viewer.userId);
		expect(await markCount(treeId, viewer)).toBe(0);
		expect(await markCount(otherTree, viewer)).toBe(1);
		const log = await t.db
			.select({ summary: changeLog.summary })
			.from(changeLog)
			.where(and(eq(changeLog.treeId, treeId), eq(changeLog.kind, 'leave_tree')));
		expect(log).toEqual([{ summary: 'Vera left the tree' }]);
	});

	it('refuses the only owner, who stays a member', async () => {
		const owner = await createTestUser(t.db);
		const treeId = await createTestTree(t.db, owner);
		await expect(new MemberService(t.db).leave(treeId, owner.context)).rejects.toBeInstanceOf(
			ValidationError
		);
		expect(await isMember(treeId, owner)).toBe(true);
	});

	it('lets an owner leave when another owner exists', async () => {
		const owner = await createTestUser(t.db);
		const treeId = await createTestTree(t.db, owner);
		const second = await createTestUser(t.db);
		await addTestMember(t.db, treeId, second, 'owner');
		await new MemberService(t.db).leave(treeId, owner.context);
		expect(await isMember(treeId, owner)).toBe(false);
		expect(await isMember(treeId, second)).toBe(true);
	});

	it('answers NotFound to a non-member', async () => {
		const owner = await createTestUser(t.db);
		const treeId = await createTestTree(t.db, owner);
		const stranger = await createTestUser(t.db);
		await expect(new MemberService(t.db).leave(treeId, stranger.context)).rejects.toBeInstanceOf(
			NotFoundError
		);
	});

	it('refuses a public visitor', async () => {
		const owner = await createTestUser(t.db);
		const treeId = await createTestTree(t.db, owner);
		await expect(
			new MemberService(t.db).leave(treeId, { user: PUBLIC_VISITOR, correlationId: 'public' })
		).rejects.toBeInstanceOf(UnauthorizedError);
	});
});
