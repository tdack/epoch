import type { R2Bucket } from '@cloudflare/workers-types';
import { eq } from 'drizzle-orm';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { individuals, importJobs, mediaItems } from '../db/schema';
import { crc32 } from '../gedcom/crc32';
import { packGedzip } from '../gedcom/gedzip';
import { FakeMediaBucket } from '../testing/fake-bucket';
import { ImportJobService } from './import-job-service';
import { STALE_IMPORT_JOB_MS } from '../repositories/import-job-repository';
import { MAX_TREE_MEDIA_BYTES } from '../../shared/media';
import {
	addTestMember,
	createTestDatabase,
	createTestTree,
	createTestUser,
	type TestDatabase
} from '../testing/d1';
import { GedcomImportWorkflow, type GedcomImportPayload } from '../workflows/import-workflow';
import { UploadRepository } from '../repositories/upload-repository';
import { GedzipImportService } from './gedzip-import-service';

// The runtime is absent under Vitest; see export-workflow.test.ts.
vi.mock('../workflows/workflow-runtime', () => ({
	WorkflowEntrypoint: class {
		env: unknown;
		constructor(_ctx: unknown, env: unknown) {
			this.env = env;
		}
	},
	NonRetryableError: class NonRetryableError extends Error {
		constructor(message: string) {
			super(message);
			this.name = 'NonRetryableError';
		}
	}
}));

// @ts-expect-error @types/node is not installed; the fixture is binary, so it is read here.
const { existsSync, readFileSync } = await import('node:fs');
const archiveUrl = new URL(
	'../../../../test/gedcom/conformance/files/maximal70.gdz',
	import.meta.url
);

/** A bucket that serves the ranged reads and `head` the zip reader makes. */
class RangeBucket extends FakeMediaBucket {
	async head(key: string) {
		return super.head(key);
	}
	async get(key: string, options?: { range?: { offset: number; length: number } }) {
		const object = this.objects.get(key);
		if (!object) return null;
		const range = options?.range;
		const bytes = range
			? object.body.slice(range.offset, range.offset + range.length)
			: object.body;
		return {
			key,
			size: object.size,
			httpEtag: '"etag"',
			httpMetadata: { contentType: object.contentType },
			customMetadata: object.customMetadata,
			uploaded: object.uploaded ?? new Date(),
			text: async () => new TextDecoder().decode(bytes),
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes);
					controller.close();
				}
			}),
			arrayBuffer: async () => bytes.slice().buffer
		};
	}
}

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});
afterAll(async () => {
	await t.dispose();
});

function recordingStep(names: string[]): WorkflowStep {
	return {
		do: async (name: string, configOrCallback: unknown, maybeCallback?: () => unknown) => {
			names.push(name);
			const callback = typeof configOrCallback === 'function' ? configOrCallback : maybeCallback;
			return (callback as () => unknown)();
		}
	} as unknown as WorkflowStep;
}

async function setup(role: 'owner' | 'editor' | 'viewer' = 'editor') {
	const owner = await createTestUser(t.db);
	const treeId = await createTestTree(t.db, owner);
	const requester = await createTestUser(t.db);
	if (role !== 'owner') await addTestMember(t.db, treeId, requester, role);
	const bucket = new RangeBucket();
	const key = `staging/uploads/${treeId}/${crypto.randomUUID()}`;
	await bucket.put(key, new Uint8Array(readFileSync(archiveUrl)));
	const jobId = crypto.randomUUID();
	const jobs = new ImportJobService(t.db);
	await jobs.create({ id: jobId, treeId, r2ObjectKey: key, createdBy: requester.userId });
	const message: GedcomImportPayload = {
		treeId,
		r2ObjectKey: key,
		mode: 'replace',
		actorId: requester.userId,
		isArchive: true
	};
	const env = { DB: t.d1, MEDIA_BUCKET: bucket as unknown as R2Bucket } as App.Platform['env'];
	const run = (names: string[] = []) =>
		new GedcomImportWorkflow({} as ExecutionContext, env).run(
			{ instanceId: jobId, payload: message } as WorkflowEvent<GedcomImportPayload>,
			recordingStep(names)
		);
	const service = new GedzipImportService(t.db, { bucket: bucket as unknown as R2Bucket });
	const files = () => t.db.select().from(mediaItems).where(eq(mediaItems.treeId, treeId));
	return {
		owner,
		requester,
		requesterId: requester.userId,
		treeId,
		key,
		jobId,
		jobs,
		bucket,
		message,
		run,
		service,
		files
	};
}

