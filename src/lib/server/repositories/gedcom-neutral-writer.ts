/**
 * Neutral-model importer: persists parsed GEDCOM into the Phase 1 neutral
 * tables (`unions`, `union_partners`, `parent_child`, `person_names`).
 *
 * Identity is the tree-scoped GEDCOM XREF. A union is created for every family
 * record; each participant becomes an ordered `union_partner`; each child link
 * becomes per-parent `parent_child` assertions carrying the relationship type
 * derived from the family-wide pedigree. Repeated unions between the same
 * participants remain distinct because identity is the XREF, not the spouse
 * pair.
 */

import { eq, getTableColumns, sql } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { DbClient } from '../db';
import {
	individuals,
	unions,
	unionPartners,
	parentChild,
	personNames,
	gedcomPreserved
} from '../db/schema';
import { dateColumnsFor } from '../domain/date-columns';
import { nameMarkerLines } from '../gedcom/name-value';
import type { ParsedFamily, ParsedGedcomData } from '../gedcom/parser';
import { treeScopedId } from '../gedcom/import-preview';
import { CITATION_SUBJECT_KINDS } from '../../shared/evidence';
import type { CitationTarget } from './gedcom-evidence-writer';
import { chunkByParamLimit } from './param-chunks';
import type { ImportBatch } from './import-batch';

/**
 * `sealing` and `other` have no neutral type; they become `unknown` and keep the PEDI word in
 * `gedcom_pedi` so export can write it back.
 */
const PEDIGREE_TO_TYPE = {
	birth: 'biological',
	adopted: 'adoptive',
	foster: 'foster',
	sealing: 'unknown',
	other: 'unknown'
} as const;

function deriveUnionStatus(fam: ParsedGedcomData['families'][number]): 'active' | 'divorced' {
	const hasDivorce = fam.events.some((e) => e.type === 'DIV');
	const hasAnnulment = fam.events.some((e) => e.type === 'ANUL');
	if (hasDivorce) return 'divorced';
	if (hasAnnulment) return 'divorced';
	return 'active';
}

/** Columns Drizzle writes for a `person_names` row; the insert is chunked by it under D1's parameter cap. */
const PERSON_NAME_COLUMNS = 24;

/** What makes two names the same for merge-mode de-duplication, as `eventContentKey` does for facts. */
function nameContentKey(
	type: string,
	n: {
		givenName?: string | null;
		surname?: string | null;
		namePrefix?: string | null;
		nameSuffix?: string | null;
		nickname?: string | null;
		surnamePrefix?: string | null;
	}
): string {
	return [type, n.givenName, n.surname, n.namePrefix, n.nameSuffix, n.nickname, n.surnamePrefix]
		.map((part) => part ?? '')
		.join('\u0000');
}

/** Queue `rows` as multi-row inserts, each under D1's bound-parameter cap. */
function queueInserts<T extends SQLiteTable>(
	db: DbClient,
	writes: ImportBatch['writes'],
	table: T,
	rows: Array<T['$inferInsert']>
): void {
	for (const chunk of chunkByParamLimit(rows, Object.keys(getTableColumns(table)).length)) {
		writes.push(db.insert(table).values(chunk).onConflictDoNothing());
	}
}

/**
 * Persist neutral-model rows for a parsed GEDCOM tree.
 * Callers are responsible for tree scoping IDs before invoking.
 *
 * Answers the citations of the names and child links it wrote, each against the stored row that now
 * holds it: a name or link a merge-mode import already had is the row its citations join.
 */
