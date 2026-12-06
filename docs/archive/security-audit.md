# Security audit 2026-12-02: remediation reference

Date: 2026-12-02.

**Archived 2026-12-06:** all thirteen items are fixed on `main` (the `fix/audit-batch-*` merges).
Open residuals are in [backlog.md](../backlog.md).

## Scope

This document is the remediation reference for the static audit of Epoch carried out on 2 December
2026. It lists the security, concurrency, data-integrity and resource findings the audit produced,
each with the code that carries it, what goes wrong, and the fix to make. It is written to be worked
through directly, so every item ends with a checklist.

The audit was static: it read the source, the schema and the migrations. It did not exercise a
running deployment, and it did not audit the Cloudflare Access policy, the D1 rows already stored or
the R2 buckets. Where the audit sampled rather than swept, the item says so.

The layering and the trust boundaries these findings sit in are described in
[architecture.md](../architecture.md). Each item carries its own checklist here, so the list can be
worked through without a second tracker; when an item is also carried in [backlog.md](../backlog.md),
mark it off in both. If the list empties, delete this document and its row in
[index.md](../index.md).

## Architecture and trust boundaries

| Boundary | Where | What it guards |
| --- | --- | --- |
| Worker entry point | `workers/entry.ts` | The SvelteKit fetch handler, the import queue consumer, the scheduled handler, and the Workflow classes (`GedcomExportWorkflow`, `GedcomImportWorkflow`, `PlaceMatchWorkflow`). |
| Authentication | `src/hooks.server.ts`, `src/lib/server/auth/access.ts` | The Cloudflare Access JWT (issuer, audience, rotating JWKS), the user upsert by the stable `sub`, and the local development bypass. |
| Authorization | `src/lib/server/services/tree-access.ts`, `src/lib/server/http/handler.ts`, `src/lib/server/auth/authorization.ts` | `requireTreeAction`, `requireTreeScope`, `treeHandler`, `apiHandler` and `isActionAllowed`. Every endpoint denies by default. |
| Data layers | D1 (`DB`), R2 (`MEDIA_BUCKET`), Queues (`GEDCOM_IMPORT_QUEUE`), Workflows | The normalised genealogy graph, the private media bytes, the large or retryable imports, and the exports above 5,000 people ([ADR-040](../adr/ADR-040.md)). |
| Mutation path | `src/lib/server/repositories/change-store.ts` | The one mutation runner: optimistic concurrency on the `version` columns, the in-batch guards, and the append-only change log with undo. |
| Public read | `src/lib/server/auth/public-routes.ts` | The one public tree ([ADR-041](../adr/ADR-041.md)): `publicReadAccess` decides who may read without signing in, and the Turnstile pass at `/verify` gates it. |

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
  ([development.md](../development.md), "Database and migrations").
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

- `vite.config.ts:37-43`
- `src/app.d.ts:20-21`
- `src/lib/server/auth/dev-build.ts:1-2`
- `src/hooks.server.ts:135-140`
- `src/hooks.server.ts:152-162`
- `src/lib/server/auth/access.ts:46-57`
- `src/lib/server/auth/access.test.ts:353-386`

**Cause.** `allowDevBypass = isDevBuild && isBypassFlagSet && isLocalHostname(event.url.hostname)`.
`event.url.hostname` comes from the client-controlled `Host` header, and `isDevBuild`
(`import.meta.env.DEV`) stayed true if the build was made with `NODE_ENV=development`. When the
bypass is active, `x-dev-user-*` headers or cookies, or a token with `alg === 'none'` or
`iss === 'https://test.cloudflareaccess.com'`, grant an identity — and install-owner rights when the
address matches `install_meta.owner_email` — with no signature.

**Impact.** If a dev-mode build is ever deployed with `ACCESS_BYPASS_DEV=true`, sending
`Host: localhost` and `x-dev-user-email` grants install-owner access.

**Fix.** Gate the bypass on an explicit build-time `define` that cannot be set after the build,
remove the runtime binding fallback, and add a test that verifies `Host`-header spoofing fails
against a production build.

