/**
 * Applies planned row operations and writes the change log, in one atomic batch (ADR-007).
 *
 * Callers plan a change as `RowOp`s against a `TreeRows` snapshot and hand it here. Nothing else
 * in the server writes the mutable tree tables outside an import.
 */

import {
	and,
	desc,
	eq,
	getTableColumns,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	sql,
	type SQL
} from 'drizzle-orm';
import { alias, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { DbClient } from '../db';
import {
	changeLog,
	changeLogRecords,
	citations,
	events,
	individuals,
	places,
	mediaItems,
	mediaLinks,
	mediaObjects,
	noteAttachments,
	notes,
	parentChild,
	personNames,
	repositories,
	researchTasks,
	subtrees,
	placeLocations,
	sourceRepositories,
	sources,
	unionPartners,
	unions
} from '../db/schema';
import {
	OP_KINDS,
	invertOps,
	opKind,
	orderForApply,
	recordsOf,
	versionOf,
	withoutNoOps,
	type AffectedRecordRef,
	type LoggedChange,
	type RecordTable,
	type RowImage,
	type RowOp,
	type TreeRows
} from '../domain/change-log';
import { type RecordChange } from '../../shared/impact';
import { ConcurrencyConflictError, ValidationError } from '../domain/errors';
import { placeKey } from '../../shared/places';
import { chunkIds } from './param-chunks';
import { placeIdOfEvent } from './place-repository';

const TABLES: Record<RecordTable, SQLiteTable> = {
	individuals,
	person_names: personNames,
	unions,
	union_partners: unionPartners,
	parent_child: parentChild,
	events,
	media_object: mediaObjects,
	media_items: mediaItems,
	media_links: mediaLinks,
	sources,
	repositories,
	source_repositories: sourceRepositories,
	citations,
	notes,
	note_attachments: noteAttachments,
	research_tasks: researchTasks,
	subtree: subtrees,
	place_locations: placeLocations
};

/** The rows that name their record by `subject_kind, subject_id`, which no foreign key checks. */
const SUBJECT_ROW_TABLES: readonly RecordTable[] = [
	'citations',
	'note_attachments',
	'research_tasks'
];

/** The subject kind each record table answers to, the same word in all three of those tables. */
const SUBJECT_KIND_OF_TABLE: Partial<Record<RecordTable, string>> = {
	individuals: 'person',
	person_names: 'name',
	events: 'event',
	unions: 'union',
	parent_child: 'parent_child',
	sources: 'source',
	citations: 'citation',
	notes: 'note',
	repositories: 'repository'
};
const SUBJECT_TABLE_OF_KIND = Object.fromEntries(
	Object.entries(SUBJECT_KIND_OF_TABLE).map(([table, kind]) => [kind, table])
) as Record<string, RecordTable>;

interface SubjectRef {
	kind: string;
	id: string;
}

/** Two bound values per record in each of the three tables, under D1's 100 per statement. */
const DELETED_SUBJECTS_PER_GUARD = 15;

/**
 * Media entities guard checks individuals, unions, and sources in a single statement.
 * Each entity id and treeId is bound 3 times (plus ids.length), so max 25 entities = 79 binds (< 100).
 */
const MEDIA_ENTITIES_PER_GUARD = 25;

/** Each `TreeRows` key's table. */
const TREE_ROW_TABLES: Record<keyof TreeRows, SQLiteTable> = {
	individuals,
	unions,
	unionPartners,
	parentChild,
	events,
	mediaObjects,
	mediaItems,
	mediaLinks,
	personNames,
	sources,
	repositories,
	sourceRepositories,
	citations,
	notes,
	noteAttachments,
	researchTasks,
	subtrees,
	placeLocations
};

/** D1 caps bound parameters per statement at 100; the records insert uses three per row. */
const RECORDS_PER_INSERT = 30;

/** Event ids bound to one place-pointing update, under the same 100-parameter cap. */
const PLACE_IDS_PER_UPDATE = 90;

type ColumnMap = Record<string, { dataType: string }>;

/**
 * Columns left out of row images: `placeId` is derived from `place`; `sizeBytes` and `uploadedBy`
 * arrived with migration 0029, so an inverse written before it has no such keys and would never
 * match a row that has them; `sha256` and `crc32` are caches an upload or a backfill fills in, not
 * edits (ADR-082). See `EventRow` and `MediaRow`.
 */
const DERIVED_COLUMNS = new Set(['placeId', 'sizeBytes', 'uploadedBy', 'sha256', 'crc32']);

/**
 * Child tables whose `tree_id` stays out of row images. Their logged images predate migration 0036,
 * so an inverse written before it has no such key and would never match a row that has one; the
 * commit's own tree is stamped on insert instead.
 */
const STAMPED_TREE_TABLES = new Set<SQLiteTable>([personNames, unionPartners, sourceRepositories]);

/**
 * The table's `tree_id` column, or undefined for a table without one. Read from the Drizzle table so
 * this cannot drift from the schema.
 */
function treeColumnOf(table: SQLiteTable) {
	const columns = getTableColumns(table);
	return 'treeId' in columns ? columns.treeId : undefined;
}

function columnsOf(table: SQLiteTable): ColumnMap {
	// `getTableColumns` on a generic table is not indexable by column name, which every table here is.
	return Object.fromEntries(
		Object.entries(getTableColumns(table)).filter(
			([key]) => !DERIVED_COLUMNS.has(key) && !(key === 'treeId' && STAMPED_TREE_TABLES.has(table))
		)
	) as unknown as ColumnMap;
}

/** A row as JSON-safe values: timestamps become epoch milliseconds. */
export function toImage(table: SQLiteTable, row: Record<string, unknown>): RowImage {
	const image: RowImage = {};
	for (const key of Object.keys(columnsOf(table))) {
		const value = row[key];
		image[key] = value instanceof Date ? value.getTime() : (value ?? null);
	}
	return image;
}

/** The inverse of `toImage`, for handing an image back to drizzle. */
function revive(table: SQLiteTable, image: RowImage): Record<string, unknown> {
	const values: Record<string, unknown> = {};
	for (const [key, column] of Object.entries(columnsOf(table))) {
		const value = image[key];
		values[key] = column.dataType === 'date' && typeof value === 'number' ? new Date(value) : value;
	}
	return values;
}

export interface CommitInput {
	treeId: string;
	actorId: string;
	kind: string;
	summary: string;
	ops: RowOp[];
	/** What the change did in words, already computed from the same ops. */
	changes: RecordChange[];
	isUndoable: boolean;
	/** Set when this change is an undo of another. */
	revertsChangeId?: string | null;
	correlationId?: string | null;
}

export interface CommittedChange {
	id: string;
	kind: string;
	summary: string;
	changes: RecordChange[];
	isUndoable: boolean;
}

export class ChangeStore {
	constructor(private db: DbClient) {}

	/**
	 * Every row of the tree that a mutation can touch, as images, each table in insertion (`rowid`)
	 * order. The order is part of the contract: the union chronology tie-break, the default focus
	 * person and the "first birth" all depend on it, and the bounded graph loader reproduces it so
	 * that a window and the whole tree draw identically.
	 */
	async loadRows(treeId: string): Promise<TreeRows> {
		const keys = Object.keys(TREE_ROW_TABLES) as Array<keyof TreeRows>;
		const tables = await Promise.all(keys.map((key) => this.loadTable(treeId, key)));
		return Object.fromEntries(keys.map((key, i) => [key, tables[i]])) as unknown as TreeRows;
	}

	/**
	 * One table of `loadRows`, in the same order and as the same images. The scoped loader reads a
	 * whole table this way when a command asks for one (ADR-055).
	 */
	async loadTable<K extends keyof TreeRows>(treeId: string, key: K): Promise<TreeRows[K]> {
		const { db } = this;
		const table = TREE_ROW_TABLES[key];
		const byRowid = sql`${table}.rowid`;
		// The child tables are read through their parent rather than by their own `tree_id`: that column
		// can be null on a row written before migration 0036 was backfilled, the parent never is.
		const rows =
			key === 'unionPartners'
				? await db
						.select(getTableColumns(unionPartners))
						.from(unionPartners)
						.innerJoin(unions, eq(unionPartners.unionId, unions.id))
						.where(eq(unions.treeId, treeId))
						.orderBy(byRowid)
						.all()
				: key === 'personNames'
					? await db
							.select(getTableColumns(personNames))
							.from(personNames)
							.innerJoin(individuals, eq(personNames.personId, individuals.id))
							.where(eq(individuals.treeId, treeId))
							.orderBy(byRowid)
							.all()
					: key === 'sourceRepositories'
						? await db
								.select(getTableColumns(sourceRepositories))
								.from(sourceRepositories)
								.innerJoin(sources, eq(sourceRepositories.sourceId, sources.id))
								.where(eq(sources.treeId, treeId))
								.orderBy(byRowid)
								.all()
						: await db
								.select()
								.from(table as typeof individuals)
								.where(eq((table as typeof individuals).treeId, treeId))
								.orderBy(byRowid)
								.all();
		return rows.map((row) => toImage(table, row as Record<string, unknown>)) as TreeRows[K];
	}

	/**
	 * The WHERE clauses scope updates and deletes to the tree, but an insert writes whatever `treeId`
	 * its image carries and an update's SET could move a row into another tree, so no image may name
	 * a tree other than the one being committed. The three child tables carry no `tree_id` in their
	 * images; the commit stamps it on insert, and an update or delete is scoped by it in the WHERE.
	 */
	private requireSingleTree(ops: RowOp[], treeId: string) {
		for (const op of ops) {
			if (!treeColumnOf(TABLES[op.table])) continue;
			for (const image of [op.before, op.after]) {
				const imageTreeId = image && 'treeId' in image ? image.treeId : undefined;
				if (imageTreeId !== undefined && imageTreeId !== treeId) {
					throw new ValidationError('A change may not write across trees');
				}
			}
		}
	}

	/**
	 * Apply the ops and append the log entry atomically. Returns null when the ops change nothing,
	 * in which case nothing is written and no log row exists.
	 *
	 * @throws ConcurrencyConflictError when a row is no longer at the version the ops were planned on.
	 * @throws ValidationError when an op names a row image from another tree.
	 */
	async commit(input: CommitInput): Promise<CommittedChange | null> {
		const applied = orderForApply(withoutNoOps(input.ops));
		if (applied.length === 0) return null;

		this.requireSingleTree(applied, input.treeId);

		const { db } = this;
		const changeId = crypto.randomUUID();
		const inverse = input.isUndoable ? invertOps(applied) : null;

		const statements = [
			...applied.filter((op) => op.before !== null).map((op) => this.guard(op, input.treeId)),
			...applied.flatMap((op) => this.guardedStatementsFor(op, input.treeId)),
			...this.subjectGuards(applied, input.treeId),
			...this.referenceGuards(applied, input.treeId),
			...this.placeStatements(input.treeId, applied),
			db.insert(changeLog).values({
				id: changeId,
				treeId: input.treeId,
				actorId: input.actorId,
				kind: input.kind,
				summary: input.summary,
				changesJson: JSON.stringify(input.changes),
				inverseJson: inverse ? JSON.stringify(inverse) : null,
				revertsChangeId: input.revertsChangeId ?? null,
				correlationId: input.correlationId ?? null
			}),
			...chunkIds(recordsOf(applied), RECORDS_PER_INSERT).map((refs) =>
				db.insert(changeLogRecords).values(refs.map((ref) => ({ changeId, ...ref })))
			)
		];

		try {
			await db.batch(
				// D1 batch wants a non-empty tuple; the array is checked non-empty above.
				statements as unknown as [(typeof statements)[number], ...(typeof statements)[number][]]
			);
		} catch (error) {
			throw translateBatchError(error);
		}

		return {
			id: changeId,
			kind: input.kind,
			summary: input.summary,
			changes: input.changes,
			isUndoable: input.isUndoable
		};
	}

	/**
	 * A statement that inserts NULL into a NOT NULL column when the row is not at the version the
	 * op was planned on. The constraint failure aborts the whole batch, which is how a version check
	 * becomes part of the transaction; D1 offers no other way to abort a batch on a condition.
	 */
	private guard(op: RowOp, treeId: string) {
		const version = versionOf(op.before);
		const isVersionMatch = version === null ? sql`` : sql` and version = ${version}`;
		// A row in another tree must fail the guard exactly like a missing row: that is the conflict path.
		const treeColumn = treeColumnOf(TABLES[op.table]);
		const treeName = treeColumn ? sql.identifier(treeColumn.name) : sql``;
		const isSameTree = treeColumn ? sql` and ${treeName} = ${treeId}` : sql``;
		return this.failIf(
			sql`not exists (select 1 from ${sql.identifier(op.table)} where id = ${op.id}${isVersionMatch}${isSameTree})`
		);
	}

	/** Abort the batch as a guard failure when `condition` holds at this point in it. */
	private failIf(condition: SQL) {
		const nulls = sql.join(
			Object.keys(getTableColumns(changeLog)).map(() => sql`null`),
			sql`, `
		);
		// Drizzle's typed insert-select cannot take a raw `select ... where <condition>` guard.
		return (this.db.insert(changeLog) as unknown as { select: (query: unknown) => never }).select(
			sql`select ${nulls} where ${condition}`
		);
	}

	/**
	 * An op's write, with the checks the version guards cannot make because they only see the rows
	 * the change itself writes.
	 *
	 * The delete guards cover the relations whose foreign key would change the referencing row by
	 * itself: `ON DELETE CASCADE` deletes it and `ON DELETE SET NULL` blanks its column, both
	 * outside the logged ops, so the inverse in the change log could not put the row back. Another
	 * editor may, between planning and writing:
	 * - attach a name, partnership or parent link to a person this change deletes, which the
	 *   foreign keys would silently delete with them, past the change log;
	 * - file a parent link under a partnership this change deletes, which `ON DELETE SET NULL` would
	 *   blank past the change log;
	 * - hold a `source_repositories` link to a source or a repository this change deletes, which
	 *   `ON DELETE CASCADE` would take with it;
	 * - add the link that, with this one, makes someone their own ancestor.
	 *
	 * Each guard runs before the delete it protects, because afterwards the foreign key has acted and
	 * the referencing row is no longer there to be seen.
	 *
	 * `subtree.root_person_id` is deliberately not among them. It has no foreign key (see
	 * `db/schema/subtrees.ts`), a person's delete is undoable and the undo restores the person under
	 * the same id, so a sub-tree whose root is gone reads as `isRootMissing` and works again when
	 * the undo lands. Guarding it would refuse a delete the undo can repair.
	 */
	private guardedStatementsFor(op: RowOp, treeId: string) {
		const statement = this.statementFor(op, treeId);
		if (op.table === 'individuals' && op.after === null) {
			// The change deletes the person's own rows earlier in the batch, so any still here are new.
			return [
				this.failIf(
					sql`exists (select 1 from person_names where person_id = ${op.id})
						or exists (select 1 from union_partners where person_id = ${op.id})
						or exists (select 1 from parent_child where parent_id = ${op.id} or child_id = ${op.id})`
				),
				statement
			];
		}
		if (op.table === 'unions' && op.after === null) {
			return [
				this.failIf(sql`exists (select 1 from parent_child where union_id = ${op.id})`),
				statement
			];
		}
		if (op.table === 'sources' && op.after === null) {
			return [
				this.failIf(sql`exists (select 1 from source_repositories where source_id = ${op.id})`),
				statement
			];
		}
		if (op.table === 'repositories' && op.after === null) {
			return [
				this.failIf(sql`exists (select 1 from source_repositories where repository_id = ${op.id})`),
				statement
			];
		}
		if (op.table === 'parent_child' && op.after !== null) {
			const { parentId, childId } = op.after;
			return [
				statement,
				this.failIf(
					sql`exists (with recursive ancestors(id) as (
						select parent_id from parent_child where child_id = ${parentId} and tree_id = ${treeId}
						union
						select pc.parent_id from parent_child pc join ancestors a on pc.child_id = a.id
					) select 1 from ancestors where id = ${childId})`
				)
			];
		}
		return [statement];
	}

	/**
	 * Citations, note attachments and tasks name their record by kind and id, with no foreign key to
	 * stop another editor's change from pointing one at a record this change deletes, or deleting the
	 * record one of this change's rows points at. Run after every write of the change, so rows it
	 * moves or removes itself are already settled: a row still naming a deleted record is new, and a
	 * written row naming a missing record has lost a race.
	 */
	private subjectGuards(ops: RowOp[], treeId: string) {
		const key = (kind: string, id: string) => `${kind}|${id}`;
		const deleted = new Map<string, SubjectRef>();
		const named = new Map<string, SubjectRef>();
		for (const op of ops) {
			const kind = SUBJECT_KIND_OF_TABLE[op.table];
			if (kind && op.after === null) deleted.set(key(kind, op.id), { kind, id: op.id });
			if (!SUBJECT_ROW_TABLES.includes(op.table) || op.after === null) continue;
			const { subjectKind, subjectId } = op.after as {
				subjectKind: string | null;
				subjectId: string | null;
			};
			const before = op.before as { subjectKind: string | null; subjectId: string | null } | null;
			// A row that keeps its record was checked when it was written; an orphan stays editable.
			if (!subjectKind || !subjectId) continue;
			if (before?.subjectKind === subjectKind && before.subjectId === subjectId) continue;
			named.set(key(subjectKind, subjectId), { kind: subjectKind, id: subjectId });
		}
		const values = (refs: SubjectRef[]) =>
			sql.join(
				refs.map((r) => sql`(${r.kind}, ${r.id})`),
				sql`, `
			);
		const remaining = chunkIds([...deleted.values()], DELETED_SUBJECTS_PER_GUARD).map((refs) =>
			this.failIf(
				sql.join(
					SUBJECT_ROW_TABLES.map(
						(table) =>
							sql`exists (select 1 from ${sql.identifier(table)} where (subject_kind, subject_id) in (values ${values(refs)}))`
					),
					sql` or `
				)
			)
		);
		const missing = [...Map.groupBy(named.values(), (ref) => ref.kind)].flatMap(([kind, refs]) => {
			const table = SUBJECT_TABLE_OF_KIND[kind];
			if (!table) return [];
			const treeColumn = treeColumnOf(TABLES[table]);
			const isSameTree = treeColumn
				? sql` and ${sql.identifier(treeColumn.name)} = ${treeId}`
				: sql``;
			return chunkIds(refs.map((r) => r.id)).map((ids) =>
				this.failIf(
					sql`(select count(*) from ${sql.identifier(table)} where id in (${sql.join(
						ids.map((id) => sql`${id}`),
						sql`, `
					)})${isSameTree}) < ${ids.length}`
				)
			);
		});
		return [...remaining, ...missing];
	}

	/**
	 * Guards for the relations the database does not police. `events.entity_id`,
	 * `media_links.entity_id`, `media_links.fact_id` and `person_names.union_id` have no foreign key
	 * at all, and `parent_child.union_id` has one that sets null rather than refusing, so nothing
	 * stops a write naming a record that is gone, or a delete leaving a row pointing at nothing. Two
	 * races are closed here:
	 * - a delete refuses while a fact, a file pointer or a name still names the record, so the delete
	 *   cannot orphan it;
	 * - a write refuses when the record it names is missing, or belongs to another tree.
	 *
	 * These run after every write of the change, so the change's own moves and deletes are already
	 * settled: a row still naming a deleted record is new, and a written row naming a missing
	 * naming a missing record has lost the race. A row that keeps the reference it already had was
	 * checked when it was written, so it is not checked again.
	 *
	 * The ids are bound in chunks, because D1 allows 100 bound parameters to a statement. The media
	 * entity check binds each id once for every table the entity could be in, so it chunks smaller.
	 *
	 * `subtree.root_person_id` is left unguarded on purpose, as in `guardedStatementsFor`.
	 */
	private referenceGuards(ops: RowOp[], treeId: string) {
		const guards: SQL[] = [];

		// 1. Delete-side guards (for unkeyed / non-FK relations)
		const deletedPersonIds: string[] = [];
		const deletedUnionIds: string[] = [];
		const deletedSourceIds: string[] = [];
		const deletedEventIds: string[] = [];

		for (const op of ops) {
			if (op.after !== null) continue;
			if (op.table === 'individuals') deletedPersonIds.push(op.id);
			else if (op.table === 'unions') deletedUnionIds.push(op.id);
			else if (op.table === 'sources') deletedSourceIds.push(op.id);
			else if (op.table === 'events') deletedEventIds.push(op.id);
		}

		if (deletedPersonIds.length > 0) {
			for (const ids of chunkIds(deletedPersonIds, 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				// Each guards.push entry is its own D1 statement via failIf (max 90 binds each, < 100 limit).
				guards.push(
					sql`exists (select 1 from events where entity_type = 'INDIVIDUAL' and entity_id in (${idList}))`,
					sql`exists (select 1 from media_links where entity_id in (${idList}))`
				);
			}
		}

		if (deletedUnionIds.length > 0) {
			for (const ids of chunkIds(deletedUnionIds, 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(
					sql`exists (select 1 from events where entity_type = 'FAMILY' and entity_id in (${idList}))`,
					sql`exists (select 1 from media_links where entity_id in (${idList}))`,
					sql`exists (select 1 from person_names where union_id in (${idList}))`
				);
			}
		}

		if (deletedSourceIds.length > 0) {
			for (const ids of chunkIds(deletedSourceIds, 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(sql`exists (select 1 from media_links where entity_id in (${idList}))`);
			}
		}

		if (deletedEventIds.length > 0) {
			for (const ids of chunkIds(deletedEventIds, 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(sql`exists (select 1 from media_links where fact_id in (${idList}))`);
			}
		}

		// 2. Insert/update-side target existence checks
		const namedPersonIds = new Set<string>();
		const namedUnionIds = new Set<string>();
		const namedSourceIds = new Set<string>();
		const namedRepositoryIds = new Set<string>();
		const namedFactIds = new Set<string>();
		const mediaEntityIds = new Set<string>();

		for (const op of ops) {
			if (op.after === null) continue;
			if (op.table === 'events') {
				const { entityType, entityId } = op.after;
				const before = op.before;
				if (before === null || before.entityType !== entityType || before.entityId !== entityId) {
					if (entityType === 'INDIVIDUAL') {
						namedPersonIds.add(entityId);
					} else if (entityType === 'FAMILY') {
						namedUnionIds.add(entityId);
					} else {
						// An entity type the guard cannot resolve cannot be checked, so the write fails closed.
						guards.push(sql`1 = 1`);
					}
				}
			} else if (op.table === 'media_links') {
				const { entityId, factId } = op.after;
				const before = op.before;
				if (before === null || before.entityId !== entityId) {
					mediaEntityIds.add(entityId);
				}
				if (factId && (before === null || before.factId !== factId)) {
					namedFactIds.add(factId);
				}
			} else if (op.table === 'parent_child') {
				const { unionId } = op.after;
				const before = op.before;
				if (unionId && (before === null || before.unionId !== unionId)) {
					namedUnionIds.add(unionId);
				}
			} else if (op.table === 'person_names') {
				const { unionId } = op.after;
				const before = op.before;
				if (unionId && (before === null || before.unionId !== unionId)) {
					namedUnionIds.add(unionId);
				}
			} else if (op.table === 'source_repositories') {
				const { sourceId, repositoryId } = op.after;
				const before = op.before;
				if (before === null || before.sourceId !== sourceId) {
					namedSourceIds.add(sourceId);
				}
				if (repositoryId && (before === null || before.repositoryId !== repositoryId)) {
					namedRepositoryIds.add(repositoryId);
				}
			}
		}

		if (namedPersonIds.size > 0) {
			for (const ids of chunkIds([...namedPersonIds], 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(
					sql`(select count(*) from individuals where id in (${idList}) and tree_id = ${treeId}) < ${ids.length}`
				);
			}
		}

		if (namedUnionIds.size > 0) {
			for (const ids of chunkIds([...namedUnionIds], 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(
					sql`(select count(*) from unions where id in (${idList}) and tree_id = ${treeId}) < ${ids.length}`
				);
			}
		}

		if (namedSourceIds.size > 0) {
			for (const ids of chunkIds([...namedSourceIds], 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(
					sql`(select count(*) from sources where id in (${idList}) and tree_id = ${treeId}) < ${ids.length}`
				);
			}
		}

		if (namedRepositoryIds.size > 0) {
			for (const ids of chunkIds([...namedRepositoryIds], 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(
					sql`(select count(*) from repositories where id in (${idList}) and tree_id = ${treeId}) < ${ids.length}`
				);
			}
		}

		if (namedFactIds.size > 0) {
			for (const ids of chunkIds([...namedFactIds], 90)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(
					sql`(select count(*) from events where id in (${idList}) and tree_id = ${treeId}) < ${ids.length}`
				);
			}
		}

		if (mediaEntityIds.size > 0) {
			for (const ids of chunkIds([...mediaEntityIds], MEDIA_ENTITIES_PER_GUARD)) {
				const idList = sql.join(
					ids.map((id) => sql`${id}`),
					sql`, `
				);
				guards.push(
					sql`(
						(select count(*) from individuals where id in (${idList}) and tree_id = ${treeId}) +
						(select count(*) from unions where id in (${idList}) and tree_id = ${treeId}) +
						(select count(*) from sources where id in (${idList}) and tree_id = ${treeId})
					) < ${ids.length}`
				);
			}
		}

		return guards.map((g) => this.failIf(g));
	}

	/**
	 * Point every written fact at the record for its place text (ADR-019), in the same batch. Doing
	 * it here, from the text, is what lets commands, a union merge and an undo of a change logged
	 * before `place_id` existed all come out right without any of them knowing about records: the
	 * image an op carries has an old or empty `place_id`, and this overwrites it from the text.
	 */
	private placeStatements(treeId: string, ops: RowOp[]) {
		const written = ops.filter((op) => op.table === 'events' && op.after !== null);
		if (written.length === 0) return [];
		const keys = new Set<string>();
		for (const op of written) {
			const place = (op.after as { place?: string | null }).place;
			if (place) keys.add(placeKey(place));
		}
		const { db } = this;
		const upserts = [...keys].map((key) =>
			db
				.insert(places)
				.values({ id: crypto.randomUUID(), treeId, nameKey: key, createdAt: new Date() })
				.onConflictDoNothing()
		);
		const points = chunkIds(written, PLACE_IDS_PER_UPDATE).map((group) =>
			db
				.update(events)
				.set({ placeId: placeIdOfEvent })
				.where(
					and(
						eq(events.treeId, treeId),
						inArray(
							events.id,
							group.map((op) => op.id)
						)
					)
				)
		);
		return [...upserts, ...points];
	}

	/**
	 * Updates and deletes match the tree as well as the id, so a planner that names a row from
	 * another tree touches nothing; the guard above then reports it as a conflict. Inserts carry
	 * their own `tree_id` and are left alone.
	 */
	private statementFor(op: RowOp, treeId: string) {
		const table = TABLES[op.table];
		// Every table in TABLES has an `id` column; the generic SQLiteTable type cannot say so.
		const idColumn = (table as unknown as { id: never }).id;
		const treeColumn = treeColumnOf(table);
		const isOwnRow = treeColumn
			? and(eq(idColumn, op.id), eq(treeColumn, treeId))
			: eq(idColumn, op.id);
		switch (opKind(op)) {
			case OP_KINDS.CREATE:
				// The image has no `tree_id` for these tables, so the commit's own tree is stamped here.
				return this.db
					.insert(table)
					.values(
						STAMPED_TREE_TABLES.has(table)
							? { ...revive(table, op.after!), treeId }
							: revive(table, op.after!)
					);
			case OP_KINDS.UPDATE:
				return this.db.update(table).set(revive(table, op.after!)).where(isOwnRow);
			case OP_KINDS.DELETE:
				return this.db.delete(table).where(isOwnRow);
		}
	}

	// ---- Reading the log ----

	private toLogged(row: typeof changeLog.$inferSelect): LoggedChange {
		return {
			seq: row.seq,
			id: row.id,
			actorId: row.actorId,
			kind: row.kind,
			summary: row.summary,
			inverse: row.inverseJson ? (JSON.parse(row.inverseJson) as RowOp[]) : null,
			revertsChangeId: row.revertsChangeId
		};
	}

	/** One change of this tree by id, with its inverse. Another tree's id is not found. */
	async getById(treeId: string, changeId: string): Promise<LoggedChange | null> {
		const row = await this.db
			.select()
			.from(changeLog)
			.where(and(eq(changeLog.treeId, treeId), eq(changeLog.id, changeId)))
			.get();
		return row ? this.toLogged(row) : null;
	}

	/** The undo row that reverts this change, or null if it has not been undone. */
	async undoRowOf(changeId: string) {
		const row = await this.db
			.select({ id: changeLog.id, actorId: changeLog.actorId, createdAt: changeLog.createdAt })
			.from(changeLog)
			.where(eq(changeLog.revertsChangeId, changeId))
			.get();
		return row ? { ...row, createdAt: row.createdAt.getTime() } : null;
	}

	/**
	 * One page of the audit log, newest first, with the count of everything the filters match
	 * (ADR-068). A page past the end is the last page and one below 1 is the first. `since` is
	 * inclusive and `until` exclusive, both epoch milliseconds.
	 */
	async auditPage(
		treeId: string,
		options: {
			page: number;
			limit: number;
			recordId?: string | null;
			actorId?: string | null;
			since?: number | null;
			until?: number | null;
		}
	) {
		const undo = alias(changeLog, 'undo');
		const where = and(
			eq(changeLog.treeId, treeId),
			options.actorId ? eq(changeLog.actorId, options.actorId) : undefined,
			options.since == null ? undefined : gte(changeLog.createdAt, new Date(options.since)),
			options.until == null ? undefined : lt(changeLog.createdAt, new Date(options.until)),
			// A person's or partnership's history includes its facts and names, as their pages show it:
			// an occupation edit writes only the event row, never the person.
			options.recordId
				? sql`exists (select 1 from change_log_records r where r.change_id = ${changeLog.id} and (r.entity_id = ${options.recordId}
					or r.entity_id in (select e.id from events e where e.tree_id = ${treeId} and e.entity_id = ${options.recordId})
					or r.entity_id in (select n.id from person_names n where n.tree_id = ${treeId} and n.person_id = ${options.recordId})))`
				: undefined
		);
		const counted = await this.db
			.select({ total: sql<number>`count(*)` })
			.from(changeLog)
			.where(where)
			.get();
		const total = counted?.total ?? 0;
		const pageCount = Math.max(1, Math.ceil(total / options.limit));
		const page = Math.min(Math.max(1, options.page), pageCount);
		const rows = await this.db
			.select({
				id: changeLog.id,
				seq: changeLog.seq,
				actorId: changeLog.actorId,
				kind: changeLog.kind,
				summary: changeLog.summary,
				createdAt: changeLog.createdAt,
				revertsChangeId: changeLog.revertsChangeId,
				changesJson: changeLog.changesJson,
				hasInverse: sql<boolean>`${changeLog.inverseJson} is not null`,
				undoneActorId: undo.actorId,
				undoneAt: undo.createdAt
			})
			.from(changeLog)
			.leftJoin(undo, eq(undo.revertsChangeId, changeLog.id))
			.where(where)
			.orderBy(desc(changeLog.seq))
			.limit(options.limit)
			.offset((page - 1) * options.limit)
			.all();
		return {
			total,
			page,
			pageCount,
			rows: rows.map((row) => ({
				id: row.id,
				seq: row.seq,
				actorId: row.actorId,
				kind: row.kind,
				summary: row.summary,
				createdAt: row.createdAt.getTime(),
				isUndo: row.revertsChangeId !== null,
				hasInverse: Boolean(row.hasInverse),
				isUndone: row.undoneAt !== null,
				undoneActorId: row.undoneActorId,
				undoneAt: row.undoneAt?.getTime() ?? null,
				changes: JSON.parse(row.changesJson) as RecordChange[]
			}))
		};
	}

	/** Everyone who has made a change in the tree, for the audit log's actor filter. */
	async actorIdsInLog(treeId: string): Promise<string[]> {
		const rows = await this.db
			.selectDistinct({ id: changeLog.actorId })
			.from(changeLog)
			.where(eq(changeLog.treeId, treeId))
			.all();
		return rows.map((r) => r.id);
	}

	/** Which of these people and partnerships still exist in the tree, so the log links only those. */
	async existingRecordIds(treeId: string, ids: readonly string[]): Promise<Set<string>> {
		const found = new Set<string>();
		for (const part of chunkIds([...new Set(ids)], 80)) {
			for (const table of [individuals, unions, sources]) {
				const rows = await this.db
					.select({ id: table.id })
					.from(table)
					.where(and(eq(table.treeId, treeId), inArray(table.id, part)))
					.all();
				for (const row of rows) found.add(row.id);
			}
		}
		return found;
	}

	/**
	 * The person or partnership each of these records belongs to, by record id: a name or event to its
	 * person (or partnership), a partner to its partnership, a parent link to its child. Records of
	 * other kinds, and people and partnerships themselves, are not in the map.
	 */
	async ownersOf(
		treeId: string,
		refs: readonly { entityType: string; entityId: string }[]
	): Promise<Map<string, { kind: 'person' | 'union'; id: string }>> {
		const owners = new Map<string, { kind: 'person' | 'union'; id: string }>();
		// A citation belongs to whatever it supports, so it is resolved to that subject first and then
		// takes the subject's owner: "Edited the birth of X" is logged as a citation on the birth.
		const subjectOfCitation = new Map<string, string>();
		const cited = { name: new Set<string>(), event: new Set<string>(), link: new Set<string>() };
		for (const part of chunkIds(
			[...new Set(refs.filter((r) => r.entityType === 'citation').map((r) => r.entityId))],
			80
		)) {
			const rows = await this.db
				.select({ id: citations.id, kind: citations.subjectKind, subject: citations.subjectId })
				.from(citations)
				.where(and(eq(citations.treeId, treeId), inArray(citations.id, part)))
				.all();
			for (const r of rows) {
				if (r.kind === 'person' || r.kind === 'union')
					owners.set(r.id, { kind: r.kind, id: r.subject });
				else {
					subjectOfCitation.set(r.id, r.subject);
					cited[r.kind === 'parent_child' ? 'link' : r.kind].add(r.subject);
				}
			}
		}
		const idsOf = (type: string) => [
			...new Set([
				...refs.filter((r) => r.entityType === type).map((r) => r.entityId),
				...(type in cited ? cited[type as keyof typeof cited] : [])
			])
		];
		for (const part of chunkIds(idsOf('name'), 80)) {
			const rows = await this.db
				.select({ id: personNames.id, owner: personNames.personId })
				.from(personNames)
				.where(and(eq(personNames.treeId, treeId), inArray(personNames.id, part)))
				.all();
			for (const r of rows) owners.set(r.id, { kind: 'person', id: r.owner });
		}
		for (const part of chunkIds(idsOf('event'), 80)) {
			const rows = await this.db
				.select({ id: events.id, type: events.entityType, owner: events.entityId })
				.from(events)
				.where(and(eq(events.treeId, treeId), inArray(events.id, part)))
				.all();
			for (const r of rows)
				owners.set(r.id, { kind: r.type === 'FAMILY' ? 'union' : 'person', id: r.owner });
		}
		for (const part of chunkIds(idsOf('partner'), 80)) {
			const rows = await this.db
				.select({ id: unionPartners.id, owner: unionPartners.unionId })
				.from(unionPartners)
				.where(and(eq(unionPartners.treeId, treeId), inArray(unionPartners.id, part)))
				.all();
			for (const r of rows) owners.set(r.id, { kind: 'union', id: r.owner });
		}
		for (const part of chunkIds(idsOf('link'), 80)) {
			const rows = await this.db
				.select({ id: parentChild.id, owner: parentChild.childId })
				.from(parentChild)
				.where(and(eq(parentChild.treeId, treeId), inArray(parentChild.id, part)))
				.all();
			for (const r of rows) owners.set(r.id, { kind: 'person', id: r.owner });
		}
		for (const [citation, subject] of subjectOfCitation) {
			const owner = owners.get(subject);
			if (owner) owners.set(citation, owner);
		}
		return owners;
	}

	/** The actor's newest change in the tree that can be undone and has not been. */
	async latestUndoable(treeId: string, actorId: string): Promise<LoggedChange | null> {
		const reverts = this.db
			.select({ id: changeLog.revertsChangeId })
			.from(changeLog)
			.where(isNotNull(changeLog.revertsChangeId));
		const row = await this.db
			.select()
			.from(changeLog)
			.where(
				and(
					eq(changeLog.treeId, treeId),
					eq(changeLog.actorId, actorId),
					isNotNull(changeLog.inverseJson),
					isNull(changeLog.revertsChangeId),
					sql`${changeLog.id} not in ${reverts}`
				)
			)
			.orderBy(sql`${changeLog.seq} desc`)
			.limit(1)
			.get();
		return row ? this.toLogged(row) : null;
	}

	/**
	 * The first later change that wrote any of `refs`, ignoring changes that were themselves undone:
	 * a change and its undo cancel out, so they must not block undoing what came before them.
	 */
	async firstTouchedAfter(
		treeId: string,
		seq: number,
		refs: AffectedRecordRef[]
	): Promise<{ summary: string } | null> {
		// D1 binds at most 100 variables a statement and a change can name hundreds of records (a place
		// rename does), so ask a chunk at a time and keep the earliest answer.
		let first: { summary: string; seq: number } | null = null;
		for (const part of chunkIds(refs, 80)) {
			const row = await this.db
				.select({ summary: changeLog.summary, seq: changeLog.seq })
				.from(changeLog)
				.innerJoin(changeLogRecords, eq(changeLogRecords.changeId, changeLog.id))
				.where(
					and(
						eq(changeLog.treeId, treeId),
						gt(changeLog.seq, seq),
						inArray(
							changeLogRecords.entityId,
							part.map((ref) => ref.entityId)
						),
						sql`not exists (select 1 from ${changeLog} as later where later.reverts_change_id = ${changeLog.id})`,
						sql`(${changeLog.revertsChangeId} is null or ${changeLog.revertsChangeId} not in (select id from ${changeLog} as target where target.seq > ${seq}))`
					)
				)
				.orderBy(sql`${changeLog.seq} asc`)
				.limit(1)
				.get();
			if (row && (first === null || row.seq < first.seq)) first = row;
		}
		return first ? { summary: first.summary } : null;
	}

	/** Current images of specific rows, for checking whether an undo still applies. */
	async currentImages(ops: RowOp[], treeId: string): Promise<Map<string, RowImage>> {
		const images = new Map<string, RowImage>();
		const idsByTable = new Map<RecordTable, string[]>();
		for (const op of ops) idsByTable.set(op.table, [...(idsByTable.get(op.table) ?? []), op.id]);
		for (const [name, ids] of idsByTable) {
			const table = TABLES[name];
			// Every table in TABLES has an `id` column; the generic SQLiteTable type cannot say so.
			const idColumn = (table as unknown as { id: never }).id;
			const treeColumn = treeColumnOf(table);
			for (const part of chunkIds(ids)) {
				const isInTree = treeColumn
					? and(inArray(idColumn, part), eq(treeColumn, treeId))
					: inArray(idColumn, part);
				const rows = await this.db.select().from(table).where(isInTree).all();
				for (const row of rows) images.set(`${name}:${row.id}`, toImage(table, row));
			}
		}
		return images;
	}

	/** Recent changes in a tree, newest first. Phase 4's audit view starts from this. */
	async listRecent(treeId: string, limit: number) {
		return this.db
			.select({
				id: changeLog.id,
				seq: changeLog.seq,
				actorId: changeLog.actorId,
				kind: changeLog.kind,
				summary: changeLog.summary,
				createdAt: changeLog.createdAt,
				revertsChangeId: changeLog.revertsChangeId,
				changesJson: changeLog.changesJson
			})
			.from(changeLog)
			.where(eq(changeLog.treeId, treeId))
			.orderBy(sql`${changeLog.seq} desc`)
			.limit(limit)
			.all();
	}
}

const GUARD_FAILURE = /NOT NULL constraint failed: change_log\./;
const ALREADY_REVERTED = /UNIQUE constraint failed: change_log\.reverts_change_id/;
/** The op builders check uniqueness and references first, so at commit these mean another write won. */
const LOST_RACE = /UNIQUE constraint failed|FOREIGN KEY constraint failed/;

function translateBatchError(error: unknown): unknown {
	const message = `${(error as Error)?.message ?? ''} ${(error as { cause?: Error })?.cause?.message ?? ''}`;
	if (GUARD_FAILURE.test(message)) {
		// No `current` snapshot here: the batch only knows a row moved, not which entity the person was editing.
		// The version pre-check in the op builders is what produces the detailed STALE_VERSION conflict.
		return new ConcurrencyConflictError(
			'Someone else changed this while you were saving it. Reload and try again.',
			{
				reason: 'CONCURRENT_WRITE'
			}
		);
	}
	if (ALREADY_REVERTED.test(message)) {
		return new ConcurrencyConflictError('That change was already undone.', {
			reason: 'ALREADY_UNDONE'
		});
	}
	if (LOST_RACE.test(message)) {
		return new ConcurrencyConflictError(
			'Someone else changed this while you were saving it. Reload and try again.',
			{ reason: 'CONCURRENT_WRITE' }
		);
	}
	return error;
}