export async function importNeutralModel(
	db: DbClient,
	treeId: string,
	parsed: ParsedGedcomData,
	{ writes, isTreeEmpty }: ImportBatch
): Promise<CitationTarget[]> {
	const targets: CitationTarget[] = [];
	const scoped = (xrefOrId: string) => treeScopedId(treeId, xrefOrId);
	// One moment for every partnership of the file. Stored in whole seconds, a per-row default would
	// split copies of one family across a second boundary and, with their dates tied, decide which
	// is the "1st partnership" by the clock instead of by where they stand in the file.
	const importedAt = new Date();

	// 1. person_names: every NAME of the file, in file order; the first is the preferred one.
	// A merge import meets people who already have names, so a name is skipped when the person
	// already has one with the same content, and nobody gains a second preferred name.
	const known = new Map<string, Map<string, string>>();
	for (const row of isTreeEmpty
		? []
		: await db
				.select({
					id: personNames.id,
					personId: personNames.personId,
					type: personNames.type,
					givenName: personNames.givenName,
					surname: personNames.surname,
					namePrefix: personNames.namePrefix,
					nameSuffix: personNames.nameSuffix,
					nickname: personNames.nickname,
					surnamePrefix: personNames.surnamePrefix
				})
				.from(personNames)
				.innerJoin(individuals, eq(personNames.personId, individuals.id))
				.where(eq(individuals.treeId, treeId))
				.all()) {
		const keys = known.get(row.personId) ?? new Map<string, string>();
		keys.set(nameContentKey(row.type, row), row.id);
		known.set(row.personId, keys);
	}

	const nameRows: Array<typeof personNames.$inferInsert> = [];
	// Every family the file has, by its own XREF and by any it was merged under, looked up once.
	const familyByXref = new Map<string, ParsedFamily>();
	for (const f of parsed.families) {
		if (!familyByXref.has(f.id)) familyByXref.set(f.id, f);
		for (const alias of f.aliases ?? []) if (!familyByXref.has(alias)) familyByXref.set(alias, f);
	}
	for (const ind of parsed.individuals) {
		const personId = scoped(ind.id);
		const existing = known.get(personId);
		let order = 0;
		for (const name of ind.names ?? []) {
			// The family a name came from, by its own XREF or one it was merged under. A note that names a family the
			// file lacks stays as written, date and all, so export does not write it twice.
			const family = name.unionXref ? familyByXref.get(name.unionXref) : undefined;
			const extra = [
				...nameMarkerLines(name),
				...(!family && name.changeNoteLine ? [name.changeNoteLine, ...name.extra] : name.extra)
			];
			const key = nameContentKey(name.type, {
				givenName: name.givenName,
				surname: name.surname,
				namePrefix: name.prefix,
				nameSuffix: name.suffix,
				nickname: name.nickname,
				surnamePrefix: name.surnamePrefix
			});
			const knownId = existing?.get(key);
			if (knownId) {
				targets.push({
					kind: CITATION_SUBJECT_KINDS.NAME,
					id: knownId,
					citations: name.citations,
					notes: name.notes
				});
				continue;
			}
			const nameId = crypto.randomUUID();
			existing?.set(key, nameId);
			targets.push({
				kind: CITATION_SUBJECT_KINDS.NAME,
				id: nameId,
				citations: name.citations,
				notes: name.notes
			});
			nameRows.push({
				id: nameId,
				treeId,
				personId,
				type: name.type,
				givenName: name.givenName || null,
				surname: name.surname || null,
				namePrefix: name.prefix || null,
				nameSuffix: name.suffix || null,
				nickname: name.nickname || null,
				surnamePrefix: name.surnamePrefix || null,
				gedcomType: name.gedcomType || null,
				gedcomExtra: extra.length > 0 ? extra : null,
				...(name.dateText && (family || !name.unionXref)
					? { dateRaw: name.dateText, ...dateColumnsFor(name.dateText) }
					: {}),
				unionId: family ? scoped(family.id) : null,
				isPreferred: !existing && order === 0,
				order: order++
			});
		}
	}

	for (const chunk of chunkByParamLimit(nameRows, PERSON_NAME_COLUMNS)) {
		writes.push(db.insert(personNames).values(chunk).onConflictDoNothing());
	}

	// 2. unions + union_partners + parent_child per family
	const linkCitations: Array<{
		parentId: string;
		childId: string;
		type: string;
		citations: NonNullable<ParsedGedcomData['families'][number]['children'][number]['citations']>;
		notes: NonNullable<ParsedGedcomData['families'][number]['children'][number]['notes']>;
	}> = [];
	// The row that holds each link: one a merge-mode import finds stored, else the first this file
	// writes. Worked out here rather than read back, because nothing is written until the batch runs.
	const linkKey = (row: { parentId: string; childId: string; type: string }) =>
		`${row.parentId}|${row.childId}|${row.type}`;
	const storedLinks = new Map(
		(isTreeEmpty
			? []
			: await db
					.select({
						id: parentChild.id,
						parentId: parentChild.parentId,
						childId: parentChild.childId,
						type: parentChild.type
					})
					.from(parentChild)
					.where(eq(parentChild.treeId, treeId))
					.all()
		).map((row) => [linkKey(row), row.id])
	);
	// Gathered across the file and written in multi-row chunks: one statement per row made a family-heavy
	// file thousands of statements, all in the one batch D1 gives 30 seconds.
	const unionRows: Array<typeof unions.$inferInsert> = [];
	const partnerRows: Array<typeof unionPartners.$inferInsert> = [];
	const linkRows: Array<typeof parentChild.$inferInsert> = [];
	for (const fam of parsed.families) {
		const unionId = scoped(fam.id);
		const participants = fam.partners.map((p) => p.personId);

		unionRows.push({
			id: unionId,
			treeId,
			createdAt: importedAt,
			status: deriveUnionStatus(fam),
			xrefAliases: fam.aliases && fam.aliases.length > 0 ? fam.aliases : null
		});
		participants.forEach((personId, index) =>
			partnerRows.push({
				id: crypto.randomUUID(),
				treeId,
				unionId,
				personId: scoped(personId),
				order: index,
				gedcomRole: fam.partners[index].role
			})
		);

		// Per-parent assertions: expand family-wide pedigree into per-parent type.
		for (const child of fam.children) {
			const childId = scoped(child.childId);
			if (
				participants.length > 0 &&
				((child.citations?.length ?? 0) > 0 || (child.notes?.length ?? 0) > 0)
			) {
				// The child's `FAMC` is one link to the family; its citations and notes belong to the first parent's row.
				linkCitations.push({
					parentId: scoped(participants[0]),
					childId,
					type: PEDIGREE_TO_TYPE[
						child.parentPedigrees?.[participants[0]] ?? child.pedigree ?? 'birth'
					],
					citations: child.citations ?? [],
					notes: child.notes ?? []
				});
			}

			for (const parentId of participants) {
				// PEDI is per link to the family; Epoch's `_PEDI_PARENT` refines it for one parent.
				const pedigree = child.parentPedigrees?.[parentId] ?? child.pedigree ?? 'birth';
				const link = {
					id: crypto.randomUUID(),
					treeId,
					parentId: scoped(parentId),
					childId,
					type: PEDIGREE_TO_TYPE[pedigree],
					gedcomPedi: pedigree === 'sealing' || pedigree === 'other' ? pedigree : null,
					status: 'active' as const,
					unionId
				};
				// The unique (parent, child, type) index keeps the first row, so the first one is the link.
				const key = linkKey(link);
				if (!storedLinks.has(key)) storedLinks.set(key, link.id);
				linkRows.push(link);
			}
		}
	}
	// Partners and links name their partnership, so the partnerships go first.
	queueInserts(db, writes, unions, unionRows);
	queueInserts(db, writes, unionPartners, partnerRows);
	queueInserts(db, writes, parentChild, linkRows);

	for (const link of linkCitations) {
		const id = storedLinks.get(linkKey(link));
		if (id)
			targets.push({
				kind: CITATION_SUBJECT_KINDS.PARENT_CHILD,
				id,
				citations: link.citations,
				notes: link.notes
			});
	}

	// 3. Preserve unmodeled GEDCOM structures verbatim for lossless export.
	// A merge import meets structures it kept the last time; the same lines under the same owner are
	// not kept twice. A root record is not kept twice within the file either, or its XREF would repeat.
	// A repeated structure under a record (the file's five identical `SLGS`) is as many facts as it has
	// lines, so it is counted against what is stored, not collapsed.
	const stored = new Map<string, number>();
	for (const r of isTreeEmpty
		? []
		: await db
				.select({ owner: gedcomPreserved.ownerXref, lines: gedcomPreserved.lines })
				.from(gedcomPreserved)
				.where(eq(gedcomPreserved.treeId, treeId))
				.all()) {
		const key = JSON.stringify([r.owner, r.lines]);
		stored.set(key, (stored.get(key) ?? 0) + 1);
	}
	const seenRoots = new Set<string>();
	let order = isTreeEmpty
		? 0
		: ((
				await db
					.select({ n: sql<number>`coalesce(max(${gedcomPreserved.order}), -1) + 1` })
					.from(gedcomPreserved)
					.where(eq(gedcomPreserved.treeId, treeId))
					.get()
			)?.n ?? 0);
	const preservedRows: Array<typeof gedcomPreserved.$inferInsert> = [];
	for (const entry of parsed.preserved) {
		const key = JSON.stringify([entry.xref, entry.lines]);
		if (entry.lines[0]?.startsWith('0 ')) {
			if (stored.has(key) || seenRoots.has(key)) continue;
			seenRoots.add(key);
		} else {
			const left = stored.get(key) ?? 0;
			if (left > 0) {
				stored.set(key, left - 1);
				continue;
			}
		}
		preservedRows.push({
			id: crypto.randomUUID(),
			treeId,
			ownerXref: entry.xref,
			lines: entry.lines,
			order: order++
		});
	}
	queueInserts(db, writes, gedcomPreserved, preservedRows);
	return targets;
}
