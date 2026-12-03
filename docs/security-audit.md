# Security audit 2026-12-02: remediation reference

Date: 2026-12-02.

## Scope

This document is the remediation reference for the static audit of Epoch carried out on 2 December
2026. It lists the security, concurrency, data-integrity and resource findings the audit produced,
each with the code that carries it, what goes wrong, and the fix to make. It is written to be worked
through directly, so every item ends with a checklist.

The audit was static: it read the source, the schema and the migrations. It did not exercise a
running deployment, and it did not audit the Cloudflare Access policy, the D1 rows already stored or
the R2 buckets. Where the audit sampled rather than swept, the item says so.

The layering and the trust boundaries these findings sit in are described in
[architecture.md](./architecture.md). Each item carries its own checklist here, so the list can be
worked through without a second tracker; when an item is also carried in [backlog.md](./backlog.md),
mark it off in both. If the list empties, delete this document and its row in
[index.md](./index.md).

## Architecture and trust boundaries

| Boundary | Where | What it guards |
| --- | --- | --- |
| Worker entry point | `workers/entry.ts` | The SvelteKit fetch handler, the import queue consumer, the scheduled handler, and the Workflow classes (`GedcomExportWorkflow`, `GedcomImportWorkflow`, `PlaceMatchWorkflow`). |
| Authentication | `src/hooks.server.ts`, `src/lib/server/auth/access.ts` | The Cloudflare Access JWT (issuer, audience, rotating JWKS), the user upsert by the stable `sub`, and the local development bypass. |
| Authorization | `src/lib/server/services/tree-access.ts`, `src/lib/server/http/handler.ts`, `src/lib/server/auth/authorization.ts` | `requireTreeAction`, `requireTreeScope`, `treeHandler`, `apiHandler` and `isActionAllowed`. Every endpoint denies by default. |
| Data layers | D1 (`DB`), R2 (`MEDIA_BUCKET`), Queues (`GEDCOM_IMPORT_QUEUE`), Workflows | The normalised genealogy graph, the private media bytes, the large or retryable imports, and the exports above 5,000 people ([ADR-040](./adr/ADR-040.md)). |
| Mutation path | `src/lib/server/repositories/change-store.ts` | The one mutation runner: optimistic concurrency on the `version` columns, the in-batch guards, and the append-only change log with undo. |
| Public read | `src/lib/server/auth/public-routes.ts` | The one public tree ([ADR-041](./adr/ADR-041.md)): `publicReadAccess` decides who may read without signing in, and the Turnstile pass at `/verify` gates it. |

## Prioritised remediation items

Items are numbered in the order they should be picked up. The severity is the audit's; a
conditional severity says what it becomes when its precondition holds.

### High

#### 1. Tree deletion aborts on `NO ACTION` foreign keys — [HIGH]

**Locations**

- `src/lib/server/repositories/tree-repository.ts:406-414`
- `src/lib/server/services/tree-service.ts:318-320`
- `src/lib/server/services/tree-delete.test.ts:83-130, 245-291`
- `drizzle/0048_place_locations.sql:14-15`
- `drizzle/0020_evidence_tables.sql:25`
- `drizzle/0021_notes_tables.sql:17`

**Cause.** `TreeRepository.delete` ran a bare `DELETE FROM trees`. The `tree_id` cascade reaches
`places`, `sources` and `notes`, but `place_locations.id`, `citations.source_id` and
`note_attachments.note_id` use `ON DELETE NO ACTION`. Correctness therefore rested on the order
SQLite applies the cascades, which is not guaranteed.

**Impact.** A SQLite engine that runs FK checks per statement before the deferred cascade commits
would fail the delete with `FOREIGN KEY constraint failed` (500).

**Fix.** Batch-delete `note_attachments`, `citations` and `place_locations` scoped by `treeId`
before deleting `trees`; add an integration fixture covering all three references; and add a
schema-introspection test (`getTableConfig`) that fails when any new key into a tree-owned table
is neither cascading, nulling, nor pre-deleted. The empirical reproduction in workerd D1
**did not** abort the unpatched delete: SQLite defers `IMMEDIATE` FK checks to the end of the
statement, after the `tree_id` cascade has emptied the referencing rows. The change is therefore
defense-in-depth — it removes reliance on cascade ordering rather than papering over an active
crash — and the c2 schema guard ensures the path cannot regress silently.

**Checklist**