describe.skipIf(!existsSync(archiveUrl))('importing maximal70.gdz', () => {
	it('stores the media, adds the unnamed entries, and records the counts', async () => {
		const s = await setup();
		const names: string[] = [];
		const counts = await s.run(names);

		expect(names).toEqual([
			'start-job',
			'import-dataset',
			'import-media-0',
			'close-archive',
			'complete-job',
			'discard-staged'
		]);
		expect(counts.media).toEqual({
			resolved: 2,
			unresolved: 3,
			detachedAdded: 2,
			skippedByType: 1,
			overCap: 0,
			overQuota: 0,
			unreadable: 0
		});
		expect(s.bucket.objects.has(s.key)).toBe(false);
		expect(await s.jobs.status(s.jobId, s.owner.context)).toMatchObject({
			status: 'complete',
			result: { media: counts.media }
		});

		const rows = await s.files();
		const jpg = rows.find(
			(r) => r.gedcomPath === 'media/CharlotteBrontë.jpg'.replace('ë', '%C3%AB')
		)!;
		expect(jpg.status).toBeNull();
		expect(jpg.mimeType).toBe('image/jpeg');
		expect(jpg.sizeBytes).toBe(79000);
		expect(jpg.r2ObjectKey).toBe(`media/${s.treeId}/${jpg.id}.jpg`);
		const stored = s.bucket.objects.get(jpg.r2ObjectKey)!;
		expect(stored.body.byteLength).toBe(79000);
		expect(jpg.crc32).toBe(crc32(stored.body));
		expect(jpg.sha256).toBeNull();

		const mp3 = rows.find((r) => r.gedcomPath === 'media/original.mp3')!;
		expect(mp3).toMatchObject({ status: null, mimeType: 'audio/mpeg' });
		expect(mp3.r2ObjectKey.endsWith('.mp3')).toBe(true);

		// `file:` and web FILEs stay unresolved, with their placeholder keys.
		const unresolved = rows.filter((r) => r.status === 'unresolved');
		expect(unresolved).toHaveLength(3);
		expect(unresolved.every((r) => r.r2ObjectKey.startsWith('unresolved/'))).toBe(true);

		const detached = rows.filter((r) => r.gedcomPath?.startsWith('media/') && r.uploadedBy);
		expect(detached.map((r) => r.gedcomPath).sort()).toEqual([
			'media/derived.oga',
			'media/transcript.vtt'
		]);
		expect(detached.every((r) => r.status === null && r.objectId === r.id)).toBe(true);
	});

	it('changes nothing when a media step runs again', async () => {
		const s = await setup();
		await s.run();
		const before = JSON.stringify(await s.files());
		const keys = [...s.bucket.objects.keys()].sort();
		// The archive is gone after the close step; put it back as a retried step would still see it.
		await s.bucket.put(s.key, new Uint8Array(readFileSync(archiveUrl)));

		const again = await s.service.importMediaBatch(s.message, 0);

		expect(again.next).toBeNull();
		expect(again.counts).toMatchObject({ resolved: 0, detachedAdded: 0, overQuota: 0 });
		expect(JSON.stringify(await s.files())).toBe(before);
		expect([...s.bucket.objects.keys()].filter((k) => k !== s.key).sort()).toEqual(
			keys.filter((k) => k !== s.key)
		);
	});

	it('skips and counts entries when the tree has no room', async () => {
		const s = await setup();
		await s.bucket.put(`media/${s.treeId}/full`, new Uint8Array(1));
		s.bucket.objects.get(`media/${s.treeId}/full`)!.size = MAX_TREE_MEDIA_BYTES;

		const counts = await s.run();

		expect(counts.media).toMatchObject({
			resolved: 0,
			detachedAdded: 0,
			overQuota: 4,
			unresolved: 5
		});
		expect((await s.files()).filter((r) => r.status === null)).toHaveLength(0);
	});

	it('writes nothing for a requester who no longer holds tree:import', async () => {
		const s = await setup('viewer');
		const error = (await s.run().catch((e: unknown) => e)) as Error;

		expect(error.name).toBe('NonRetryableError');
		expect(await s.files()).toEqual([]);
		expect(await t.db.select().from(individuals).where(eq(individuals.treeId, s.treeId))).toEqual(
			[]
		);
		expect(s.bucket.objects.has(s.key)).toBe(false);
	});

	it('refuses a key outside the tree’s upload area', async () => {
		const s = await setup();
		await expect(
			s.service.importDataset({ ...s.message, r2ObjectKey: `media/${s.treeId}/x.jpg` })
		).rejects.toMatchObject({ status: 403 });
	});

	it('starts a session once and refuses a second start', async () => {
		const owner = await createTestUser(t.db);
		const treeId = await createTestTree(t.db, owner);
		const bucket = new RangeBucket();
		const sent: string[] = [];
		const service = new GedzipImportService(t.db, {
			bucket: bucket as unknown as R2Bucket,
			importWorkflow: { create: async ({ id }) => void sent.push(id) }
		});
		const sessionId = crypto.randomUUID();
		await new UploadRepository(t.db).insert({
			id: sessionId,
			treeId,
			purpose: 'gedzip_import',
			r2Key: `staging/uploads/${treeId}/${sessionId}`,
			r2UploadId: 'u',
			partSizeBytes: 10,
			totalBytes: 10,
			createdBy: owner.userId,
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000)
		});
		await new UploadRepository(t.db).closeOpen(sessionId, 'complete');
		const input = { mode: 'merge', shouldMergeDuplicateFamilies: false } as const;

		await expect(service.start(sessionId, input, owner.context)).resolves.toMatchObject({
			status: 'queued'
		});
		await expect(service.start(sessionId, input, owner.context)).rejects.toMatchObject({
			status: 409
		});
		expect(sent).toHaveLength(1);
	});

	it('lets a new, empty tree be renamed from the file, and refuses that for a tree with people', async () => {
		const owner = await createTestUser(t.db);
		const sent: GedcomImportPayload[] = [];
		const service = new GedzipImportService(t.db, {
			bucket: new RangeBucket() as unknown as R2Bucket,
			importWorkflow: { create: async ({ params }) => void sent.push(params) }
		});
		const completeSession = async (treeId: string) => {
			const id = crypto.randomUUID();
			const uploads = new UploadRepository(t.db);
			await uploads.insert({
				id,
				treeId,
				purpose: 'gedzip_import',
				r2Key: `staging/uploads/${treeId}/${id}`,
				r2UploadId: 'u',
				partSizeBytes: 10,
				totalBytes: 10,
				createdBy: owner.userId,
				createdAt: new Date(),
				expiresAt: new Date(Date.now() + 60_000)
			});
			await uploads.closeOpen(id, 'complete');
			return id;
		};
		const input = {
			mode: 'replace',
			shouldMergeDuplicateFamilies: false,
			isNewTree: true
		} as const;

		const empty = await createTestTree(t.db, owner);
		await service.start(await completeSession(empty), input, owner.context);
		expect(sent[0]).toMatchObject({ isTreeNameExplicit: false, createdTreeVersion: 1 });
		expect(sent[0].createdTreeName).toBeTruthy();

		const used = await createTestTree(t.db, owner);
		await t.db.insert(individuals).values({ id: crypto.randomUUID(), treeId: used });
		const usedSession = await completeSession(used);
		await expect(service.start(usedSession, input, owner.context)).rejects.toMatchObject({
			status: 400
		});
		// Refused before the claim, so the upload can still be imported without the flag.
		await expect(
			service.start(usedSession, { ...input, isNewTree: false }, owner.context)
		).resolves.toMatchObject({ status: 'queued' });
	});

	describe('previewing an upload', () => {
		async function session(role: 'owner' | 'editor' | 'viewer' = 'editor') {
			const s = await setup(role);
			const id = crypto.randomUUID();
			const key = `staging/uploads/${s.treeId}/${id}`;
			await s.bucket.put(key, new Uint8Array(readFileSync(archiveUrl)));
			const uploads = new UploadRepository(t.db);
			await uploads.insert({
				id,
				treeId: s.treeId,
				purpose: 'gedzip_import',
				r2Key: key,
				r2UploadId: 'u',
				partSizeBytes: 10,
				totalBytes: 10,
				createdBy: s.requesterId,
				createdAt: new Date(),
				expiresAt: new Date(Date.now() + 60_000)
			});
			await uploads.closeOpen(id, 'complete');
			return { ...s, id, previewKey: key };
		}

		it('reports the media before anything is written', async () => {
			const s = await session();
			const out = await s.service.preview(s.id, s.requester.context);

			expect(out.media).toMatchObject({
				resolvableFiles: 2,
				unresolvedFiles: 3,
				extraEntries: 2,
				skippedByType: 1,
				overCap: 0,
				quotaRemainingBytes: MAX_TREE_MEDIA_BYTES
			});
			expect(out.media.entryCount).toBe(4);
			expect(out.media.totalBytes).toBeGreaterThan(79000);
			expect(out.incoming.individuals).toBeGreaterThan(0);
			expect(await s.files()).toEqual([]);
			expect(s.bucket.objects.has(s.previewKey)).toBe(true);
		});

		it('refuses a viewer, another user, and a missing session', async () => {
			const viewer = await session('viewer');
			await expect(
				viewer.service.preview(viewer.id, viewer.requester.context)
			).rejects.toMatchObject({ status: 403 });
			const s = await session();
			const other = await createTestUser(t.db);
			await expect(s.service.preview(s.id, other.context)).rejects.toMatchObject({ status: 404 });
			await expect(
				s.service.preview(crypto.randomUUID(), s.requester.context)
			).rejects.toMatchObject({ status: 404 });
		});

		it('answers 409 once the upload has been imported', async () => {
			const s = await session();
			await new UploadRepository(t.db).claimForImport(s.id);
			await expect(s.service.preview(s.id, s.requester.context)).rejects.toMatchObject({
				status: 409
			});
		});
	});

	it('records media progress on the job while it runs', async () => {
		const s = await setup();
		await s.jobs.start(s.jobId);
		await s.jobs.progress(s.jobId, 3, 9);
		expect(await s.jobs.status(s.jobId, s.owner.context)).toEqual({
			status: 'running',
			progress: { done: 3, total: 9 }
		});
		await s.run();
		const done = await s.jobs.status(s.jobId, s.owner.context);
		expect(done.status).toBe('complete');
		expect(done.progress).toBeUndefined();
	});
});

