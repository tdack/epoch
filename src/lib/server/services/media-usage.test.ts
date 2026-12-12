import type { R2Bucket } from '@cloudflare/workers-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	addTestMember,
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestActor,
	type TestDatabase
} from '../testing/d1';
import { FakeMediaBucket } from '../testing/fake-bucket';
import { MediaService } from './media-service';

/** An R2 bucket that counts `list` calls, so a test can prove a request spent none. */
class CountingBucket extends FakeMediaBucket {
	lists = 0;

	async list(options: { prefix?: string; cursor?: string } = {}) {
		this.lists++;
		return super.list(options);
	}
}

let t: TestDatabase;
let treeId: string;
let owner: TestActor;
let editor: TestActor;
let viewer: TestActor;
let treeOfViewerOnly: string;
let bucket: CountingBucket;

beforeAll(async () => {
	t = await createTestDatabase();
	owner = await createTestUser(t.db, 'owner');
	editor = await createTestUser(t.db, 'editor');
	viewer = await createTestUser(t.db, 'viewer');
	const stranger = await createTestUser(t.db, 'stranger');
	treeId = await createTestTree(t.db, owner);
	await addTestMember(t.db, treeId, editor, 'editor');
	// A viewer's role cannot manage media, so this tree shows them no figure.
	await addTestMember(t.db, treeId, viewer, 'viewer');
	// A tree the viewer does not stand in at all.
	treeOfViewerOnly = await createTestTree(t.db, stranger);
}, 60_000);

afterAll(async () => {
	await t.dispose();
});

function bucketWithBytes(): CountingBucket {
	bucket = new CountingBucket();
	bucket.objects.set(`media/${treeId}/a/one.png`, { body: new Uint8Array(0), size: 1_234 });
	return bucket;
}

describe('MediaService.usage', () => {
	it('reports per-tree and install bytes to the editor who may manage the tree', async () => {
		bucket = bucketWithBytes();
		const usage = await new MediaService(t.db).usage(editor.context, bucket as unknown as R2Bucket);
		expect(usage.trees).toEqual([
			{ treeId, treeName: expect.any(String), storedBytes: 1_234, limitBytes: expect.any(Number) }
		]);
		expect(usage.installBytes).toBeNull();
		expect(bucket.lists).toBeGreaterThan(0);
	});

	it('lists nothing for a caller with no manageable tree', async () => {
		bucket = bucketWithBytes();
		const usage = await new MediaService(t.db).usage(viewer.context, bucket as unknown as R2Bucket);
		expect(usage).toEqual({ trees: [], installBytes: null });
		expect(bucket.lists).toBe(0);
	});

	it('lists nothing for a caller narrowing to a tree they cannot manage', async () => {
		bucket = bucketWithBytes();
		await new MediaService(t.db).usage(
			viewer.context,
			bucket as unknown as R2Bucket,
			treeOfViewerOnly
		);
		expect(bucket.lists).toBe(0);
	});

	it('lists nothing for a signed-in user who belongs to no tree at all', async () => {
		bucket = bucketWithBytes();
		const lonely = await createTestUser(t.db, 'lonely');
		expect(
			await new MediaService(t.db).usage(lonely.context, bucket as unknown as R2Bucket)
		).toEqual({
			trees: [],
			installBytes: null
		});
		expect(bucket.lists).toBe(0);
	});

	it('still lists for the install owner, who always has an install total to show', async () => {
		bucket = bucketWithBytes();
		const installOwner = {
			...viewer.context,
			user: { ...viewer.context.user, isInstallOwner: true }
		};
		const usage = await new MediaService(t.db).usage(
			installOwner,
			bucket as unknown as R2Bucket,
			treeOfViewerOnly
		);
		expect(usage.installBytes).toBe(1_234);
		expect(bucket.lists).toBeGreaterThan(0);
	});
});
