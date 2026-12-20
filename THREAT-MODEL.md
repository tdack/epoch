# Threat model: Epoch (genealogy web app)
<!-- threat-model-format: 1 -->

## System
Epoch is a private, single-owner family-tree web application with invited collaborators
(roles owner > manager > editor > contributor > viewer): a SvelteKit app on Cloudflare Workers,
using D1 (Drizzle ORM), R2 (`MEDIA_BUCKET`), Workflows (GEDCOM import/export, place matching),
Queues (legacy import drain) and email. Identity is issued by Cloudflare Access; the Worker
validates the Access JWT itself (issuer, audience, rotating JWKS) in `src/hooks.server.ts` and
upserts the user by stable `sub`. Only `/login` sits behind an Access application; every other
path is gated by the Worker, deny by default. One tree may be published as the install's public
tree, readable anonymously (optionally behind a Turnstile challenge). Tests (`*.test.ts`) and
`tools/` do not ship. Draft written by an agent from repository evidence only; it is a draft
until an owner has read it.

## Principals
- P1 Anonymous internet visitor: no Access identity. Controls: URLs, query strings, the
  Turnstile solution, the CSP-report body, and read requests to the one public tree. Trusted
  for: public-tree reads at opted-in routes, `/api/csp-report`, nothing else. Whether the app
  itself is reachable from the open internet behind Access is (assumed).
- P2 Signed-in Access user without membership (stranger): authenticated by Cloudflare Access,
  admitted or not by `resolveUser`. Controls: the same request surface as any member. Trusted
  for: nothing on trees they are not in; admission is re-decided per request.
- P3 Viewer / contributor: member with read-mostly roles. Controls: read queries, marks, own
  profile/avatar, tasks, within tree scope. Trusted for: reads filtered by the privacy scope and
  a bounded set of user-owned writes.
- P4 Editor / contributor-with-create: creates records, imports GEDCOM (`tree:import` is editor;
  `record:create` is contributor). Controls: all record payloads, GEDCOM and media uploads.
  Trusted for: writes through the mutation runner within their role's actions.
- P5 Manager / tree owner: manages members, settings, privacy, exports, file deletion, tree
  deletion. Controls: as P4 plus role grants and tree configuration. Trusted for: everything
  below install scope.- P6 Install owner: the single operator. Controls: public-tree selection, site settings, admin
  endpoints. Trusted for: install-wide actions (`requireInstallOwner`).
- P7 Privileged platform code (Workflows, queue consumer, cron in `workers/entry.ts`): not
  attacker-controlled, but runs with full bindings, later than the request that queued it, and
  must re-check authorization itself.

## Assets
- A1 Genealogy records and their privacy: living people, private people, relationships.
- A2 Role and membership model: who may read or change which tree.
- A3 R2 media objects: photos and files, plus staged uploads and finished exports in `staging/`
  and `exports/`.
- A4 The change log (undo history) and audit trail: append-only record of every edit.
- A5 Availability and cost budget: D1 reads/writes, R2 storage, queue/workflow runs, email sends.
- A6 Session integrity: the Access-JWT → user admission mapping that decides every request.

## Wanted
- W1 A member or visitor reads a person, file or export of a tree they are not admitted to (or
  of a private tree when only one is public). Where: S2, S3, S4. Why: the model is scoped by
  tree; one missed check leaks A1/A3.
- W2 A restricted viewer (viewer/contributor) learns a living or private person's data through a
  count, list, search, graph window, export or error that leaked around `ViewerScope`. Where:
  S2, S3. Why: privacy is enforced in queries, not after them.
- W3 A principal escalates role or writes outside their role: a viewer mutating records, an
  editor managing members, a workflow job running with a role revoked after enqueue. Where: S2,
  S5. Why: writes must re-check at the moment they run.
- W4 A write escapes its tree or record scope: an id naming another tree's row passes a guard, a
  batch stamps a foreign `tree_id`, undo applies another tree's change. Where: S2. Why: every
  repository read and the ChangeStore scope by `tree_id`; the stamping is the control.
- W5 Uploaded content executes on the app origin: HTML/SVG/PDF served with a web-executable
  type, Content-Disposition or Content-Type drift, a crafted media key. Where: S4. Why: media
  bytes are attacker-chosen and served same-origin.
- W6 GEDCOM import/export corrupts data or injects structure: a crafted file breaks parsing
  bounds, escapes line structure on export, or loses an unsupported structure on round-trip.
  Where: S3. Why: files are attacker-controlled and the canonical model must not silently
  change (ADR-003, ADR-023).
- W7 Unauthenticated or low-privilege abuse of cost: unbounded imports/uploads, missing rate
  limits, queue or workflow flooding, anonymous read amplification. Where: S3, S4, S5. Why:
  D1/R2/Workflow usage is the operator's bill (A5).

