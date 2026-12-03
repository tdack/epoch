/**
 * Deleting a tree (TreeService.deleteTree) over a real database and the fake bucket: the rows go
 * first, the tree's own objects go with them, and no other tree's objects are touched.
 */

import type { R2Bucket } from '@cloudflare/workers-types';
import { eq, is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as schema from '../db/schema';
import {
	citations,
	events,
	individuals,
	mediaItems,
	noteAttachments,
	notes,
	parentChild,
	placeLocations,
	places,
	sources,
	trees,
	unions
} from '../db/schema';
import { UnauthorizedError } from '../domain/errors';
import { ChangeStore } from '../repositories/change-store';
import {
	addTestMember,
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestActor,
	type TestDatabase
} from '../testing/d1';
import { FakeMediaBucket } from '../testing/fake-bucket';
import { TreeService } from './tree-service';

let t: TestDatabase;
let owner: TestActor;
let editor: TestActor;
beforeAll(async () => {
	t = await createTestDatabase();
	owner = await createTestUser(t.db, 'owner');
	editor = await createTestUser(t.db, 'editor');
}, 60_000);
afterAll(async () => {
	await t.dispose();
});

/** A tree with a file, a queued import and a neighbour's objects under look-alike prefixes. */
async function seededTree(bucket: FakeMediaBucket) {
	const treeId = await createTestTree(t.db, owner);
	const otherTreeId = await createTestTree(t.db, owner);
	await addTestMember(t.db, treeId, editor, 'editor');
	const keys = [
		`media/${treeId}/file.png`,
		`media/${treeId}/legacy-entity/old.png`,
		`staging/gedcom-${treeId}-1700000000000-abc.ged`
	];
	const kept = [
		`media/${treeId}x/not-ours.png`,
		`media/${otherTreeId}/theirs.png`,
		`staging/gedcom-${otherTreeId}-1700000000000-def.ged`,
		`staging/gedcom-${treeId}-notes.txt`
	];
	for (const key of [...keys, ...kept]) await bucket.put(key, new Uint8Array([1]));
	return { treeId, keys, kept };
}

const remaining = (bucket: FakeMediaBucket) => [...bucket.objects.keys()].sort();

describe('deleting a tree and its stored files', () => {
	it('removes the tree rows and every object under its prefixes, and nothing else', async () => {
		const bucket = new FakeMediaBucket();
		const { treeId, kept } = await seededTree(bucket);

		await new TreeService(t.db).deleteTree(treeId, owner.context, bucket as unknown as R2Bucket);

		expect(await t.db.select().from(trees).where(eq(trees.id, treeId))).toEqual([]);
		expect(remaining(bucket)).toEqual([...kept].sort());
	});

	it('removes a tree whose places, sources and notes are linked from other rows', async () => {
		const bucket = new FakeMediaBucket();
		const treeId = await createTestTree(t.db, owner);
		const [personId, placeId, sourceId, noteId] = [
			crypto.randomUUID(),
			crypto.randomUUID(),
			crypto.randomUUID(),
			crypto.randomUUID()
		];
		await t.db.insert(individuals).values({ id: personId, treeId });
		await t.db.insert(places).values({ id: placeId, treeId, nameKey: 'bristol' });
		await t.db.insert(placeLocations).values({
			id: placeId,
			treeId,
			status: 'confirmed',
			source: 'manual'
		});
		await t.db.insert(sources).values({ id: sourceId, treeId });
		await t.db.insert(citations).values({
			id: crypto.randomUUID(),
			treeId,
			subjectKind: 'person',
			subjectId: personId,
			sourceId
		});
		await t.db.insert(notes).values({ id: noteId, treeId });
		await t.db.insert(noteAttachments).values({
			id: crypto.randomUUID(),
			treeId,
			subjectKind: 'person',
			subjectId: personId,
			noteId
		});

		await new TreeService(t.db).deleteTree(treeId, owner.context, bucket as unknown as R2Bucket);

		expect(await t.db.select().from(trees).where(eq(trees.id, treeId))).toEqual([]);
		expect(await t.db.select().from(places).where(eq(places.treeId, treeId))).toEqual([]);
		expect(
			await t.db.select().from(placeLocations).where(eq(placeLocations.treeId, treeId))
		).toEqual([]);
		expect(await t.db.select().from(sources).where(eq(sources.treeId, treeId))).toEqual([]);
		expect(await t.db.select().from(citations).where(eq(citations.treeId, treeId))).toEqual([]);
		expect(await t.db.select().from(notes).where(eq(notes.treeId, treeId))).toEqual([]);
		expect(
			await t.db.select().from(noteAttachments).where(eq(noteAttachments.treeId, treeId))
		).toEqual([]);
	});

	it('deletes the rows before it lists or deletes any object', async () => {
		const bucket = new FakeMediaBucket();
		const { treeId } = await seededTree(bucket);
		let isRowGoneWhenSwept: boolean | null = null;
		const list = bucket.list.bind(bucket);
		bucket.list = async (options) => {
			isRowGoneWhenSwept =
				(await t.db.select().from(trees).where(eq(trees.id, treeId))).length === 0;
			return list(options);
		};

		await new TreeService(t.db).deleteTree(treeId, owner.context, bucket as unknown as R2Bucket);
		expect(isRowGoneWhenSwept).toBe(true);
	});

	it('deletes in batches of at most 1,000 keys, across listing pages', async () => {
		const bucket = new FakeMediaBucket(7);
		const treeId = await createTestTree(t.db, owner);
		for (let i = 0; i < 2_503; i++) {
			bucket.objects.set(`media/${treeId}/bulk/${i}.png`, { body: new Uint8Array(0), size: 1 });
		}
		bucket.objects.set(`staging/gedcom-${treeId}-bulk.ged`, { body: new Uint8Array(0), size: 1 });

		await new TreeService(t.db).deleteTree(treeId, owner.context, bucket as unknown as R2Bucket);

		expect(bucket.objects.size).toBe(0);
		expect(bucket.deleteBatches.length).toBeGreaterThan(1);
		expect(Math.max(...bucket.deleteBatches)).toBeLessThanOrEqual(1000);
	});

	it('still deletes the tree when the sweep fails, and says so in the log', async () => {
		const treeId = await createTestTree(t.db, owner);
		const broken = {
			list: () => Promise.reject(new Error('R2 unavailable')),
			delete: () => Promise.reject(new Error('R2 unavailable'))
		} as unknown as R2Bucket;
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		await expect(
			new TreeService(t.db).deleteTree(treeId, owner.context, broken)
		).resolves.toBeUndefined();

		expect(await t.db.select().from(trees).where(eq(trees.id, treeId))).toEqual([]);
		expect(log).toHaveBeenCalledWith(
			expect.stringContaining('left stored files behind'),
			expect.objectContaining({ treeId })
		);
		log.mockRestore();
	});

	it('is the owner alone who may delete, and a refused delete touches no object', async () => {
		const bucket = new FakeMediaBucket();
		const { treeId, keys, kept } = await seededTree(bucket);
		const before = remaining(bucket);

		await expect(
			new TreeService(t.db).deleteTree(treeId, editor.context, bucket as unknown as R2Bucket)
		).rejects.toBeInstanceOf(UnauthorizedError);

		expect(remaining(bucket)).toEqual(before);
		expect(before).toEqual([...keys, ...kept].sort());
		expect(await t.db.select().from(trees).where(eq(trees.id, treeId))).toHaveLength(1);
	});
});

describe('counting what deleting a tree would erase', () => {
	it('counts each kind of row in the tree, and only those, as loading them would', async () => {
		const treeId = await createTestTree(t.db, owner);
		const otherTreeId = await createTestTree(t.db, owner);
		const [mother, father, child] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
		const unionId = crypto.randomUUID();
		await t.db.insert(individuals).values([
			{ id: mother, treeId },
			{ id: father, treeId },
			{ id: child, treeId }
		]);
		await t.db.insert(unions).values({ id: unionId, treeId, status: 'active' });
		await t.db.insert(parentChild).values({
			id: crypto.randomUUID(),
			treeId,
			parentId: mother,
			childId: child,
			type: 'biological',
			status: 'active',
			unionId
		});
		await t.db.insert(events).values([
			{ id: crypto.randomUUID(), treeId, entityType: 'INDIVIDUAL', entityId: child, type: 'BIRT' },
			{ id: crypto.randomUUID(), treeId, entityType: 'FAMILY', entityId: unionId, type: 'MARR' }
		]);
		await t.db.insert(mediaItems).values({
			id: crypto.randomUUID(),
			treeId,
			r2ObjectKey: `media/${treeId}/photo.jpg`,
			mimeType: 'image/jpeg'
		});
		// A neighbour's rows must not be counted under this tree.
		await t.db.insert(individuals).values({ id: crypto.randomUUID(), treeId: otherTreeId });

		const counts = await new TreeService(t.db).previewDeleteTree(treeId, owner.context);
		const rows = await new ChangeStore(t.db).loadRows(treeId);

		expect(counts).toEqual({ people: 3, unions: 1, links: 1, events: 2, media: 1 });
		expect(counts).toEqual({
			people: rows.individuals.length,
			unions: rows.unions.length,
			links: rows.parentChild.length,
			events: rows.events.length,
			media: rows.mediaItems.length
		});
	});
});

describe('the schema lets a tree be deleted', () => {
	/**
	 * Warden control c2. A bare `DELETE FROM trees` must not depend on the order SQLite applies its
	 * cascades, so every key into a tree-owned table has to cascade, null out, or have its rows
	 * emptied first by `TreeRepository.delete`. A new `NO ACTION` key fails here rather than in
	 * production (audit High #1).
	 */
	it('gives every key into a tree-owned table a cascade, a null, or a pre-delete', () => {
		const configs: ReturnType<typeof getTableConfig>[] = [];
		for (const value of Object.values(schema)) {
			if (!is(value, SQLiteTable)) continue;
			configs.push(getTableConfig(value));
		}
		// The pre-delete list in `TreeRepository.delete`, in the order it deletes them.
		const isPreDeleted = new Set(['note_attachments', 'citations', 'place_locations']);

		const treeOwned = new Set(['trees']);
		for (const config of configs) {
			const hasKeyToTrees = config.foreignKeys.some(
				(fk) => getTableConfig(fk.reference().foreignTable).name === 'trees'
			);
			if (config.columns.some((column) => column.name === 'tree_id') || hasKeyToTrees)
				treeOwned.add(config.name);
		}

		const violations: string[] = [];
		for (const config of configs) {
			for (const fk of config.foreignKeys) {
				const target = getTableConfig(fk.reference().foreignTable).name;
				if (!treeOwned.has(target)) continue;
				const isCleared = fk.onDelete === 'cascade' || fk.onDelete === 'set null';
				if (!isCleared && !isPreDeleted.has(config.name)) {
					const columns = fk
						.reference()
						.columns.map((column) => column.name)
						.join(', ');
					violations.push(
						`${config.name}(${columns}) → ${target} is ${fk.onDelete ?? 'no action'}; ` +
							'add it to TreeRepository.delete or give the key an action'
					);
				}
			}
		}

		expect(violations).toEqual([]);
	});
});
