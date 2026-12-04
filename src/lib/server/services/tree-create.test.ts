import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NotAdmittedError } from '../domain/errors';
import { UserRepository } from '../repositories/user-repository';
import { createTestDatabase, createTestTree, createTestUser } from '../testing/d1';
import type { TestDatabase } from '../testing/d1';
import { TreeService } from './tree-service';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
});

describe('starting a tree (ADR-034)', () => {
	it('lets the install owner start one, and makes them its owner', async () => {
		const owner = await createTestUser(t.db, 'install-owner');
		const context = { ...owner.context, user: { ...owner.context.user, isInstallOwner: true } };
		const tree = await new TreeService(t.db).createTree('  Doe family  ', null, context);
		expect(tree.name).toBe('Doe family');
		expect((await new UserRepository(t.db).getMembership(tree.id, owner.userId))?.role).toBe(
			'owner'
		);
	});

	it('lets a member of any tree start one of their own', async () => {
		const member = await createTestUser(t.db, 'member');
		await createTestTree(t.db, member, 'viewer');
		await expect(
			new TreeService(t.db).createTree('Their own', null, member.context)
		).resolves.toMatchObject({ name: 'Their own' });
	});

	it('refuses anyone else with a typed error, before validating the name', async () => {
		const loner = await createTestUser(t.db, 'loner');
		await expect(new TreeService(t.db).createTree('', null, loner.context)).rejects.toBeInstanceOf(
			NotAdmittedError
		);
		await expect(
			new TreeService(t.db).createTree('Mine', null, loner.context)
		).rejects.toMatchObject({ code: 'NOT_ADMITTED', status: 403 });
	});

	it('allocates distinct slugs without error when two trees are created concurrently with the same name', async () => {
		const member = await createTestUser(t.db, 'concurrent-creator');
		await createTestTree(t.db, member, 'owner');

		const results = await Promise.allSettled([
			new TreeService(t.db).createTree('Racing Tree', null, member.context),
			new TreeService(t.db).createTree('Racing Tree', null, member.context)
		]);

		expect(results[0].status).toBe('fulfilled');
		expect(results[1].status).toBe('fulfilled');

		const treeA = (results[0] as PromiseFulfilledResult<{ id: string; slug: string | null }>).value;
		const treeB = (results[1] as PromiseFulfilledResult<{ id: string; slug: string | null }>).value;
		expect(treeA.id).not.toBe(treeB.id);
		expect(treeA.slug).not.toBe(treeB.slug);
		expect(new Set([treeA.slug, treeB.slug])).toEqual(new Set(['racing-tree', 'racing-tree-2']));
	});
});