- [x] Batch-delete `note_attachments`, `citations` and `place_locations` scoped by `treeId` before the `trees` delete
- [x] Add integration fixtures covering all three references
- [x] Empirical confirmation: the unpatched delete did not abort in workerd D1 — SQLite defers FK checks until statement end, after the `tree_id` cascade has cleared the referencing rows, so the original failure is latent, not active, in this engine
- [x] Add a c2 schema-introspection test (`getTableConfig`) that fails when a new key into a tree-owned table is neither cascading, nulling, nor pre-deleted

#### 2. Racing media resolution can delete committed R2 bytes — [HIGH]

**Locations**

- `src/lib/server/services/media-service.ts:906-964`
- `src/lib/server/services/media-service.ts:984-1051`
- `src/lib/server/repositories/upload-repository.ts:148-166`
- `src/lib/server/db/schema/uploads.ts:26`

**Cause.** `recordFromUpload` and `resolveFromUpload` check `session.status !== 'complete'` without
claiming the session before `bucket.put`. In `resolveFromUpload`, concurrent callers share the
deterministic `objectKey` (`media/<treeId>/<fileId>.<ext>`); the loser's `editFile` version conflict
triggers `bucket.delete(objectKey)` after the winner has committed. `recordFromUpload` never
transitions the session, which allows duplicate rows and a quota bypass.

**Impact.** Broken `media_items` pointing at deleted R2 bytes; duplicate media rows and a quota
bypass.

**Fix.** Claim upload sessions atomically through a conditional status transition (as
`claimForImport` does) before copying bytes, and stop the loser's cleanup from deleting an object
the winner claimed or committed.

**Implemented** on `fix/audit-high-2-media-resolve-race` (2026-12-03). `UploadRepository.claimForMedia`
moves a `complete` session to `consumed` in one conditional update, so of two calls on one upload
exactly one stores it, and `UploadRepository.releaseMediaClaim` returns the claim to `complete` when
the copy or the row write fails, so a transient failure leaves the upload usable. `resolveFromUpload`
writes a session-scoped key, `media/<treeId>/<fileId>-<sessionId>.<ext>`, so one object is written by
one caller only and a refused change's cleanup can remove only its own copy. `recordFromUpload`
claims the session too, which closes the duplicate-row and quota-bypass path. The new `consumed`
status is a value in the schema's TypeScript enum only, so it needs no migration.

**Residual.** A crash between the claim and the copy leaves the session `consumed` and unusable: the
upload sweep closes only `open` sessions, so the row lingers until its tree is deleted. Its staged
bytes are removed by the `staging/` lifecycle rule. A resolve after an undo needs a fresh upload
session and writes a new key, so the object the undo left behind is superseded rather than replaced:
it lingers as an unlinked object until a manager runs the unlinked-files cleanup, and it counts
against the tree's media quota until then.

**Checklist**

- [x] Claim the upload session with a conditional status transition before `bucket.put`
- [x] Keep the loser's cleanup from deleting an object the winner claimed or committed
- [x] Cover the racing resolution with a test that asserts the bytes survive

#### 3. Archive import is not retry-safe, and concurrent imports are unserialised — [HIGH]

**Locations**

- `src/lib/server/workflows/import-workflow.ts:85-111`
- `src/lib/server/workflows/import-workflow.ts:149-151`
- `src/lib/server/services/gedzip-import-service.ts:325-347`
- `src/lib/server/repositories/gedcom-repository.ts:187-488`

**Cause.** In `.gdz` archive imports, `import-dataset` returns its counts without recording
completion before `complete-job` runs, so a workflow retry can re-run `archive.importDataset`
(destructive in `replace` mode) or fail with `missingFile` after the staging cleanup. No per-tree
lock serialises concurrent imports or edits.

**Impact.** Repeated destructive imports on retry, falsely failed committed jobs, or duplicated data
from concurrent imports.

**Fix.** Record the dataset completion inside the import batch (mirroring `jobs.completedCounts` for
`.ged`) and check it on retry, and add a per-tree active-import constraint or lock that covers both
the workflow and the synchronous imports.

**Checklist**

- [ ] Record the dataset completion inside the import batch and check it on retry
- [ ] Add a per-tree active-import constraint or lock across the workflow and the synchronous imports
- [ ] Cover a retry of a committed archive import with a test

### Medium

#### 4. The dev bypass gate trusts a client-supplied `Host` header — [MEDIUM (conditional HIGH)]

**Locations**

- `src/hooks.server.ts:134-137`
- `src/hooks.server.ts:149-163`
- `src/hooks.server.ts:223-240`
- `src/lib/server/auth/access.ts:46-57`
- `src/lib/server/auth/access.ts:247-272`