## Not wanted
(none recorded — empty is right for a first draft; owners add closed non-actionable classes here)

## Validation
- V1 A finding names the request, principal, route/load, and service/repository path — each step
  read in code.
- V2 An authorization finding names the missing/bypassed guard (`assertCaller`,
  `requireTreeAction`, `isActionAllowed`, `requireInstallOwner`, `requireRealUser`,
  `MediaService.requireRead`, `GedcomService.requireExporter`) and path to the sink.
- V3 A privacy finding (W2) names the query/mask omitting `ViewerScope` (`visibility.ts`,
  `privacy-mask.ts`) and the leaked row.
- V4 Contradictions against this file must show code against a named invariant; run `npm run test`
  and `npm run lint` to verify.

## Surfaces
### S1 Worker entry, hooks and auth gate
- paths: `src/hooks.server.ts`, `src/lib/server/auth/**`, `src/lib/server/http/**`,
  `workers/entry.ts`
- reached by: P1–P6
- input: every request — Access JWT header/cookie, URLs, methods, tree-host hostnames,
  `x-dev-user-*` headers (dev bypass only)
- invariants:
  - I1 Every path except the splash, `/login`, `/verify` and opted-in public-tree reads requires
    an admitted user; signed-out GET/HEAD pages redirect, API keeps 401. Enforced:
    `src/lib/server/auth/public-routes.ts` `signedOutRedirect`.
  - I2 A presented Access JWT must verify (RS256 against fetched JWKS, issuer, audience, exp)
    or the request is treated as signed out (401 on `/login`); unset Access vars fail closed. Any
    POST, PUT, PATCH or DELETE without a same-origin `Origin` is refused. Enforced:
    `sveltekit-cf-access` `accessHandle`, wired in `src/hooks.server.ts` `verifyAccess`.
  - I3 The dev bypass requires a non-empty `AUTH_BYPASS`, a dev build (`__EPOCH_DEV_SERVER__`) and
    a loopback hostname. Enforced: `sveltekit-cf-access` `authorizeRequest`, `src/hooks.server.ts`
    `bypassAllowed: isDevBuild`.
  - I4 An anonymous public-tree read is rate-limited per address and, with a site key set,
    requires a valid Turnstile pass cookie; a missing secret refuses everyone. Enforced:
    `src/hooks.server.ts` (public-read block), `src/lib/server/auth/public-pass.ts`
    `isPublicPassValid`.
  - I5 Every response carries the security headers (X-Frame-Options DENY, nosniff,
    Referrer-Policy, Permissions-Policy; HSTS on https non-local) without weakening a route's
    own stricter value. Enforced: `src/lib/server/http/security-headers.ts` `applySecurityHeaders`.
  - I6 Users are created/updated only by stable Access `sub`; an install with no owner admits
    only members and invitees, never the first signer, outside the dev bypass. Enforced:
    `src/lib/server/auth/resolve-user.ts` `resolveUser`.
  - I7 Redirect targets from user input pass `safeNextPath` (same-origin, no dot-segment
    escapes); a tree host that names no tree gets a bare 404. Enforced:
    `src/lib/server/auth/public-routes.ts` `safeNextPath`, `src/lib/server/http/tree-host.ts`
    `treeHostRoute`.
- sinks: the JWKS fetch (URL from configured team domain), the per-isolate JWKS refetch throttle,
  D1 user upsert, pass-cookie issuance on `/verify`, redirect Location headers.

### S2 API endpoints and server page loads (tree-scoped reads and writes)
- paths: `src/routes/api/**`, `src/routes/**/+page.server.ts`, `src/routes/**/+layout.server.ts`,
  `src/lib/server/http/handler.ts`, `src/lib/server/http/page-load.ts`,
  `src/lib/server/services/**`, `src/lib/server/domain/**`,
  `src/lib/server/repositories/**`, `src/lib/shared/**`
- reached by: P2–P6 (P1 only via `allowPublicVisitor` handlers, and only the public tree)
- input: route params (tree segment with optional `~<subtree>`, record ids, media keys), JSON
  bodies and query strings validated by zod schemas, `?version=` concurrency tokens, undo ids,
  change-log row images