**Implemented** on `fix/audit-batch-a-auth` (2026-12-03). The gate is now a compile-time constant,
`__EPOCH_DEV_SERVER__`, defined in `vite.config.ts` as `command === 'serve'`: true for `vite dev`
and Vitest, false for `vite build`. Vite resolves `command` from the command run, not from
`NODE_ENV`, so a build made with `NODE_ENV=development` still folds the constant to `false`; the
built bundle carries `const allowDevBypass = false;` (in
`.svelte-kit/output/server/entries/hooks.server.js`), and no runtime flag, binding or `Host` header
can reopen it. `src/lib/server/auth/dev-build.ts` reads the constant and the hook gates on it.

**Deviation from the fix above.** The runtime binding fallback at `hooks.server.ts:135-140` is
kept: `npm run dev` and the Playwright `test:e2e` run read `ACCESS_BYPASS_DEV` from `.dev.vars`
through it (Warden control c4), and removing it would break both. It is now inert in every build,
because the compile-time gate is false there whatever the binding carries.

**Residual.** `vite preview` resolves its config with `command === 'serve'` as well, so the
constant would be `true` in a preview config. The preview server serves the already-built bundle,
where the constant is baked `false`, so the bypass stays off today. Anything that rebuilds the
server under `vite preview` would reopen it; check this item before changing how preview works.

**Checklist**

- [x] Gate the bypass on an explicit build-time `define`
- [x] Keep the runtime binding fallback at `hooks.server.ts:135-140`, but make it inert outside a dev build
- [x] Add a test that verifies `Host`-header spoofing fails against a production build

#### 5. `UploadService.complete` can report success for an aborted session — [MEDIUM]

**Locations**

- `src/lib/server/services/upload-service.ts:97-103`
- `src/lib/server/services/upload-service.ts:166-177`
- `src/lib/server/services/upload-service.ts:248-267`
- `src/lib/server/services/upload-service.ts:268-275`
- `src/lib/server/services/upload-service.ts:276-282`
- `src/lib/server/services/upload-service.ts:373-384`
- `src/lib/server/repositories/upload-repository.ts:121-128`
- `src/lib/server/services/upload-service.test.ts:162-177, 357-370, 372-407, 409-435, 437-452, 482-497`

**Cause.** `complete` calls `closeOpen(session.id, 'complete')` and ignores its `boolean` return
value. If a racing `discard`, `sweepExpired` or `abort` moved the session to `aborted`, `complete`
still returns success. In the other direction, the error and size-check cleanup can delete an object
another request completed.

**Impact.** D1 records `aborted` while the caller receives success, so downstream consumers fail; or
the cleanup deletes a valid R2 object.

**Fix.** Check the `boolean` returned by `closeOpen(..., 'complete')` and re-read the session state
on `false`, and re-read the session state before `discard` or before deleting objects on the failure
paths.

**Implemented** on `fix/audit-batch-b-uploads-r2` (2026-12-03). Every close is now conditional on
the caller being the one that made it, so only the request that owns an outcome acts on it.

- **Only the closer cleans up.** `discard` asks `closeOpen(sessionId, 'aborted')` first and aborts
  the R2 multipart upload only when that call made the change. A request that lost the race to an
  `abort`, a `sweepExpired` or a `complete` leaves the winner's outcome alone.
- **A failed assembly is read before anything is discarded.** When R2 refuses to assemble the
  parts, `complete` re-reads the session first. If it now says `complete`, a racing `complete`
  assembled the same parts a moment earlier, so that caller's success is this one's answer and the
  same DTO is returned. If it says anything other than `open`, another request closed the session
  and the call is refused with `ConcurrencyConflictError`, which `errorResponse` answers 409.
- **The object is looked for before the upload is discarded.** A session still `open` after that
  re-read may already have its object: the racing `complete` assembled it in the window before it
  closed the session. So `complete` heads the key, and calls `discard` only when no object is
  there. An object that exists is not aborted, and the call continues to the size check, where it
  closes the session as `complete` and returns the shared DTO.
- **A discard can still lose the close.** `complete` re-reads the session after the discard: if it
  now says `complete`, a completion landed between the head and the discard, so the same DTO is
  returned. Otherwise the upload still fails.
- **A size mismatch deletes the object only when this call closed the session.** The object
  cannot be aborted once assembled, so the delete is gated on `closeOpen(session.id, 'aborted')`
  answering `true`. A session another request closed is left alone.
