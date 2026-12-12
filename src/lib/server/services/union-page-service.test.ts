import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import duplicateFamilies from '../../../../test/data/The Simpsons duplicate families.ged?raw';
import simpsons from '../../../../test/data/The Simpsons.ged?raw';
import { individuals, trees } from '../db/schema';
import { importGedcomToDb } from '../testing/gedcom';
import { NotFoundError, UnauthorizedError } from '../domain/errors';
import { graphFromRows } from '../domain/relationship-graph';
import { ChangeStore } from '../repositories/change-store';
import { UnionPageService } from './union-page-service';
import { CHRONOLOGY_KINDS } from '../../shared/union-page';
import { UNION_WARNING_CODES } from '../../shared/union-warnings';
import {
	addTestMember,
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestActor,
	type TestDatabase
} from '../testing/d1';
import { wholeGraph } from '../testing/graph';
import { PersonService } from './person-service';
import { RelationshipService } from './relationship-service';

let t: TestDatabase;
let actor: TestActor;
beforeAll(async () => {
	t = await createTestDatabase();
	actor = await createTestUser(t.db);
});
afterAll(async () => {
	await t.dispose();
});

const service = () => new UnionPageService(t.db);

async function importedTree(gedcom: string) {
	const treeId = await createTestTree(t.db, actor);
	await importGedcomToDb(t.d1, treeId, gedcom, 'Imported');
	return treeId;
}

describe('the partnership page of The Simpsons', () => {
	it('shows the partners in order, the children with their links, and the same partnership label the tree does', async () => {
		const treeId = await importedTree(simpsons);
		const whole = graphFromRows(await new ChangeStore(t.db).loadRows(treeId));
		for (const union of whole.unions) {
			const page = await service().getUnion(treeId, union.id, actor.context);
			expect(page.partners.map((p) => p.id)).toEqual(union.partnerIds);
			expect([...new Set(page.children.map((c) => c.person.id))].sort()).toEqual(
				[...new Set(union.children.map((c) => c.childId))].sort()
			);
			expect(page.union.status).toBe(union.status);
			expect(page.events.map((e) => e.type)).toEqual(union.events?.map((e) => e.type) ?? []);
		}
		// One query set per partnership, and the Simpsons tree has more of them than the file it replaced.
	}, 30_000);

	it('numbers repeated partnerships between the same pair and lists the others as twins, on a file with duplicate families', async () => {
		const treeId = await importedTree(duplicateFamilies);
		const whole = graphFromRows(await new ChangeStore(t.db).loadRows(treeId));
		const twinned = whole.unions.filter(
			(u) =>
				u.partnerIds.length === 2 &&
				whole.unions.filter(
					(v) => v.partnerIds.slice().sort().join() === u.partnerIds.slice().sort().join()
				).length > 1
		);
		expect(twinned.length).toBeGreaterThan(1);
		const page = await service().getUnion(treeId, twinned[0]!.id, actor.context);
		expect(page.union.label?.title).toMatch(/partnership$/);
		expect(page.twins.length).toBeGreaterThan(0);
		expect(page.warnings.map((w) => w.code)).toContain(UNION_WARNING_CODES.MERGEABLE_TWIN);
	});
});

