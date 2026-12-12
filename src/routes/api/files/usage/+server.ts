import type { FileUsageResponse } from '#lib/shared/api-contracts.js';
import { apiHandler } from '#lib/server/http/handler.js';
import { cachedUsage, createUsageCache } from '#lib/server/http/usage-cache.js';
import { MediaService } from '#lib/server/services/media-service.js';
import { fileTreeQuerySchema } from '#lib/server/validation/schemas.js';
import { BindingUnavailableError } from '#lib/server/domain/errors.js';

/** One caller's cached figures, shared by the endpoint's requests for a few seconds. */
const usageCache = createUsageCache<FileUsageResponse>();

/**
 * How much media storage the caller can see: per tree for editors and above, and the install total
 * for the install owner. Read from R2, the same figure the upload quota is enforced against, which
 * costs a full `list` per call, so the answer is cached briefly per caller (the page reloads it after
 * every file change, and R2 bills each listing). The cache key holds the tree the caller narrowed
 * to, and the caller's id keeps one member's answer from being served to another.
 */
export const GET = apiHandler(
	{ failure: 'Failed to read media storage use', query: fileTreeQuerySchema },
	({ db, ctx, event, query }): Promise<FileUsageResponse> => {
		const bucket = event.platform?.env?.MEDIA_BUCKET;
		if (!bucket) throw new BindingUnavailableError('MEDIA_BUCKET');
		return cachedUsage(usageCache, `${ctx.user.id}|${query.treeId ?? ''}`, Date.now(), () =>
			new MediaService(db).usage(ctx, bucket, query.treeId)
		);
	}
);
