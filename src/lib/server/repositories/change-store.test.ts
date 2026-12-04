import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
	changeLog,
	changeLogRecords,
	events,
	individuals,
	mediaItems,
	personNames,
	sourceRepositories,
	sources,
	subtrees,
	unionPartners,
	unions
} from '../db/schema';
import { ConcurrencyConflictError, ValidationError } from '../domain/errors';
import {
	describeOps,
	invertOps,
	matchesImage,
	rebaseInverse,
	type IndividualRow,
	type RecordTable,
	type RowImage,
	type RowOp,
	type TableRows
} from '../domain/change-log';
import {
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestActor,
	type TestDatabase
} from '../testing/d1';
import { ChangeStore, toImage } from './change-store';

let t: TestDatabase;
let actor: TestActor;
let treeId: string;
let store: ChangeStore;

beforeAll(async () => {
	t = await createTestDatabase();
	store = new ChangeStore(t.db);
});
afterAll(async () => {
	await t.dispose();
});

async function freshTree() {
	actor = await createTestUser(t.db);
	treeId = await createTestTree(t.db, actor);
}

function person(id: string, givenName: string, version = 1): IndividualRow {
	return {
		xrefAliases: null,
		privacy: 'auto',
		createdBy: null,
		id,
		treeId,
		xrefId: null,
		givenName,
		surname: null,
		sex: null,
		version,
		createdAt: 1_000,
		updatedAt: 1_000
	};
}

/**
 * Fixtures list only the columns a test is about and let the table default the rest, the way an
 * image written before a migration lacks a later column; the cast says so once.
 */
function partialRow<T extends RecordTable>(_table: T, row: object): TableRows[T] {
	return row as unknown as TableRows[T];
}

const base = () => ({
	treeId,
	actorId: actor.userId,
	kind: 'test',
	summary: 'test change',
	changes: [],
	isUndoable: true
});

describe('ChangeStore.commit', () => {
	it('writes the rows, the log entry and its records together', async () => {
		await freshTree();
		const committed = await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'a1', before: null, after: person('a1', 'Ada') }]
		});
		expect(committed).not.toBeNull();
		expect(
			(await t.db.select().from(individuals).where(eq(individuals.id, 'a1')).get())?.givenName
		).toBe('Ada');
		const log = await t.db.select().from(changeLog).where(eq(changeLog.id, committed!.id)).get();
		expect(log?.summary).toBe('test change');
		expect(JSON.parse(log!.inverseJson!)).toEqual([
			{ table: 'individuals', id: 'a1', before: person('a1', 'Ada'), after: null }
		]);
		const records = await t.db
			.select()
			.from(changeLogRecords)
			.where(eq(changeLogRecords.changeId, committed!.id))
			.all();
		expect(records).toEqual([{ changeId: committed!.id, entityType: 'person', entityId: 'a1' }]);
	});

	it('writes nothing for ops that change nothing', async () => {
		await freshTree();
		await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'b1', before: null, after: person('b1', 'Bea') }]
		});
		const same = person('b1', 'Bea');
		const result = await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'b1', before: same, after: { ...same } }]
		});
		expect(result).toBeNull();
		expect((await store.listRecent(treeId, 10)).length).toBe(1);
	});

	it('rejects a stale version and rolls the whole batch back', async () => {
		await freshTree();
		await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'c1', before: null, after: person('c1', 'Cy') }]
		});
		const stale: RowOp[] = [
			{ table: 'individuals', id: 'c2', before: null, after: person('c2', 'Dee') },
			{
				table: 'individuals',
				id: 'c1',
				before: person('c1', 'Cy', 7),
				after: person('c1', 'Cyrus', 8)
			}
		];
		await expect(store.commit({ ...base(), ops: stale })).rejects.toMatchObject({
			status: 409,
			details: { reason: 'CONCURRENT_WRITE' }
		});
		await expect(store.commit({ ...base(), ops: stale })).rejects.toBeInstanceOf(
			ConcurrencyConflictError
		);
		expect(
			await t.db.select().from(individuals).where(eq(individuals.id, 'c2')).get()
		).toBeUndefined();
		expect(
			(await t.db.select().from(individuals).where(eq(individuals.id, 'c1')).get())?.givenName
		).toBe('Cy');
		expect((await store.listRecent(treeId, 10)).length).toBe(1);
	});

	it('refuses to delete a row that is already gone', async () => {
		await freshTree();
		await expect(
			store.commit({
				...base(),
				ops: [{ table: 'individuals', id: 'gone', before: person('gone', 'Gil'), after: null }]
			})
		).rejects.toBeInstanceOf(ConcurrencyConflictError);
	});
});

