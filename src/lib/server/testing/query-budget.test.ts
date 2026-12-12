import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetAdmissionCache, resolveUser } from '../auth/resolve-user';
import { countingD1, type D1Counts } from '../db/counting-d1';
import { getDb } from '../db';
import { RequestReads } from '../domain/request-reads';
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
 * Round-trip budgets for what every signed-in request pays before a route does its own work
 * (docs/query-plans.md, "Request round trips"). The 2026-11-20 baseline was 4 for admission and 7
 * for a tree scope asked three times; a change that adds a sequential read here fails the gate.
 */

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
beforeEach(() => {
	resetAdmissionCache();
});

/** Zero the counts so only the measured call is counted, not the setup that preceded it. */
function resetCounts(counts: D1Counts): void {
	counts.statements = 0;
	counts.roundTrips = 0;
}

async function viewerOfNewTree(label: string) {
	const owner = await createTestUser(t.db, `${label}-owner`);
	const treeId = await createTestTree(t.db, owner);
	const viewer = await createTestUser(t.db, `${label}-viewer`);
	await addTestMember(t.db, treeId, viewer, 'viewer');
	return { treeId, viewer };
}

describe('request round-trip budget', () => {
	it('admits a returning member in one round trip, plus the never-cached owner read', async () => {
		const { db: countedDb, counts } = countingD1(t.d1);
		const member = await createTestUser(t.db, 'admission');
		await createTestTree(t.db, member);
		// createTestUser stores its own email (label plus id prefix), not the one on its context, so the
		// identity must carry the stored email for the sign-in to match the row it finds.
		const identity = {
			accessSub: member.context.user.accessSub,
			email: `admission-${member.userId.slice(0, 6)}@epoch.test`,
			name: 'admission'
		};
		const options = { fallbackId: 'x', fallbackOwnerEmail: null };
		// The first sign-in may write the name back; the budget is for the requests after it.
		await resolveUser(countedDb, identity, options);
		resetAdmissionCache();
		resetCounts(counts);

		expect((await resolveUser(countedDb, identity, options)).user).not.toBeNull();
		// The admission batch and the `install_meta` owner read, which is never cached so a handover
		// bites at once (ADR-085 amended for X-95fcb3e9d8).
		expect(counts.roundTrips).toBe(2);

		resetCounts(counts);
		await resolveUser(countedDb, identity, options);
		// A cache hit still costs the one owner read and nothing more.
		expect(counts.roundTrips).toBe(1);
	});

	it('resolves a tree scope asked three times in one request in three reads', async () => {
		const { db: countedDb, counts } = countingD1(t.d1);
		const { treeId, viewer } = await viewerOfNewTree('scope-x3');
		resetCounts(counts);

		const db = getDb(countedDb);
		const context = { ...viewer.context, reads: new RequestReads() };
		await resolveTreeScope(db, context, treeId);
		await Promise.all(
			[1, 2, 3].map(() =>
				requireTreeScope(
					new UserRepository(db),
					new TreeRepository(db),
					treeId,
					context,
					'tree:view'
				)
			)
		);

		// The segment, the membership and the tree's settings, once each.
		expect(counts.roundTrips).toBe(3);
	});

	it('reads fresh every time without a request memo, as jobs do', async () => {
		const { db: countedDb, counts } = countingD1(t.d1);
		const { treeId, viewer } = await viewerOfNewTree('scope-fresh');
		resetCounts(counts);

		const db = getDb(countedDb);
		for (let i = 0; i < 3; i++)
			await requireTreeScope(
				new UserRepository(db),
				new TreeRepository(db),
				treeId,
				viewer.context,
				'tree:view'
			);

		expect(counts.roundTrips).toBe(6);
	});
});
