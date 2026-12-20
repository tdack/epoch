import type {
	D1Database,
	Queue,
	R2Bucket,
	RateLimit,
	SendEmail,
	Workflow
} from '@cloudflare/workers-types';
import type { AccessPrincipal } from 'sveltekit-cf-access';
import type { AccessIdentity, UserIdentity } from '#lib/server/domain/identity.js';
import type { RequestReads } from '#lib/server/domain/request-reads.js';
import type { HostTree } from '#lib/shared/tree-host.js';
import type { ImportQueueMessage } from '#lib/server/services/gedcom-service.js';
import type { GedcomExportPayload } from '#lib/server/workflows/export-workflow.js';
import type { PlaceMatchPayload } from '#lib/server/workflows/place-match-workflow.js';

declare global {
	/** The short commit this build was made from (`vite.config.ts`); null when it was not known. */
	const __EPOCH_COMMIT__: string | null;

	/** True only in a `vite dev` / Vitest build, baked `false` into every `vite build` (`vite.config.ts`). */
	const __EPOCH_DEV_SERVER__: boolean;

	namespace App {
		interface Locals {
			/** Who `sveltekit-cf-access` verified; null on an optional path with no valid token. Not yet admitted. */
			access: AccessPrincipal | null;
			/** Set only for someone Epoch admits (ADR-034); null for the signed out and the not admitted alike. */
			user: UserIdentity | null;
			/** Who Access named when Epoch did not admit them; kept only for this request, never stored. */
			notAdmitted: AccessIdentity | null;
			correlationId: string;
			/** Memo of the tree rows this request reads; made per request and never kept (ADR-015). */
			reads: RequestReads;
			/** The tree this request's host is pinned to, or null on the app host. */
			hostTree: HostTree | null;
		}
		interface Platform {
			env: {
				DB: D1Database;
				MEDIA_BUCKET: R2Bucket;
				GEDCOM_IMPORT_QUEUE?: Queue<ImportQueueMessage>;
				GEDCOM_IMPORT_WORKFLOW?: Workflow<ImportQueueMessage>;
				GEDCOM_EXPORT_WORKFLOW?: Workflow<GedcomExportPayload>;
				PLACE_MATCH_WORKFLOW?: Workflow<PlaceMatchPayload>;
				/** The five below are absent in unit tests and bare previews; a missing one allows the request (ADR-066). */
				UPLOAD_RATE_LIMIT?: RateLimit;
				IMPORT_RATE_LIMIT?: RateLimit;
				CSP_REPORT_RATE_LIMIT?: RateLimit;
				PUBLIC_READ_RATE_LIMIT?: RateLimit;
				GEO_RATE_LIMIT?: RateLimit;
				/** Absent in unit tests and bare previews; invitations are then saved but not emailed. */
				EMAIL?: SendEmail;
				/** Set by setup alongside `EMAIL`; the one address its `allowed_sender_addresses` names. */
				EPOCH_EMAIL_SENDER?: string;
				/** Where visitors are offered this install's source (AGPL section 13); upstream when unset. */
				EPOCH_SOURCE_URL?: string;
				/** Trees with the flag on are served at `<slug>.<zone>`; unset turns the feature off. */
				EPOCH_TREE_HOST_ZONE?: string;
				/** The whole install's host when it is not the zone itself, such as `epoch.example.com`. */
				EPOCH_APP_HOST?: string;
				/** Comma-separated labels the zone uses for something else, such as `demo`. */
				EPOCH_RESERVED_SUBDOMAINS?: string;
				/** `https://<team>.cloudflareaccess.com`; without it and `ACCESS_AUD`, `/login` answers 503. */
				ACCESS_TEAM_DOMAIN?: string;
				/** The Access application's AUD tag. */
				ACCESS_AUD?: string;
				/** Local dev only: the email to sign in as; ignored outside a dev build on a loopback host. */
				AUTH_BYPASS?: string;
				/** Worker secrets; the site key turns the anonymous public-read challenge on (ADR-084). */
				TURNSTILE_SITE_KEY?: string;
				TURNSTILE_SECRET?: string;
			};
			context: ExecutionContext;
			caches: CacheStorage;
		}
	}
}

export {};
