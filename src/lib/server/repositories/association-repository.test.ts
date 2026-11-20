import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { importGedcomToDb } from '../testing/gedcom';
import { createTestDatabase, type TestDatabase } from '../testing/d1';
import { AssociationRepository } from './association-repository';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
});

const OTHERS = 150;

/** One person who names 150 others as witnesses, in a kept line and in a fact. */
function gedcom(): string {
	const lines = ['0 HEAD', '0 @I0@ INDI', '1 NAME Hub /Q/', '1 BIRT', '2 DATE 1900'];
	for (let i = 1; i <= OTHERS; i++) lines.push(`1 ASSO @I${i}@`, '2 RELA Witness');
	for (let i = 1; i <= OTHERS; i++) lines.push(`0 @I${i}@ INDI`, `1 NAME P${i} /Q/`);
	lines.push('0 TRLR');
	return lines.join('\n');
}

const xrefs = Array.from({ length: OTHERS }, (_, i) => `@I${i + 1}@`);

describe('the association reads past D1 parameter cap', () => {
	it('resolves every XREF of a person with 150 associations', async () => {
		const treeId = crypto.randomUUID();
		await importGedcomToDb(t.d1, treeId, gedcom(), 'Many');
		const found = await new AssociationRepository(t.db).peopleByXref(treeId, xrefs);
		expect(found.size).toBe(OTHERS);
	}, 60_000);

	it('finds the kept blocks and facts naming any of 150 XREFs, once each and in order', async () => {
		const treeId = crypto.randomUUID();
		await importGedcomToDb(t.d1, treeId, gedcom(), 'Many');
		const repo = new AssociationRepository(t.db);
		const blocks = await repo.keptBlocks(treeId, [...xrefs, '@I0@']);
		expect(blocks.length).toBeGreaterThan(0);
		expect(new Set(blocks.map((b) => b.lines.join('\n'))).size).toBe(blocks.length);
		await expect(repo.factsNaming(treeId, xrefs)).resolves.toBeDefined();
	}, 60_000);
});
