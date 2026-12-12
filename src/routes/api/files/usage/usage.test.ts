import type { R2Bucket } from '@cloudflare/workers-types';
import type { RequestEvent } from '@sveltejs/kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	addTestMember,
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestActor,
	type TestDatabase
} from '#lib/server/testing/d1.js';
import { FakeMediaBucket } from '#lib/server/testing/fake-bucket.js';
import { GET } from './+server.js';

/** An R2 bucket that counts `list` calls, which is what the endpoint's cost is. */
class CountingBucket extends FakeMediaBucket {
	lists = 0;

	async list(options: { prefix?: string; cursor?: string } = {}) {
		this.lists++;
		return super.list(options);
	}
}

let t: TestDatabase;
let editor: TestActor;
let treeId: string;
let bucket: CountingBucket;

beforeAll(async () => {
	t = await createTestDatabase();
	const owner = await createTestUser(t.db, 'owner');
	editor = await createTestUser(t.db, 'editor');
	treeId = await createTestTree(t.db, owner);
	await addTestMember(t.db, treeId, editor, 'editor');
	bucket = new CountingBucket();
	bucket.objects.set(`media/${treeId}/a/one.png`, { body: new Uint8Array(0), size: 4_096 });
}, 60_000);

afterAll(async () => {
	await t.dispose();
});

function request(actor: TestActor, url = 'http://localhost/api/files/usage') {
	return {
		request: new Request(url, { method: 'GET' }),
		url: new URL(url),
		params: {},
		locals: { user: { ...actor.context.user }, correlationId: actor.context.correlationId },
		platform: { env: { DB: t.d1, MEDIA_BUCKET: bucket as unknown as R2Bucket } }
	} as unknown as RequestEvent;
}

describe('GET /api/files/usage', () => {
	it('lists R2 once for identical requests inside the cache window', async () => {
		const before = bucket.lists;
		const first = await GET(request(editor));
		const second = await GET(request(editor));
		expect(first.status).toBe(200);
		expect(await second.json()).toEqual(await first.json());
		expect(bucket.lists - before).toBe(1);
	});

	it('spends no listing on a member who can manage no tree', async () => {
		const viewer = await createTestUser(t.db, 'viewer');
		const before = bucket.lists;
		const response = await GET(request(viewer));
		expect(await response.json()).toEqual({ trees: [], installBytes: null });
		expect(bucket.lists - before).toBe(0);
	});
});