describe('ChangeStore.commit against another editor', () => {
	const link = (id: string, parentId: string, childId: string) =>
		partialRow('parent_child', {
			id,
			treeId,
			parentId,
			childId,
			type: 'biological',
			status: 'active',
			unionId: null,
			gedcomPedi: null,
			version: 1,
			createdAt: 1_000,
			updatedAt: 1_000
		});
	const add = (...ops: RowOp[]) => store.commit({ ...base(), ops });
	const conflict = { status: 409, details: { reason: 'CONCURRENT_WRITE' } };

	async function twoPeople(a: string, b: string) {
		await freshTree();
		await add(
			{ table: 'individuals', id: a, before: null, after: person(a, 'Ann') },
			{ table: 'individuals', id: b, before: null, after: person(b, 'Ben') }
		);
	}

	it('refuses a parent link that, with one just saved, makes someone their own ancestor', async () => {
		await twoPeople('race-r1', 'race-r2');
		await add({
			table: 'parent_child',
			id: 'race-r1>r2',
			before: null,
			after: link('race-r1>r2', 'race-r1', 'race-r2')
		});
		// Planned before the link above existed, so its own cycle check passed.
		await expect(
			add({
				table: 'parent_child',
				id: 'race-r2>r1',
				before: null,
				after: link('race-r2>r1', 'race-r2', 'race-r1')
			})
		).rejects.toMatchObject(conflict);
	});

	it('answers a conflict, not a server error, when both editors add the same link', async () => {
		await twoPeople('race-s1', 'race-s2');
		await add({
			table: 'parent_child',
			id: 'race-s-a',
			before: null,
			after: link('race-s-a', 'race-s1', 'race-s2')
		});
		await expect(
			add({
				table: 'parent_child',
				id: 'race-s-b',
				before: null,
				after: link('race-s-b', 'race-s1', 'race-s2')
			})
		).rejects.toMatchObject(conflict);
	});

	it('refuses to delete a person someone has just linked, rather than drop the link unlogged', async () => {
		await twoPeople('race-d1', 'race-d2');
		await add({
			table: 'parent_child',
			id: 'race-d1>d2',
			before: null,
			after: link('race-d1>d2', 'race-d1', 'race-d2')
		});
		// The delete was planned before the link, so it does not delete it.
		await expect(
			add({ table: 'individuals', id: 'race-d2', before: person('race-d2', 'Ben'), after: null })
		).rejects.toMatchObject(conflict);
		expect(
			await t.db.select().from(individuals).where(eq(individuals.id, 'race-d2')).get()
		).toBeDefined();
	});

	it('still deletes a person whose links the change itself deletes', async () => {
		await twoPeople('race-k1', 'race-k2');
		const kept = link('race-k1>race-k2', 'race-k1', 'race-k2');
		await add({ table: 'parent_child', id: 'race-k1>race-k2', before: null, after: kept });
		await add(
			{ table: 'parent_child', id: 'race-k1>race-k2', before: kept, after: null },
			{ table: 'individuals', id: 'race-k2', before: person('race-k2', 'Ben'), after: null }
		);
		expect(
			await t.db.select().from(individuals).where(eq(individuals.id, 'race-k2')).get()
		).toBeUndefined();
	});

	it('refuses a link to a person someone has just deleted', async () => {
		await twoPeople('race-f1', 'race-f2');
		await add({
			table: 'individuals',
			id: 'race-f2',
			before: person('race-f2', 'Ben'),
			after: null
		});
		await expect(
			add({
				table: 'parent_child',
				id: 'race-f1>f2',
				before: null,
				after: link('race-f1>f2', 'race-f1', 'race-f2')
			})
		).rejects.toMatchObject(conflict);
	});

	const citation = (id: string, subjectId: string) =>
		partialRow('citations', {
			id,
			treeId,
			subjectKind: 'person',
			subjectId,
			sortOrder: 0,
			sourceId: null,
			sourceRef: null,
			description: 'Parish register',
			page: null,
			quality: null,
			entryDateRaw: null,
			entryDateSort: null,
			entryDateSortEnd: null,
			entryDateQualifier: null,
			entryDatePrecision: null,
			entryDateCalendar: null,
			text: null,
			gedcomExtra: null,
			gedcomLayout: null,
			version: 1,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	it('refuses to delete a person someone has just cited, rather than leave the citation orphaned', async () => {
		await twoPeople('race-c1', 'race-c2');
		await add({
			table: 'citations',
			id: 'race-c-cite',
			before: null,
			after: citation('race-c-cite', 'race-c2')
		});
		await expect(
			add({ table: 'individuals', id: 'race-c2', before: person('race-c2', 'Ben'), after: null })
		).rejects.toMatchObject(conflict);
	});

	it('still deletes a person whose citations the change itself deletes', async () => {
		await twoPeople('race-e1', 'race-e2');
		const cited = citation('race-e-cite', 'race-e2');
		await add({ table: 'citations', id: 'race-e-cite', before: null, after: cited });
		await add(
			{ table: 'citations', id: 'race-e-cite', before: cited, after: null },
			{ table: 'individuals', id: 'race-e2', before: person('race-e2', 'Ben'), after: null }
		);
		expect(
			await t.db.select().from(individuals).where(eq(individuals.id, 'race-e2')).get()
		).toBeUndefined();
	});

	it('refuses a citation of a person someone has just deleted', async () => {
		await twoPeople('race-g1', 'race-g2');
		await add({
			table: 'individuals',
			id: 'race-g2',
			before: person('race-g2', 'Ben'),
			after: null
		});
		await expect(
			add({
				table: 'citations',
				id: 'race-g-cite',
				before: null,
				after: citation('race-g-cite', 'race-g2')
			})
		).rejects.toMatchObject(conflict);
	});

	it('cites a person created in the same change', async () => {
		await freshTree();
		await add(
			{
				table: 'citations',
				id: 'race-h-cite',
				before: null,
				after: citation('race-h-cite', 'race-h1')
			},
			{ table: 'individuals', id: 'race-h1', before: null, after: person('race-h1', 'Ann') }
		);
	});
});

describe('ChangeStore undo lookups', () => {
	it('finds the newest undoable change of the actor and skips changes already undone', async () => {
		await freshTree();
		const other = await createTestUser(t.db, 'other');
		const first = await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'd1', before: null, after: person('d1', 'One') }]
		});
		const second = await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'd2', before: null, after: person('d2', 'Two') }]
		});
		await store.commit({
			...base(),
			actorId: other.userId,
			ops: [{ table: 'individuals', id: 'd3', before: null, after: person('d3', 'Three') }]
		});
		expect((await store.latestUndoable(treeId, actor.userId))?.id).toBe(second!.id);

		await store.commit({
			...base(),
			kind: 'undo',
			isUndoable: false,
			revertsChangeId: second!.id,
			ops: [{ table: 'individuals', id: 'd2', before: person('d2', 'Two'), after: null }]
		});
		expect((await store.latestUndoable(treeId, actor.userId))?.id).toBe(first!.id);
	});

	it('does not let one change be reverted twice', async () => {
		await freshTree();
		const change = await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'e1', before: null, after: person('e1', 'Eve') }]
		});
		await store.commit({
			...base(),
			isUndoable: false,
			revertsChangeId: change!.id,
			ops: [{ table: 'individuals', id: 'e1', before: person('e1', 'Eve'), after: null }]
		});
		await expect(
			store.commit({
				...base(),
				isUndoable: false,
				revertsChangeId: change!.id,
				ops: [{ table: 'individuals', id: 'e9', before: null, after: person('e9', 'Nine') }]
			})
		).rejects.toMatchObject({ details: { reason: 'ALREADY_UNDONE' } });
	});

	it('reports a later change that wrote the same record, but ignores a later change that was itself undone', async () => {
		await freshTree();
		const target = await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'f1', before: null, after: person('f1', 'Fay') }]
		});
		const targetSeq = (await store.latestUndoable(treeId, actor.userId))!.seq;

		const later = await store.commit({
			...base(),
			summary: 'renamed Fay',
			ops: [
				{
					table: 'individuals',
					id: 'f1',
					before: person('f1', 'Fay'),
					after: person('f1', 'Fran', 2)
				}
			]
		});
		expect(
			await store.firstTouchedAfter(treeId, targetSeq, [{ entityType: 'person', entityId: 'f1' }])
		).toEqual({
			summary: 'renamed Fay'
		});

		await store.commit({
			...base(),
			kind: 'undo',
			isUndoable: false,
			revertsChangeId: later!.id,
			ops: [
				{
					table: 'individuals',
					id: 'f1',
					before: person('f1', 'Fran', 2),
					after: person('f1', 'Fay', 3)
				}
			]
		});
		expect(
			await store.firstTouchedAfter(treeId, targetSeq, [{ entityType: 'person', entityId: 'f1' }])
		).toBeNull();
		expect(target).not.toBeNull();
	});
});

