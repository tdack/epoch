# Changelog

Epoch has no tagged releases yet; `main` deploys continuously to Cloudflare. This log groups the
significant changes by week, newest first. It was written retrospectively from the git history, so
it summarises themes rather than listing every commit. Decisions and their reasons are in
[docs/decisions.md](docs/decisions.md); open work is in [docs/backlog.md](docs/backlog.md).

## 2026-12-21 to 2026-12-27

### Added

- **A Lifespans chart puts a person's ancestors or descendants on one time axis.** It is a fifth chart
  style beside Fan and Hourglass. A bar is solid only where the dates prove the person was alive, pale
  across an inexact date, and fades where no date is recorded (ADR-086).

### Security

- **Cross-site writes are refused, and Access verification comes from a shared package.** Epoch's
  hand-rolled Access JWT verifier is replaced by `sveltekit-cf-access`, which also refuses every
  POST, PUT, PATCH and DELETE whose `Origin` is not Epoch's own, so a cross-site request carrying
  the Access cookie can no longer write. Who is admitted, invitations, roles and removal are
  unchanged (ADR-087).

### Changed

- **The Access vars are renamed.** `CF_ACCESS_TEAM_DOMAIN` is now `ACCESS_TEAM_DOMAIN`,
  `CF_ACCESS_AUD` is `ACCESS_AUD`, and the local `ACCESS_BYPASS_DEV=true` is
  `AUTH_BYPASS=<email>`. Set the new names on a deployed Worker before deploying this change.

## 2026-12-07 to 2026-12-13

### Security

- **Place search can no longer be held by one caller.** Place search is held to a per-user budget
  (`GEO_RATE_LIMIT`), and the shared Photon courtesy queue refuses a caller whose wait is past the
  request timeout instead of advancing an unbounded schedule, so a burst of unique searches can no
  longer stall geocoding for everyone in the isolate. A saturated Photon queue now leaves a
  place-match batch retryable instead of failing the whole run.
- **A junk signing key can no longer make every request fetch the keys.** The Access JWKS
  forced-refetch throttle is now keyed by `kid` with an isolate-wide minimum gap between refetches,
  so junk-key requests can neither delay the adoption of a genuinely rotated signing key nor force
  an outbound fetch on every request.