- invariants:
  - I1 Every handler is built by `apiHandler`/`treeHandler` or a `serverLoad`/`treeServerLoad`
    page load and calls `assertCaller` before reading anything; a handler that bypasses the
    factories is a finding. Enforced: `src/lib/server/http/handler.ts` `apiHandler`,
    `treeHandler`, `assertCaller`; `src/lib/server/http/page-load.ts`.
  - I2 A tree route resolves the segment to ids once (`resolveTreeScope`) and refuses the public
    visitor any tree but the public one, regardless of the handler's own check. Enforced:
    `src/lib/server/http/handler.ts` `resolveTreeScope`.
  - I3 Every service call on a tree passes `requireTreeAction` with the action's minimum role,
    denying by default when the role is absent; install-wide actions need
    `requireInstallOwner`; user-owned writes need `requireRealUser`. Enforced:
    `src/lib/server/services/tree-access.ts`, `src/lib/server/auth/authorization.ts`
    `isActionAllowed`.
  - I4 Every write goes through the mutation runner and ChangeStore, which stamps and scopes by
    `tree_id`, guards child rows through their parents, and records an append-only change log
    with undo; undo applies only a change of the caller's tree, replanned through its scope.
    Enforced: `src/lib/server/repositories/change-store.ts` `ChangeStore`,
    `src/lib/server/domain/write-scope.ts` `selectScope`, `src/lib/server/domain/undo-scope.ts`.
  - I5 Restricted viewers' reads are scoped by `ViewerScope` in SQL (`repositories/visibility.ts`)
    or masked on loaded rows (`privacy-mask.ts` `maskRows`); counts, paging and relationship
    inference use the same scope. A summary carries the record's own privacy flag (`privacyOf` in
    `src/lib/shared/privacy.ts`), so a masked placeholder stays private in every DTO it reaches.
    Enforced: `src/lib/server/domain/privacy-mask.ts`, `src/lib/shared/privacy.ts`.
  - I6 JSON bodies are read under a 1 MiB cap and parsed only through the declared zod schema; a
    body that does not parse is `{}` for the schema to refuse. Enforced:
    `src/lib/server/http/handler.ts` `readJsonBody`, `src/lib/server/validation/schemas.ts`.
  - I7 The app is same-origin only: no CORS headers are emitted and SvelteKit's same-origin form
    check stays default. Enforced: `src/lib/server/http/csrf-cors.test.ts`, `vite.config.ts`.
  - I8 A sub-tree segment is a lens, never an access boundary: writes and tree-wide reads ignore
    it, and a sub-tree whose root the viewer may not see is a 404. Enforced:
    `src/lib/server/services/subtree-service.ts`.
- sinks: D1 reads/writes via Drizzle repositories, R2 media operations, email sending
  (invitations), workflow/queue starts, undo application.
### S3 File intake: GEDCOM import, preview, uploads, geo
- paths: `src/routes/api/import/**`, `src/routes/api/uploads/**`,
  `src/routes/api/trees/[id]/geo/**`, `src/lib/server/gedcom/**`,
  `src/lib/server/services/gedcom-service.ts`, `src/lib/server/services/upload-service.ts`,
  `src/lib/server/services/geo-service.ts`, `src/lib/server/services/import-job-service.ts`
- reached by: P4 (import `tree:import`, uploads `media:manage`), P3 (geo via `record:create`)
- input: GEDCOM/GEDZip files (multipart), resumable upload parts with `Content-Length`, part
  numbers, tree/name/mode form fields, place-search text
- invariants:
  - I1 Import size is refused before the file is read (25 MiB upload / 50 MiB dataset / 2 GiB
    GEDZip), and a compressed archive's expansion is bounded by the dataset cap. Enforced:
    `src/lib/server/gedcom/limits.ts` `MAX_IMPORT_BYTES`, `MAX_DATASET_BYTES`,
    `src/routes/api/import/+server.ts` `readGedcom`, `src/lib/server/http/bounded-form.ts`
    `parseBoundedFormData`.
  - I2 Upload parts stream to R2 under a `Content-Length` enforced by a fixed-length wrapper,
    matched to the session's expected part size before a byte is read. Enforced:
    `src/routes/api/uploads/[id]/parts/[n]/+server.ts` `fixedLengthBody`, `contentLengthOf`,
    `src/lib/server/services/upload-service.ts` `putPart`.
  - I3 Import and upload endpoints are role-checked before spending a rate-limit token, then
    rate-limited per user (import 10/min, upload 60/min, place search 30/min) before work.
    Enforced: `src/routes/api/uploads/+server.ts` `requireRole` + `enforceRateLimit`,
    `src/lib/server/http/rate-limit.ts`, `wrangler.jsonc` `ratelimits`.
  - I4 An import job re-checks authorization when it runs, not only when queued; a job with no
    requester fails. Enforced: `src/lib/server/services/gedcom-service.ts` `requireExporter`,
    `src/lib/server/workflows/import-workflow.ts`.
  - I5 GEDCOM text is decoded, bounded, parsed into the neutral model and re-escaped on export;
    serializer output cannot inject new lines or records from data. Enforced:
    `src/lib/server/gedcom/parser.ts`, `src/lib/server/gedcom/serializer.ts` with
    `escapedSingleLine`, `asXref`, `validate7.ts`.
  - I6 Geo search sends only the typed place text to Photon, is role-gated, and answers a spent
    budget or a queue too long with a 429 rather than an empty list. Enforced:
    `src/lib/server/services/geo-service.ts` `searchInTree`, `search`.