**Cause.** `allowDevBypass = isDevBuild && isBypassFlagSet && isLocalHostname(event.url.hostname)`.
`event.url.hostname` comes from the client-controlled `Host` header, and `isDevBuild`
(`import.meta.env.DEV`) stays true if the build was made with `NODE_ENV=development`. When the
bypass is active, `x-dev-user-*` headers or cookies, or a token with `alg === 'none'` or
`iss === 'https://test.cloudflareaccess.com'`, grant an identity — and install-owner rights when the
address matches `install_meta.owner_email` — with no signature.

**Impact.** If a dev-mode build is ever deployed with `ACCESS_BYPASS_DEV=true`, sending
`Host: localhost` and `x-dev-user-email` grants install-owner access.

**Fix.** Gate the bypass on an explicit build-time `define` that cannot be set after the build,
remove the runtime binding fallback at `hooks.server.ts:135-137`, and add a test that verifies
`Host`-header spoofing fails against a production build.

**Checklist**

- [ ] Gate the bypass on an explicit build-time `define`
- [ ] Remove the runtime binding fallback at `hooks.server.ts:135-137`
- [ ] Add a test that verifies `Host`-header spoofing fails against a production build

#### 5. `UploadService.complete` can report success for an aborted session — [MEDIUM]

**Locations**

- `src/lib/server/services/upload-service.ts:210-238`
- `src/lib/server/services/upload-service.ts:250-275`
- `src/lib/server/services/upload-service.ts:329-335`
- `src/lib/server/repositories/upload-repository.ts:121-128`

**Cause.** `complete` calls `closeOpen(session.id, 'complete')` and ignores its `boolean` return
value. If a racing `discard`, `sweepExpired` or `abort` moved the session to `aborted`, `complete`
still returns success. In the other direction, the error and size-check cleanup can delete an object
another request completed.

**Impact.** D1 records `aborted` while the caller receives success, so downstream consumers fail; or
the cleanup deletes a valid R2 object.

**Fix.** Check the `boolean` returned by `closeOpen(..., 'complete')` and re-read the session state
on `false`, and re-read the session state before `discard` or before deleting objects on the failure
paths.

**Checklist**

- [ ] Check the `boolean` returned by `closeOpen(..., 'complete')` and re-read the session state on `false`
- [ ] Re-read the session state before `discard` and before deleting objects on the failure paths
- [ ] Cover a `complete` racing an `abort` with a test

#### 6. Concurrent co-owner departures can leave a tree ownerless — [MEDIUM]

**Locations**

- `src/lib/server/services/profile-service.ts:171-192`
- `src/lib/server/repositories/user-repository.ts:267-280`
- `src/lib/server/repositories/user-repository.ts:321-360`

**Cause.** `leaveBlockers` (`soleOwnerTrees`) runs separately from `UserRepository.leave`, which
deletes memberships without the `keepsAnOwner` predicate that `MemberRepository.leave` uses.

**Impact.** Two co-owners leaving concurrently, or one leaving during a demotion, can leave zero
owners on a tree.

**Fix.** Enforce last-owner preservation inside the departure batch with an aborting SQL predicate,
and throw `LeaveBlockedError` or a conflict when it is violated.

**Checklist**

- [ ] Enforce last-owner preservation inside the departure batch with an aborting SQL predicate
- [ ] Throw `LeaveBlockedError` or a conflict when the predicate is violated
- [ ] Replace the `shortcut:` note at `src/lib/server/services/profile-service.ts:190-191` with the enforced check

#### 7. Invitation replacement and redemption races apply stale roles or delete newer invitations — [MEDIUM]

**Locations**

- `src/lib/server/services/member-service.ts:147-186`
- `src/lib/server/repositories/member-repository.ts:297-324`
- `src/lib/server/repositories/member-repository.ts:363-402`
- `src/lib/server/repositories/user-repository.ts:43-71`

**Cause.** `invite` checks `isMemberEmail` and `earlier.role` before an unconditional
`ON CONFLICT DO UPDATE`, and `redeem` inserts the membership from a stale snapshot and deletes the
invitation by `id` alone.

**Impact.** A manager's stale upsert can overwrite a concurrent owner upgrade; redemption can apply a
stale role and delete a newer invitation; an invitation created concurrently with redemption can
remain and re-admit a member who was later removed.

**Fix.** Make the invitation replacement conditional on a replaceable prior role and on
non-membership, and make redemption conditional on the matching snapshot role and expiry.

**Checklist**