- **A handed-over install owner loses install admin on the next request, not up to a minute later.**
  The 60-second admission cache is gone: `resolveUser` now reads the install owner, pending
  invitations and the user row in one D1 batch on every signed-in request, and nothing about
  admission is cached across requests. The previous owner loses install-wide admin on the next
  request, a removed member or a non-member ex-owner is refused at once, and a rename or a
  second-tree invitation shows immediately — all on one round trip, where keeping `isInstallOwner`
  out of the cache had cost one on a hit and two on a miss. Ownership is handed over out-of-band
  (`tools/setup` updates `install_meta.owner_email` from the operator's CLI), so no route on the
  Worker could have cleared a cache.
- **Family group sheets no longer expose vitals of private placeholders.** `privacyOf` now reads
  the `isPrivate` flag a record already carries instead of returning constant `false`, so masked
  graph placeholders keep `isPrivate: true` when summarised and the group sheet withholds their
  birth and death dates and places from restricted viewers.
- **A large file or a large tree is no longer compared pair by pair.** Duplicate families in a
  GEDCOM file, the privacy-leak and note-attachment checks in the data-quality report, a person's
  unions in the relationship graph, a partnership's partners in the impact preview and an import's
  family and link lines are each found by an index or a bound instead of a scan of everything they
  were compared against. A name group's possible duplicates are compared over at most its first 200
  people, and the unconnected-group check uses an iterative union-find, so a chain of thousands of
  parents is walked without recursing off the stack.
- **A storage figure no longer costs a full bucket listing per request.** The endpoint skips the
  listing when the caller may see nothing from it, and each caller's answer is cached for a few
  seconds under a key that holds their own id, so one member is never served another's figures.
- **A percent-encoded media path can no longer forge a GEDCOM line or record.** A 7.0 `FILE` that is
  a relative reference is percent-decoded on the way to 5.5.1, and the decoded text is now escaped
  before it is written, so a terminator in a path folds to a space, a banned control character is
  stripped and a leading `@` is doubled, instead of a raw terminator, a banned character or a pointer
  reaching the file.

## 2026-11-30 to 2026-12-06

### Security

- **Tree deletion hardens against `NO ACTION` foreign keys (audit High #1).**
  `TreeRepository.delete` now pre-deletes the `note_attachments`, `citations` and
  `place_locations` rows for the tree before removing the tree itself, so the delete no longer
  relies on the order SQLite applies its cascades. A schema-introspection test fails when a new
  key into a tree-owned table is neither cascading, nulling, nor pre-deleted. The unpatched
  delete did not abort in workerd D1 (SQLite defers FK checks until statement end), so this is a
  defense-in-depth change for engines that run them per statement.
- **A race on media upload resolution can no longer delete another's bytes.** An upload session is
  claimed once before its bytes are copied, and each resolve writes its own object key, so two
  concurrent resolutions of one file cannot overwrite or delete each other's stored file.
- **One import at a time per tree, and a retry cannot import twice.** An archive import that
  already wrote answers with its committed counts instead of writing again, and a tree refuses a
  second import with a 409 while another runs.
- **The dev bypass cannot be opened by a deployed build (audit Medium #4).** The gate that lets it
  work is now compiled in rather than taken from the build's mode: it is true only for `vite dev`
  and the test runner, and false for every build, so a bundle deployed with the flag set ignores
  it. A build made with `NODE_ENV=development` is no longer the way in.
- **Each solved public-tree challenge now earns its own pass (audit Low #12).** Two visitors who
  solve it in the same second no longer hold the same cookie value, so one solved challenge
  cannot be shared. A pass issued before this change is refused, and its holder solves the
  challenge again.
- **A cached sign-in no longer outlives the token behind it (audit Low #13).** The admission cache
  is capped at the sign-in's own expiry, not only at its own short lifetime.
- **An upload completed and aborted at the same time no longer reports a false success (audit
  Medium #5).** One request closes the upload session, and only that request acts on the result: a
  duplicate completion answers with the same result, and a completion that lost to an abort is
  refused with a 409 rather than reported as a success the session no longer backs. Two completions
  that race to assemble the same parts now both answer with the same result, and an upload the
  database refuses to register no longer leaves its staged bytes behind.
- **A response that carries no bytes no longer leaves an R2 stream open (audit Medium #10).** A
  cached media response cancels the body it does not send, and a segmented export cancels a segment
  it refuses and releases the reader of each one it finishes. A cleanup that fails is ignored, so
  it cannot turn the response it belongs to into an error, and a download the client walks away
  from no longer fails because its own cancellation failed.
- **A tree cannot lose its last owner.** Leaving Epoch or a tree is now refused when the person is
  the only owner of a tree, and the check sits inside the write, so two co-owners leaving at the
  same moment cannot leave a tree ownerless.
- **An invitation is replaced or taken up only when it still says what it said.** Replacing an offer
  now needs the right to replace it and no membership for that address, and an offer is redeemed
  only if its role and expiry still match, so a changed offer is skipped rather than applied from
  a stale read.
- **Starting a tree is atomic, and a failed import leaves no tree behind.** The tree and its
  owner membership are written together, a tree address lost to a race gets another try, and a
  tree made for an import is removed when that import fails.
- **Reads that name many ids stay under the database's parameter limit.** The list of trees on
  the farewell email is read in batches, and the queries that take id lists now say how many
  they bind.
- **A change can no longer leave a fact, a file pointer or a name pointing at nothing.** The
  change store refuses a delete while another editor has just attached one of those to a record, and
  refuses a write that names a record that is gone, so the editor who lost the race is told to
  reload instead.

## 2026-11-16 to 2026-11-22

### Changed

- **Faster sign-in checks.** A returning member is admitted in one database round trip, then from a
  60-second cache. A person newly invited to a second tree gets it up to a minute later.
- **Fewer repeated reads on tree pages.** A tree's membership and privacy settings are read once per
  request and shared by the layout, the page and its services, never kept between requests.
- **Database calls in the request log.** Each request's log line now carries how many D1 statements
  and round trips it made.

### Security

- **A role change withdraws the private-people grant.** Promoting then demoting a member no longer
  leaves them able to read living people; a manager grants it again deliberately.

## 2026-11-09 to 2026-11-15

### Added

- **Private people for a chosen viewer or contributor.** An owner or manager can tick "Can see private
  people" for a viewer or contributor on the Members page. They then read everyone, living people
  included, but still cannot change a private person.
- **Leave one tree.** A member can leave a single tree from Account › My trees, without leaving Epoch.

### Security

- **Public tree checks for bots.** Anonymous readers of the public tree solve a Cloudflare Turnstile
  challenge once a day before it is served. Members never see it. An install opts in by storing
  `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET` as Worker secrets.

## 2026-11-02 to 2026-11-08

### Added

- **Members list shows who each member is in the tree.** Owners and managers can link a member to
  their person, or clear the link, with a Person action on each row; any member can still set
  their own. Changes made for someone else appear in the audit log.

### Changed

- **Members see their own record.** A viewer or contributor linked to their person in the tree now
  sees that person even while living or marked private. Their living relatives stay hidden, and
  seeing the record does not let them edit it.
- **Overview tab** leads with the family: your starting person and your work, then Jump back in
  and Coming up, which now holds today's birthdays, anniversaries and remembrances, with
  statistics last. It says how many people have a dated birth and links to the data-quality
  report. Latest changes name their author and link to the person, partnership or source. Dates
  show in the reader's own time zone from the first load. The births-by-decade chart meets WCAG
  AA contrast and can be read by keyboard, touch and screen reader.
- **Person page** gathers its charts and views (the tree, ancestors, fan, descendants, hourglass,
  relationship and reports) into a Charts and views card at the top of the side column; on a
  phone and in the drawer it folds closed under the toolbar. Edit and Favourite are a pencil and
  a star beside the name; the toolbar keeps Relationship and Record death, and This is me, Merge,
  Make sub-tree and Delete move under More.
- **Chart pages** open with a link back to the person's record and Show in the tree, and the
  chart styles carry the same icons as the record's Charts and views card.
- **Person page map** plots the places of the Life timeline: the person's events and their
  partnerships' marriages and other events. Attributes such as occupation and residence no longer
  get pins.
- **Double-clicks in the tree work again.** In the 3D views, a double-click on a person focuses
  them even when the first click's lit line lands under the pointer. In the flat whole tree, a
  double-click on a card focuses them and leaves the whole tree. The flat view's narrow poster
  button meets WCAG 2.2's 24-pixel minimum target size.
- **File uploads work under `npm run dev`.** The local R2 binding refused streamed parts, so dev
  now buffers each part; the deployed Worker still streams.

## 2026-10-26 to 2026-11-01: Reports, maps, large imports and GEDZip with media

### Added

- **Reports hub** under Research: family group sheets, ancestor and descendant narratives with
  endnotes, d'Aboville and Henry descendant numbering, relatives lists, pedigree completeness and
  brick walls, claims-and-sources summaries, interview sheets, source usage and place reports, an
  anniversary calendar with iCalendar download, CSV downloads, and a family book built from chosen
  sections.
- **Printing**: tree pages, person pages and charts print without app chrome. The partnership page
  prints as a family group sheet. Charts print as A3 to A0 wall charts, and the flat tree prints
  or downloads as a PDF poster or banner.
- **Overview tab**: the family's span, births by decade, on-this-day and upcoming anniversaries,
  your open tasks, latest changes, and first steps for an empty tree.
- **Maps and geocoding**: place locations with a Photon geocoder and a cache. Places, place pages
  and person pages show maps. `PlaceInput` suggests OpenStreetMap places. A workflow matches
  unlocated places to geocoder candidates, and a review page accepts the matches in bulk.
- **Dates as words** in four formats, chosen per tree, across pages, lists, charts and the tree.
- **Ages** at each event and at death, and children's births and marriages in the life timeline.
- **Privacy**: a recent-death window per tree, and any old fact now means "not living".
- **Quality**: findings for people probably dead (with a one-click death record), people not
  connected to the tree, unlocated places and outlying map points.
- **Large imports**: resumable, chunked upload sessions with per-part CRC-32 checksums, a
  `GedcomImportWorkflow` that runs staged imports as jobs, an hourly cron sweep of expired
  sessions, and a 500 MiB cap per media file.
- **GEDCOM 7 conformance**: a typed spec table, a structural validator and a semantic diff.
  Export writes the header and submitter, short XREFs, `@VOID@` pointers, `CHAN`/`CREA` dates, and
  rewrites retained 5.5.1 lines into valid 7.0.
- **Media objects**: GEDCOM `OBJE` records import and export with their files, link titles and
  order. Files can link to facts and to many records. Replacing a tree's GEDCOM keeps its files
  and relinks them. Unlinked and unresolved files are flagged and can be fixed.
- **GEDZip with media**: a ranged zip reader and a segmented streaming zip writer over R2. A
  `.gdz` imports and exports with all its media, including into a new tree.
- PWA pull-to-refresh, and a header logo that pulses while a page loads.
- `tools/agent-cli` for the lookups and commands agents repeat.

## 2026-10-19 to 2026-10-25: Server loads, accounts, audit log and shared media

### Added

- **Server-side page loads** for every tree page, sharing the API endpoints' access checks.
- **Audit log**: undo any change by id, with paging and filters by person, actor and day.
- **Profiles and accounts**: avatars (imported from Cloudflare Access), an Account page, an
  Administration page, and "Leave Epoch" with a farewell email and a guard for the only owner.
- **Tree management**: one Manage tab row for each tree's administration, tree settings in place
  of the colours page, drag-to-reorder trees and sub-trees, and public or private sub-trees.
- **Members**: each member's home person and "this is me" person. Role changes, joins and leaves
  are logged. Inviters are emailed when an invitation is accepted, and expired invitations are
  pruned.
- **Evidence**: group facts, and citing one source for a fact type on several people at once.
- **Media**: one file links to many records and to partnerships, drag-and-drop upload, HEIC, HEIF
  and AVIF uploads, and PDFs open inline in a new tab.
- `PlaceInput` suggests places in every dialog and filter that takes one.
- **Rate limits** on uploads, imports, CSP reports and anonymous reads of the public tree.
- An installable PWA with a service worker and an offline page.
- Imported `DATE`, `CAUS` and `AGE` sub-lines are kept.

### Changed

- Child tables carry a `NOT NULL` `tree_id`, and every write is scoped by it.
- Children and siblings are ordered oldest first everywhere.
- In the tree, a single click marks a person; a double-click or hold focuses them.
- Heavily used sources and notes merge and delete in resumable steps.
- Export, write scoping and change application are faster on large trees.

## 2026-10-12 to 2026-10-18: Media manager, sub-trees, scoped writes and hardening

### Added

- **Files manager** for each tree: rename, attach, detach, move and delete files, report storage
  use, and sweep orphaned objects. Sources can own files.
- **Sub-trees**: named, undoable lenses on a tree, with `<tree>~<subtree>` addresses. Lists,
  search, graph and counts scope to the lens.
- **Per-tree subdomains** (`<slug>.<zone>`) with `./setup subdomains`, and readable tree slugs in
  addresses.
- **Person page** led by a life timeline, with facts grouped by kind and a parent link's evidence.
  The person drawer docks beside the canvas and can be resized.
- **Event fact details** imported, edited and exported, with retained lines shown on the fact.
- **Appearance settings**: a colour palette per user and a site default, and a reduced-motion
  override.
- A minimap and a "Whole tree" layout in the flat view.
- Bulk dismissal of quality findings.
- Citing a source from the fact and name dialogs, saved in the same change.
- A GEDCOM upload and drop target on an empty tree.
- Workers Builds deployment, configured by `./setup`.
- Every page links to its source code and built commit (AGPL section 13).

### Changed

- **Scoped snapshots**: every mutation plans over only the records it touches instead of loading
  the whole tree.
- Name search uses a dedicated name index.

### Security

- Report-only CSP, HSTS for the serving host, framing headers, and tests that guard the CSRF and
  CORS defaults.
- Per-tree caps on media and staged imports.
- Dependency bumps for security advisories, and a recorded security audit.

## 2026-10-05 to 2026-10-11: WebGL views, setup CLI, GEDCOM 7.0 export and a public tree

### Added

- **WebGL views** built with three.js: Rings, Ball, Ribbons and Orrery. Each has highlighting,
  trace mode, hover cards, partnership and line picking, and a whole-tree scope. They replace the
  experimental Floors and Layers views.
- **App shell**: a tree switcher, a person finder, a More menu, a one-row chart toolbar, and
  off-screen markers and phone framing on the flat canvas.
- **`./setup` CLI**: provisions, reconciles, tags and tears down every Cloudflare resource. It also
  picks Access policies, generates `wrangler.deploy.jsonc`, and includes `doctor`, `allow`,
  `disallow` and a capability spike.
- **GEDCOM**: GEDZip, ANSEL, ANSI and UTF-16 import. GEDCOM 7.0 is the default export, with
  5.5.1 and `.gdz` as options. Loosely typed dates are read and can be standardised in one
  undoable change.
- **Asynchronous exports** for large trees, with resumable downloads and an R2 lifecycle rule.
- **One public tree** per install, readable by anonymous visitors without private people.
- Install-owner admission: signed-in visitors without an invitation are turned away.
- Invitation emails through the Workers `send_email` binding.
- Renaming a tree, and a default view for each member and tree.

## 2026-09-29 to 2026-10-04: The genealogy feature set

### Added

- **Focus-centred tree** with an hourglass layout, expandable stubs, step families, URL state and
  a bounded graph window around the focus person.
- **Append-only change log** with atomic guards: every mutation is logged and can be undone, with
  impact previews, conflict dialogs and undo toasts.
- **Person and partnership pages** with repeatable fact editors, multiple names (with née forms)
  and the X sex value.
- **Merging** duplicate partnerships and duplicate people, with side-by-side review, previews and
  undo. Duplicate families are detected at import.
- **Search** across all names, XREFs, places and dates; paged people, partnership and surname
  lists; favourites and recents.
- **Privacy**: a likely-living calculation, per-person overrides, per-tree thresholds, masking in
  every read, refused writes, and GEDCOM `RESN`.
- **Members and roles**: invitations by email, role changes and removal under one policy.
- **Kinship calculator** for every route between two people.
- **Charts**: pedigree, descendant, fan and hourglass charts, plus text ancestor and descendant
  lists.
- **Places**: derived place records, and undoable rename and merge.
- **Evidence**: sources, repositories, citations and shared notes as records, round-tripped
  through GEDCOM.
- **Data quality** report with dismissals, unsourced facts and duplicate-person suggestions.
- **Research tasks**, including tasks created from quality findings.
- A public welcome page, a `/login` route behind Access, and the Epoch brand mark.
- A Simpsons fixture seed for development.

### Changed

- Event dates store parsed bounds, precision and qualifier.
- Prettier, ESLint (with the boolean naming rule) and knip form the `npm run lint` push gate.
  A Playwright e2e suite runs outside it.

## 2026-09-15 to 2026-09-19: Foundation

### Added

- Initial SvelteKit app on Cloudflare Workers and D1, migrated to SvelteKit 3.
- Phase 0: domain types, typed errors, role-based authorization, a privacy-safe logger,
  Cloudflare Access JWT validation, repositories and optimistic concurrency.
- The neutral data model: `person`, `person_name`, `union`, `union_partner` and `parent_child`,
  with a lossless `date_value`.
- GEDCOM 5.5.1 and 7 import and export that keeps unmodelled structures for lossless round trips.
- Intent-based relationship editing with undo, impact summaries and a relationship graph.
- Zod validation on API payloads.

### Removed

- The gendered legacy `families` and `family_children` tables, replaced by the neutral model.
