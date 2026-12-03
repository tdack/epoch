/**
 * Resumable chunked uploads to R2 (ADR-074). A session opens an R2 multipart upload; the client
 * sends each part as its own request, and complete assembles them under a key the server chose.
 * Nothing here uses the finished object: a later task imports it or turns it into a media file.
 */

import type {
	R2Bucket,
	R2Object,
	ReadableStream as WorkersReadableStream
} from '@cloudflare/workers-types';
import {
	ConcurrencyConflictError,
	NotFoundError,
	PayloadTooLargeError,
	ValidationError
} from '../domain/errors';
import type { AuthenticatedContext } from '../domain/identity';
import { sumStoredBytes } from '../media/stored-bytes';
import { UploadRepository, type UploadSessionRow } from '../repositories/upload-repository';
import { UserRepository } from '../repositories/user-repository';
import type { DbClient } from '../db';
import { requireTreeAction } from './tree-access';
import type { TreeAction } from '../auth/authorization';
import { MAX_TREE_MEDIA_BYTES } from '../../shared/media';
import {
	MAX_UPLOAD_BYTES_BY_PURPOSE,
	UPLOAD_PART_BYTES,
	UPLOAD_SESSION_TTL_SECONDS,
	expectedPartBytes,
	uploadPartCount,
	type UploadCompleteDto,
	type UploadPartDto,
	type UploadPurpose,
	type UploadSessionDto,
	type UploadSessionStateDto
} from '../../shared/uploads';

/**
 * Sessions one sweep run may close. Each costs an R2 abort and a D1 write, so this bounds a run's
 * subrequests and CPU well inside a scheduled invocation; a backlog drains over later runs.
 */
export const UPLOAD_SWEEP_BATCH_SIZE = 100;

export interface UploadSweepResult {
	/** Sessions this run closed. */
	closed: number;
	/** Of those, the ones whose R2 abort failed for a reason other than the upload being gone. */
	abortFailed: number;
}

/** The existing action checks, reused so an upload cannot be allowed to someone the feature is not. */
const ACTION_BY_PURPOSE: Record<UploadPurpose, TreeAction> = {
	gedzip_import: 'tree:import',
	media: 'media:manage'
};

export interface UploadCreateInput {
	treeId: string;
	purpose: UploadPurpose;
	fileName: string;
	contentType: string;
	totalBytes: number;
}

export interface UploadServiceOptions {
	now?: () => Date;
	/** Tests use a small part so a whole upload fits in memory; production uses `UPLOAD_PART_BYTES`. */
	partSizeBytes?: number;
}

/** Where the client sends a part. Chosen here, so it can become a signed R2 URL without a client change. */
function partUrl(sessionId: string, partNumber: number): string {
	return `/api/uploads/${sessionId}/parts/${partNumber}`;
}

function sessionDto(
	sessionId: string,
	partSizeBytes: number,
	totalBytes: number,
	expiresAt: Date
): UploadSessionDto {
	const partCount = uploadPartCount(totalBytes, partSizeBytes);
	return {
		sessionId,
		partSizeBytes,
		partCount,
		parts: Array.from({ length: partCount }, (_, i) => ({
			partNumber: i + 1,
			url: partUrl(sessionId, i + 1),
			method: 'PUT' as const
		})),
		expiresAt: expiresAt.getTime()
	};
}

/**
 * The one shape `complete` answers with, whether this call assembled the object or another request
 * holding the same parts did.
 */
function completedDto(session: UploadSessionRow): UploadCompleteDto {
	return { sessionId: session.id, r2Key: session.r2Key, totalBytes: session.totalBytes };
}

/** R2 reports a multipart upload it no longer has as "does not exist" (NoSuchUpload on the wire). */
function isMissingUploadError(err: unknown): boolean {
	return err instanceof Error && /does not exist|NoSuchUpload/i.test(err.message);
}

export class UploadService {
	private readonly uploads: UploadRepository;
	private readonly users: UserRepository;
	private readonly now: () => Date;
	private readonly partSizeBytes: number;

