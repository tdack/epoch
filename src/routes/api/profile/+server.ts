import { apiHandler } from '#lib/server/http/handler.js';
import { forgetAdmission } from '#lib/server/auth/resolve-user.js';
import { ProfileService } from '#lib/server/services/profile-service.js';
import { profileNameSchema } from '#lib/server/validation/schemas.js';

/** Changes the caller's own display name. */
export const PUT = apiHandler(
	{ failure: 'Failed to save your name', body: profileNameSchema },
	async ({ db, ctx, body }) => {
		const view = await new ProfileService(db).saveName(body.name, ctx);
		// Admission carries the name, so this isolate would keep showing the old one for up to a minute.
		forgetAdmission(ctx.user.accessSub);
		return view;
	}
);
