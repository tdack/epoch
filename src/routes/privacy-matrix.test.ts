/**
 * Every endpoint and page load, and the test that proves a private person cannot be reached
 * through it (ADR-015). The routes are found on disk, so a new one with no entry here fails this
 * test: the matrix cannot silently fall behind the transports.
 */

import type { RequestHandler } from '@sveltejs/kit';
import { describe, expect, it } from 'vitest';
import { allowsPublicVisitor, isFactoryHandler } from '#lib/server/http/handler.js';

type Kind =
	/** Paged in SQL with the visibility predicate beside `tree_id`. */
	| 'paged-sql'
	/** Built from loaded rows with private people masked or omitted. */
	| 'masked-rows'
	/** A write or its preview: planned over visible rows, refused if the real ops touch a private person. */
	| 'guarded-write'
	/** Needs a role that sees everyone, or checks the tree and record before serving. */
	| 'role-gated'
	/** The caller's own data, filtered to people they may see. */
	| 'own-data'
	/** Carries no record of a tree at all. */
	| 'no-record-data'
	/** A page load: it only calls the services behind the endpoints above. */
	| 'via-service';

interface Entry {
	kind: Kind;
	/** The test file that proves it, relative to `src/lib/server`. */
	covers: string;
}

const READS = 'services/privacy-reads.test.ts';
const RECORDS = 'services/privacy-records.test.ts';
const WRITES = 'services/privacy-writes.test.ts';
const ACCESS = 'services/privacy-access.test.ts';
const MEMBERS = 'services/member-service.test.ts';
const EVIDENCE = 'services/privacy-evidence.test.ts';
const NOTES = 'services/privacy-notes.test.ts';
const TASKS = 'services/privacy-tasks.test.ts';

const SUBTREES = 'services/subtree-service.test.ts';

const PUBLIC_TREE = 'services/public-tree.test.ts';

const FILES = 'services/media-files.test.ts';

const UPLOADS = 'services/upload-service.test.ts';