describe('event row images and the structured date columns', () => {
	const event = (extra: Record<string, unknown> = {}) =>
		partialRow('events', {
			id: 'e1',
			treeId,
			entityType: 'INDIVIDUAL',
			entityId: 'p1',
			type: 'BIRT',
			dateRaw: 'ABT 1900',
			dateSort: '1900-01-01',
			place: null,
			description: null,
			version: 1,
			createdAt: 1_000,
			updatedAt: 1_000,
			...extra
		});

	it('carries the bounds, precision and qualifier in the inverse image, so an undo restores them', async () => {
		await freshTree();
		await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'p1', before: null, after: person('p1', 'Pat') }]
		});
		const full = event({
			dateSortEnd: '1900-12-31',
			dateQualifier: 'ABOUT',
			datePrecision: 'YEAR',
			dateCalendar: 'GREGORIAN'
		});
		const committed = await store.commit({
			...base(),
			ops: [{ table: 'events', id: 'e1', before: null, after: full }]
		});
		const stored = await t.db.select().from(events).where(eq(events.id, 'e1')).get();
		expect(stored).toMatchObject({
			dateSortEnd: '1900-12-31',
			dateQualifier: 'ABOUT',
			datePrecision: 'YEAR',
			dateCalendar: 'GREGORIAN'
		});
		const log = await t.db.select().from(changeLog).where(eq(changeLog.id, committed!.id)).get();
		expect(JSON.parse(log!.inverseJson!)[0].before).toMatchObject({
			dateSortEnd: '1900-12-31',
			dateQualifier: 'ABOUT'
		});
	});

	it('reads an image written before the columns existed as nulls, not as an error', async () => {
		await freshTree();
		await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 'p2', before: null, after: person('p2', 'Pat') }]
		});
		// A log row from before migration 0007 has no date_sort_end, date_qualifier, ...
		await store.commit({
			...base(),
			ops: [{ table: 'events', id: 'e2', before: null, after: event({ id: 'e2', entityId: 'p2' }) }]
		});
		expect(await t.db.select().from(events).where(eq(events.id, 'e2')).get()).toMatchObject({
			dateRaw: 'ABT 1900',
			dateSortEnd: null,
			dateQualifier: null,
			datePrecision: null,
			dateCalendar: null
		});
	});
});

describe('ChangeStore tree scoping', () => {
	it('leaves a row alone when an update or delete names another tree, and still applies the matching tree', async () => {
		await freshTree();
		const otherTree = await createTestTree(t.db, actor);
		await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 's1', before: null, after: person('s1', 'Sam') }]
		});
		const planned = person('s1', 'Sam');
		const renamed = { ...planned, givenName: 'Sly', version: 2 };
		// Images that claim the other tree, so they pass the single-tree check and only the SQL
		// predicates stand between the commit and a row that lives in a different tree.
		const claimed = { ...planned, treeId: otherTree };

		await expect(
			store.commit({
				...base(),
				treeId: otherTree,
				ops: [
					{ table: 'individuals', id: 's1', before: claimed, after: { ...claimed, version: 2 } }
				]
			})
		).rejects.toMatchObject({ details: { reason: 'CONCURRENT_WRITE' } });
		await expect(
			store.commit({
				...base(),
				treeId: otherTree,
				ops: [{ table: 'individuals', id: 's1', before: claimed, after: null }]
			})
		).rejects.toBeInstanceOf(ConcurrencyConflictError);

		expect(
			(await t.db.select().from(individuals).where(eq(individuals.id, 's1')).get())?.givenName
		).toBe('Sam');
		expect(
			await store.currentImages(
				[{ table: 'individuals', id: 's1', before: planned, after: null }],
				otherTree
			)
		).toEqual(new Map());
		expect((await store.listRecent(treeId, 10)).length).toBe(1);

		await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: 's1', before: planned, after: renamed }]
		});
		expect(
			(await t.db.select().from(individuals).where(eq(individuals.id, 's1')).get())?.givenName
		).toBe('Sly');
	});

	it('refuses an op whose image names a different tree, before writing anything', async () => {
		await freshTree();
		const otherTree = await createTestTree(t.db, actor);
		const stray = { ...person('s2', 'Stray'), treeId: otherTree };

		await expect(
			store.commit({
				...base(),
				ops: [{ table: 'individuals', id: 's2', before: null, after: stray }]
			})
		).rejects.toBeInstanceOf(ValidationError);
		expect(await t.db.select().from(individuals).where(eq(individuals.id, 's2'))).toEqual([]);
		expect((await store.listRecent(treeId, 10)).length).toBe(0);
	});
});

describe('ChangeStore scoping of the child tables that carry a tree_id', () => {
	// Each case seeds a parent in `treeId` and one child row of it, tree_id as the test sets it (the
	// null cast exists only to prove the column refuses it).
	const cases = [
		{
			table: 'person_names' as const,
			schema: personNames,
			seed: async (tree: string, childTree: string | null) => {
				await t.db.insert(individuals).values({ id: 'cp', treeId: tree, version: 1 });
				await t.db
					.insert(personNames)
					.values({ id: 'c1', treeId: childTree as string, personId: 'cp', givenName: 'Ann' });
			},
			edit: (row: RowImage) => ({ ...row, givenName: 'Anna', version: 2 })
		},
		{
			table: 'union_partners' as const,
			schema: unionPartners,
			seed: async (tree: string, childTree: string | null) => {
				await t.db.insert(individuals).values({ id: 'cp', treeId: tree, version: 1 });
				await t.db.insert(unions).values({ id: 'cu', treeId: tree });
				await t.db.insert(unionPartners).values({
					id: 'c1',
					treeId: childTree as string,
					unionId: 'cu',
					personId: 'cp',
					order: 0
				});
			},
			edit: (row: RowImage) => ({ ...row, order: 1 })
		},
		{
			table: 'source_repositories' as const,
			schema: sourceRepositories,
			seed: async (tree: string, childTree: string | null) => {
				await t.db.insert(sources).values({ id: 'cs', treeId: tree, title: 'S', version: 1 });
				await t.db
					.insert(sourceRepositories)
					.values({ id: 'c1', treeId: childTree as string, sourceId: 'cs', callNumber: 'A1' });
			},
			edit: (row: RowImage) => ({ ...row, callNumber: 'A2', version: 2 })
		}
	];

	for (const c of cases) {
		const imageOfChild = async () => {
			const row = await t.db.select().from(c.schema).get();
			return partialRow(c.table, toImage(c.schema, row!));
		};
		const stored = () => t.db.select().from(c.schema).get();
		// `c.table` is a union across the cases, which TypeScript cannot pair with its row type.
		const childOp = (before: RowImage | null, after: RowImage | null) =>
			({ table: c.table, id: 'c1', before, after }) as RowOp;

		it(`${c.table}: refuses an update, delete and undo lookup from another tree`, async () => {
			await t.db.delete(individuals);
			await t.db.delete(unions);
			await t.db.delete(sources);
			await freshTree();
			const otherTree = await createTestTree(t.db, actor);
			await c.seed(treeId, treeId);
			const before = await imageOfChild();
			expect(before).not.toHaveProperty('treeId');

			await expect(
				store.commit({
					...base(),
					treeId: otherTree,
					ops: [childOp(before, partialRow(c.table, c.edit(before)))]
				})
			).rejects.toBeInstanceOf(ConcurrencyConflictError);
			await expect(
				store.commit({
					...base(),
					treeId: otherTree,
					ops: [childOp(before, null)]
				})
			).rejects.toBeInstanceOf(ConcurrencyConflictError);
			expect(await stored()).toBeDefined();
			expect(await store.currentImages([childOp(before, null)], otherTree)).toEqual(new Map());
			expect((await store.currentImages([childOp(before, null)], treeId)).size).toBe(1);
		});

		it(`${c.table}: stamps the commit's tree on insert`, async () => {
			await t.db.delete(individuals);
			await t.db.delete(unions);
			await t.db.delete(sources);
			await freshTree();
			await c.seed(treeId, treeId);
			const image = await imageOfChild();
			await t.db.delete(c.schema);
			await store.commit({
				...base(),
				ops: [childOp(null, image)]
			});
			expect((await stored())?.treeId).toBe(treeId);
		});

		it(`${c.table}: refuses an insert without a tree`, async () => {
			await t.db.delete(individuals);
			await t.db.delete(unions);
			await t.db.delete(sources);
			await freshTree();
			// The store always stamps the commit's tree, so the constraint is checked on the table itself.
			await expect(c.seed(treeId, null)).rejects.toThrow();
			expect(await stored()).toBeUndefined();
		});
	}
});

