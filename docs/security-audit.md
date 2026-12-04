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

- `src/lib/server/workflows/import-workflow.ts:63-65, 93-121`
- `src/lib/server/services/gedzip-import-service.ts:200-214, 336-364`
- `src/lib/server/repositories/gedcom-repository.ts:194-208, 234-243, 523-554`
- `src/lib/server/services/gedcom-service.ts:362-375, 396-439`
- `src/lib/server/repositories/import-job-repository.ts:8-13, 45-80`
- `src/lib/server/db/schema/imports.ts:21-23, 33-37`
- `drizzle/0058_polite_lenny_balinger.sql:1-17`

**Cause.** In `.gdz` archive imports, `import-dataset` returns its counts without recording
completion before `complete-job` runs, so a workflow retry can re-run `archive.importDataset`
(destructive in `replace` mode) or fail with `missingFile` after the staging cleanup. No per-tree
lock serialises concurrent imports or edits.

**Impact.** Repeated destructive imports on retry, falsely failed committed jobs, or duplicated data
from concurrent imports.

**Fix.** Record the dataset completion inside the import batch (mirroring `jobs.completedCounts` for
`.ged`) and check it on retry, and add a per-tree active-import constraint or lock that covers both
the workflow and the synchronous imports.

**Implemented** (branch `fix/audit-high-3-import-retry-lock`).

- **The counts land with the rows.** `import_job.dataset_result` is written by the same
  `writeImport` batch that writes the tree's rows, as its last statement, so the marker exists
  exactly when the rows do. A retried `import-dataset` step reads it first and answers with the
  committed counts instead of importing again.
- **The write is fenced.** `writeImport` puts a `failIf` guard at index 0 of the batch: it aborts
  the whole batch unless the job row is still `pending` or `running`. The check is read at write
  time, not when the import was planned, so a job that expired while it parsed cannot commit. The
  abort is reported as a `ConcurrencyConflictError`, which the workflow turns into a non-retryable
  failure, because retrying a fenced write fails the same way.
- **One import at a time per tree.** Migration `0058` adds the partial unique index
  `idx_import_job_tree_active` on `import_job(tree_id)` where `status in ('pending', 'running')`.
  The database refuses a second active row, so two requests that race past every application check
  still cannot write the tree at once. The migration fails any pre-existing extra active rows for a
  tree before the index is created.
- **A dead import does not hold the tree for good.** `ImportJobRepository.create` fails an active
  job whose heartbeat (`updated_at`) is older than `STALE_IMPORT_JOB_MS` (15 minutes) in the same
  batch as its own insert, so an instance that died releases the tree.
- **Synchronous imports take the same lock.** `GedcomService.runLockedImport` inserts a `running`
  job row before the import and fails it if the import fails, so a small import in the request and
  a queued one cannot write the tree at once.
- **The refusal is a 409.** `ConcurrencyConflictError` is a `DomainError` with status 409, so
  `errorResponse` answers 409 rather than a 500.

**Residual and rollback notes.**

- `wrangler rollback` restores the code, not the schema. Migration `0058` adds `dataset_result` and
  `idx_import_job_tree_active`, and a rollback drops neither. Reverting this work needs a forward
  migration that drops the index, and then the column once the old code no longer reads it
  ([development.md](./development.md), "Database and migrations").
- Old code running against the new schema does not know the index: its `import_job` insert carries
  no stale-row cleanup and does not catch the unique-constraint failure, so an import that races
  another returns 500 instead of 409.
- A crashed synchronous import leaves its job row `running` with no further heartbeat, so its tree
  answers 409 to every new import until the 15-minute expiry frees it.
- A `.ged` import beats only at its start and at its own write, so one that runs longer than 15
  minutes can be expired by a competing start, and its own write is then refused.

**Checklist**

- [x] Record the dataset completion inside the import batch and check it on retry
- [x] Add a per-tree active-import constraint or lock across the workflow and the synchronous imports
- [x] Cover a retry of a committed archive import with a test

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

