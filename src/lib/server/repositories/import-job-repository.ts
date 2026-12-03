import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DbClient } from '../db';
import { importJobs } from '../db/schema';
import { ConcurrencyConflictError } from '../domain/errors';

export type ImportJobStatus = 'pending' | 'running' | 'complete' | 'failed';

/**
 * How long an active job may go without touching `updated_at` before a new import may take the
 * tree. An archive import beats on every media batch; a `.ged` import beats at its start and at
 * its own write, so a long one must finish inside this window or a competing start expires it.
 * A job whose instance died stops being a lock rather than blocking the tree for good.
 */
export const STALE_IMPORT_JOB_MS = 15 * 60 * 1000;

/** What a caller is told when another import holds the tree; the 409 repeats it. */
const ACTIVE_IMPORT_CONFLICT =
	'This tree already has an import running. Wait for it to finish, then try again.';

export interface ImportJobRow {
	id: string;
	treeId: string;
	r2ObjectKey: string;
	status: ImportJobStatus;
	/** JSON counts; null until the run completes. */
	result: string | null;
	/** JSON counts the dataset write committed, in the same batch as the rows it describes. */
	datasetResult: string | null;
	error: string | null;
	createdBy: string | null;
}

export interface NewImportJob {
	id: string;
	treeId: string;
	r2ObjectKey: string;
	createdBy: string;
	/** A synchronous import holds the tree while its request runs; the default is `pending`. */
	status?: 'pending' | 'running';
}

/** The `import_job` rows: one per large import, read back by the client that started it. */
export class ImportJobRepository {
	constructor(private db: DbClient) {}

	/**
	 * Starts a job, which also takes the tree's import lock: the partial unique index on `tree_id`
	 * allows one active row per tree. An active job whose heartbeat is older than
	 * `STALE_IMPORT_JOB_MS` is failed in the same batch, so an instance that died does not hold the
	 * tree forever.
	 */
	async create(job: NewImportJob, now: Date = new Date()): Promise<void> {
		const staleBefore = Math.floor((now.getTime() - STALE_IMPORT_JOB_MS) / 1000);
		const expireStale = this.db
			.update(importJobs)
			.set({ status: 'failed', error: 'The previous import stopped responding.', updatedAt: now })
			.where(
				and(
					eq(importJobs.treeId, job.treeId),
					inArray(importJobs.status, ['pending', 'running']),
					// A row with neither timestamp cannot prove it is alive, so it counts as stale. Seconds,
					// because a timestamp column is an integer here and D1 will not bind a Date to one.
					sql`coalesce(${importJobs.updatedAt}, ${importJobs.createdAt}, 0) <= ${staleBefore}`
				)
			);
		const insert = this.db.insert(importJobs).values({
			...job,
			status: job.status ?? 'pending',
			createdAt: now,
			updatedAt: now
		});
		try {
			await this.db.batch([expireStale, insert]);
		} catch (err) {
			// The index is the last word: a live import on this tree still holds it.
			if (/UNIQUE constraint failed: import_job\.tree_id/i.test(`${(err as Error)?.message}`)) {
				throw new ConcurrencyConflictError(ACTIVE_IMPORT_CONFLICT, { reason: 'IMPORT_RUNNING' });
			}
			throw err;
		}
	}

	async find(id: string): Promise<ImportJobRow | null> {
		const row = await this.db.select().from(importJobs).where(eq(importJobs.id, id)).get();
		return row ?? null;
	}

	/**
	 * Only a job that has not ended moves to running: a retried start must not reopen a finished
	 * job, and a late write must not undo `failed`.
	 */
	async markRunning(id: string): Promise<void> {
		await this.db
			.update(importJobs)
			.set({ status: 'running', updatedAt: new Date() })
			.where(and(eq(importJobs.id, id), inArray(importJobs.status, ['pending', 'running'])));
	}

	/**
	 * Progress rides in `result` while the job runs (a migration for two numbers is not worth it);
	 * `complete` overwrites it, and `status` only reads it as progress before then.
	 */
	async setProgress(id: string, progressJson: string): Promise<void> {
		await this.db
			.update(importJobs)
			.set({ result: progressJson, updatedAt: new Date() })
			.where(and(eq(importJobs.id, id), eq(importJobs.status, 'running')));
	}

	async complete(id: string, resultJson: string): Promise<void> {
		await this.db
			.update(importJobs)
			.set({ status: 'complete', result: resultJson, error: null, updatedAt: new Date() })
			.where(eq(importJobs.id, id));
	}

	async fail(id: string, error: string): Promise<void> {
		await this.db
			.update(importJobs)
			.set({ status: 'failed', error, updatedAt: new Date() })
			// A job that completed stays complete: a failure recorded after the fact would lie.
			.where(and(eq(importJobs.id, id), inArray(importJobs.status, ['pending', 'running'])));
	}
}