describe('media row images and the file-manager columns', () => {
	const mediaRow = () =>
		partialRow('media_items', {
			id: 'm1',
			treeId,
			r2ObjectKey: `media/${treeId}/m1.png`,
			cfImageId: null,
			title: 'Portrait',
			mimeType: 'image/png',
			version: 1,
			createdAt: 1_000,
			updatedAt: 1_000
		});
	async function imageOf(id: string) {
		const row = await t.db.select().from(mediaItems).where(eq(mediaItems.id, id)).get();
		return row ? partialRow('media_items', toImage(mediaItems, row)) : null;
	}

	it('leaves sizeBytes and uploadedBy out of the image, so a pre-migration inverse still matches', async () => {
		await freshTree();
		await store.commit({
			...base(),
			ops: [{ table: 'media_items', id: 'm1', before: null, after: mediaRow() }]
		});
		const image = await imageOf('m1');
		expect(image).not.toHaveProperty('sizeBytes');
		expect(image).not.toHaveProperty('uploadedBy');
		// An inverse written before migration 0029 names only the columns that existed then.
		expect(matchesImage(image, { ...image! })).toBe(true);
	});

	it('undoes a rename of a file, using an inverse written before migration 0029', async () => {
		await freshTree();
		await store.commit({
			...base(),
			ops: [
				{
					table: 'media_items',
					id: 'm2',
					before: null,
					after: { ...mediaRow(), id: 'm2', r2ObjectKey: `media/${treeId}/m2.png` }
				}
			]
		});
		const original = (await imageOf('m2'))!;
		// A rename: version 2, one more row touch.
		const beforeMove = (await imageOf('m2'))!;
		await store.commit({
			...base(),
			ops: [
				{
					table: 'media_items',
					id: 'm2',
					before: beforeMove,
					after: { ...beforeMove, title: 'Renamed', version: Number(beforeMove.version) + 1 }
				}
			]
		});
		// The undo's inverse is the original image, as the change stored it.
		const live = (await imageOf('m2'))!;
		const rebased = rebaseInverse(
			[{ table: 'media_items', id: 'm2', before: live, after: original }],
			() => live,
			Date.now()
		);
		expect(rebased.isOk).toBe(true);
		if (!rebased.isOk) return;
		await store.commit({ ...base(), ops: rebased.ops });
		expect((await imageOf('m2'))?.title).toBe('Portrait');
	});
});

describe('fact detail columns and undo of a change logged before them', () => {
	// Migration 0031 added these; an image logged earlier has no key for any of them.
	const FACT_DETAIL_KEYS = [
		'address',
		'addressLayout',
		'classification',
		'agency',
		'phone',
		'email',
		'fax',
		'web',
		'latitude',
		'longitude',
		'placeExtra',
		'religion'
	];
	const withoutFactDetails = (image: RowImage) =>
		partialRow(
			'events',
			Object.fromEntries(Object.entries(image).filter(([key]) => !FACT_DETAIL_KEYS.includes(key)))
		);
	// The database is shared by the tests in this file, so each test names its own rows.
	let sequence = 0;
	let eventId = '';
	let personId = '';
	const eventRow = (extra: Record<string, unknown> = {}) =>
		partialRow('events', {
			id: eventId,
			treeId,
			entityType: 'INDIVIDUAL',
			entityId: personId,
			type: 'BIRT',
			dateRaw: null,
			dateSort: null,
			place: 'Leeds',
			description: null,
			version: 1,
			createdAt: 1_000,
			updatedAt: 1_000,
			...extra
		});
	async function liveImage(id: string) {
		const row = await t.db.select().from(events).where(eq(events.id, id)).get();
		return row ? partialRow('events', toImage(events, row)) : null;
	}
	async function seedEvent() {
		sequence += 1;
		eventId = `fd-event-${sequence}`;
		personId = `fd-person-${sequence}`;
		await freshTree();
		await store.commit({
			...base(),
			ops: [{ table: 'individuals', id: personId, before: null, after: person(personId, 'Pat') }]
		});
		await store.commit({
			...base(),
			ops: [{ table: 'events', id: eventId, before: null, after: eventRow() }]
		});
	}

	it('matches a live row whose new columns are null against an image that lacks them', async () => {
		await seedEvent();
		const live = (await liveImage(eventId))!;
		expect(live).toMatchObject({ address: null, religion: null, placeExtra: null });
		expect(matchesImage(live, withoutFactDetails(live))).toBe(true);
	});

	it('undoes an update logged before the columns existed, with no phantom changed fields', async () => {
		await seedEvent();
		const before = withoutFactDetails((await liveImage(eventId))!);
		const after = { ...before, place: 'Hull', version: Number(before.version) + 1 };
		await store.commit({
			...base(),
			ops: [{ table: 'events', id: eventId, before, after }]
		});
		// The undo is planned from the inverse as the old change stored it, which lacks the columns.
		const inverse = invertOps([{ table: 'events', id: eventId, before, after }]);
		const live = (await liveImage(eventId))!;
		const rebased = rebaseInverse(inverse, (table, id) => (id === eventId ? live : null), 2_000);
		expect(rebased.isOk).toBe(true);
		if (!rebased.isOk) return;
		const described = describeOps(rebased.ops, () => 'event');
		expect(described[0]!.fields.map((field) => field.field)).toEqual(['place']);
		await store.commit({ ...base(), ops: rebased.ops });
		expect((await liveImage(eventId))?.place).toBe('Leeds');
	});

	it('still refuses an undo when a fact detail was set after the change', async () => {
		await seedEvent();
		const before = withoutFactDetails((await liveImage(eventId))!);
		const after = { ...before, place: 'Hull', version: Number(before.version) + 1 };
		await store.commit({ ...base(), ops: [{ table: 'events', id: eventId, before, after }] });
		const inverse = invertOps([{ table: 'events', id: eventId, before, after }]);
		const live = (await liveImage(eventId))!;
		await store.commit({
			...base(),
			ops: [
				{
					table: 'events',
					id: eventId,
					before: live,
					after: { ...live, address: '12 High Street', version: Number(live.version) + 1 }
				}
			]
		});
		const edited = (await liveImage(eventId))!;
		const rebased = rebaseInverse(inverse, (table, id) => (id === eventId ? edited : null), 2_000);
		expect(rebased).toEqual({
			isOk: false,
			mismatch: { table: 'events', id: eventId }
		});
	});
});