	constructor(
		db: DbClient,
		private readonly bucket: R2Bucket,
		options: UploadServiceOptions = {}
	) {
		this.uploads = new UploadRepository(db);
		this.users = new UserRepository(db);
		this.now = options.now ?? (() => new Date());
		this.partSizeBytes = options.partSizeBytes ?? UPLOAD_PART_BYTES;
	}

	/**
	 * The role check alone, so a route can refuse before it spends a rate-limit token on a caller
	 * who may not upload at all.
	 */
	async requireRole(
		treeId: string,
		purpose: UploadPurpose,
		context: AuthenticatedContext
	): Promise<void> {
		await requireTreeAction(this.users, treeId, context, ACTION_BY_PURPOSE[purpose]);
	}

	async create(input: UploadCreateInput, context: AuthenticatedContext): Promise<UploadSessionDto> {
		await this.requireRole(input.treeId, input.purpose, context);
		this.assertSize(input);
		const now = this.now();
		if (input.purpose === 'media') await this.requireMediaRoom(input, now);

		const sessionId = crypto.randomUUID();
		// Never derived from the file name: that is the client's, and it would put it in a path.
		const r2Key = `staging/uploads/${input.treeId}/${sessionId}`;
		const upload = await this.bucket.createMultipartUpload(r2Key);
		const expiresAt = new Date(now.getTime() + UPLOAD_SESSION_TTL_SECONDS * 1000);
		try {
			await this.uploads.insert({
				id: sessionId,
				treeId: input.treeId,
				purpose: input.purpose,
				r2Key,
				r2UploadId: upload.uploadId,
				partSizeBytes: this.partSizeBytes,
				totalBytes: input.totalBytes,
				createdBy: context.user.id,
				createdAt: now,
				expiresAt
			});
			// The check above and the insert are not atomic, so parallel creates could each pass.
			// Counting again after the insert means at least the last of them sees the others.
			if (input.purpose === 'media') await this.requireMediaRoom(input, now, true);
		} catch (err) {
			// The id never left this call, so no other request can be using this upload: it is
			// closed and aborted unconditionally, unlike `discard`, and there may be no row at all
			// when the insert itself was what failed. A D1 outage is the likeliest cause of `err`,
			// so `closeOpen` is expected to fail too: swallowing that keeps `err` and the abort.
			await this.uploads.closeOpen(sessionId, 'aborted').catch(() => undefined);
			await this.bucket
				.resumeMultipartUpload(r2Key, upload.uploadId)
				.abort()
				.catch(() => undefined);
			throw err;
		}

		return sessionDto(sessionId, this.partSizeBytes, input.totalBytes, expiresAt);
	}

	/**
	 * An open session as `create` described it, plus which parts have arrived, so a client that
	 * lost its page can carry on. Only the creator may ask: part numbers say nothing secret, but
	 * the same rule as every other call keeps one answer for "not yours" and "not there".
	 */
	async describe(sessionId: string, context: AuthenticatedContext): Promise<UploadSessionStateDto> {
		const session = await this.requireOpenSession(sessionId, context);
		return {
			...sessionDto(session.id, session.partSizeBytes, session.totalBytes, session.expiresAt),
			receivedParts: Object.keys(session.parts)
				.map(Number)
				.sort((a, b) => a - b)
		};
	}

	/**
	 * Streams one part into R2. `body` must already be sized to `contentLength` (see
	 * `fixedLengthBody`); in the Worker it is never read into memory here. Sending a part again replaces it,
	 * which is how a client retries.
	 */
	async putPart(
		sessionId: string,
		partNumber: number,
		contentLength: number | null,
		body: ReadableStream | null,
		context: AuthenticatedContext,
		/** The CRC-32 of the bytes `body` carried; asked for only once the upload has finished. */
		crc32Of?: () => number
	): Promise<UploadPartDto> {
		const session = await this.requireOpenSession(sessionId, context);
		const count = uploadPartCount(session.totalBytes, session.partSizeBytes);
		if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count)
			throw new ValidationError('That part number is not part of this upload');
		if (contentLength === null) throw new ValidationError('Content-Length is required');
		const expectedBytes = expectedPartBytes(partNumber, session.totalBytes, session.partSizeBytes);
		if (contentLength !== expectedBytes)
			throw new ValidationError(`This part must be exactly ${expectedBytes} bytes`);
		if (!body) throw new ValidationError('The part has no body');