- [ ] Make the invitation replacement conditional on a replaceable prior role and on non-membership
- [ ] Make redemption conditional on the matching snapshot role and expiry
- [ ] Cover a concurrent invite and redeem with a test

#### 8. Tree creation is non-atomic, and slug allocation races — [MEDIUM]

**Locations**

- `src/lib/server/repositories/tree-repository.ts:66-84`
- `src/lib/server/repositories/tree-repository.ts:297-332`
- `src/lib/server/services/gedcom-service.ts:307-315`
- `src/lib/server/services/gedcom-service.ts:328-383`

**Cause.** `create` reads the position and the slug, inserts `trees`, and then separately inserts the
owner `tree_memberships` without a batch, so concurrent creators can collide on the `trees.slug`
unique constraint with no retry. A new-tree import creates the tree before the staging and import
steps that can still fail.

**Impact.** Ownerless trees on partial failure, raw 500s on concurrent slug allocation, and empty
trees left behind by failed imports.

**Fix.** Batch the `trees` and `tree_memberships` inserts, retry the slug allocation on the unique
constraint error, and clean up a newly created tree if the later import setup fails.

**Checklist**

- [ ] Batch the `trees` and `tree_memberships` inserts
- [ ] Retry the slug allocation on the `trees.slug` unique constraint error
- [ ] Clean up a newly created tree when the later import setup fails
- [ ] Cover two concurrent tree creations with a test

#### 9. `ChangeStore` commit guards miss delete and reference races on unkeyed tables — [MEDIUM]

**Locations**

- `src/lib/server/repositories/change-store.ts:394-421`
- `src/lib/server/repositories/change-store.ts:430-481`
- `src/lib/server/db/schema/events.ts:69-77`
- `src/lib/server/db/schema/media.ts:95-108`
- `src/lib/server/db/schema/unions.ts:45-50, 83`
- `src/lib/server/db/schema/evidence.ts:102-107`

**Cause.** The person delete guards check only `person_names`, `union_partners` and `parent_child`.
`events.entityId` and `media_links.entityId` have no foreign key, and `parent_child.unionId` is
`ON DELETE SET NULL`, so a concurrent fact or media attach, or a union or source delete, can bypass
the version checks and the change-log invariants.

**Impact.** Orphaned `events` and `media_links`, a nulled `parent_child.union_id`, and silently
cascaded `source_repositories` that break undo and audit consistency.

**Fix.** Add in-batch existence and delete guards for `events`, `media_links`, the union references
and the source and repository links, plus insert-side target checks.

**Checklist**

- [ ] Add in-batch existence and delete guards for `events` and `media_links`
- [ ] Add the same guards for the union references and the source and repository links
- [ ] Add insert-side target checks

#### 10. Unclosed R2 streams on conditional responses and segmented export errors — [MEDIUM]

**Locations**

- `src/routes/api/media/[...key]/+server.ts:43, 69-71`
- `src/lib/server/http/export-storage.ts:81-93`

**Cause.** The media GET opens an R2 object and returns 304 on an ETag match without
`object.body.cancel()`. `openSegmentedExport` errors on a size mismatch without cancelling
`segment.body`, and clears `reader` without `releaseLock()`.

**Impact.** Unconsumed R2 response streams on 304 revalidations and on export failures.

**Fix.** Call `await object.body.cancel()` before returning the 304, cancel `segment.body` on a
mismatch, and call `reader.releaseLock()` when `done`.

**Checklist**

- [ ] Call `await object.body.cancel()` before returning the 304
- [ ] Cancel `segment.body` on a size mismatch
- [ ] Call `reader.releaseLock()` when `done`

### Low

#### 11. Unchunked `inArray` queries can hit the D1 bind-parameter limits — [LOW]

**Locations**

- `src/lib/server/repositories/user-repository.ts:298-301`
- `src/lib/server/repositories/association-repository.ts:38-43`
- `src/lib/server/repositories/search-repository.ts:134-137`

**Cause.** `soleOwnerTrees` (`user-repository.ts:298-301`), `keptBlocksQuery` and `xrefSql` pass
arrays to `inArray` without `chunkIds`.

**Impact.** SQLite parameter-limit errors for users in more than 95 trees, or for direct callers of
`keptBlocksQuery`.

**Fix.** Apply `chunkIds` consistently.

**Checklist**

- [ ] Chunk `soleOwnerTrees` with `chunkIds`
- [ ] Chunk `xrefSql` with `chunkIds`
- [ ] Make `keptBlocksQuery` chunk its own input, or document it as an internal-only caller