- `src/lib/server/repositories/change-store.ts:325-345`
- `src/lib/server/repositories/change-store.ts:394-463`
- `src/lib/server/repositories/change-store.ts:525-743`
- `src/lib/server/repositories/change-store.ts:1139-1163`
- `src/lib/server/repositories/change-store.test.ts:895-1641`
- `src/lib/server/repositories/change-store.test.ts:1101-1253`
- `src/lib/server/repositories/change-store.test.ts:1255-1379`
- `src/lib/server/repositories/change-store.test.ts:1381-1479`
- `src/lib/server/repositories/change-store.test.ts:1481-1549`
- `src/lib/server/repositories/change-store.test.ts:1551-1641`
- `src/lib/server/repositories/gedcom-repository.ts:218-561`
- `src/lib/server/db/schema/events.ts:76-77`
- `src/lib/server/db/schema/media.ts:105-108`
- `src/lib/server/db/schema/people.ts:109-112`
- `src/lib/server/db/schema/unions.ts:83`
- `src/lib/server/db/schema/evidence.ts:102-107`
- `src/lib/server/db/schema/subtrees.ts:9-13`

**Cause.** The person delete guards check only `person_names`, `union_partners` and `parent_child`.
`events.entityId` and `media_links.entityId` have no foreign key, and `parent_child.unionId` is
`ON DELETE SET NULL`, so a concurrent fact or media attach, or a union or source delete, can bypass
the version checks and the change-log invariants.

**Impact.** Orphaned `events` and `media_links`, a nulled `parent_child.union_id`, and silently
cascaded `source_repositories` that break undo and audit consistency.

**Fix.** Add in-batch existence and delete guards for `events`, `media_links`, the union references
and the source and repository links, plus insert-side target checks.

**Implemented** on `fix/audit-batch-d-changestore-guards` (2026-12-04). The commit now carries two
sets of guards, and both end in the same refusal: the batch aborts, and `translateBatchError` turns
the aborted guard into a `ConcurrencyConflictError` with reason `CONCURRENT_WRITE`, which the HTTP
layer answers as 409.

- **The pre-delete guards** sit in `guardedStatementsFor`, before the delete they protect, and
  cover the relations whose foreign key would change the referencing row by itself: `ON DELETE
  CASCADE` deletes it, `ON DELETE SET NULL` blanks its column, and both happen outside the logged
  ops, so the inverse in the change log could not put the row back. A delete of a person is refused
  while a `person_names`, `union_partners` or `parent_child` row still names it; a delete of a
  partnership while a `parent_child.union_id` names it; a delete of a source or a repository while a
  `source_repositories` row does.
- **The post-write guards** sit in `referenceGuards`, after every write of the change, and cover
  the relations the database does not police: `events.entity_id`, `media_links.entity_id`,
  `media_links.fact_id` and `person_names.union_id` have no foreign key at all. A delete is refused
  while a fact, a file pointer or a name still names the record, and a write is refused when the
  record it names is missing or belongs to another tree. The write side covers `events`,
  `media_links`, `parent_child.union_id`, `person_names.union_id` and `source_repositories`.
- **A change that settles its own references still commits.** Because the post-write guards run
  after the writes, a change that deletes a record and the rows naming it in the same batch is not
  refused. An insert or update that keeps the reference it already had is skipped, because that
  reference was checked when it was written.
- **The checks are chunked** to stay under D1's cap of 100 bound parameters to a statement: 90 ids
  for the guards that bind each id once, and 25 for the media entity check, which binds each id once
  for every table the entity could be in.

**Residual.**

- **`subtree.root_person_id` is deliberately unguarded.** It has no foreign key to `individuals`
  (`db/schema/subtrees.ts:9-13`), because person delete is a hard delete that an undo reverses with
  the same id: a cascade or a `SET NULL` would change the row outside the logged ops, so the undo
  would not bring the sub-tree back. A person who roots a sub-tree can therefore be deleted, and
  the sub-tree keeps the id and reads as `isRootMissing` until an undo restores the person. Guarding
  the reference would refuse a delete the undo can repair.
- **A GEDCOM import does not pass through `ChangeStore` at all.** `GedcomRepository.writeImport`
  (`gedcom-repository.ts:218-561`) writes the parsed file as one D1 batch, so none of these guards
  apply to an import. That is by design: an import replaces a tree wholesale rather than editing
  it, and it is serialised by the per-tree active-import lock from item 3 instead.

**Checklist**

- [x] Add in-batch existence and delete guards for `events` and `media_links`
- [x] Add the same guards for the union references and the source and repository links
- [x] Add insert-side target checks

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