describe('chronology and warnings', () => {
	async function couple() {
		const treeId = await createTestTree(t.db, actor);
		const people = new PersonService(t.db);
		const relationships = new RelationshipService(t.db);
		const add = async (givenName: string, extra: object = {}) =>
			(await people.create(treeId, { givenName, ...extra }, actor.context)).individual;
		const [ann, ben] = [
			await add('Ann', { birthDate: '1901' }),
			await add('Ben', { birthDate: '1899', deathDate: '1940' })
		];
		const ref = (p: { id: string; givenName: string | null }) => ({
			id: p.id,
			givenName: p.givenName,
			surname: null
		});
		await relationships.execute(
			treeId,
			{ kind: 'add_partner', person: ref(ann), partner: ref(ben), unionLabel: null },
			actor.context
		);
		const graph = await wholeGraph(t.db, treeId, actor.context);
		return { treeId, ann, ben, unionId: graph.unions[0]!.id, add, ref, relationships, graph };
	}

	it('puts events, births and deaths in date order with undated ones last', async () => {
		const { treeId, unionId, ann, add, ref, relationships } = await couple();
		const kid = await add('Cat', { birthDate: '1925' });
		await relationships.execute(
			treeId,
			{
				kind: 'add_child',
				parent: ref(ann),
				child: ref(kid),
				type: 'biological',
				unionLabel: null,
				unionId
			},
			actor.context
		);
		await new RelationshipService(t.db).updateUnion(
			treeId,
			{
				kind: 'update_union',
				unionId,
				expectedVersion: 1,
				events: [
					{ id: null, type: 'MARR', dateText: '1922', place: 'Leeds' },
					{ id: null, type: 'ENGA', dateText: null, place: null }
				]
			},
			actor.context
		);
		const page = await service().getUnion(treeId, unionId, actor.context);
		expect(page.chronology.map((c) => [c.kind, c.dateText])).toEqual([
			[CHRONOLOGY_KINDS.PARTNER_BIRTH, '1899'],
			[CHRONOLOGY_KINDS.PARTNER_BIRTH, '1901'],
			[CHRONOLOGY_KINDS.UNION_EVENT, '1922'],
			[CHRONOLOGY_KINDS.CHILD_BIRTH, '1925'],
			[CHRONOLOGY_KINDS.PARTNER_DEATH, '1940'],
			[CHRONOLOGY_KINDS.UNION_EVENT, null]
		]);
	});

	it('warns about a marriage dated before a partner was born, and about a death in an active partnership', async () => {
		const { treeId, unionId } = await couple();
		await new RelationshipService(t.db).updateUnion(
			treeId,
			{
				kind: 'update_union',
				unionId,
				expectedVersion: 1,
				events: [{ id: null, type: 'MARR', dateText: '1890', place: null }]
			},
			actor.context
		);
		const page = await service().getUnion(treeId, unionId, actor.context);
		expect(page.warnings.map((w) => w.code).sort()).toEqual(
			[
				UNION_WARNING_CODES.EVENT_BEFORE_BIRTH,
				UNION_WARNING_CODES.EVENT_BEFORE_BIRTH,
				UNION_WARNING_CODES.PARTNER_DIED
			].sort()
		);
	});

	it('lists the changes that wrote the partnership, and marks every record not private', async () => {
		const { treeId, unionId } = await couple();
		const page = await service().getUnion(treeId, unionId, actor.context);
		expect(page.changes.recent[0]!.summary).toMatch(/partnership|Ann/);
		expect(page.isPrivate).toBe(false);
		expect(page.partners.every((p) => p.isPrivate === false)).toBe(true);
	});

	it('refuses a stranger and answers 404 for a partnership in another tree', async () => {
		const first = await couple();
		const second = await couple();
		const stranger = await createTestUser(t.db, 'stranger');
		await expect(
			service().getUnion(first.treeId, first.unionId, stranger.context)
		).rejects.toBeInstanceOf(UnauthorizedError);
		await expect(
			service().getUnion(first.treeId, second.unionId, actor.context)
		).rejects.toBeInstanceOf(NotFoundError);
	});
});

