# Epoch architecture

Epoch is a private, single-owner family-tree application with invited collaborators. It is inspired
by the capabilities of [webtrees](https://github.com/fisharebest/webtrees), not its screens or its
implementation. Decisions and their reasons are recorded in [decisions.md](./decisions.md) ([ADR-001](./adr/ADR-001.md)
onward); open work is in [backlog.md](./backlog.md).

## Product direction

Identity comes from Cloudflare Access; Epoch stores roles and permissions. The first priority is a
correct genealogy graph and an editor that makes complex relationships understandable.

The canonical model is GEDCOM-aware and must round-trip every supported structure without loss.
Unsupported imported structures are retained and written back on export ([ADR-003](./adr/ADR-003.md), [ADR-023](./adr/ADR-023.md)). Under
an event, the structures with a column are modelled ([ADR-051](./adr/ADR-051.md)); the rest, such as `RESN`, custom tags
and objects, stay verbatim and are listed on the fact as read-only, so nothing is lost silently.

A collaborator can safely create and understand a tree containing:

- a child linked to more than one mother or more than one parental family;
- biological, adoptive, foster, guardian and explicitly unknown parentage;
- step relationships derived from a parent's partnership;
- married and unmarried partners, separation, divorce, annulment, death, widowhood and remarriage;
- incomplete, approximate, ranged and conflicting dates;
- multiple names, events and assertions without overwriting historical evidence;
- GEDCOM import, validation, preview and export with verified supported-record round trips.

### Scope boundaries

Out of scope: DNA matching, automated record hints, native mobile apps, public social networking,
webtrees plugin compatibility and exact parity with every GEDCOM extension. Localization is
deferred. Galleries and certificate/document workflows are lower priority than the relationship
core.

## Stack

Svelte 5 / SvelteKit 3 on Cloudflare Workers, with D1 (Drizzle ORM), R2, Queues and Workflows.

| Resource | Binding | Use |
|---|---|---|
| D1 | `DB` | Normalized genealogy, permissions, citations, change log, jobs |
| R2 | `MEDIA_BUCKET` | Media files (`media/<treeId>/<mediaId>.<ext>`; legacy `media/<treeId>/<entityId>/<file>` keys are still read), profile pictures (`avatars/<userId>`), GEDCOM and resumable-upload staging (`staging/`, `staging/uploads/`), exports (`exports/`). Lifecycle rules written by setup are the garbage collector for `staging/` and `exports/` ([development.md](./development.md#storage-cleanup)) |
| Workflow | `GEDCOM_IMPORT_WORKFLOW` | Imports above the synchronous size limit, and `.gdz` archives sent as resumable uploads ([ADR-074](./adr/ADR-074.md)) |
| Workflow | `GEDCOM_EXPORT_WORKFLOW` | Exports above 5,000 people, and every export that includes media files ([ADR-040](./adr/ADR-040.md)) |
| Workflow | `PLACE_MATCH_WORKFLOW` | Background geocoding of a tree's unlocated places ([ADR-078](./adr/ADR-078.md)) |
| Queue | `GEDCOM_IMPORT_QUEUE` | Legacy: its consumer only drains import messages queued before imports moved to the workflow; nothing new is sent |
| Rate limit | `UPLOAD_RATE_LIMIT`, `IMPORT_RATE_LIMIT`, `CSP_REPORT_RATE_LIMIT`, `PUBLIC_READ_RATE_LIMIT` | Workers Rate Limiting counters for `/api/uploads`, `/api/import`, `/api/csp-report` and every anonymous read of the public tree, per address ([ADR-066](./adr/ADR-066.md)) |
| Email | `EMAIL` | Invitation and farewell mail; without `EPOCH_EMAIL_SENDER` invitations are saved but not sent ([ADR-031](./adr/ADR-031.md)) |
| Cron | `triggers.crons` | Hourly: closes abandoned upload sessions and fills missing media checksums, one bounded batch per run (`workers/entry.ts`) |
| Cloudflare Access | n/a | Authenticated identity; the Worker validates the JWT (issuer, audience, rotating JWKS) |

Durable Objects are deferred until a demonstrated coordination need exists: D1 batches and
optimistic concurrency ([ADR-005](./adr/ADR-005.md)) are enough for the collaborative editor.

Constraints that are easy to break:

1. Do not point `wrangler.jsonc`'s `main` at the custom Worker entry. The adapter overwrites
   whatever it names on every build. Leave `main` at the adapter default and pass
   `workers/entry.ts` positionally in the deploy and preview scripts.
2. Keep the custom entry at `workers/entry.ts`, outside `src/`. It imports a file that only exists
   after `vite build`; under `src/` it would break a fresh-clone typecheck.
3. Install with npm into `node_modules`, never Yarn Plug'n'Play.
4. Migrations are backwards compatible (expand-and-contract). `wrangler rollback` restores code,
   never schema.

## Layering

Routes never touch the database directly ([ADR-006](./adr/ADR-006.md)):

1. **Domain** (`src/lib/server/domain/`): pure models, command interfaces, typed errors
   (`errors.ts`, each mapped to an HTTP status and the `{ error, code }` body of
   [ADR-060](./adr/ADR-060.md)) and business invariants.
2. **Persistence** (`src/lib/server/repositories/`): D1 implementations with optimistic concurrency
   (`version` columns) and audit metadata.
3. **Service** (`src/lib/server/services/`): coordinate domain commands, enforce tree
   authorization, return DTOs.
4. **Transport and UI** (`src/routes/`, `src/lib/components/`): SvelteKit hooks, API endpoints and
   views. Handlers only parse input, call services and format responses (`treeHandler` and
   `apiHandler`).

**How pages load data ([ADR-067](./adr/ADR-067.md)).** A read-only screen loads in a `+page.server.ts` or
`+layout.server.ts`, which calls a service through `treeServerLoad` or `serverLoad`
(`server/http/page-load.ts`). They apply the same caller, visitor and tree-scope checks as the
handlers and turn a failure into the error page, so a server render passes `handle` once and no
load fetches the app's own API. `invalidate(DATA_KEY)` re-runs the server loads. The tree canvas
(`trees/[id]/+page.ts`) stays universal: it has no server render, reads `localStorage`, and
refetches `GET /api/trees/[id]/graph` as the focus changes. Endpoints exist for what the browser
calls after load (drawers, pickers, dialogs, the canvas) and for writes.

`server/` and `shared/` never import `components/` (or `$app`); ESLint enforces it.

Types both sides read live in `src/lib/shared/`; server modules import from `shared/`, never the
reverse. Every edit goes through one mutation runner that plans, previews, applies and records an
append-only change log with undo ([ADR-007](./adr/ADR-007.md)). Any change can be undone by id, and the audit log at
`/trees/[id]/audit` (the gear's Audit log tab, editors and above) lists the log newest first with each
change's before/after summary and an Undo button; the person, drawer and partnership histories
share that button and link to the log filtered to their record ([ADR-068](./adr/ADR-068.md)).

## Data model

The neutral model is the single source of truth; the gendered `families`/`family_children` tables
are gone. Table names are the schema's (`src/lib/server/db/schema/`).

- `individuals`: identity container, privacy override (`auto`/`public`/`private`), `created_by`,
  record metadata. Imported people keep `<treeId>:<XREF>` as their id; people created in Epoch get a
  UUID ([ADR-002](./adr/ADR-002.md)).
- `person_names`: multiple names with types, components and one preferred name, mirrored on
  `individuals.given_name`/`surname` ([ADR-013](./adr/ADR-013.md)).
- `unions`: a partnership episode, never inferred to mean marriage.
- `union_partners`: ordered participants with neutral roles. The GEDCOM `HUSB`/`WIFE` role is kept
  in `gedcom_role` as interchange metadata only.
- `parent_child`: a direct assertion between two people with a type (`biological`, `adoptive`,
  `foster`, `guardian`, `unknown`), optional union context, status (`active`, `ended`, `disputed`),
  dates, notes and evidence.
- `events`: typed, repeatable facts for a person or union. Each fact's details (address, `TYPE`,
  agency, religion, contact values, coordinates, place sub-lines) have nullable columns; any other
  line under a fact is kept verbatim in `gedcom_extra` and shown read-only ([ADR-051](./adr/ADR-051.md)).
- Dates are columns, not a table: `date_raw` (the original text, never rewritten) plus parsed lower
  and upper bounds, precision, calendar and qualifier, on `events`, `person_names` and `citations`.
  `1900` and `ABT 1900` are never turned into a fabricated exact day ([ADR-004](./adr/ADR-004.md)).
- `person_names`, `union_partners` and `source_repositories` carry a denormalised `tree_id` that
  `ChangeStore` stamps on insert and scopes writes by. It is kept out of logged row images, so
  inverses logged before the column existed still match.
- Media ([ADR-082](./adr/ADR-082.md)): `media_object` is the GEDCOM `OBJE` record (privacy, extra
  lines); `media_items` are its files, one R2 object each; `media_links` attach a file to a person,
  partnership or source, optionally under one fact. A file with no link is detached. The R2 key names
  the file, not its owner, so attaching and moving never touch the bytes ([ADR-050](./adr/ADR-050.md),
  [ADR-061](./adr/ADR-061.md)).
- `subtree`: a named lens on a tree, rooted at one person ([ADR-062](./adr/ADR-062.md)). It holds
  `root_person_id` with no foreign key, so an undo of a person delete brings the sub-tree back.
  Membership is computed, not stored (`inSubtree`, `subtree-membership.ts`): the root, descendants
  through any `parent_child` link that is not `disputed`, and their partners.
- `users`: one row per signed-in person, keyed by Access's stable `sub`, with `avatar_key` for the
  profile picture ([ADR-070](./adr/ADR-070.md)). The row outlives leaving Epoch so the audit log
  still names the person.
- Evidence: sources, repositories, citations, shared notes and research tasks are records
  ([ADR-028](./adr/ADR-028.md), [ADR-029](./adr/ADR-029.md)).
- Places: `places` records derived from each fact's text, with rename and merge; the literal place
  text on a fact is never overwritten ([ADR-019](./adr/ADR-019.md)). A place may have a
  `place_locations` row, seeded from the file's `MAP` or found through Photon via a caching Worker
  proxy ([ADR-078](./adr/ADR-078.md)).

Step relationships are derived from a parent's union; widowhood from partner death and union
history. Death never deletes or rewrites a union. Multiple unions between the same people stay
distinct. Duplicate unions from dirty GEDCOM are merged explicitly, with XREF aliases kept
([ADR-008](./adr/ADR-008.md), [ADR-022](./adr/ADR-022.md)).

Genealogy identifiers are separate from GEDCOM XREFs ([ADR-002](./adr/ADR-002.md)). GEDCOM 7 is the default export,
with 5.5.1 as a compatibility profile ([ADR-010](./adr/ADR-010.md), [ADR-036](./adr/ADR-036.md)). Measured query plans are in
[query-plans.md](./query-plans.md); Epoch's own GEDCOM extension tags are in
[gedcom-extensions.md](./gedcom-extensions.md).

## Authorization and privacy

Cloudflare Access supplies the identity; `sveltekit-cf-access` verifies the JWT in the Worker and
refuses every cross-origin POST, PUT, PATCH and DELETE ([ADR-087](./adr/ADR-087.md)), then Epoch
admits the user by stable `sub` ([ADR-001](./adr/ADR-001.md)). Missing `ACCESS_TEAM_DOMAIN` or
`ACCESS_AUD` fails closed, and local development uses an explicit, non-production identity
(`AUTH_BYPASS`). One Access application protects `/login`; the Worker gates everything else
([ADR-026](./adr/ADR-026.md)).

Tree roles `owner` > `manager` > `editor` > `contributor` > `viewer` gate actions through
`isActionAllowed`. Every endpoint denies by default.

- Living people, and anyone whose state cannot be determined, are private by default, with a
  per-person override ([ADR-015](./adr/ADR-015.md)). One `ViewerScope` per request carries the rule into every query,
  so totals, paging and counts never leak.
- Sub-trees are managed by `tree:manage_subtrees` (manager and above). A sub-tree whose root the
  viewer may not see is left out of the list and its address is a 404 ([ADR-062](./adr/ADR-062.md)).
- Members join by invitation ([ADR-016](./adr/ADR-016.md), [ADR-031](./adr/ADR-031.md)). Only the install owner, members and invitees are
  admitted ([ADR-034](./adr/ADR-034.md)). A tree can be made public to read without signing in ([ADR-041](./adr/ADR-041.md)); with
  `TURNSTILE_SITE_KEY` set, an anonymous reader first solves a Turnstile challenge at `/verify` for a
  day-long pass ([ADR-084](./adr/ADR-084.md)).
  Each member may mark one of their trees as the default that `/` opens ([ADR-044](./adr/ADR-044.md)).
- Media reads check the tree first, then the file's row, then the role, so a caller outside the tree
  learns nothing about a key. Uploads are sniffed and capped, and served by `Content-Type` allowlist
  ([ADR-039](./adr/ADR-039.md)).
- The Files manager lists files across the trees a caller may see, and each row carries the actions
  the server allowed for it. Editors may upload, rename, attach, detach and move files, and delete
  the files they uploaded; managers and owners may delete any file. The install owner sees metadata
  only for trees they are not in ([ADR-050](./adr/ADR-050.md), [ADR-041](./adr/ADR-041.md)).
- Export is a manager action, and its background job re-checks authorization ([ADR-040](./adr/ADR-040.md)).
- Settings are the caller's own: anyone signed in may change their colours and motion setting,
  and only the install owner may change the site default ([ADR-054](./adr/ADR-054.md)).
- A profile (display name, picture) is the caller's own too. A picture is served to its owner and to
  people who share a tree with them, never to the public visitor ([ADR-070](./adr/ADR-070.md)).

## Layout and views

Tree pages live under `/trees/<slug>`, and the id still works and redirects there ([ADR-045](./adr/ADR-045.md)).
With `EPOCH_TREE_HOST_ZONE` set, a tree may also be served at `<slug>.<zone>`, which shows only that
tree. Pages there keep the `/trees/<slug>/…` form, and links that leave the tree go to the app host
([ADR-057](./adr/ADR-057.md)).

A sub-tree rides inside the tree's path segment: `/trees/<tree>~<sub>/…`, and the API takes the same
segment. `~` cannot appear in a slug or a UUID. `splitTreeSegment` in `shared/tree-slug.ts` is the
only code that knows the separator, and `treeHandler` resolves the sub-tree and passes it to the
handler beside `treeId` ([ADR-062](./adr/ADR-062.md)). Keeping the segment positional means the host and redirect checks
in `hooks.server.ts` and `tree-host.ts` need no change ([ADR-057](./adr/ADR-057.md)).

A sub-tree is a lens, not an access boundary. Under a lens the chart opens on the root, and the
people, surname, union and place lists, search, the person finder and the header counts read only
the members (`inSubtree` is ANDed with `tree_id` and the visibility predicate, so totals and paging
stay in scope). Sources, files, tasks, writes, undo and GEDCOM export stay tree-wide ([ADR-062](./adr/ADR-062.md)).
The tree page is a focus-centred hourglass: there is always a focus person, and the client fetches a
bounded subgraph rather than the whole tree ([ADR-011](./adr/ADR-011.md)). Pedigree, descendant, fan, hourglass, lifespans
and relationship views read the same kin loader ([ADR-017](./adr/ADR-017.md), [ADR-020](./adr/ADR-020.md), [ADR-086](./adr/ADR-086.md)). Optional WebGL views (Rings, Ball,
Ribbons, Orrery) share one selection and highlight model ([ADR-032](./adr/ADR-032.md), [ADR-033](./adr/ADR-033.md), [ADR-035](./adr/ADR-035.md)); flat is the
default. The flat view shows a minimap once the tree no longer fits the canvas, and draws the whole
tree too, with unconnected families side by side ([ADR-046](./adr/ADR-046.md)). One person view
renders both the drawer and the person page ([ADR-027](./adr/ADR-027.md)); the page leads with the person's life as a
timeline, and the drawer groups facts by kind ([ADR-053](./adr/ADR-053.md), [ADR-058](./adr/ADR-058.md)).

Reports are ordinary pages with a print stylesheet, each read through a service a screen already
uses, so a printout never shows more than the screen ([ADR-080](./adr/ADR-080.md)). The hub at
Research, Reports takes its subject from the person, drawer or partnership page that linked to it.
The flat view prints as one poster cut to the drawing, or downloads it as a PDF built in the browser
with jsPDF and svg2pdf.js, loaded only on a download ([ADR-081](./adr/ADR-081.md)).

Colours and motion are settings, layered like webtrees: the built-in palette, a site default the
install owner sets, and each person's own choice, one group at a time (sex colours, trace palette,
focus line). There is no per-tree layer. The root layout resolves the palette once per page and
every view paints from it; signed-out readers get the site default. Saves are refused below WCAG
contrast floors. A person may also reduce animation, which only adds to the system's own setting
([ADR-054](./adr/ADR-054.md)).

## Architecture Diagram
```mermaid
flowchart TB
    user([Browser<br/>Svelte 5 UI])
    access[Cloudflare Access<br/>protects /login only]

    subgraph worker["Cloudflare Worker — workers/entry.ts"]
        direction TB
        hooks["SvelteKit hooks<br/>JWT check: issuer, audience, JWKS<br/>upsert user by sub"]
        rl[[Rate limits<br/>upload · import · CSP report · public read]]

        subgraph layers["Layers: each calls only the one below"]
            direction TB
            routes["Routes and API handlers<br/>src/routes · treeHandler / apiHandler<br/>+page.server.ts loads"]
            services["Services<br/>tree authorization: isActionAllowed<br/>ViewerScope privacy · DTOs"]
            runner["Mutation runner<br/>plan → preview → apply<br/>append-only change log and undo"]
            repos["Repositories<br/>Drizzle · version columns"]
            domain["Domain<br/>pure models · invariants · typed errors"]
        end

        wf["Workflows<br/>GEDCOM import · export · place match"]
        cron["Cron<br/>upload sweep · checksums"]
    end

    d1[(D1 · DB<br/>person, person_name, union,<br/>parent_child, event, date_value,<br/>roles, citations, change log, jobs)]
    r2[(R2 · MEDIA_BUCKET<br/>media/ · staging/ · exports/)]
    mail[/Email · EMAIL<br/>invitations/]

    user -- "sign-in" --> access --> hooks
    user -- "pages and fetch" --> hooks
    hooks --> rl --> routes
    routes --> services
    services --> runner --> repos
    services --> repos
    services -.-> domain
    repos -.-> domain
    repos --> d1
    services --> r2
    services -- "large import · export · place match" --> wf --> services
    cron --> r2
    services --> mail
```

## Research basis

- [webtrees](https://github.com/fisharebest/webtrees): editing, charts, multiple trees,
  collaboration and privacy.
- [webtrees privacy documentation](https://webtrees.net/user/privacy/): living-person defaults,
  record and fact restrictions, relationship privacy.
- [FamilySearch GEDCOM 7](https://gedcom.io/specifications/FamilySearchGEDCOMv7.html): record
  structure, family and child links, events, sources, notes, media.
- [Cloudflare Access JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
- [Cloudflare D1](https://developers.cloudflare.com/d1/) and [R2](https://developers.cloudflare.com/r2/).

These define a capability baseline only. Epoch uses original interaction design and implementation.