- sinks: R2 multipart writes (`staging/uploads/…`), queue and workflow starts, D1 import
  batches, the Photon fetch, the isolate-wide Photon turn queue, CRC32 taps.

### S4 Media and export serving
- paths: `src/routes/api/media/**`, `src/routes/api/export/**`,
  `src/routes/api/files/usage/**`, `src/routes/api/profile/access-picture/**`,
  `src/lib/server/services/media-service.ts`, `src/lib/server/media/**`,
  `src/lib/server/http/export-download.ts`, `src/lib/server/http/usage-cache.ts`,
  `src/lib/server/services/gdz-export-service.ts`
- reached by: P3–P6 for media and exports; P1 only for the public tree's media via opted-in
  visitor reads (profile pictures never public, ADR-070)
- input: media object keys (wildcard route), export instance ids, upload-session references,
  `If-None-Match` headers
- invariants:
  - I1 A media key is not a credential: `requireRead` resolves the key to its tree and record,
    checks tree visibility and privacy first, and refuses with no information about the key;
    failures are never cached. Enforced: `src/lib/server/services/media-service.ts`
    `requireRead`, `src/routes/api/media/[...key]/+server.ts`.
  - I2 Stored `Content-Type` is never replayed: the served type comes from sniffed bytes against
    an allowlist, with nosniff, attachment/inline decisions, `CSP: sandbox` where a PDF needs
    it, CORP same-origin and `Cache-Control: private`. Enforced:
    `src/lib/server/media/media-type.ts` `mediaServeDecision`,
    `src/routes/api/media/[...key]/+server.ts`.
  - I3 Export downloads are `private, no-store`, served as attachments with sanitized
    `Content-Disposition`, and re-authorized per download. Enforced:
    `src/lib/server/http/export-download.ts` `downloadHeaders`,
    `src/routes/api/export/download/[instanceId]/+server.ts`.
  - I4 A profile picture is served only to its owner and members sharing a tree; remote picture
    URLs are validated against an allowlist. Enforced:
    `src/lib/server/media/access-picture.ts` `allowedPictureUrl`.
  - I5 A storage figure is read from R2 and kept for a few seconds per caller: the cache key holds
    the caller's own id, so one member is never served another's figures, and a caller who may see
    no figure at all skips the listing. Enforced: `src/routes/api/files/usage/+server.ts`,
    `src/lib/server/http/usage-cache.ts` `cachedUsage`, `src/lib/server/services/media-service.ts`
    `usage`.
- sinks: R2 object reads streamed to the client, response headers derived from stored metadata,
  export object keys derived from instance ids, the per-isolate storage-figure cache.

### S5 Background work: workflows, queue consumer, cron
- paths: `src/lib/server/workflows/**`, `src/lib/server/workers/**`, `workers/entry.ts`,
  `src/lib/server/services/place-match-service.ts`
- reached by: P7 (triggered by S2/S3 or the schedule); payload content originates from P4/P5
- input: workflow payloads (treeId, userId, format flags), export instance ids, legacy queue
  messages, cron tick
- invariants:
  - I1 Every workflow step re-authorizes (role may have changed since enqueue) and fails
    non-retryably on refusal before any R2 write. Enforced:
    `src/lib/server/workflows/export-workflow.ts` `requireExporter`, `import-workflow.ts`.
  - I2 An export instance id must agree with its payload (tree, format, compression, media) or
    the workflow refuses. Enforced: `src/lib/server/workflows/export-instance.ts` `parseExportInstanceId`.
  - I3 Cron work is bounded per tick; the legacy queue consumer re-authorizes as import does.
    Enforced: `workers/entry.ts` `scheduled`, `src/lib/server/media/fill-checksums.ts`,
    `src/lib/server/workers/import-consumer.ts`.
- sinks: D1 writes, R2 writes (`exports/`, `staging/`), workflow retries.

## Global invariants
- G1 Routes never touch D1; server/shared never import components. Enforced: `eslint.config.js`, ADR-006.
- G2 Every row write is gated by `requireTreeAction`, `requireInstallOwner`, or `requireRealUser`,
  never trusting routes or client versions. Enforced: `src/lib/server/services/tree-access.ts`.
- G3 `tree_id` is stamped on insert by ChangeStore and checked on read; genealogy queries without
  `tree_id` or `ViewerScope` are findings. Enforced: `src/lib/server/repositories/change-store.ts`,
  `src/lib/server/repositories/visibility.ts`.
- G4 Dates keep original text; unsupported structures survive round-trip. Enforced:
  `src/lib/server/domain/date-*`, `src/lib/server/gedcom/**`.
- G5 Deny by default: public visitor reads require explicit opt-in and reach only the public tree.
  Enforced: `src/lib/server/http/handler.ts`.