- **The final close is checked, not assumed.** `complete` closes the session with
  `closeOpen(session.id, 'complete')` and reads the `boolean`. On `true` it returns the DTO. On
  `false` it re-reads the session: `complete` means the other request finished the same upload, so
  the same DTO is returned and a duplicate `complete` is idempotent; any other status — an `abort`
  or a sweep — raises `ConcurrencyConflictError`, which `errorResponse` answers 409.
- **`create` fails closed on its own upload.** A `create` whose row cannot be written closes and
  aborts the multipart upload unconditionally. The session id never left that call, so no other
  request can be using the upload; there may be no row at all when the insert itself was what
  failed. The close is wrapped in `.catch`, because a D1 outage is the likeliest cause of the
  failure and takes the cleanup write down with it: swallowing that keeps the original error and
  still sends the R2 abort.

The audit's fix proposed re-reading the session before `discard` and before each delete. The
failure path now does exactly that — it re-reads the session, and heads the key, before it
discards. The conditional close stays the gate on every cleanup, so the check and the action
cannot come apart: a request that did not win the close does not delete anything.

**Residual.** The window between the head and the discard is still open: if a racing `complete`
assembles the object after the head but before the discard, the discard closes the session as
`aborted` and the object can no longer be aborted, so it is left at
`staging/uploads/<treeId>/<sessionId>` under an aborted session and both callers fail. The
`staging/` lifecycle rule removes the object after seven days
([development.md](../development.md), "Storage cleanup").

**Checklist**

- [x] Check the `boolean` returned by `closeOpen(..., 'complete')` and re-read the session state on `false`
- [x] Re-read the session state before `discard` and before deleting objects on the failure paths
- [x] Cover a `complete` racing an `abort` with a test

#### 6. Concurrent co-owner departures can leave a tree ownerless — [MEDIUM]

**Locations**

- `src/lib/server/services/profile-service.ts:155-202`
- `src/lib/server/repositories/user-repository.ts:274-288`
- `src/lib/server/repositories/user-repository.ts:328-397`
- `src/lib/server/repositories/member-repository.ts:500-514`
- `src/lib/server/services/profile-service-leave.test.ts:193-241`

**Cause.** `leaveBlockers` (`soleOwnerTrees`) runs separately from `UserRepository.leave`, which
deletes memberships without the `keepsAnOwner` predicate that `MemberRepository.leave` uses.

**Impact.** Two co-owners leaving concurrently, or one leaving during a demotion, can leave zero
owners on a tree.

**Fix.** Enforce last-owner preservation inside the departure batch with an aborting SQL predicate,
and throw `LeaveBlockedError` or a conflict when it is violated.

**Implemented** on `fix/audit-batch-c-membership-trees` (2026-12-04).

- **The check is inside the batch.** `MemberRepository.failIf` aborts its batch when a condition
  holds, so `UserRepository.leave` puts the sole-owner predicate at index 0 of the batch that
  removes the memberships. The check is read at write time rather than before it, so two co-owners
  leaving at once cannot both pass it.
- **The refusal is a 409, and nothing is half done.** The guard fails on `change_log`'s NOT NULL
  columns; the failure is recognised by its message and re-thrown as `LeaveBlockedError` (409)
  carrying the trees the person solely owns. The batch rolls back whole, so the memberships, the
  settings and the pending invitations all stay.
- **The `shortcut:` note is gone.** The comment that described the race as accepted now says the
  ownership checks in `ProfileService.leave` are for the message and that the rule is enforced in
  the batch.

**Residual.** `MemberRepository.leave`, `remove` and `changeRole` keep their own `keepsAnOwner`
predicate, so the guard covers the path that had none rather than replacing the ones that had it.
The guard reads `tree_memberships` as the batch sees it, so it answers for the state at write time;
a membership created after the batch commits is not touched by it.

**Checklist**

- [x] Enforce last-owner preservation inside the departure batch with an aborting SQL predicate
- [x] Throw `LeaveBlockedError` or a conflict when the predicate is violated
- [x] Replace the `shortcut:` note in `src/lib/server/services/profile-service.ts` with the enforced check

#### 7. Invitation replacement and redemption races apply stale roles or delete newer invitations — [MEDIUM]

**Locations**

