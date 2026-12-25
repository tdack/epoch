# Backlog

Open fixes first, then proposed additions and changes, grouped by area. Finished work is not listed
here; the reasons behind past decisions are in [decisions.md](./decisions.md) (one file per ADR in `adr/`), and the shape of the
system is in [architecture.md](./architecture.md). Remove an item when it ships, and add an ADR (a file in `docs/adr/` and a row in decisions.md) if
it changes a decision.

Last reviewed: 2026-12-06.

## Part 1: Open fixes

### Security and privacy

- **Relationships through a private ancestor are hidden** from a restricted viewer with no sign they
  exist, when private people are omitted. Decide whether that is the intended behaviour. (ADR-015)
- **A 5.5.1 export writes `RESN confidential` as `RESN privacy`.** 5.5.1's `RESN` holds one value;
  a 7.0 export keeps the word. (ADR-015)
- **The living rule does not read relatives' dates** (webtrees' parent, partner, partnership,
  child and grandchild offsets). The `probably_dead_no_death` quality rule lists those people
  instead. Reading them in the predicate needs ADR-015's stored inputs. (ADR-015, amended 2026-10-26)
- **Re-measure the restricted-viewer predicate** in query-plans.md: the 2026-10-26 amendment makes the
  living test one lookup for a death or any old fact, plus one when the recent-death window is on.
  (ADR-015)
- **Restricted-viewer read cost.** A restricted viewer's surname list reads about 12 rows per person,
  and the partnership list's first page reads 650 rows. The stored-column alternative in ADR-015 is
  the next step if a tree outgrows it.
