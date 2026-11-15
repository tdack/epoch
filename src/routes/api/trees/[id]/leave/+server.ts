import { treeHandler } from '#lib/server/http/handler.js';
import { MemberService } from '#lib/server/services/member-service.js';

/** The signed-in member leaves this one tree; any role may, and the only owner may not. */
export const POST = treeHandler(
	{ failure: 'Failed to leave the tree' },
	async ({ db, ctx, treeId }) => {
		await new MemberService(db).leave(treeId, ctx);
		return new Response(null, { status: 204 });
	}
);
