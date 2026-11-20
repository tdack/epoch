import { beforeAll, describe, expect, it } from 'vitest';
import { resolveUser } from '../auth/resolve-user';
import { countingD1, type D1Counts } from '../db/counting-d1';
import { getDb } from '../db';
import { TreeRepository } from '../repositories/tree-repository';
import { UserRepository } from '../repositories/user-repository';
import { resolveTreeScope } from '../http/handler';
import { requireTreeScope } from '../services/tree-access';
import {
	addTestMember,
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestDatabase
} from './d1';

/*
 * Measures what the sign-in check and the tree-scope check cost in D1 statements and round trips
 * today. It only prints and checks the counts are above zero; step 5 of the D1 round-trip plan
 * turns these numbers into budgets that fail when a change adds to them.
 */

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});

function report(name: string, counts: D1Counts): void {
	console.log(
		`query-budget ${name} statements=${counts.statements} roundTrips=${counts.roundTrips}`
	);
	expect(counts.statements).toBeGreaterThan(0);
	expect(counts.roundTrips).toBeGreaterThan(0);
}

/** Zero the counts so only the measured call is counted, not the setup that preceded it. */
function resetCounts(counts: D1Counts): void {
	counts.statements = 0;
	counts.roundTrips = 0;
}

describe('query budget (measurement only)', () => {
	it('admission-member: signing in again as a user who is a member of one tree', async () => {
		const { db: countedDb, counts } = countingD1(t.d1);
		const member = await createTestUser(t.db, 'admission');
		await createTestTree(t.db, member);
		resetCounts(counts);

		// createTestUser stores its own email (label plus id prefix), not the one on its context, so the
		// identity must carry the stored email for the sign-in to match the row it finds.
		const storedEmail = `admission-${member.userId.slice(0, 6)}@epoch.test`;
		await resolveUser(
			countedDb,
			{ accessSub: member.context.user.accessSub, email: storedEmail, name: 'admission' },
			{ fallbackId: 'x', fallbackOwnerEmail: null }
		);

		report('admission-member', counts);
	});

	it('tree-scope-viewer: one tree scope and one requireTreeScope for a viewer', async () => {
		const { db: countedDb, counts } = countingD1(t.d1);
		const owner = await createTestUser(t.db, 'scope-owner');
		const treeId = await createTestTree(t.db, owner);
		const viewer = await createTestUser(t.db, 'scope-viewer');
		await addTestMember(t.db, treeId, viewer, 'viewer');
		resetCounts(counts);

		const db = getDb(countedDb);
		await resolveTreeScope(db, viewer.context, treeId);
		await requireTreeScope(
			new UserRepository(db),
			new TreeRepository(db),
			treeId,
			viewer.context,
			'tree:view'
		);

		report('tree-scope-viewer', counts);
	});

	it('tree-scope-x3: three requireTreeScope calls after one resolveTreeScope', async () => {
		const { db: countedDb, counts } = countingD1(t.d1);
		const owner = await createTestUser(t.db, 'scope-x3');
		const treeId = await createTestTree(t.db, owner);
		const viewer = await createTestUser(t.db, 'scope-x3-viewer');
		await addTestMember(t.db, treeId, viewer, 'viewer');
		resetCounts(counts);

		const db = getDb(countedDb);
		await resolveTreeScope(db, viewer.context, treeId);
		for (let i = 0; i < 3; i++) {
			await requireTreeScope(
				new UserRepository(db),
				new TreeRepository(db),
				treeId,
				viewer.context,
				'tree:view'
			);
		}

		report('tree-scope-x3', counts);
	});
});