/**
 * The same paths against an archive built in memory, so they also run where the conformance fixture
 * cannot be read (inside workerd, its files are not on the test's filesystem).
 */
describe('importing an archive built in memory', () => {
	const FILE = '0 HEAD\n0 @I1@ INN\n0 TRLR';

	async function archiveSetup() {
		const owner = await createTestUser(t.db);
		const treeId = await createTestTree(t.db, owner);
		const bucket = new RangeBucket();
		const key = `staging/uploads/${treeId}/${crypto.randomUUID()}`;
		await bucket.put(key, packGedzip('0 HEAD\n0 @I1@ INDI\n1 NAME Ann /Fox/\n0 TRLR'));
		const jobId = crypto.randomUUID();
		const jobs = new ImportJobService(t.db);
		await jobs.create({ id: jobId, treeId, r2ObjectKey: key, createdBy: owner.userId });
		const message: GedcomImportPayload = {
			treeId,
			r2ObjectKey: key,
			mode: 'replace',
			actorId: owner.userId,
			isArchive: true
		};
		return {
			owner,
			treeId,
			key,
			jobId,
			jobs,
			bucket,
			message,
			service: new GedzipImportService(t.db, {
				bucket: bucket as unknown as R2Bucket,
				importWorkflow: { create: async () => {} }
			})
		};
	}

	it('answers the committed counts when the dataset step runs again, without replacing twice', async () => {
		const s = await archiveSetup();
		await s.jobs.start(s.jobId);
		const first = await s.service.importDataset(s.message, s.jobId);
		const people = () =>
			t.db.select().from(individuals).where(eq(individuals.treeId, s.treeId)).all();
		// An edit made after the import, which a second replace would wipe.
		await t.db.insert(individuals).values({ id: crypto.randomUUID(), treeId: s.treeId });
		// The archive is gone by then; a retry must still answer from the job.
		await s.bucket.delete(s.key);

		expect(await s.service.importDataset(s.message, s.jobId)).toEqual(first);
		expect(await s.jobs.datasetResult(s.jobId)).toEqual(first);
		expect(await people()).toHaveLength(first.individualsCount + 1);
	});

	it('answers the committed counts on a retried workflow run, with the archive gone', async () => {
		const s = await archiveSetup();
		const env = { DB: t.d1, MEDIA_BUCKET: s.bucket as unknown as R2Bucket } as App.Platform['env'];
		const run = () =>
			new GedcomImportWorkflow({} as ExecutionContext, env).run(
				{ instanceId: s.jobId, payload: s.message } as WorkflowEvent<GedcomImportPayload>,
				recordingStep([])
			);
		const people = () =>
			t.db.select().from(individuals).where(eq(individuals.treeId, s.treeId)).all();

		const first = await run();
		// A lost response: the rows and their marker written, the job never marked complete.
		await t.db
			.update(importJobs)
			.set({ status: 'running', result: null })
			.where(eq(importJobs.id, s.jobId));
		await s.bucket.put(s.key, packGedzip('0 HEAD\n0 @I9@ INDI\n1 NAME Solo /Fox/\n0 TRLR'));

		expect(await run()).toMatchObject(first);
		expect(await people()).toHaveLength(first.individualsCount);
	});

	it('writes nothing when the job was expired before the dataset step ran', async () => {
		const s = await archiveSetup();
		await s.jobs.create(
			{
				id: crypto.randomUUID(),
				treeId: s.treeId,
				r2ObjectKey: 'inline',
				createdBy: s.owner.userId,
				status: 'running'
			},
			new Date(Date.now() + STALE_IMPORT_JOB_MS + 1000)
		);

		await expect(s.service.importDataset(s.message, s.jobId)).rejects.toMatchObject({
			status: 409
		});
		expect(
			await t.db.select().from(individuals).where(eq(individuals.treeId, s.treeId))
		).toHaveLength(0);
		expect(await s.jobs.datasetResult(s.jobId)).toBeNull();
	});

	it('refuses a start on a tree another import holds, without spending the upload', async () => {
		const s = await archiveSetup();
		// A second, finished upload on the same, now busy, tree.
		const uploads = new UploadRepository(t.db);
		const sessionId = crypto.randomUUID();
		const key = `staging/uploads/${s.treeId}/${sessionId}`;
		await s.bucket.put(key, packGedzip(FILE));
		await uploads.insert({
			id: sessionId,
			treeId: s.treeId,
			purpose: 'gedzip_import',
			r2Key: key,
			r2UploadId: 'u',
			partSizeBytes: 10,
			totalBytes: 10,
			createdBy: s.owner.userId,
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000)
		});
		await uploads.closeOpen(sessionId, 'complete');
		const input = { mode: 'replace', shouldMergeDuplicateFamilies: false } as const;

		await expect(s.service.start(sessionId, input, s.owner.context)).rejects.toMatchObject({
			status: 409
		});
		// Untouched, so the user can start it once the other import ends.
		expect((await uploads.find(sessionId))?.status).toBe('complete');
		expect(s.bucket.objects.has(key)).toBe(true);
	});
});