		// Under `vite dev` this runs in Node, whose R2 binding is a proxy into workerd that refuses a
		// stream of unknown length, and only the Worker has `FixedLengthStream`; so dev buffers the
		// part, at most one part size, while the Worker streams it.
		const payload =
			typeof FixedLengthStream === 'undefined'
				? await new Response(body).arrayBuffer()
				: (body as unknown as WorkersReadableStream);
		const part = await this.bucket
			.resumeMultipartUpload(session.r2Key, session.r2UploadId)
			.uploadPart(partNumber, payload);
		await this.uploads.recordPart(session.id, partNumber, part.etag, crc32Of?.() ?? null);
		return { partNumber, etag: part.etag };
	}

	async complete(sessionId: string, context: AuthenticatedContext): Promise<UploadCompleteDto> {
		const session = await this.requireOpenSession(sessionId, context);
		const count = uploadPartCount(session.totalBytes, session.partSizeBytes);
		const parts: Array<{ partNumber: number; etag: string }> = [];
		const missing: number[] = [];
		for (let n = 1; n <= count; n++) {
			const etag = session.parts[String(n)];
			if (etag === undefined) missing.push(n);
			else parts.push({ partNumber: n, etag });
		}
		if (missing.length > 0)
			throw new ValidationError('Some parts have not been uploaded', { missingParts: missing });

		let head: R2Object | null = null;
		try {
			await this.bucket.resumeMultipartUpload(session.r2Key, session.r2UploadId).complete(parts);
		} catch {
			// Read the state and the object before discarding: a concurrent complete may have
			// assembled these parts a moment earlier and still hold the session open, so discarding
			// first would close the winner's session under it and fail both callers.
			const current = await this.uploads.find(session.id);
			if (current?.status === 'complete') return completedDto(session);
			if (current?.status !== 'open')
				throw new ConcurrencyConflictError('This upload was closed by another request');
			head = await this.bucket.head(session.r2Key);
			if (!head) {
				await this.discard(session.id, session.r2Key, session.r2UploadId);
				// That discard may have lost the close to a complete landing in between.
				const after = await this.uploads.find(session.id);
				if (after?.status === 'complete') return completedDto(session);
				throw new ValidationError('The upload could not be assembled; start it again');
			}
		}
		head ??= await this.bucket.head(session.r2Key);
		if (!head || head.size !== session.totalBytes) {
			// Already assembled, so it can no longer be aborted; the object itself goes — but only
			// when this call closed the session, since otherwise it is another request's result.
			if (await this.uploads.closeOpen(session.id, 'aborted'))
				await this.bucket.delete(session.r2Key).catch(() => undefined);
			throw new ValidationError('The uploaded file is not the size that was declared');
		}
		if (!(await this.uploads.closeOpen(session.id, 'complete'))) {
			// Lost the close to a racing request: success only if that request completed it.
			const current = await this.uploads.find(session.id);
			if (current?.status !== 'complete')
				throw new ConcurrencyConflictError('This upload was closed by another request');
		}
		return completedDto(session);
	}

	/**
	 * Closes open sessions whose expiry has passed and aborts their R2 multipart uploads, so the
	 * parts stop occupying storage. Runs from the scheduled handler; at most `limit` per call.
	 *
	 * The row is closed before R2 is asked to abort, as `discard` does, and an abort is only sent
	 * when this call made the change, so a session completed a moment earlier is left to its
	 * importer. A session whose abort fails is still closed: left open, it would sit at the head of
	 * every later run and starve the sessions behind it. The R2 lifecycle rule drops any parts R2
	 * kept, within a day.
	 */
	async sweepExpired(limit = UPLOAD_SWEEP_BATCH_SIZE): Promise<UploadSweepResult> {
		const expired = await this.uploads.findExpiredOpen(this.now(), limit);
		let closed = 0;
		let abortFailed = 0;
		for (const session of expired) {
			if (!(await this.uploads.closeOpen(session.id, 'aborted'))) continue;
			closed++;
			try {
				await this.bucket.resumeMultipartUpload(session.r2Key, session.r2UploadId).abort();
			} catch (err) {
				// An upload R2 no longer has was already assembled or aborted: the outcome we wanted.
				if (!isMissingUploadError(err)) {
					abortFailed++;
					console.error(`Could not abort upload session ${session.id}:`, err);
				}
			}
		}
		return { closed, abortFailed };
	}

	/** Idempotent: a closed session (aborted, or already complete) is left as it is. */
	async abort(sessionId: string, context: AuthenticatedContext): Promise<void> {
		const session = await this.requireOwnSession(sessionId, context);
		if (session.status !== 'open') return;
		await this.discard(session.id, session.r2Key, session.r2UploadId);
	}

	private assertSize(input: UploadCreateInput): void {
		if (input.totalBytes > MAX_UPLOAD_BYTES_BY_PURPOSE[input.purpose])
			throw new PayloadTooLargeError('This file is larger than uploads of this kind allow');
		// R2 allows 10,000 parts; the largest cap at 50 MiB a part is far below that, but a test
		// with a tiny part size is not, and refusing is cheaper than finding out at complete.
		if (uploadPartCount(input.totalBytes, this.partSizeBytes) > 10_000)
			throw new PayloadTooLargeError('This file is larger than uploads of this kind allow');
	}

	/**
	 * Throws when the tree has no room for the file on top of what is stored and what other open
	 * sessions have already reserved. `isAfterInsert` counts the new session's own bytes once, as
	 * part of the reserved total, instead of adding them again.
	 */
	private async requireMediaRoom(
		input: UploadCreateInput,
		now: Date,
		isAfterInsert = false
	): Promise<void> {
		const stored = await sumStoredBytes(this.bucket, `media/${input.treeId}/`);
		const reserved = await this.uploads.reservedBytes(input.treeId, 'media', now);
		const total = stored + reserved + (isAfterInsert ? 0 : input.totalBytes);
		if (total > MAX_TREE_MEDIA_BYTES)
			throw new PayloadTooLargeError(
				'This tree has no room for this file: its media storage is full'
			);
	}

	/** The caller's own session, or a 404 that is the same whether it is someone else's or absent. */
	private async requireOwnSession(
		sessionId: string,
		context: AuthenticatedContext
	): Promise<UploadSessionRow> {
		const session = await this.uploads.find(sessionId);
		if (!session || session.createdBy !== context.user.id) throw new NotFoundError('Upload');
		// Still holding the role: a demoted editor must not finish what they started.
		await this.requireRole(session.treeId, session.purpose, context);
		return session;
	}

	private async requireOpenSession(
		sessionId: string,
		context: AuthenticatedContext
	): Promise<UploadSessionRow> {
		const session = await this.requireOwnSession(sessionId, context);
		if (session.status !== 'open') throw new ValidationError('This upload is closed');
		if (session.expiresAt.getTime() <= this.now().getTime())
			throw new ValidationError('This upload has expired; start it again');
		return session;
	}

	/**
	 * Closes the session and drops its parts. Only the call that closed it aborts R2: a racing
	 * complete may have assembled the same object, and its caller is about to hand that on. R2
	 * failing to abort leaves parts the 7-day rule removes.
	 */
	private async discard(sessionId: string, r2Key: string, r2UploadId: string): Promise<void> {
		if (!(await this.uploads.closeOpen(sessionId, 'aborted'))) return;
		await this.bucket
			.resumeMultipartUpload(r2Key, r2UploadId)
			.abort()
			.catch(() => undefined);
	}
}