- `src/lib/server/services/member-service.ts:147-199`
- `src/lib/server/repositories/member-repository.ts:304-357`
- `src/lib/server/repositories/member-repository.ts:390-469`
- `src/lib/server/services/member-service.test.ts:219-275, 489-555`

**Cause.** `invite` checks `isMemberEmail` and `earlier.role` before an unconditional
`ON CONFLICT DO UPDATE`, and `redeem` inserts the membership from a stale snapshot and deletes the
invitation by `id` alone.

**Impact.** A manager's stale upsert can overwrite a concurrent owner upgrade; redemption can apply a
stale role and delete a newer invitation; an invitation created concurrently with redemption can
remain and re-admit a member who was later removed.

**Fix.** Make the invitation replacement conditional on a replaceable prior role and on
non-membership, and make redemption conditional on the matching snapshot role and expiry.

**Implemented** on `fix/audit-batch-c-membership-trees` (2026-12-04).

- **The replacement is conditional.** `upsertInvitation` takes the roles the actor may replace and
  puts them in the upsert's `setWhere`, beside a check that the address is not a member. An offer
  whose role the actor may not replace is left alone, and the write returns null.
- **A member is refused by a guard.** The same batch carries a `failIf` on the membership, so an
  address that has become a member is refused outright with the 400 the members page already
  shows, rather than an offer being written beside a membership.
- **The service turns a refusal into an answer.** `MemberService.invite` re-reads the address when
  the write returns null and answers 400 for a member, 403 for an offer the actor may not replace,
  and 409 for anything else, so a raced invitation is a refusal rather than a silent overwrite.
- **Redemption is conditional on the snapshot.** The membership is inserted by an
  `INSERT ... SELECT ... FROM tree_invitations WHERE id = ? AND role = ? AND expires_at = ?`, so it
  is written only if the offer still says what the snapshot said. The offer is deleted by a
  matching conditional delete in the same batch, so a newer offer for the same address survives. A
  stale snapshot is skipped without an error, and the offer stays pending for the next request.

**Residual.** The comparison uses the role and the expiry only, so an offer replaced with the same
role and the same expiry is read as the original one. An offer written while the address was not a
member, and taken up later through another route, still stands and can re-admit that person once
the membership is removed.

**Checklist**

- [x] Make the invitation replacement conditional on a replaceable prior role and on non-membership
- [x] Make redemption conditional on the matching snapshot role and expiry
- [x] Cover a concurrent invite and redeem with a test

#### 8. Tree creation is non-atomic, and slug allocation races — [MEDIUM]

**Locations**

- `src/lib/server/repositories/tree-repository.ts:300-359`
- `src/lib/server/services/gedcom-service.ts:297-408`
- `src/lib/server/services/tree-create.test.ts:45-62`
- `src/lib/server/services/gedcom-service.test.ts:315-443`

**Cause.** `create` reads the position and the slug, inserts `trees`, and then separately inserts the
owner `tree_memberships` without a batch, so concurrent creators can collide on the `trees.slug`
unique constraint with no retry. A new-tree import creates the tree before the staging and import
steps that can still fail.

**Impact.** Ownerless trees on partial failure, raw 500s on concurrent slug allocation, and empty
trees left behind by failed imports.

**Fix.** Batch the `trees` and `tree_memberships` inserts, retry the slug allocation on the unique
constraint error, and clean up a newly created tree if the later import setup fails.

**Implemented** on `fix/audit-batch-c-membership-trees` (2026-12-04).

- **The tree and its owner are written together.** `TreeRepository.create` puts the `trees` insert
  and the owner `tree_memberships` insert in one batch, so a tree with no owner cannot exist.
- **A lost slug race is retried.** The batch is retried, and only when it fails on the
  `trees.slug` unique constraint, with a freshly allocated slug. After 5 attempts the tree is
  refused with a 409 rather than a raw 500, and any other failure is raised as it is.
- **A failed import leaves no tree.** `GedcomService.importFile` wraps the staging, the queueing
  and `runLockedImport` in one `try`, and deletes a tree it created itself when any of them
  throws. The original error is what the caller sees; a cleanup that fails is logged, and the
  error is still raised.

**Residual.** The slug is allocated by reading the taken slugs and then inserting, so two creators
can still pick the same one; the retry is what settles it, and it is bounded at 5 attempts. The
cleanup removes the tree only when this request created it, so an import into a tree that already
existed leaves that tree alone.