const API = './api';
const ENTRIES: Record<string, Entry> = {
	[`${API}/admin/public-tree/+server.ts`]: { kind: 'role-gated', covers: PUBLIC_TREE },
	[`${API}/export/+server.ts`]: { kind: 'role-gated', covers: ACCESS },
	[`${API}/files/+server.ts`]: { kind: 'paged-sql', covers: FILES },
	[`${API}/files/usage/+server.ts`]: { kind: 'role-gated', covers: FILES },
	[`${API}/files/[id]/+server.ts`]: { kind: 'guarded-write', covers: FILES },
	[`${API}/files/[id]/links/+server.ts`]: { kind: 'guarded-write', covers: FILES },
	[`${API}/files/[id]/links/[entityId]/+server.ts`]: { kind: 'guarded-write', covers: FILES },
	[`${API}/files/order/+server.ts`]: { kind: 'guarded-write', covers: FILES },
	[`${API}/files/unlinked/+server.ts`]: { kind: 'role-gated', covers: FILES },
	[`${API}/export/status/[instanceId]/+server.ts`]: { kind: 'role-gated', covers: ACCESS },
	[`${API}/export/download/[instanceId]/+server.ts`]: { kind: 'role-gated', covers: ACCESS },
	[`${API}/import/+server.ts`]: { kind: 'role-gated', covers: 'auth/authorization.test.ts' },
	[`${API}/import/[jobId]/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/import-job-service.test.ts'
	},
	[`${API}/media/[...key]/+server.ts`]: { kind: 'role-gated', covers: ACCESS },
	[`${API}/media/from-upload/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/media-from-upload.test.ts'
	},
	[`${API}/media/[id]/resolve-from-upload/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/media-resolve.test.ts'
	},
	// An upload session carries bytes, never a record, and only its creator can touch it.
	[`${API}/uploads/+server.ts`]: { kind: 'role-gated', covers: UPLOADS },
	[`${API}/uploads/[id]/+server.ts`]: { kind: 'role-gated', covers: UPLOADS },
	[`${API}/uploads/[id]/complete/+server.ts`]: { kind: 'role-gated', covers: UPLOADS },
	[`${API}/uploads/[id]/parts/[n]/+server.ts`]: { kind: 'role-gated', covers: UPLOADS },
	[`${API}/uploads/[id]/import/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/gedzip-import-service.test.ts'
	},
	[`${API}/uploads/[id]/preview/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/gedzip-import-service.test.ts'
	},
	[`${API}/trees/+server.ts`]: { kind: 'no-record-data', covers: ACCESS },
	[`${API}/csp-report/+server.ts`]: { kind: 'no-record-data', covers: 'http/csp-report.test.ts' },
	[`${API}/trees/[id]/+server.ts`]: { kind: 'role-gated', covers: ACCESS },
	[`${API}/trees/[id]/citations/+server.ts`]: { kind: 'guarded-write', covers: EVIDENCE },
	[`${API}/trees/[id]/citations/[citationId]/+server.ts`]: {
		kind: 'guarded-write',
		covers: EVIDENCE
	},
	[`${API}/trees/[id]/citations/reorder/+server.ts`]: { kind: 'guarded-write', covers: EVIDENCE },
	[`${API}/trees/[id]/citations/people/+server.ts`]: { kind: 'guarded-write', covers: EVIDENCE },
	[`${API}/trees/[id]/citations/people/impact/+server.ts`]: {
		kind: 'guarded-write',
		covers: EVIDENCE
	},
	[`${API}/trees/[id]/facts/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/facts/[factId]/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/facts/impact/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/graph/+server.ts`]: { kind: 'masked-rows', covers: RECORDS },
	[`${API}/trees/[id]/impact/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/invitations/+server.ts`]: { kind: 'role-gated', covers: MEMBERS },
	[`${API}/trees/[id]/invitations/[invitationId]/+server.ts`]: {
		kind: 'role-gated',
		covers: MEMBERS
	},
	[`${API}/trees/[id]/members/+server.ts`]: { kind: 'role-gated', covers: MEMBERS },
	[`${API}/trees/[id]/members/[userId]/+server.ts`]: { kind: 'role-gated', covers: MEMBERS },
	[`${API}/trees/[id]/lists/repositories/+server.ts`]: { kind: 'paged-sql', covers: EVIDENCE },
	[`${API}/trees/[id]/lists/sources/+server.ts`]: { kind: 'paged-sql', covers: EVIDENCE },
	[`${API}/trees/[id]/lists/unions/+server.ts`]: { kind: 'paged-sql', covers: READS },
	[`${API}/settings/+server.ts`]: { kind: 'own-data', covers: 'services/settings-service.test.ts' },
	[`${API}/profile/+server.ts`]: { kind: 'own-data', covers: 'services/profile-service.test.ts' },
	[`${API}/profile/access-picture/+server.ts`]: {
		kind: 'own-data',
		covers: 'services/profile-service.test.ts'
	},
	[`${API}/profile/leave/+server.ts`]: {
		kind: 'own-data',
		covers: 'services/profile-service-leave.test.ts'
	},
	[`${API}/profile/avatar/+server.ts`]: {
		kind: 'own-data',
		covers: 'services/profile-service.test.ts'
	},
	[`${API}/profile/avatar/[userId]/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/profile-service.test.ts'
	},
	[`${API}/admin/tree-order/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/tree-order.test.ts'
	},
	[`${API}/admin/settings/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/settings-service.test.ts'
	},
	[`${API}/default-tree/+server.ts`]: {
		kind: 'no-record-data',
		covers: 'services/tree-default.test.ts'
	},
	[`${API}/trees/[id]/view-mode/+server.ts`]: {
		kind: 'no-record-data',
		covers: 'services/tree-view-mode.test.ts'
	},
	[`${API}/trees/[id]/home-person/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/tree-home-person.test.ts'
	},
	[`${API}/trees/[id]/members/[userId]/person/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/member-person.test.ts'
	},
	[`${API}/trees/[id]/members/[userId]/private-access/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/privacy-grant.test.ts'
	},
	[`${API}/trees/[id]/self-person/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/tree-self-person.test.ts'
	},
	[`${API}/trees/[id]/leave/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/member-leave.test.ts'
	},
	[`${API}/trees/[id]/marks/favorites/[personId]/+server.ts`]: { kind: 'own-data', covers: READS },
	[`${API}/trees/[id]/marks/recents/+server.ts`]: { kind: 'own-data', covers: READS },
	[`${API}/trees/[id]/lists/notes/+server.ts`]: { kind: 'paged-sql', covers: NOTES },
	[`${API}/trees/[id]/names/[nameId]/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/names/impact/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/quality/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/quality-service.test.ts'
	},
	[`${API}/trees/[id]/places/+server.ts`]: {
		kind: 'paged-sql',
		covers: 'services/place-service.test.ts'
	},
	[`${API}/trees/[id]/places/[placeId]/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/place-service.test.ts'
	},
	[`${API}/trees/[id]/places/[placeId]/location/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/place-location.test.ts'
	},
	[`${API}/trees/[id]/places/[placeId]/impact/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/place-service.test.ts'
	},
	// Sends place text to a third party and sweeps every place, so a manager's alone, and the text
	// it sends is chosen by the living rule and never by the caller's view.
	[`${API}/trees/[id]/places/match/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/place-match.test.ts'
	},
	[`${API}/trees/[id]/places/match/accept/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/place-match.test.ts'
	},
	[`${API}/trees/[id]/places/[placeId]/match/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/place-match.test.ts'
	},
	// Sweeps every date, private people's included, so it is a manager's alone.
	[`${API}/trees/[id]/dates/standardise/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/date-service.test.ts'
	},
	[`${API}/trees/[id]/people-search/+server.ts`]: { kind: 'paged-sql', covers: READS },
	[`${API}/trees/[id]/geo/search/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/geo-service.test.ts'
	},
	[`${API}/trees/[id]/note-links/+server.ts`]: { kind: 'guarded-write', covers: NOTES },
	[`${API}/trees/[id]/note-links/[linkId]/+server.ts`]: { kind: 'guarded-write', covers: NOTES },
	[`${API}/trees/[id]/note-links/[linkId]/share/+server.ts`]: {
		kind: 'guarded-write',
		covers: NOTES
	},
	[`${API}/trees/[id]/note-links/reorder/+server.ts`]: { kind: 'guarded-write', covers: NOTES },
	// The GET is a masked read (a shared note is listed and served only for a viewer who sees a record
	// that uses it, or who made it); the PUT and DELETE are the more dangerous half, so the entry names
	// the write kind.
	[`${API}/trees/[id]/notes/+server.ts`]: { kind: 'guarded-write', covers: NOTES },
	[`${API}/trees/[id]/notes/[noteId]/+server.ts`]: { kind: 'guarded-write', covers: NOTES },
	[`${API}/trees/[id]/notes/[noteId]/merge/+server.ts`]: { kind: 'guarded-write', covers: NOTES },
	[`${API}/trees/[id]/notes/impact/+server.ts`]: { kind: 'guarded-write', covers: NOTES },
	[`${API}/trees/[id]/people/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	// The GET is a masked read (proved by RECORDS); the PUT and DELETE are writes, which is the more
	// dangerous half, so the entry names the write proof.
	[`${API}/trees/[id]/people/[personId]/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/people/[personId]/merge/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/person-merge-service.test.ts'
	},
	[`${API}/trees/[id]/people/[personId]/merge/impact/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/person-merge-service.test.ts'
	},
	[`${API}/trees/[id]/people/[personId]/facts/+server.ts`]: {
		kind: 'guarded-write',
		covers: WRITES
	},
	[`${API}/trees/[id]/people/[personId]/facts/reorder/+server.ts`]: {
		kind: 'guarded-write',
		covers: WRITES
	},
	[`${API}/trees/[id]/people/[personId]/names/+server.ts`]: {
		kind: 'guarded-write',
		covers: WRITES
	},
	[`${API}/trees/[id]/people/[personId]/names/preferred/+server.ts`]: {
		kind: 'guarded-write',
		covers: WRITES
	},
	[`${API}/trees/[id]/people/[personId]/names/reorder/+server.ts`]: {
		kind: 'guarded-write',
		covers: WRITES
	},
	[`${API}/trees/[id]/people/[personId]/privacy/+server.ts`]: {
		kind: 'guarded-write',
		covers: 'services/privacy-service.test.ts'
	},
	[`${API}/trees/[id]/privacy/+server.ts`]: {
		kind: 'role-gated',
		covers: 'services/privacy-service.test.ts'
	},
	[`${API}/trees/[id]/relationships/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/relationships/plan/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/relationships/remove/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/repositories/+server.ts`]: { kind: 'guarded-write', covers: EVIDENCE },
	[`${API}/trees/[id]/repositories/[repositoryId]/+server.ts`]: {
		kind: 'guarded-write',
		covers: EVIDENCE
	},
	[`${API}/trees/[id]/source-links/[linkId]/+server.ts`]: {
		kind: 'guarded-write',
		covers: EVIDENCE
	},
	[`${API}/trees/[id]/sources/+server.ts`]: { kind: 'guarded-write', covers: EVIDENCE },
	// The GET is a masked read (a source is listed and served only for a viewer who sees something it
	// supports); the PUT and DELETE are the more dangerous half, so the entry names the write kind.
	[`${API}/trees/[id]/sources/[sourceId]/+server.ts`]: { kind: 'guarded-write', covers: EVIDENCE },
	[`${API}/trees/[id]/sources/[sourceId]/merge/+server.ts`]: {
		kind: 'guarded-write',
		covers: EVIDENCE
	},
	[`${API}/trees/[id]/sources/[sourceId]/repositories/+server.ts`]: {
		kind: 'guarded-write',
		covers: EVIDENCE
	},
	[`${API}/trees/[id]/sources/impact/+server.ts`]: { kind: 'guarded-write', covers: EVIDENCE },
	[`${API}/trees/[id]/subtrees/+server.ts`]: { kind: 'guarded-write', covers: SUBTREES },
	[`${API}/trees/[id]/subtrees/[subtreeId]/+server.ts`]: {
		kind: 'guarded-write',
		covers: SUBTREES
	},
	[`${API}/trees/[id]/tasks/+server.ts`]: { kind: 'guarded-write', covers: TASKS },
	[`${API}/trees/[id]/tasks/[taskId]/+server.ts`]: { kind: 'guarded-write', covers: TASKS },
	[`${API}/trees/[id]/tasks/impact/+server.ts`]: { kind: 'guarded-write', covers: TASKS },
	[`${API}/trees/[id]/undo/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/unions/[unionId]/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	[`${API}/trees/[id]/unions/merge/+server.ts`]: { kind: 'guarded-write', covers: WRITES },
	// Outside /api: a download of the calendar's visible events, masked like the page.
	['./trees/[id]/calendar/anniversaries.ics/+server.ts']: {
		kind: 'masked-rows',
		covers: 'services/calendar.test.ts'
	}
};

/** Page and layout loads read only through the services behind the endpoints above, and hold no data of their own. */
const LOADS = [
	'./+page.server.ts',
	'./trees/[id]/+layout.server.ts',
	'./trees/[id]/+page.ts',
	'./trees/[id]/audit/+page.server.ts',
	'./trees/[id]/members/+page.server.ts',
	'./trees/[id]/files/+page.server.ts',
	'./trees/[id]/people/+page.server.ts',
	'./trees/[id]/notes/+page.server.ts',
	'./trees/[id]/notes/[noteId]/+page.server.ts',
	'./trees/[id]/overview/+page.server.ts',
	'./trees/[id]/place/+page.server.ts',
	'./trees/[id]/places/+page.server.ts',
	'./trees/[id]/places/match/+page.server.ts',
	'./trees/[id]/people/[personId]/+page.server.ts',
	'./trees/[id]/people/[personId]/descendants/+page.server.ts',
	'./trees/[id]/people/[personId]/fan/+page.server.ts',
	'./trees/[id]/people/[personId]/hourglass/+page.server.ts',
	'./trees/[id]/people/[personId]/lifespans/+page.server.ts',
	'./trees/[id]/people/[personId]/pedigree/+page.server.ts',
	'./trees/[id]/privacy/+page.server.ts',
	'./trees/[id]/profile/+page.server.ts',
	'./trees/[id]/quality/+page.server.ts',
	'./trees/[id]/relationship/+page.server.ts',
	'./trees/[id]/search/+page.server.ts',
	'./trees/[id]/settings/+page.server.ts',
	'./trees/[id]/sources/+page.server.ts',
	'./trees/[id]/sources/[sourceId]/+page.server.ts',
	'./trees/[id]/surnames/+page.server.ts',
	'./trees/[id]/tasks/+page.server.ts',
	'./trees/[id]/trees/+page.server.ts',
	'./trees/[id]/unions/+page.server.ts',
	'./trees/[id]/unions/[unionId]/+page.server.ts',
	'./trees/[id]/unions/[unionId]/sheet/+page.server.ts',
	'./trees/[id]/people/[personId]/narrative/+page.server.ts',
	'./trees/[id]/people/[personId]/kin/+page.server.ts',
	'./trees/[id]/people/[personId]/gaps/+page.server.ts',
	'./trees/[id]/people/[personId]/evidence/+page.server.ts',
	'./trees/[id]/people/[personId]/interview/+page.server.ts',
	'./trees/[id]/people/[personId]/book/+page.server.ts',
	'./trees/[id]/reports/+page.server.ts',
	'./trees/[id]/sources/[sourceId]/usage/+page.server.ts',
	'./trees/[id]/place/report/+page.server.ts',
	'./trees/[id]/calendar/+page.server.ts'
];

const endpoints = Object.keys(import.meta.glob('./**/+server.ts')).sort();
const loads = Object.keys(
	import.meta.glob([
		'./**/+page.ts',
		'./**/+layout.ts',
		'./**/+page.server.ts',
		'./**/+layout.server.ts'
	])
).sort();
/** Loads that read no tree at all, so there is no person in them to hide. */
const NO_RECORD_LOADS = [
	// Reads where the source is published, from the Worker's vars, and the caller's own colours and
	// the site default (ADR-054): settings, never a tree.
	'./+layout.server.ts',
	'./login/+page.server.ts',
	'./welcome/+page.server.ts',
	// The Turnstile challenge (ADR-084): a site key and a return address, nothing from a tree.
	'./verify/+page.server.ts',
	// The person's own pages (ADR-075): their tree list with roles, their profile and colours, and,
	// for the install owner alone, every tree's name and counts. No person record of any tree.
	'./(app)/+layout.server.ts',
	'./(app)/account/+page.server.ts',
	'./(app)/admin/+page.server.ts',
	// Only redirect to Administration or the account, by who is asking.
	'./manage/trees/+page.server.ts',
	'./settings/+page.server.ts',
	'./profile/+page.server.ts'
];

/**
 * What the public visitor (ADR-041) gets from each endpoint that serves a GET. Every other method
 * is refused before it reaches a handler (the hook leaves writes unauthenticated: a 401). A
 * handler factory refuses the visitor unless its GET opts in with `allowPublicVisitor`, and an
 * opted-in tree read is refused for any tree but the public one, exactly as a stranger is refused
 * for a private tree. `public-tree-only` is that opt-in; `refused` is no opt-in at all. The
 * private people of the public tree stay hidden through the services' own visibility rules.
 */
const VISITOR_READS: Record<string, 'refused' | 'public-tree-only'> = {
	[`${API}/export/+server.ts`]: 'refused',
	[`${API}/files/+server.ts`]: 'refused',
	[`${API}/files/unlinked/+server.ts`]: 'refused',
	[`${API}/files/usage/+server.ts`]: 'refused',
	[`${API}/export/download/[instanceId]/+server.ts`]: 'refused',
	[`${API}/export/status/[instanceId]/+server.ts`]: 'refused',
	[`${API}/import/[jobId]/+server.ts`]: 'refused',
	[`${API}/media/[...key]/+server.ts`]: 'public-tree-only',
	[`${API}/profile/avatar/[userId]/+server.ts`]: 'refused',
	[`${API}/uploads/[id]/+server.ts`]: 'refused',
	[`${API}/uploads/[id]/preview/+server.ts`]: 'refused',
	[`${API}/trees/[id]/dates/standardise/+server.ts`]: 'refused',
	[`${API}/trees/[id]/graph/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/lists/notes/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/lists/repositories/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/lists/sources/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/lists/unions/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/members/+server.ts`]: 'refused',
	[`${API}/trees/[id]/geo/search/+server.ts`]: 'refused',
	[`${API}/trees/[id]/places/match/+server.ts`]: 'refused',
	[`${API}/trees/[id]/people-search/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/people/[personId]/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/places/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/sources/[sourceId]/+server.ts`]: 'public-tree-only',
	[`${API}/trees/[id]/tasks/[taskId]/+server.ts`]: 'refused',
	[`${API}/trees/[id]/undo/+server.ts`]: 'refused',
	['./trees/[id]/calendar/anniversaries.ics/+server.ts']: 'public-tree-only'
};
const endpointSources = import.meta.glob('./**/+server.ts', {
	query: '?raw',
	import: 'default',
	eager: true
}) as Record<string, string>;

const proofs = new Set(
	Object.keys(import.meta.glob('../lib/server/**/*.test.ts')).map((k) =>
		k.replace('../lib/server/', '')
	)
);

describe('the privacy matrix covers every transport', () => {
	it('has an entry for every endpoint, and none for an endpoint that is gone', () => {
		expect(Object.keys(ENTRIES).sort()).toEqual(endpoints);
	});

	it('names a test file that exists for every endpoint', () => {
		for (const [route, entry] of Object.entries(ENTRIES)) {
			expect(proofs.has(entry.covers), `${route} cites ${entry.covers}`).toBe(true);
		}
	});

	it('says what the public visitor gets from every endpoint that serves a GET', () => {
		const readers = Object.entries(endpointSources)
			.filter(([, source]) => /export const GET\b/.test(source))
			.map(([route]) => route)
			.sort();
		expect(Object.keys(VISITOR_READS).sort()).toEqual(readers);
	});

	it('has an entry for every page and layout load, and none that fetch nothing it lists', () => {
		expect(loads).toEqual([...LOADS, ...NO_RECORD_LOADS].sort());
	});
});

/**
 * Every route module, loaded for real, so the GET each one exports is the handler that serves
 * requests. The media GET is the one hand-rolled handler: it is not built by a factory, so the
 * factory's refusal does not reach it, and its own guard is the one below.
 */
const ROUTE_MODULES = import.meta.glob('./**/+server.ts', { eager: true }) as Record<
	string,
	{ GET?: RequestHandler }
>;

/**
 * Hand-rolled on purpose: it sets its own headers and streams the object. Its visitor guard is
 * MediaService.requireRead -> requireTreeScope, which refuses a tree that is not public, so the
 * visitor reads only the public tree's media (media-files.test.ts proves it).
 */
const HAND_ROLLED_GET_ROUTE = `${API}/media/[...key]/+server.ts`;

describe('the public visitor reads only what a route opts into (ADR-041)', () => {
	it('exports only factory-built GETs, except the one named hand-rolled route', () => {
		for (const [route, module] of Object.entries(ROUTE_MODULES)) {
			if (!module.GET || route === HAND_ROLLED_GET_ROUTE) continue;
			expect(isFactoryHandler(module.GET), `${route} GET is built by a handler factory`).toBe(true);
		}
		expect(ROUTE_MODULES[HAND_ROLLED_GET_ROUTE]?.GET).toBeTypeOf('function');
		expect(isFactoryHandler(ROUTE_MODULES[HAND_ROLLED_GET_ROUTE]!.GET!)).toBe(false);
	});

	it('opts a GET in exactly when VISITOR_READS says public-tree-only', () => {
		for (const [route, module] of Object.entries(ROUTE_MODULES)) {
			if (!module.GET || route === HAND_ROLLED_GET_ROUTE) continue;
			expect(allowsPublicVisitor(module.GET), route).toBe(
				VISITOR_READS[route] === 'public-tree-only'
			);
		}
	});

	it('marks the hand-rolled media GET as public-tree-only, guarded by its own service', () => {
		expect(VISITOR_READS[HAND_ROLLED_GET_ROUTE]).toBe('public-tree-only');
	});
});