describe('the family group sheet', () => {
	async function family() {
		const treeId = await createTestTree(t.db, actor);
		const people = new PersonService(t.db);
		const relationships = new RelationshipService(t.db);
		const add = async (givenName: string, extra: object = {}) =>
			(await people.create(treeId, { givenName, ...extra }, actor.context)).individual;
		const ref = (p: { id: string; givenName: string | null }) => ({
			id: p.id,
			givenName: p.givenName,
			surname: null
		});
		const run = (intent: object) => relationships.execute(treeId, intent as never, actor.context);
		const ann = await add('Ann', { birthDate: 'ABT 1801', birthPlace: 'Leeds' });
		const ben = await add('Ben', { birthDate: '1799', deathDate: '1840', deathPlace: 'York' });
		const gail = await add('Gail', { birthDate: '1770', deathDate: '1850' });
		const cat = await add('Cat', { birthDate: '1825' });
		// Born recently, so living: a viewer may not see him.
		const dan = await add('Dan', { birthDate: '1990' });
		await run({ kind: 'add_partner', person: ref(ann), partner: ref(ben), unionLabel: null });
		const unionId = (await wholeGraph(t.db, treeId, actor.context)).unions[0]!.id;
		await run({
			kind: 'add_parent',
			child: ref(ann),
			parent: ref(gail),
			type: 'adoptive',
			role: 'mother',
			unionLabel: null
		});
		await run({
			kind: 'add_child',
			parent: ref(ann),
			child: ref(cat),
			type: 'biological',
			unionLabel: null,
			unionId
		});
		await run({ kind: 'add_partner', person: ref(cat), partner: ref(dan), unionLabel: null });
		return { treeId, unionId, ann, ben, gail, cat, dan };
	}

	it("adds each person's vitals with places, the partners' parents and the children's partners", async () => {
		const { treeId, unionId, ann, ben, gail, cat, dan } = await family();
		const sheet = await service().getGroupSheet(treeId, unionId, actor.context);
		expect(sheet.page.union.id).toBe(unionId);
		expect(sheet.vitals[ann.id]).toEqual([
			{ type: 'BIRT', label: 'Birth', dateText: 'ABT 1801', place: 'Leeds' }
		]);
		expect(sheet.vitals[ben.id]!.map((v) => [v.type, v.place])).toEqual([
			['BIRT', null],
			['DEAT', 'York']
		]);
		expect(sheet.parents[ann.id]!.map((p) => [p.person.id, p.type])).toEqual([
			[gail.id, 'adoptive']
		]);
		expect(sheet.parents[ben.id]).toEqual([]);
		expect(sheet.partnersOfChildren[cat.id]!.map((p) => p.person.id)).toEqual([dan.id]);
	});

	it('leaves out a living partner of a child for a viewer, as the page leaves out private people', async () => {
		const { treeId, unionId, cat, dan } = await family();
		const viewer = await createTestUser(t.db, 'sheet-viewer');
		await addTestMember(t.db, treeId, viewer, 'viewer');
		const sheet = await service().getGroupSheet(treeId, unionId, viewer.context);
		expect(sheet.partnersOfChildren[cat.id]).toEqual([]);
		expect(sheet.vitals[dan.id]).toBeUndefined();
		expect(JSON.stringify(sheet)).not.toContain('Dan');
	});

	it.each([false, true])(
		"withholds a private partner's vitals from the sheet (placeholders %s), as the page does",
		async (hasPlaceholders) => {
			const { treeId, unionId, ben } = await family();
			await t.db.update(individuals).set({ privacy: 'private' }).where(eq(individuals.id, ben.id));
			await t.db
				.update(trees)
				.set({ shouldShowPrivateStructure: hasPlaceholders })
				.where(eq(trees.id, treeId));
			const viewer = await createTestUser(t.db, 'sheet-viewer');
			await addTestMember(t.db, treeId, viewer, 'viewer');
			if (!hasPlaceholders) {
				// Omitted, the partnership has a private partner and answers as missing.
				await expect(
					service().getGroupSheet(treeId, unionId, viewer.context)
				).rejects.toBeInstanceOf(NotFoundError);
				return;
			}
			const sheet = await service().getGroupSheet(treeId, unionId, viewer.context);
			// Placeholders: the partner stands as "Private" and carries none of Ben's facts.
			const secret = ['Ben', '1799', '1840', 'York'].filter((s) =>
				JSON.stringify(sheet).includes(s)
			);
			expect(secret).toEqual([]);
			const privatePartners = sheet.page.partners.filter((p) => p.isPrivate);
			expect(privatePartners.map((p) => p.displayName)).toEqual(['Private']);
			for (const p of privatePartners) expect(sheet.vitals[p.id]).toBeUndefined();
		}
	);

	it('withholds a living child placeholder vitals from a viewer, and shows them to a manager', async () => {
		const { treeId, unionId, ann } = await family();
		await t.db.update(trees).set({ shouldShowPrivateStructure: true }).where(eq(trees.id, treeId));
		const people = new PersonService(t.db);
		const relationships = new RelationshipService(t.db);
		const kid = (
			await people.create(
				treeId,
				{ givenName: 'Ivy', birthDate: '1995', birthPlace: 'Scarborough' },
				actor.context
			)
		).individual;
		await relationships.execute(
			treeId,
			{
				kind: 'add_child',
				parent: { id: ann.id, givenName: ann.givenName, surname: null },
				child: { id: kid.id, givenName: kid.givenName, surname: null },
				type: 'biological',
				unionLabel: null,
				unionId
			},
			actor.context
		);

		const viewer = await createTestUser(t.db, 'sheet-child-viewer');
		await addTestMember(t.db, treeId, viewer, 'viewer');
		const viewerSheet = await service().getGroupSheet(treeId, unionId, viewer.context);
		expect(
			['Ivy', '1995', 'Scarborough'].filter((s) => JSON.stringify(viewerSheet).includes(s))
		).toEqual([]);
		const childDto = viewerSheet.page.children.find((c) => c.person.id === kid.id)?.person;
		expect(childDto).toMatchObject({ displayName: 'Private', isPrivate: true });
		expect(viewerSheet.vitals[kid.id]).toBeUndefined();

		const manager = await createTestUser(t.db, 'sheet-child-manager');
		await addTestMember(t.db, treeId, manager, 'manager');
		const managerSheet = await service().getGroupSheet(treeId, unionId, manager.context);
		expect(managerSheet.page.children.find((c) => c.person.id === kid.id)?.person.isPrivate).toBe(
			false
		);
		expect(managerSheet.vitals[kid.id]).toEqual([
			{ type: 'BIRT', label: 'Birth', dateText: '1995', place: 'Scarborough' }
		]);
	});

	it('still shows a private partner to a manager', async () => {
		const { treeId, unionId, ben } = await family();
		await t.db.update(individuals).set({ privacy: 'private' }).where(eq(individuals.id, ben.id));
		const manager = await createTestUser(t.db, 'sheet-manager');
		await addTestMember(t.db, treeId, manager, 'manager');
		const sheet = await service().getGroupSheet(treeId, unionId, manager.context);
		expect(sheet.page.partners.find((p) => p.id === ben.id)?.isPrivate).toBe(false);
		expect(sheet.vitals[ben.id]!.map((v) => [v.type, v.place])).toEqual([
			['BIRT', null],
			['DEAT', 'York']
		]);
	});
});