**Checklist**

- [x] Batch the `trees` and `tree_memberships` inserts
- [x] Retry the slug allocation on the `trees.slug` unique constraint error
- [x] Clean up a newly created tree when the later import setup fails
- [x] Cover two concurrent tree creations with a test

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

- `src/routes/api/media/[...key]/+server.ts:69-78`
- `src/lib/server/http/export-storage.ts:84-92, 96-102, 110-118`
- `src/routes/api/media/[...key]/serve.test.ts:218-244`
- `src/lib/server/services/gdz-export-service.test.ts:231-298`

**Cause.** The media GET opens an R2 object and returns 304 on an ETag match without
`object.body.cancel()`. `openSegmentedExport` errors on a size mismatch without cancelling
`segment.body`, and clears `reader` without `releaseLock()`.

**Impact.** Unconsumed R2 response streams on 304 revalidations and on export failures.

**Fix.** Call `await object.body.cancel()` before returning the 304, cancel `segment.body` on a
mismatch, and call `reader.releaseLock()` when `done`.

**Implemented** on `fix/audit-batch-b-uploads-r2` (2026-12-03). Both leaks are closed at the point
where the response stops being sent.

- **A 304 cancels the body it does not send.** The media route cancels `object.body` before it
  returns the 304, so the R2 response is not left open for a revalidation that carries no bytes.
- **A refused segment is cancelled.** `openSegmentedExport` cancels the segment body when the
  segment is missing or its size does not match the manifest, then errors the joined stream.
- **A finished segment releases its reader.** When a segment's reader reports `done`,
  `openSegmentedExport` calls `releaseLock()`, so the reader's lock does not keep the finished
  stream unreleased.

Every one of the three is wrapped in `try`/`catch`, so a cleanup that fails cannot turn the
response it belongs to into an error: a 304 that cannot cancel is still a 304, a segment that
cannot cancel still errors the joined stream, and a reader that has already been released or has
errored is not a failure. The `catch` covers a thrown error and a rejected promise alike, so a
`cancel` that throws synchronously is ignored in the same way as one that rejects — which a
`.catch()` on the returned promise alone could not do. The joined export stream's own `cancel`
callback is guarded the same way: it runs when a client walks away from the response, and an R2
cancel that fails there is worth no error on a response nobody is reading.

**Checklist**

- [x] Call `await object.body.cancel()` before returning the 304
- [x] Cancel `segment.body` on a size mismatch
- [x] Call `reader.releaseLock()` when `done`

### Low

#### 11. Unchunked `inArray` queries can hit the D1 bind-parameter limits — [LOW]

**Locations**

- `src/lib/server/repositories/user-repository.ts:290-326`
- `src/lib/server/repositories/association-repository.ts:24-48`
- `src/lib/server/repositories/search-repository.ts:127-140`
- `src/lib/server/repositories/chunked-id-reads.test.ts:98-144`

**Cause.** `soleOwnerTrees` (`user-repository.ts:298-301`), `keptBlocksQuery` and `xrefSql` pass
arrays to `inArray` without `chunkIds`.

**Impact.** SQLite parameter-limit errors for users in more than 95 trees, or for direct callers of
`keptBlocksQuery`.

**Fix.** Apply `chunkIds` consistently.

**Implemented** on `fix/audit-batch-c-membership-trees` (2026-12-04).

- **`treesWithOwners` is chunked.** The farewell email's tree list is read with
  `chunkIds(ids, 90)`, so a person in more than 90 trees is read in several statements instead of
  one that would exceed D1's 100 bound parameters. A test builds 110 trees and reads them back.
- **`keptBlocksQuery` is documented as an internal helper.** It binds each XREF twice, so it takes
  at most 40 per call; `keptBlocks` does the chunking, and the contract is written on the query
  itself for any other caller.
- **`xrefSql` is bounded rather than chunked.** `xrefCandidates` returns at most 8 variants of
  what was typed, so the candidate list is always short and never needs chunking. The bound is
  written on `xrefSql`, which is where the parameters are bound.