describe('ChangeStore reference guards', () => {
	const conflict = { status: 409, details: { reason: 'CONCURRENT_WRITE' } };
	const add = (...ops: RowOp[]) => store.commit({ ...base(), ops });

	const unionRow = (id: string, version = 1) =>
		partialRow('unions', {
			id,
			treeId,
			status: 'active',
			xrefAliases: null,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const sourceRow = (id: string, title = 'Parish Record', version = 1) =>
		partialRow('sources', {
			id,
			treeId,
			xref: null,
			xrefAliases: null,
			title,
			author: null,
			publication: null,
			abbreviation: null,
			text: null,
			gedcomExtra: null,
			gedcomLayout: null,
			createdBy: null,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const repoRow = (id: string, name = 'County Archives', version = 1) =>
		partialRow('repositories', {
			id,
			treeId,
			xref: null,
			xrefAliases: null,
			name,
			address: null,
			gedcomExtra: null,
			gedcomLayout: null,
			createdBy: null,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const eventRow = (
		id: string,
		entityType: 'INDIVIDUAL' | 'FAMILY',
		entityId: string,
		type = 'BIRT',
		version = 1
	) =>
		partialRow('events', {
			id,
			treeId,
			entityType,
			entityId,
			type,
			dateRaw: null,
			dateSort: null,
			dateSortEnd: null,
			dateQualifier: null,
			datePrecision: null,
			dateCalendar: null,
			place: null,
			description: null,
			value: null,
			cause: null,
			age: null,
			notes: null,
			gedcomExtra: null,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const mediaItemRow = (id: string, r2ObjectKey = 'keys/item1', version = 1) =>
		partialRow('media_items', {
			id,
			treeId,
			objectId: null,
			sortOrder: null,
			gedcomPath: null,
			status: null,
			r2ObjectKey,
			cfImageId: null,
			title: 'Photo',
			mimeType: 'image/jpeg',
			medium: null,
			gedcomExtra: null,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const mediaLinkRow = (
		id: string,
		mediaId: string,
		entityId: string,
		factId: string | null = null
	) =>
		partialRow('media_links', {
			id,
			treeId,
			mediaId,
			entityId,
			factId,
			sortOrder: null,
			cropTop: null,
			cropLeft: null,
			cropHeight: null,
			cropWidth: null,
			title: null,
			gedcomExtra: null,
			createdAt: 1_000
		});

	const nameRow = (id: string, personId: string, unionId: string | null = null, version = 1) =>
		partialRow('person_names', {
			id,
			treeId,
			personId,
			type: 'birth',
			givenName: 'John',
			surname: 'Doe',
			namePrefix: null,
			nameSuffix: null,
			nickname: null,
			surnamePrefix: null,
			gedcomType: null,
			gedcomExtra: null,
			dateRaw: null,
			dateSort: null,
			dateSortEnd: null,
			dateQualifier: null,
			datePrecision: null,
			dateCalendar: null,
			unionId,
			isPreferred: true,
			order: 0,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const parentChildRow = (
		id: string,
		parentId: string,
		childId: string,
		unionId: string | null = null,
		version = 1
	) =>
		partialRow('parent_child', {
			id,
			treeId,
			parentId,
			childId,
			type: 'biological',
			status: 'active',
			unionId,
			gedcomPedi: null,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const sourceRepoRow = (
		id: string,
		sourceId: string,
		repositoryId: string | null = null,
		version = 1
	) =>
		partialRow('source_repositories', {
			id,
			treeId,
			sourceId,
			repositoryId,
			repositoryRef: null,
			callNumber: null,
			gedcomExtra: null,
			sortOrder: 0,
			version,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	const subtreeRow = (id: string, rootPersonId: string, slug = 'branch-a', version = 1) =>
		partialRow('subtree', {
			id,
			treeId,
			name: 'Branch A',
			slug,
			rootPersonId,
			position: 0,
			isPublic: false,
			version,
			createdBy: null,
			createdAt: 1_000,
			updatedAt: 1_000
		});

	describe('delete-side concurrent races', () => {
		it('refuses to delete a person when a concurrent event (INDIVIDUAL) was added', async () => {
			await freshTree();
			const p1 = person('p-del-ev', 'Peter');
			await add({ table: 'individuals', id: p1.id, before: null, after: p1 });
			const ev = eventRow('ev-p1', 'INDIVIDUAL', p1.id);
			await add({ table: 'events', id: ev.id, before: null, after: ev });

			await expect(
				add({ table: 'individuals', id: p1.id, before: p1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a person when a concurrent media_link was added', async () => {
			await freshTree();
			const p1 = person('p-del-med', 'Peter');
			const m1 = mediaItemRow('m-del-med');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'media_items', id: m1.id, before: null, after: m1 }
			);
			const link = mediaLinkRow('ml-p1', m1.id, p1.id);
			await add({ table: 'media_links', id: link.id, before: null, after: link });

			await expect(
				add({ table: 'individuals', id: p1.id, before: p1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a union when concurrent events (FAMILY) exist', async () => {
			await freshTree();
			const u1 = unionRow('u-del-ev');
			await add({ table: 'unions', id: u1.id, before: null, after: u1 });
			const ev = eventRow('ev-u1', 'FAMILY', u1.id, 'MARR');
			await add({ table: 'events', id: ev.id, before: null, after: ev });

			await expect(
				add({ table: 'unions', id: u1.id, before: u1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a union when concurrent media_links exist', async () => {
			await freshTree();
			const u1 = unionRow('u-del-med');
			const m1 = mediaItemRow('m-del-u');
			await add(
				{ table: 'unions', id: u1.id, before: null, after: u1 },
				{ table: 'media_items', id: m1.id, before: null, after: m1 }
			);
			const link = mediaLinkRow('ml-u1', m1.id, u1.id);
			await add({ table: 'media_links', id: link.id, before: null, after: link });

			await expect(
				add({ table: 'unions', id: u1.id, before: u1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a union when concurrent parent_child.unionId points to it', async () => {
			await freshTree();
			const p1 = person('pc-p1', 'Parent');
			const p2 = person('pc-c1', 'Child');
			const u1 = unionRow('u-del-pc');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'individuals', id: p2.id, before: null, after: p2 },
				{ table: 'unions', id: u1.id, before: null, after: u1 }
			);
			const pc = parentChildRow('pc-link-1', p1.id, p2.id, u1.id);
			await add({ table: 'parent_child', id: pc.id, before: null, after: pc });

			await expect(
				add({ table: 'unions', id: u1.id, before: u1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a union when concurrent person_names.unionId points to it', async () => {
			await freshTree();
			const p1 = person('pn-p1', 'Named');
			const u1 = unionRow('u-del-pn');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'unions', id: u1.id, before: null, after: u1 }
			);
			const pn = nameRow('pn-link-1', p1.id, u1.id);
			await add({ table: 'person_names', id: pn.id, before: null, after: pn });

			await expect(
				add({ table: 'unions', id: u1.id, before: u1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a source when concurrent media_links exist', async () => {
			await freshTree();
			const s1 = sourceRow('s-del-med');
			const m1 = mediaItemRow('m-del-s');
			await add(
				{ table: 'sources', id: s1.id, before: null, after: s1 },
				{ table: 'media_items', id: m1.id, before: null, after: m1 }
			);
			const link = mediaLinkRow('ml-s1', m1.id, s1.id);
			await add({ table: 'media_links', id: link.id, before: null, after: link });

			await expect(
				add({ table: 'sources', id: s1.id, before: s1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a source when concurrent source_repositories exist', async () => {
			await freshTree();
			const s1 = sourceRow('s-del-sr');
			await add({ table: 'sources', id: s1.id, before: null, after: s1 });
			const sr = sourceRepoRow('sr-link-1', s1.id);
			await add({ table: 'source_repositories', id: sr.id, before: null, after: sr });

			await expect(
				add({ table: 'sources', id: s1.id, before: s1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete a repository when concurrent source_repositories exist', async () => {
			await freshTree();
			const s1 = sourceRow('s-for-r');
			const r1 = repoRow('r-del-sr');
			await add(
				{ table: 'sources', id: s1.id, before: null, after: s1 },
				{ table: 'repositories', id: r1.id, before: null, after: r1 }
			);
			const sr = sourceRepoRow('sr-link-2', s1.id, r1.id);
			await add({ table: 'source_repositories', id: sr.id, before: null, after: sr });

			await expect(
				add({ table: 'repositories', id: r1.id, before: r1, after: null })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to delete an event when concurrent media_links point to its factId', async () => {
			await freshTree();
			const p1 = person('p-fact-ev', 'Paul');
			const ev = eventRow('ev-fact-1', 'INDIVIDUAL', p1.id);
			const m1 = mediaItemRow('m-fact-1');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'events', id: ev.id, before: null, after: ev },
				{ table: 'media_items', id: m1.id, before: null, after: m1 }
			);
			const link = mediaLinkRow('ml-fact-1', m1.id, p1.id, ev.id);
			await add({ table: 'media_links', id: link.id, before: null, after: link });

			await expect(
				add({ table: 'events', id: ev.id, before: ev, after: null })
			).rejects.toMatchObject(conflict);
		});
	});

	describe('insert-side concurrent races', () => {
		it('refuses to insert an event pointing to a deleted person or deleted union', async () => {
			await freshTree();
			const p1 = person('p-ins-ev', 'Pam');
			await add({ table: 'individuals', id: p1.id, before: null, after: p1 });
			await add({ table: 'individuals', id: p1.id, before: p1, after: null });

			const ev1 = eventRow('ev-ins-p', 'INDIVIDUAL', p1.id);
			await expect(
				add({ table: 'events', id: ev1.id, before: null, after: ev1 })
			).rejects.toMatchObject(conflict);

			const u1 = unionRow('u-ins-ev');
			await add({ table: 'unions', id: u1.id, before: null, after: u1 });
			await add({ table: 'unions', id: u1.id, before: u1, after: null });

			const ev2 = eventRow('ev-ins-u', 'FAMILY', u1.id, 'MARR');
			await expect(
				add({ table: 'events', id: ev2.id, before: null, after: ev2 })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to insert media_links pointing to a deleted entity or deleted factId', async () => {
			await freshTree();
			const p1 = person('p-ins-ml', 'Paula');
			const m1 = mediaItemRow('m-ins-ml');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'media_items', id: m1.id, before: null, after: m1 }
			);
			await add({ table: 'individuals', id: p1.id, before: p1, after: null });

			const ml1 = mediaLinkRow('ml-ins-1', m1.id, p1.id);
			await expect(
				add({ table: 'media_links', id: ml1.id, before: null, after: ml1 })
			).rejects.toMatchObject(conflict);

			// The link's fact is a row of its own, so a deleted fact is the same race under another name.
			const p2 = person('p-ins-ml2', 'Penny');
			const ev = eventRow('ev-ins-ml2', 'INDIVIDUAL', p2.id);
			await add(
				{ table: 'individuals', id: p2.id, before: null, after: p2 },
				{ table: 'events', id: ev.id, before: null, after: ev }
			);
			await add({ table: 'events', id: ev.id, before: ev, after: null });

			const ml2 = mediaLinkRow('ml-ins-2', m1.id, p2.id, ev.id);
			await expect(
				add({ table: 'media_links', id: ml2.id, before: null, after: ml2 })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to insert parent_child with unionId pointing to a deleted union', async () => {
			await freshTree();
			const p1 = person('p-pc-par', 'Father');
			const p2 = person('p-pc-ch', 'Son');
			const u1 = unionRow('u-ins-pc');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'individuals', id: p2.id, before: null, after: p2 },
				{ table: 'unions', id: u1.id, before: null, after: u1 }
			);
			await add({ table: 'unions', id: u1.id, before: u1, after: null });

			const pc = parentChildRow('pc-ins-u', p1.id, p2.id, u1.id);
			await expect(
				add({ table: 'parent_child', id: pc.id, before: null, after: pc })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to insert person_names with unionId pointing to a deleted union', async () => {
			await freshTree();
			const p1 = person('p-pn-par', 'Wife');
			const u1 = unionRow('u-ins-pn');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'unions', id: u1.id, before: null, after: u1 }
			);
			await add({ table: 'unions', id: u1.id, before: u1, after: null });

			const pn = nameRow('pn-ins-u', p1.id, u1.id);
			await expect(
				add({ table: 'person_names', id: pn.id, before: null, after: pn })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to insert source_repositories pointing to a deleted source or repository', async () => {
			await freshTree();
			const s1 = sourceRow('s-ins-sr');
			const r1 = repoRow('r-ins-sr');
			await add(
				{ table: 'sources', id: s1.id, before: null, after: s1 },
				{ table: 'repositories', id: r1.id, before: null, after: r1 }
			);

			await add({ table: 'sources', id: s1.id, before: s1, after: null });
			const sr1 = sourceRepoRow('sr-ins-1', s1.id, r1.id);
			await expect(
				add({ table: 'source_repositories', id: sr1.id, before: null, after: sr1 })
			).rejects.toMatchObject(conflict);

			const s2 = sourceRow('s-ins-sr2');
			await add({ table: 'sources', id: s2.id, before: null, after: s2 });
			await add({ table: 'repositories', id: r1.id, before: r1, after: null });

			const sr2 = sourceRepoRow('sr-ins-2', s2.id, r1.id);
			await expect(
				add({ table: 'source_repositories', id: sr2.id, before: null, after: sr2 })
			).rejects.toMatchObject(conflict);
		});

		it('refuses to insert an event with an unknown entityType', async () => {
			await freshTree();
			const p1 = person('p-unk-ev', 'Peter');
			await add({ table: 'individuals', id: p1.id, before: null, after: p1 });

			const ev = {
				...eventRow('ev-unk-1', 'INDIVIDUAL', p1.id),
				entityType: 'UNKNOWN' as unknown as 'INDIVIDUAL'
			};
			await expect(
				add({ table: 'events', id: ev.id, before: null, after: ev })
			).rejects.toMatchObject(conflict);
		});
	});

	describe('positive / same-batch tests', () => {
		it('deleting a union together with its own events, media links, and parent_child relinks in one change succeeds', async () => {
			await freshTree();
			const p1 = person('p-same-par', 'Dad');
			const p2 = person('p-same-ch', 'Kid');
			const u1 = unionRow('u-same-del');
			const m1 = mediaItemRow('m-same-del');
			await add(
				{ table: 'individuals', id: p1.id, before: null, after: p1 },
				{ table: 'individuals', id: p2.id, before: null, after: p2 },
				{ table: 'unions', id: u1.id, before: null, after: u1 },
				{ table: 'media_items', id: m1.id, before: null, after: m1 }
			);

			const ev = eventRow('ev-same-del', 'FAMILY', u1.id, 'MARR');
			const ml = mediaLinkRow('ml-same-del', m1.id, u1.id);
			const pc = parentChildRow('pc-same-del', p1.id, p2.id, u1.id);
			const pn = nameRow('pn-same-del', p1.id, u1.id);
			await add(
				{ table: 'events', id: ev.id, before: null, after: ev },
				{ table: 'media_links', id: ml.id, before: null, after: ml },
				{ table: 'parent_child', id: pc.id, before: null, after: pc },
				{ table: 'person_names', id: pn.id, before: null, after: pn }
			);

			// The partnership's own rows go with it: the fact and the file pointer are deleted, and the
			// two rows that name the partnership keep their place with the reference cleared, as
			// `destroyUnion` does.
			await expect(
				add(
					{ table: 'events', id: ev.id, before: ev, after: null },
					{ table: 'media_links', id: ml.id, before: ml, after: null },
					{
						table: 'parent_child',
						id: pc.id,
						before: pc,
						after: { ...pc, unionId: null, version: 2 }
					},
					{
						table: 'person_names',
						id: pn.id,
						before: pn,
						after: { ...pn, unionId: null, version: 2 }
					},
					{ table: 'unions', id: u1.id, before: u1, after: null }
				)
			).resolves.not.toBeNull();
		});

		it('creating a fact, media link, parent link, and source repo for records created in the same change succeeds', async () => {
			await freshTree();
			const p1 = person('p-cre-all', 'Alice');
			const p2 = person('p-cre-ch', 'Bob');
			const u1 = unionRow('u-cre-all');
			const s1 = sourceRow('s-cre-all');
			const r1 = repoRow('r-cre-all');
			const m1 = mediaItemRow('m-cre-all');

			const ev = eventRow('ev-cre-all', 'INDIVIDUAL', p1.id);
			const ml = mediaLinkRow('ml-cre-all', m1.id, p1.id, ev.id);
			const pc = parentChildRow('pc-cre-all', p1.id, p2.id, u1.id);
			const pn = nameRow('pn-cre-all', p1.id, u1.id);
			const sr = sourceRepoRow('sr-cre-all', s1.id, r1.id);

			await expect(
				add(
					{ table: 'individuals', id: p1.id, before: null, after: p1 },
					{ table: 'individuals', id: p2.id, before: null, after: p2 },
					{ table: 'unions', id: u1.id, before: null, after: u1 },
					{ table: 'sources', id: s1.id, before: null, after: s1 },
					{ table: 'repositories', id: r1.id, before: null, after: r1 },
					{ table: 'media_items', id: m1.id, before: null, after: m1 },
					{ table: 'events', id: ev.id, before: null, after: ev },
					{ table: 'media_links', id: ml.id, before: null, after: ml },
					{ table: 'parent_child', id: pc.id, before: null, after: pc },
					{ table: 'person_names', id: pn.id, before: null, after: pn },
					{ table: 'source_repositories', id: sr.id, before: null, after: sr }
				)
			).resolves.not.toBeNull();
		});

		it('deleting a person who is subtrees.root_person_id succeeds (deliberately unguarded)', async () => {
			await freshTree();
			const p1 = person('p-root-sub', 'SubRoot');
			await add({ table: 'individuals', id: p1.id, before: null, after: p1 });

			const st = subtreeRow('sub-1', p1.id);
			await add({ table: 'subtree', id: st.id, before: null, after: st });

			// The sub-tree keeps the root id: `root_person_id` has no foreign key, so a person's delete
			// may leave it, and an undo restores the person under the same id.
			await expect(
				add({ table: 'individuals', id: p1.id, before: p1, after: null })
			).resolves.not.toBeNull();

			const storedSubtree = await t.db.select().from(subtrees).where(eq(subtrees.id, st.id)).get();
			expect(storedSubtree?.rootPersonId).toBe(p1.id);
		});
	});

	describe('chunk boundary guards (>= 100 entities)', () => {
		it('linking 105 media_links across 105 distinct entities in one change succeeds under D1 bind limit', async () => {
			await freshTree();
			const people = Array.from({ length: 40 }, (_, i) => person(`p-chk-ml-${i}`, `Person${i}`));
			const unns = Array.from({ length: 35 }, (_, i) => unionRow(`u-chk-ml-${i}`));
			const srcs = Array.from({ length: 30 }, (_, i) => sourceRow(`s-chk-ml-${i}`));
			const m1 = mediaItemRow('m-chk-ml');

			await add(
				...people.map((p) => ({ table: 'individuals' as const, id: p.id, before: null, after: p })),
				...unns.map((u) => ({ table: 'unions' as const, id: u.id, before: null, after: u })),
				...srcs.map((s) => ({ table: 'sources' as const, id: s.id, before: null, after: s })),
				{ table: 'media_items' as const, id: m1.id, before: null, after: m1 }
			);

			const links: RowOp[] = [
				...people.map((p, i) => ({
					table: 'media_links' as const,
					id: `ml-chk-p-${i}`,
					before: null,
					after: mediaLinkRow(`ml-chk-p-${i}`, m1.id, p.id)
				})),
				...unns.map((u, i) => ({
					table: 'media_links' as const,
					id: `ml-chk-u-${i}`,
					before: null,
					after: mediaLinkRow(`ml-chk-u-${i}`, m1.id, u.id)
				})),
				...srcs.map((s, i) => ({
					table: 'media_links' as const,
					id: `ml-chk-s-${i}`,
					before: null,
					after: mediaLinkRow(`ml-chk-s-${i}`, m1.id, s.id)
				}))
			];

			await expect(add(...links)).resolves.not.toBeNull();
		});

		it('deleting 105 people in one change succeeds under chunked delete guards', async () => {
			await freshTree();
			const people = Array.from({ length: 105 }, (_, i) => person(`p-chk-del-${i}`, `Person${i}`));
			await add(
				...people.map((p) => ({ table: 'individuals' as const, id: p.id, before: null, after: p }))
			);

			const delOps: RowOp[] = people.map((p) => ({
				table: 'individuals' as const,
				id: p.id,
				before: p,
				after: null
			}));
			await expect(add(...delOps)).resolves.not.toBeNull();
		});

		it('inserting 105 events across 105 distinct people in one change succeeds under chunked target existence guards', async () => {
			await freshTree();
			const people = Array.from({ length: 105 }, (_, i) => person(`p-chk-ev-${i}`, `Person${i}`));
			await add(
				...people.map((p) => ({ table: 'individuals' as const, id: p.id, before: null, after: p }))
			);

			const evOps: RowOp[] = people.map((p, i) => {
				const ev = eventRow(`ev-chk-ins-${i}`, 'INDIVIDUAL', p.id);
				return { table: 'events' as const, id: ev.id, before: null, after: ev };
			});
			await expect(add(...evOps)).resolves.not.toBeNull();
		});
	});

	describe('cross-tree target rejection', () => {
		it('refuses to insert records in one tree pointing to entities in another tree', async () => {
			await freshTree();
			const otherActor = await createTestUser(t.db);
			const otherTreeId = await createTestTree(t.db, otherActor);

			const otherPerson = { ...person('p-other-1', 'OtherPerson'), treeId: otherTreeId };
			const otherUnion = { ...unionRow('u-other-1'), treeId: otherTreeId };
			const otherSource = { ...sourceRow('s-other-1'), treeId: otherTreeId };
			const otherRepo = { ...repoRow('r-other-1'), treeId: otherTreeId };
			const otherEvent = {
				...eventRow('ev-other-1', 'INDIVIDUAL', otherPerson.id),
				treeId: otherTreeId
			};

			await store.commit({
				treeId: otherTreeId,
				actorId: otherActor.userId,
				kind: 'test',
				summary: 'seed other tree',
				changes: [],
				isUndoable: true,
				ops: [
					{ table: 'individuals', id: otherPerson.id, before: null, after: otherPerson },
					{ table: 'unions', id: otherUnion.id, before: null, after: otherUnion },
					{ table: 'sources', id: otherSource.id, before: null, after: otherSource },
					{ table: 'repositories', id: otherRepo.id, before: null, after: otherRepo },
					{ table: 'events', id: otherEvent.id, before: null, after: otherEvent }
				]
			});

			const localPerson1 = person('p-local-1', 'Local1');
			const localPerson2 = person('p-local-2', 'Local2');
			const localSource = sourceRow('s-local-1');
			const localMedia = mediaItemRow('m-local-1');
			await add(
				{ table: 'individuals', id: localPerson1.id, before: null, after: localPerson1 },
				{ table: 'individuals', id: localPerson2.id, before: null, after: localPerson2 },
				{ table: 'sources', id: localSource.id, before: null, after: localSource },
				{ table: 'media_items', id: localMedia.id, before: null, after: localMedia }
			);

			// 1. event -> otherTree person (INDIVIDUAL)
			const evP = eventRow('ev-xt-p', 'INDIVIDUAL', otherPerson.id);
			await expect(
				add({ table: 'events', id: evP.id, before: null, after: evP })
			).rejects.toMatchObject(conflict);

			// 2. event -> otherTree union (FAMILY)
			const evU = eventRow('ev-xt-u', 'FAMILY', otherUnion.id, 'MARR');
			await expect(
				add({ table: 'events', id: evU.id, before: null, after: evU })
			).rejects.toMatchObject(conflict);

			// 3. media_link -> otherTree entityId
			const mlEnt = mediaLinkRow('ml-xt-ent', localMedia.id, otherPerson.id);
			await expect(
				add({ table: 'media_links', id: mlEnt.id, before: null, after: mlEnt })
			).rejects.toMatchObject(conflict);

			// 4. media_link -> otherTree factId
			const mlFact = mediaLinkRow('ml-xt-fact', localMedia.id, localPerson1.id, otherEvent.id);
			await expect(
				add({ table: 'media_links', id: mlFact.id, before: null, after: mlFact })
			).rejects.toMatchObject(conflict);

			// 5. parent_child -> otherTree unionId
			const pc = parentChildRow('pc-xt-u', localPerson1.id, localPerson2.id, otherUnion.id);
			await expect(
				add({ table: 'parent_child', id: pc.id, before: null, after: pc })
			).rejects.toMatchObject(conflict);

			// 6. person_names -> otherTree unionId
			const pn = nameRow('pn-xt-u', localPerson1.id, otherUnion.id);
			await expect(
				add({ table: 'person_names', id: pn.id, before: null, after: pn })
			).rejects.toMatchObject(conflict);

			// 7. source_repositories -> otherTree sourceId
			const srSrc = sourceRepoRow('sr-xt-src', otherSource.id, null);
			await expect(
				add({ table: 'source_repositories', id: srSrc.id, before: null, after: srSrc })
			).rejects.toMatchObject(conflict);

			// 8. source_repositories -> otherTree repositoryId
			const srRepo = sourceRepoRow('sr-xt-repo', localSource.id, otherRepo.id);
			await expect(
				add({ table: 'source_repositories', id: srRepo.id, before: null, after: srRepo })
			).rejects.toMatchObject(conflict);
		});
	});
});