#### 12. The public-pass cookie is a globally shared bearer value — [LOW]

**Locations**

- `src/lib/server/auth/public-pass.ts:43-54`
- `src/routes/verify/+page.server.ts:49-55`
- `src/hooks.server.ts:280-283`

**Cause.** `issuePublicPass` signs only the expiry timestamp (`<expires>.<HMAC>`), so every visitor
who solves the Turnstile challenge in the same second receives an identical token.

**Impact.** One solved challenge can be shared across visitors for 24 hours. The per-IP
`PUBLIC_READ_RATE_LIMIT` still applies.

**Fix.** Include a random nonce, and optionally bind the pass to `cf-connecting-ip`.

**Checklist**

- [ ] Add a random nonce to the signed value
- [ ] Decide whether to bind the pass to `cf-connecting-ip`
- [ ] Keep `isPublicPassValid` accepting the new value shape

#### 13. The admission cache `tokenExpiresAtMs` cap is never passed — [LOW]

**Locations**

- `src/lib/server/auth/resolve-user.ts:28-31, 80-83`
- `src/hooks.server.ts:194-198`

**Cause.** `hooks.server.ts` omits `tokenExpiresAtMs` when it calls `resolveUser`, so
`admissionExpiryMs` always uses the 60-second `ADMISSION_CACHE_TTL_MS`.

**Impact.** A code and comment mismatch. The cached admission can outlive an expired token by up to
60 seconds; tree access is still checked on every request.

**Fix.** Pass `payload.exp * 1000` from `validateAccessJwt` through `hooks.server.ts`, or remove the
unused parameter and update the comment.

**Checklist**

- [ ] Pass `payload.exp * 1000` from `validateAccessJwt` through `hooks.server.ts`
- [ ] Or remove the unused parameter and update the comment in `src/lib/server/auth/resolve-user.ts:28-31`

## Performance, configuration and residual notes

- **N+1 loops.** `src/lib/server/services/tree-service.ts:256-271`,
  `src/lib/server/services/member-service.ts:90-106, 226-248`,
  `src/routes/trees/[id]/settings/+page.server.ts:33-45`,
  `src/lib/server/services/place-match-service.ts:226-241`.
- **Full-tree loads,** bounded by [ADR-040](./adr/ADR-040.md)'s 5,000-person threshold:
  `src/lib/server/repositories/change-store.ts:234-238`,
  `src/lib/server/repositories/gedcom-repository.ts:491-580`,
  `src/lib/server/repositories/genealogy-repository.ts:25-48`.
- **`workers/entry.ts:19-26`.** The `Env` interface omits the rate-limit, `EMAIL` and
  `EPOCH_SOURCE_URL` bindings declared in `wrangler.jsonc:75-106`.
- **Residual items not exhaustively verified.** The per-service SQL scoping across all 78 tree
  routes was sampled, not swept. `geo-service.ts:103-117` builds its request from the
  admin-configured Photon URL, which has no private-IP SSRF blocking; that URL is a trusted
  install-owner setting only.

## Verified-clean controls

These were checked and need no remediation from this audit.

- **SQL injection.** Query values are bound by Drizzle or by `sql` templates with bound parameters;
  no request value is concatenated into SQL.
- **Cross-site scripting.** The UI is Svelte, whose default escaping applies. The media route
  chooses the response `Content-Type` from an allowlist and sends `X-Content-Type-Options: nosniff`,
  so an uploaded `text/html` or `image/svg+xml` cannot run as script on the app's own origin.
- **Media serving.** The media route authorises the caller before it reads the object, so a caller
  outside the tree learns nothing about a key. Responses are private, and carry
  `Content-Disposition`, `Cross-Origin-Resource-Policy` and `Referrer-Policy`.
- **RBAC and IDOR factories.** `treeHandler` and `apiHandler` resolve the caller, the visitor and
  the tree scope in one place and deny by default, and `assertCaller` refuses a signed-out caller
  before anything is read.
- **JWT validation.** The Access token is checked for issuer, audience, expiry and `nbf` against a
  rotating JWKS, with a bounded cache and a request timeout. The audience check fails closed.
- **Layering.** Routes never touch D1 directly, `server/` and `shared/` never import `components/`,
  and ESLint enforces both.
- **Response headers.** `src/lib/server/http/security-headers.ts` sets `X-Frame-Options`,
  `Referrer-Policy`, `X-Content-Type-Options` and `Permissions-Policy` on every response, and HSTS
  over https on a host that is not local.
