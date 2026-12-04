/**
 * The kept GEDCOM lines that can hold an association (`ASSO`): a person's kept blocks and a fact's
 * kept lines. Associations are not modelled (ADR-003), so they are found by their text.
 */

import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { DbClient } from '../db';
import { events, gedcomPreserved, individuals } from '../db/schema';
import type { EventRow } from '../domain/change-log';
import { chunkIds } from './param-chunks';

// D1 caps a statement at 100 bound parameters. keptBlocksQuery binds each XREF twice (owner match
// and `instr`), so it takes at most 40 per statement; the other lookups bind each once.
const XREFS_PER_BLOCKS_QUERY = 40;

/** `ASSO @I1@` also matches inside `_ASSO @I1@`; `instr`, not `LIKE`, since an XREF may hold `_`. */
function namesAny(column: SQL, xrefs: readonly string[]): SQL {
	return or(...xrefs.map((xref) => sql`instr(${column}, ${`ASSO ${xref}`}) > 0`))!;
}

export class AssociationRepository {
	constructor(private db: DbClient) {}

	/**
	 * Person-level kept blocks owned by any of these XREFs or naming one in an association. The
	 * `ASSO @` term matches `idx_preserved_asso` word for word, so only blocks holding one are read.
	 *
	 * Internal query helper: callers must chunk the xrefs themselves, at most 40 per call as
	 * `keptBlocks` does, because this query binds each xref twice.
	 */
	keptBlocksQuery(treeId: string, xrefs: readonly string[]) {
		return this.db
			.select({
				id: gedcomPreserved.id,
				ownerXref: gedcomPreserved.ownerXref,
				lines: gedcomPreserved.lines,
				order: gedcomPreserved.order
			})
			.from(gedcomPreserved)
			.where(
				and(
					eq(gedcomPreserved.treeId, treeId),
					sql`instr(lines, 'ASSO @') > 0`,
					or(inArray(gedcomPreserved.ownerXref, [...xrefs]), namesAny(sql`lines`, xrefs))
				)
			)
			.orderBy(gedcomPreserved.order);
	}

	async keptBlocks(
		treeId: string,
		xrefs: readonly string[]
	): Promise<Array<{ ownerXref: string | null; lines: string[] }>> {
		if (xrefs.length === 0) return [];
		// A block can match by owner in one chunk and by `instr` in another, so dedupe by id.
		const byId = new Map<string, { order: number; ownerXref: string | null; lines: string[] }>();
		for (const part of chunkIds(xrefs, XREFS_PER_BLOCKS_QUERY))
			for (const r of await this.keptBlocksQuery(treeId, part).all())
				byId.set(r.id, { order: r.order, ownerXref: r.ownerXref, lines: r.lines as string[] });
		return [...byId.values()]
			.sort((a, b) => a.order - b.order)
			.map(({ ownerXref, lines }) => ({ ownerXref, lines }));
	}

	/** Facts whose kept lines name any of these XREFs in an association, through `idx_event_asso`. */
	factsNamingQuery(treeId: string, xrefs: readonly string[]) {
		return this.db
			.select()
			.from(events)
			.where(
				and(
					eq(events.treeId, treeId),
					sql`instr(gedcom_extra, 'ASSO @') > 0`,
					namesAny(sql`gedcom_extra`, xrefs)
				)
			);
	}

	async factsNaming(treeId: string, xrefs: readonly string[]): Promise<EventRow[]> {
		if (xrefs.length === 0) return [];
		const byId = new Map<string, EventRow>();
		for (const part of chunkIds(xrefs))
			for (const row of (await this.factsNamingQuery(treeId, part).all()) as EventRow[])
				byId.set(row.id, row);
		return [...byId.values()];
	}

	/** The person each XREF names: by their own, else by one a merge left on the survivor (ADR-022). */
	async peopleByXref(treeId: string, xrefs: readonly string[]): Promise<Map<string, string>> {
		const wanted = [...new Set(xrefs)];
		const found = new Map<string, string>();
		if (wanted.length === 0) return found;
		for (const part of chunkIds(wanted))
			for (const row of await this.db
				.select({ id: individuals.id, xref: individuals.xrefId })
				.from(individuals)
				.where(and(eq(individuals.treeId, treeId), inArray(individuals.xrefId, part)))
				.all())
				if (row.xref) found.set(row.xref, row.id);
		const merged = wanted.filter((x) => !found.has(x));
		if (merged.length === 0) return found;
		for (const part of chunkIds(merged)) {
			const list = sql.join(
				part.map((x) => sql`${x}`),
				sql`, `
			);
			for (const row of await this.db.all<{ id: string; xref: string }>(
				sql`select i.id as id, j.value as xref from individuals i, json_each(i.xref_aliases) j
					where i.tree_id = ${treeId} and i.xref_aliases is not null and j.value in (${list})`
			))
				found.set(row.xref, row.id);
		}
		return found;
	}
}