- **Media privacy has a rule for people, partnerships and sources only.** A restricted viewer sees
  a file on a person or partnership only when every person it hangs off is visible, a file on a
  source only when the source is (ADR-028's rule), and a detached file never. A file can attach to
  nothing else, so an event, a note or a repository has no privacy rule of its own for files.
  (ADR-050, ADR-061)
- **The change store does not guard a sub-tree's root.** `subtree.root_person_id` has no foreign
  key (ADR-062), and the delete guards the change store now carries for the tables that do have one
  leave it alone on purpose: person delete is a
  hard delete that an undo reverses with the same id, so a cascade or a `SET NULL` would change the
  sub-tree outside the logged ops and the undo would not bring it back. Deleting the root of a
  sub-tree therefore leaves the sub-tree behind, reading as `isRootMissing` — the page says the
  anchor person was deleted — until an undo restores the person or a manager re-roots or deletes it.
  Accepted for now. (ADR-062)

### Abuse controls

- **The quotas do not bound a user who makes new trees.** Both caps are per tree, and any member
  can create a tree, which starts with a fresh media quota, and a queued import that creates a tree
  is never capped. Accepted for now; the per-user rate limits on import and upload (ADR-066) slow a loop but do not cap how many trees a user may make. (F9)
  
### Media and files

- **Tree deletion can leave unreachable objects.** `deleteTree` removes the rows first, then sweeps
  the tree's `media/` and `staging/` objects. A failed sweep is logged and leaves its objects behind.
  The Files page's unlinked scan skips trees that no longer exist, so the app cannot find them. Add a
  cleanup for `media/` keys whose tree has no row. (ADR-050)
- **An undo can point at a removed object.** An undo of a `delete_person` made before migration 0029
  restores a file row. The unlinked cleanup may already have deleted its bytes, so the file then
  answers 404. (ADR-050)
- **Deleting a file is not undoable, and it blocks earlier undos.** A file delete is not in the
  change log. Once it is gone, an earlier change that touches the row refuses its undo. The confirm
  dialog says so. Decide whether deletes should be logged. (ADR-050)
- **Uploads on the Files page go to the tree the page belongs to.** A file for another tree has to be
  uploaded from that tree's Files page. (ADR-050)
- **The install owner sees metadata of trees they are not in** (ADR-041): file names, sizes, counts
  and totals. They cannot preview or change anything there. The Files link is hidden from
  non-members, so decide whether that metadata should be reachable from the navigation at all.
  (ADR-050)
- **Union-owned files follow the partnership.** A merged partnership's files move to the survivor.
  Deleting a partnership, or its last partner, detaches its files rather than deleting them. Confirm
  this is the intended rule. (ADR-050)
- **A resolve after an undo leaves a superseded object behind.** The object key names the upload
  session (`media/<treeId>/<fileId>-<sessionId>.<ext>`), so a resolve after an undo writes a second
  object and the one the undo left behind is superseded, not replaced. It counts against the tree's
  media quota until a manager runs the unlinked-files cleanup. Accepted for now; deleting it on undo
  would cost a second R2 call on every undo. (ADR-082)
- **A media upload session left in `consumed` is unusable.** A crash between the claim and the copy
  leaves the session claimed, and the upload sweep closes only `open` sessions, so the row lingers
  and the upload cannot be retried. Its staged bytes are removed by the `staging/` lifecycle rule.
  Accepted for now. (ADR-082)

### GEDCOM

- **5.5.1 `CONC` wrapping at 255 bytes** is not implemented. No reader in scope needs it. (ADR-042)
- **Events written before ADR-004's date columns** (`date_raw` with no `date_sort`) never match a
  year-range search, and a lone `FROM x` or `TO y` stored before the parser bounded it sorts as
  undated in Life and At a glance (ADR-059). Run `npm run db:backfill:dates -- --remote` on any
  deployed database that may hold them; it re-derives every stored date from its text. (ADR-004)
- **`_MARNM` handling is unconfirmed against webtrees.** The reading rests on a recollection: level 1
  on the `INDI`, either `Given /Surname/` or a bare surname. A level-2 `_MARNM` under a `NAME` is
  kept as an extra line, not modelled. (ADR-013)
- **A `NAME` line that disagrees with its `GIVN`/`SURN` is written as the file gave it only until a
  part is edited.** The original payload, and the absence of a `TYPE`, are kept as marker lines in
  `gedcom_extra` (`gedcom/name-value.ts`); an edit to any part writes the canonical form. (ADR-013)
- **`events.notes` is still read once on export.** Drop the column in a later contract migration.
  (ADR-029)
- **ADR-082's contract migrations are not done.** Reads still fall back to `coalesce(object_id, id)`
  for files with no object (`media-repository.ts`); once every install has run
  `db:backfill:media-objects`, make `object_id` NOT NULL, drop the fallback and rebuild
  `media_items`/`media_links`. Notes and citations on a media object are still kept GEDCOM lines,
  not rows. (ADR-082)
- **Retire the GEDCOM import queue.** Imports moved to `GEDCOM_IMPORT_WORKFLOW`; the queue binding
  and its consumer (`wrangler.jsonc`, `workers/entry.ts`, `workers/import-consumer.ts`) only drain old
  messages. Remove them once a deploy has seen the queue empty. (ADR-074)
- **Check `.gdz` on the real Workers runtime:** `DecompressionStream('deflate-raw')` and the
  segmented export download are tested only under Miniflare. (ADR-074)
- **A source or shared-note merge or delete is refused when what it moves besides citations and
  note uses (files, notes, tasks, repository links) passes 300 rows.** Citations and uses go in
  steps (`stepOps`); the rest does not. Step those too if a source ever carries that much. (ADR-028)
- **Undo after a stepped merge or delete reverts only its last step.** Each step is its own change;
  undo the earlier ones from the change history.
- **`FONE` and `ROMN` under a place are kept verbatim,** so a 7.0 export writes them as 5.5.1 tags,
  not as 7.0 `TRAN`. Convert them when the place model needs transliterations. (ADR-051)
- **`@@` inside an email or web value** follows the codebase-wide text rule, like every other text
  field. Contact fields may need their own rule about escaping. (ADR-051)
- **Sub-lines dropped by earlier imports are not recovered.** `DATE`, `CAUS` and `AGE` children are
  kept from migration 0041 on (ADR-051). Trees imported before it lost them; a replace-mode re-import
  of the file recovers them, and the fact-details backfill does not.

### Search, lists and performance

- **Two-letter and one-letter name searches still scan the tree's names.** Trigram cannot index
  fewer than three characters, so a query whose words are all shorter reads every name in the tree
  (about 4 to 8 rows per person). Words of three or more letters use the name index (ADR-049).
- **Name search ranks folded matches as "contains" when the stored name has a diacritic.** The index
  folds "müller" to "Muller", but the ranking compares the stored text as written, because SQL cannot
  fold it (ADR-049). A stored "Müller" found by "muller" ranks below whole-word matches. Fixing this
  needs a folded column the triggers can fill, which SQL cannot compute. Decide with a measured case.
- **A few writes read the whole tree, by design (ADR-055).** Every other write loads a scoped
  snapshot (a fact edit on the 5,324-person corpus fell from 34,412 rows to 7; query-plans.md,
  "Write cost"). What stays whole: `merge_sources`, `merge_notes`, `merge_people`,
  `merge_unions` (each reads every use of the records it folds), `standardise_dates`,
  `rewrite_place` and the quality report. Two rare paths fall back to the whole tree for
  correctness, not by kind: a partnership with no partners in any scoped snapshot, and a chain of more than three loads (a task about a note that is used on a repository, which
  needs task, note, repository, link, source). Neither is worth a fourth load.
  A scoped load costs three to five sequential batches (a partnership edit, `add_parent`, or an
  edit of a note, task or repository adds a second or third load of the same shape), so round trips
  fall less than rows. `add_parent` still reads every `parent_child` row for its cycle check, as
  `add_child` does (about 11,000 rows on the corpus); a recursive CTE walking only the new parent's
  ancestors would bound it, if trees grow far past that. A loaded link can name a partnership the
  snapshot does not hold; `write-scope/partnerless.test.ts` sweeps every scoped kind for that case
  and finds no difference, so no rule loads those partnerships in general.
- **A union label can number against an unrelated union.** The labeller numbers single-partner
  partnerships that share a display name elsewhere in the tree ("1 of 2"); a scoped load cannot see
  the unrelated one, so the label can differ from the whole tree's. Cosmetic; it predates ADR-055.
- **Offset pages are linear in the offset,** and the surname list reads about 6.5 times the tree's
  people (about 12 for a restricted viewer). FTS5 does not help either. A keyset cursor on
  `(surname, given_name, id)` fixes deep pages; surname counters help only unrestricted roles; the
  stored inputs in ADR-015 (`has_death`, `birth_upper`) are the step for restricted reads. Measure on
  a real large tree first. (ADR-014, ADR-015)
- **Restricted source, repository and note list pages still build their visibility sets over the
  whole tree.** Single-record and known-id checks now read only that record's citations or
  attachments (query-plans.md, "Evidence"), but a paged list cannot test visibility after `LIMIT`
  without changing page contents and `hasMore`. Most of what remains is `vp`, every visible person,
  built per request. Storing visibility inputs as columns (ADR-015) is the step if a tree outgrows it.
- **Small evidence and notes races, accepted.** Two people bulk-citing one source for the same
  people at the same moment can both add a citation to the same person, and notes added at the same
  moment can share a sort order. A shared note with no text cannot have its format or language
  edited.
- **The restricted-viewer Files list scans up to 500 rows per request.** `FILE_SCAN_CAP` bounds the
  cost, but the sort is not covered by an index, so each page reads the table in order. A page can
  be short or empty while `nextCursor` is still set. Index the sort, or store visibility as a
  column, once a tree outgrows it. (ADR-050)
- **Unsurnamed people sort first** in the people list, because an expression in `ORDER BY` would lose
  the index.
- **Recents are recorded only on the person page and on a focus-box pick,** not when the tree
  refocuses by double-click. Marks for people deleted for good are not pruned (they are just not
  shown). Marks are not in a GEDCOM export.
- **Place list cost** is one pass over the tree's events, like the surname list.
- **Relationship paths are capped** at 20 generations or 3,000 people ("stopped at its limit").
- **A person card truncates the name at 22 characters,** so a long given name loses its end before
  the "née" line.

### Members and invitations

- **No ownership transfer wizard.** An owner makes another owner, then steps down. (ADR-016)
- **Cloudflare Access is configured separately.** An invited address must also be allowed by the
  Access policy; the app cannot edit it. `npm run setup -- allow <email>` covers a policy the setup
  tool created.

### Tests

- **E2E specs find a fact's fields by label.** `getByLabel('Type')` also matches "Sub-type", so use
  `{ exact: true }` for any label that is part of another (see `e2e/facts.spec.ts`).
- **Test data is imported by relative path.** Tests read `test/data` files through relative
  `?raw` imports, so moving the directory breaks them at a distance. One shared path constant, or
  fixtures beside the tests, would keep the paths in one place.

### Code structure

- **Some responses still have no contract.** `src/lib/shared/api-contracts.ts` now types the tree,
  person, relationship, impact, undo, list, graph, search, files, members and import responses on
  both sides. The settings, profile, uploads, places, sources, notes, tasks and other edit endpoints
  are not annotated, so a renamed field there would not fail the typecheck. Annotate them as they
  are touched.

## Part 2: Proposed additions and changes

### 3D views

- **Printing or exporting a 3D view,** free VR, and drawing cousins in the flat hourglass are out of
  scope today. The flat view prints and downloads as a poster (ADR-081).

### Settings

- **More app-wide settings beyond colours and reduced motion.** Left out of the first settings page
  (ADR-054), because they touch many render sites. The date format is now per tree (ADR-079):
  - **Name display order** (given then surname, or surname first), including how the "née" line and
    list sort labels read. `displayNameWith` (`shared/name-types.ts`) is the start, but cards, lists, search results and the
    3D labels each format names themselves.
  - **Display-panel defaults** (siblings, step families, collateral depth), so the toolbar's
    "Display" settings start where a person likes them. Today they reset to the view's defaults.
  - **A 3D quality cap** (pixel ratio, labels) for slow devices.
  Like colours, these would layer the way webtrees does: a built-in default, a site default the
  install owner sets, and a per-user override.

### Profile and leaving

- **Erase** (ADR-070, after Leave in ADR-072). Blank the email and name of a person who has left to
  "Former member", keeping the id for the audit log. Needs a way for the install owner to ask for it,
  and a test that the erased person is still refused by admission.
- **Remove a stale avatar object when a user is deleted by hand,** and a periodic sweep for
  `avatars/` objects with no `users.avatar_key`.

### Charts, reports and views

- **Compact chart.** The remaining item of the fan, hourglass and compact set. (ADR-020)
- **Comparative timeline.** The Lifespans chart (ADR-086) puts a person's ancestors or descendants on
  one time axis; all the events of a few chosen people side by side, and lifespans for a whole tree
  or sub-tree, are still open.
- **The pedigree and descendants charts say "further ancestors exist" from unmasked rows,** so a
  restricted viewer can be told that someone hidden is there. The Lifespans chart loads one more
  generation and answers from masked rows; the others could do the same. (ADR-015, ADR-086)
- **Other relatives' events in the person page's Life timeline.** Children's births are shown
  (from the summary's `birthSort`); a parent's, sibling's or partner's death and grandchildren's
  births, as webtrees offers, are not. (ADR-058)
- **Report follow-ups** (ADR-080):
  - The place page answers 404 for a place with no facts of its own (Ireland when only "Cork,
    Ireland" has facts), so its places-within list cannot be reached.
  - The calendar's default month is the server's UTC month, and in the `.ics` file a 29 February
    anniversary recurs only in leap years.
  - Tiling a wall chart across A4 sheets, and a d'Aboville or Henry choice on the descendant chart.
  - The family book's name index sorts on the last word of the display name, which misfiles "Jr."
    and particles.
  - **Records and statistics:** oldest, youngest parent, longest partnership,
    people per century and age at death, read through `ViewerScope`. The Overview's figures show
    only the oldest person today.
  - **CSV for every tabular report:** the calendar, place report and source usage
    have one; the relatives list, Quality and Tasks do not. Built in the browser from what the page
    holds, as the others are.
- **Flat tree poster follow-ups** (ADR-081):
  - File, Print from the browser menu bypasses the poster button and prints only a note; only the
    button and Cmd-P or Ctrl-P draw the poster first.
  - The PDF download is untested in Safari and in the installed app on macOS and iPhone, and
    Safari's print may ignore the poster's page size.
  - Names keep the cards' on-screen truncation, which loses more on paper than it saves.
- **A request access flow:** a signed-out visitor (or a signed-in non-member) asks to join a tree,
  and a manager accepts (sending the usual invitation) or declines. None exists today; admission is
  invitation only (ADR-034).
- **Overview follow-ups.** The Overview tab has on-this-day, coming-up, figures, your tasks and
  the latest changes. It does not yet honour a sub-tree lens (it says so), show quality-finding
  counts (the report reads every table, too heavy for a page opened often), or name who made each
  change. A dual-dated (Julian) day is never an anniversary.
- **The tree tabs overflow a phone.** At 375px the tab row shows about 218px; Tree, People,
  Partnerships and Places alone need about 315px, so the row scrolls behind a fade, and Overview
  added another 90px. Fixing it means regrouping the tabs on narrow screens, not shortening one.
- **Branch (clippings) export** for a selected person and bounded relatives, with privacy enforced.
  Export is whole-tree only today.
- **Pedigree collapse in charts.** An ancestor reached twice should render once, with a dashed link
  or an "also appears as" badge, never a duplicate card.
- **A text alternative to the graph for screen readers,** with arrow-key navigation between
  related nodes (confirm what shipped against the accessibility audit below). The flat view's
  minimap shipped (pointer only, hidden from assistive technology); the 3D views have none.
- **Phone layouts** for the core screens (see PRODUCT.md).

### Search

- **Phonetic search (Soundex/Daitch-Mokotoff),** as a second column of the ADR-049 FTS table. The
  code is computed in the app, so a trigger cannot write it; needs its own ADR.
- **Boolean query syntax, saved searches, and source and note search.** For note and source text,
  Cloudflare AI Search (hybrid BM25 and vector) or Vectorize may fit where name search does not, if
  limited to what everyone may see or once privacy can be a metadata filter. (ADR-049)
- **Place-based search by hierarchy,** once places have a hierarchy.

### GEDCOM import and export operations

- **The import lock's rollback limit.** `wrangler rollback` restores the code, not the schema:
  migration `0058` adds `dataset_result` and `idx_import_job_tree_active`, and a rollback drops
  neither. Reverting the per-tree import lock needs a forward migration that drops the index, and
  the column once the old code no longer reads it. The old code, run against the new schema,
  answers 500 rather than 409 when an import races another. (ADR-074)
- **A crashed synchronous import holds its tree for up to 15 minutes.** The lock expires with the
  job's heartbeat, and a request that dies leaves the row `running` with no further heartbeat, so
  the tree answers 409 to every new import until the 15 minutes pass. A `.ged` import beats only at
  its start and at its own write, so one that runs longer than that can be expired by a competing
  start, and its own write is then refused. (ADR-074)
- **Job UX for import and export:** progress, cancellation, diagnostics, downloadable reports and
  retained job history. Progress is a status poll today. (ADR-040)
- **Preview counts for preserved structures outside events.** The preview counts the lines kept
  under events (`retainedTags`, ADR-051). Lines kept on individuals and families, and name extras,
  are not counted yet, so the preview under-reports them.
- **Keep the original upload and its checksum** privately for recovery and audit, under a retention
  policy.
- **Preserved-source export profile** where valid, beside GEDCOM 7 and 5.5.1.
- **Large-corpus performance targets** measured and documented for import, export and charts.
- **Export UI for exporting tasks;** research tasks are Epoch's own and are not exported. (ADR-029)
- **An export audit is deliberately not planned.** The owner does not want account-level
  accountability tracing, and `change_log` (ADR-007) is scoped to tree content. (ADR-042)

### Fact details

- **Edit and show fact details on family events.** The partnership DTO and the union editor carry
  only the date and place. Family events are stored and exported with their details (ADR-051).
- **Decide what a fact-level `RESN` should do.** It is kept and shown read-only. Its contact fields
  and address are shown to anyone who can see the person. Decide whether `confidential` or `privacy`
  on a fact should restrict them, as the person-level `RESN` does (ADR-015, ADR-051).
- **Structured address editing (`ADR1` to `CTRY`).** The address is edited as text, so its
  structured parts are kept only while the text still matches them, the rule ADR-028 applies to
  `gedcom_layout`. Editing the parts would need its own staleness rule (ADR-051).
- **Edit associations (`ASSO`).** The person page's Family section shows imported godparents,
  witnesses and the like in both directions, read from the kept lines through two partial indexes
  (migration 0047); nothing can add or change one. Editing would want associations stored as rows,
  not text found inside kept lines.
- **`HUSB` and `WIFE` `AGE` under family events** stay retained. Model them with the partnership
  details (ADR-051).

### Records and editing (open gaps from the 2026-10-26 webtrees comparison)

- **Duplicate sources, notes and repositories** as quality rules; people and partnerships have them.
- **Repository merge.** People, partnerships, sources and notes merge; repositories do not.
- **Reorder children by hand.** Children sort by birth, so undated children and twins cannot be ordered.
- **Suggest the anchor's surname** when adding a child (the field starts empty).
- **A read-only GEDCOM view** of a record for editors and above, from the export serialiser.
- **Recent changes for contributors and viewers,** limited to records they may see. The change log
  needs `record:edit` today.
- **Privacy options webtrees has:** show a private person's name only, relationship-path privacy
  (living relatives within N steps of the viewer's self-person), and per-fact-type restrictions.

### Collaboration and change control

- **Contributor suggestions and pending changes,** with manager approval and rejection, and a
  matching capability. Editors keep editing directly. Optional, not a priority: if built, everyone
  is trusted by default (every member already invited and accepted keeps editing directly), and the
  invitation offers a "changes need approval" choice per invitee, like webtrees' per-user
  `AUTO_ACCEPT`.
- **Conflict review.** Record history and undo of any change by id shipped in ADR-068.
- **Filtered export for lesser roles,** and a review of logs, caches, R2 keys and metadata and error
  messages for privacy leaks.
- **Authorization matrix coverage for every background job and queue consumer,** not only HTTP
  transports.
- **Notification of research-task assignment,** and a notes screen for repositories. (ADR-029)
- **Decide whether editors should be restricted from private people.** Today editors see everyone,
  because they can change any record anyway. (ADR-015, ADR-016)

### Media and documents

- **`.gdz` follow-ups** (ADR-074, ADR-082): a Playwright run that imports a `.gdz` with media and
  exports it again; optional pre-signed R2 part URLs for uploads; a test for the media export caps
  (`MEDIA_EXPORT_MAX_PEOPLE`, `MEDIA_EXPORT_MAX_FILES`); a file deleted mid-export leaves a `FILE`
  line with no zip entry.
- **Image dimensions and safe derivatives generated asynchronously,** idempotently.
- **Galleries, record thumbnails, ordering, captions and download permissions.**
- **Scanned documents** (certificates) with transcription and citation workflows.
- **A backup policy for R2.** Checksums are filled in by the scheduled handler (`fill-checksums.ts`).
- **Move legacy media keys, if they are ever to change.** Legacy keys (`media/<treeId>/<entityId>/<file>`)
  are still read and are not moved; new uploads use `media/<treeId>/<mediaId>.<ext>` (ADR-050). Any
  move needs an inventory of ownership, checksum, MIME type and dangling links first.

### Places and maps

- **Hierarchical places** that keep the exact historical text on each event.
- **Aliases and historical names** on places, and confidence in a place's location.
- **Pedigree map and migration arrows** on the ancestor view.
- **Time slider over the maps,** so a place's facts can be seen by date.
- **OpenHistoricalMap boundaries** for places whose extent has changed.
- **Hierarchical places seeded from geocoder address parts** (ADR-078).
- **Deciding ODbL for exporting geocoded coordinates** (ADR-078). Until it is decided, they are not
  exported.
- **The CSP is fixed at build time,** so a custom tile host needs a code change (ADR-078).
- **Photon's public server is unreliable from Workers.** On 2026-10-27, `photon.komoot.io` answered
  Cloudflare error 521 (the origin refused the connection) to the place-matching job. Changing the
  Photon address in Administration → Maps to another server fixed it. The job does not retry, so a
  run against a failing server leaves places with no candidates until it is run again. Options:
  retry 520–527 answers with a backoff, change the default server, or self-host Photon (ADR-078).
- **The Places page reloads the whole map data on every list page.**
- **Partnership events are not on the person life map.**
- **The place-field OSM suggestions are only in the fact and partnership-event editors,** not the
  add-person and relationship dialogs.

### Operations

- **Per-tree read loops.** `TreeService.selfPersonNames` and `homePersonNames` read once per tree the
  user belongs to; the 2026-12-02 audit found the same pattern in member-service, the tree settings
  page and place matching. Batch them if a user's tree count grows.
- **D1 recovery runbook** (Time Travel, tested exports) and a documented, rehearsed restore of D1
  and the required R2 assets. `wrangler d1 export` refuses the database, which holds the FTS5 name
  index (migration 0029, ADR-049). The runbook needs a script that drops `name_fts` and
  `name_fts_key`, exports, then recreates both and repopulates them with the backfill in
  `drizzle/0029_name_fts.sql`. Time Travel is not affected.
- **Job dashboards, structured privacy-safe logs, and storage and cost metrics.**
- **Development, staging and production configuration separation,** reproducible provisioning.
- **A tree on its own subdomain: the rest** (ADR-057).
  - **Short addresses** (`dacks.example.com/people/x`).
  - **Whether the app host should redirect a flagged tree to its subdomain.**

### Release hardening

Nothing below has started as a phase. Findings return to the area that owns them.

- **Threat model** for identity, authorization, privacy inference, import parsers, uploads, R2
  delivery, exports and destructive commands.
- **Authorization tests at every route, server action, queue consumer and workflow step;**
  CSRF and origin protections where applicable; secure response headers.
- **Fuzz and mutation-test the GEDCOM parser,** and enforce size, depth and count limits.
- **Accessibility audit to WCAG 2.2 AA:** navigation, editors, dialogs and drawers, graph
  alternatives, contrast, focus and reduced motion.
- **Performance tests** on small, medium and large trees, profiling D1 reads and writes, pagination,
  layout and job memory and time; no whole-tree API dependency (the bounded whole-tree 3D read in
  ADR-035 is the one capped exception).
- **Resilience tests:** queue retries, duplicate delivery, workflow failure, migration interruption
  and concurrent edits.
- **Production observability:** error tracking and job alerts.
- **Documentation:** deployment, Access setup, role model, backup and restore, migration, import
  diagnostics, privacy behaviour and a collaborator guide.
- **Release migration rehearsal and rollback procedure,** with smoke tests on a fresh deployment and
  an upgraded snapshot.
- **Dependency and licence review,** and removal of dead paths.

### Setup tool (`npm run setup`)

The tool is built in `tools/setup/`.

- **`--deploy-auth=ephemeral` is refused for now.** Reconcile needs a wrangler token to inspect an
  existing Worker, which a minted deploy token cannot provide. Make it reachable or remove the code.
- **Re-check on each wrangler upgrade** whether `wrangler deploy` honours `CLOUDFLARE_CF_AUTH`, which
  would allow one consent instead of two. Also check that a D1 binding with no `database_id` still
  resolves by `database_name` (resource provisioning, behind the hidden `--x-provision` flag that
  defaults to on), which ADR-043 relies on.
- **Open owner decisions:** the default deploy auth (second OAuth consent, or a single-consent
  ephemeral token); whether to keep `cf` pinned as a devDependency; whether setup should onboard the
  Email Sending domain or only report its status (report only is proposed, since verification
  touches DNS).
- **Post-deploy tag check.** Mark-configured restores tags a deploy dropped but does not report that
  they were dropped; report it.

### Sub-trees (ADR-062)

- **List every tree's sub-trees in the switcher.** Only the current tree's arrive with its summary.
  Listing all of them would make the tree-list endpoint resolve visibility for every tree, so it
  needs a cheap, per-viewer list first.
- **A scoped seed for sub-tree writes,** so an edit to a sub-tree loads only the rows its scope
  needs. Measure first, as the scoped reads were measured (ADR-062).
- **Materialise membership if trees grow large.** The lens is a recursive read over indexed edges.
  If the plan tests or a measured scoped read fail on a tree of tens of thousands of people, store
  members and maintain them in the same mutations that change `parent_child`, `union_partner` or a
  person.
- **Tests not yet done:** a tree host (`dacks.example.com/trees/dacks~bouvier-line`) and the
  remembered-focus order (URL `focus`, then the focus remembered for this sub-tree, then its root,
  then the tree's default) end to end. A public visitor reading a sub-tree is covered by ADR-069's
  tests at the load level; a browser e2e needs a way to run signed out, which the dev bypass lacks.

### Group facts and bulk citations (ADR-071)

- **Edit all copies of a group fact.** Copies are independent events, so fixing the date of an
  Emigration means editing each. Offer "apply to the other copies" by matching type, date and place
  among the family.