**Residual.** `soleOwnerTrees` needed no chunking: it matches the other owners with `not exists`
rather than an `inArray` list, so it binds no per-id parameter. The audit's cause named it in
place of `treesWithOwners`, whose `inArray` was the list in question.

**Checklist**

- [x] Chunk `treesWithOwners` with `chunkIds`
- [x] Keep `xrefSql` within the parameter limit, by bounding the candidate list instead of chunking it
- [x] Make `keptBlocksQuery` chunk its own input, or document it as an internal-only caller

#### 12. The public-pass cookie is a globally shared bearer value — [LOW]

**Locations**

- `src/lib/server/auth/public-pass.ts:42-57`
- `src/lib/server/auth/public-pass.ts:59-78`
- `src/routes/verify/+page.server.ts:49-55`
- `src/hooks.server.ts:280-286`

**Cause.** `issuePublicPass` signed only the expiry timestamp (`<expires>.<HMAC>`), so every visitor
who solved the Turnstile challenge in the same second received an identical token.

**Impact.** One solved challenge can be shared across visitors for 24 hours. The per-IP
`PUBLIC_READ_RATE_LIMIT` still applies.

**Fix.** Include a random nonce, and optionally bind the pass to `cf-connecting-ip`.

**Implemented** on `fix/audit-batch-a-auth` (2026-12-03). The pass value is now
`<expires>.<nonce>.<HMAC>`, where the nonce is a `crypto.randomUUID()` and the signature covers
both the expiry and the nonce. Two visitors who solve the challenge in the same second therefore
hold different values, and a value read off one visitor's cookie is not a value another visitor
already has. `isPublicPassValid` accepts only the three-part shape, so a pass issued before this
change no longer validates: the holder's page load is sent back to `/verify` and their API read is
refused with a 403, until they solve the challenge again.

**Not done, deliberately.** The pass is not bound to `cf-connecting-ip`. The per-IP
`PUBLIC_READ_RATE_LIMIT` already caps abuse from one address, and binding the pass to the address
would break the readers it is meant to serve: everyone behind one NAT or mobile carrier, and a
local developer whose address changes between requests.

**Checklist**

- [x] Add a random nonce to the signed value
- [x] Decide whether to bind the pass to `cf-connecting-ip` — not bound; see above
- [x] Keep `isPublicPassValid` accepting the new value shape

#### 13. The admission cache `tokenExpiresAtMs` cap is never passed — [LOW]

**Locations**

- `src/lib/server/auth/resolve-user.ts:27-31, 79-83`
- `src/lib/server/auth/access.ts:206-215, 265-275, 310-318`
- `src/hooks.server.ts:197-203`

**Cause.** `hooks.server.ts` omitted `tokenExpiresAtMs` when it called `resolveUser`, so
`admissionExpiryMs` always used the 60-second `ADMISSION_CACHE_TTL_MS`.

**Impact.** A code and comment mismatch. The cached admission can outlive an expired token by up to
60 seconds; tree access is still checked on every request.

**Fix.** Pass `payload.exp * 1000` from `validateAccessJwt` through `hooks.server.ts`, or remove the
unused parameter and update the comment.

**Implemented** on `fix/audit-batch-a-auth` (2026-12-03). `validateAccessJwt` returns the token's
own expiry as `expiresAtMs` (`payload.exp * 1000`) on both the dev-bypass and the signed path, and
`hooks.server.ts` passes it to `resolveUser` as `tokenExpiresAtMs`. `admissionExpiryMs` takes the
earlier of the 60-second TTL and that expiry, so a cached admission never outlives the sign-in it
was computed under. The dev bypass has no token, so it passes no `tokenExpiresAtMs`; the comment on
the option now says so.

**Checklist**

- [x] Pass `payload.exp * 1000` from `validateAccessJwt` through `hooks.server.ts`
- [x] Update the comment in `src/lib/server/auth/resolve-user.ts:27-31`

## Performance, configuration and residual notes

- **N+1 loops.** `src/lib/server/services/tree-service.ts:256-271`,
  `src/lib/server/services/member-service.ts:90-106, 226-248`,
  `src/routes/trees/[id]/settings/+page.server.ts:33-45`,
  `src/lib/server/services/place-match-service.ts:226-241`.
- **Full-tree loads,** bounded by [ADR-040](../adr/ADR-040.md)'s 5,000-person threshold:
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
