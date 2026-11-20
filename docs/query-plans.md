# Query plans for the bounded graph

Recorded 2026-09-30 by `src/lib/server/repositories/graph-window-plans.test.ts` against a generated
tree of about 5,300 people, 2,600 partnerships, 5,600 parent-child links and 9,600 events
(`src/lib/server/testing/corpus.ts`). Each lookup is given three ids, so "returned" is a handful.
The numbers are D1's own `rows_read`, from the local D1 the tests run against.

Regenerate this table with:

```sh
WRITE_QUERY_PLANS=plans.txt npx vitest run --project server src/lib/server/repositories/graph-window-plans.test.ts
```

## What the measurement found

The first version of these queries filtered `tree_id = ?` next to the id list. SQLite picked the
`(tree_id)` index to drive the query, because without statistics it cannot tell that the id list is
more selective. `EXPLAIN QUERY PLAN` calls that a `SEARCH … USING INDEX`, not a `SCAN`, so a check
for full scans passes it, but it walks every row of the tree and discards nearly all of them:

| Query (three ids) | Rows returned | Rows read with `tree_id = ?` | Rows read now |
|---|---|---|---|
| individuals by id | 3 | 5,324 | 6 |
| partner rows of people | 4 | 10,400 | 14 |
| links by child | 2 | 5,591 | 6 |
| links by parent | 6 | 5,591 | 11 |
| links by union | 6 | 5,591 | 12 |
| events (person, birth and death) | 3 | 9,591 | 9 |
| events (union) | 3 | 9,591 | 9 |

D1 bills and reports rows read, so this would have made every step of every window cost the size of
the tree. The fix is in the query, not the schema: the tree scope is written `+tree_id = ?` (a unary
plus makes it a filter that cannot drive the index), so the id, child, parent and entity indexes lead
and the tree check still applies to every row returned. The plan test asserts rows read stays within
a small multiple of rows returned, and was checked to fail on the old form.

**No index was added.** Every lookup is served by an index that already exists. A compound
`(tree_id, child_id)` index would also work, but it would cost every write and buy nothing the query
change does not.

## Plans and rows read

### individuals by id

- `SEARCH individuals USING INDEX sqlite_autoindex_individuals_1 (id=?)`

Rows returned 3, rows read 6.

### unions by id

- `SEARCH unions USING INDEX sqlite_autoindex_unions_1 (id=?)`

Rows returned 3, rows read 6.

### partner rows of people

- `SEARCH union_partners USING INDEX idx_union_partner_person (person_id=?)`
- `SEARCH unions USING INDEX sqlite_autoindex_unions_1 (id=?)`

Rows returned 4, rows read 14.

### partner rows of unions

- `SEARCH unions USING INDEX sqlite_autoindex_unions_1 (id=?)`
- `SEARCH union_partners USING INDEX idx_uq_union_person (union_id=?)`

Rows returned 6, rows read 15.

### links by child

- `SEARCH parent_child USING INDEX idx_parent_child_child (child_id=?)`

Rows returned 2, rows read 6.

### links by parent

- `SEARCH parent_child USING INDEX idx_parent_child_parent (parent_id=?)`

Rows returned 6, rows read 11.

### links by union

- `SEARCH parent_child USING INDEX idx_parent_child_union (union_id=?)`

Rows returned 6, rows read 12.

### person events (birth, death)

- `SEARCH events USING INDEX idx_event_entity (entity_type=? AND entity_id=?)`

Rows returned 3, rows read 9.

### union events

- `SEARCH events USING INDEX idx_event_entity (entity_type=? AND entity_id=?)`

Rows returned 3, rows read 9.

### names of people

- `SEARCH individuals USING INDEX sqlite_autoindex_individuals_1 (id=?)`
- `SEARCH person_names USING INDEX idx_person_name_person (person_id=?)`

Rows returned 0, rows read 6 (was 3 before the lookup was scoped to the tree, which joins
`individuals` to test `tree_id`; `+individuals.tree_id` keeps the tree test from driving the query).
The generated tree has no stored name rows; the plan is what matters.

### media of people

- `SEARCH media_items USING INDEX idx_media_entity (entity_id=?)`

Rows returned 0, rows read 3.

### changes touching records (the person page's history)

- `SEARCH change_log_records USING INDEX idx_change_log_records_entity (entity_id=?)`
- `SEARCH change_log USING INDEX change_log_id_unique (id=?)`
- `USE TEMP B-TREE FOR ORDER BY`

Rows returned 0, rows read 4. The sort is over the changes that wrote these records, not the log.

### first person

- `SEARCH individuals USING INDEX idx_ind_tree (tree_id=?)`

Rows returned 1, rows read 1.

### count people

- `SEARCH individuals USING COVERING INDEX idx_ind_tree (tree_id=?)`

Rows returned 1, rows read 5324.

### count unions

- `SEARCH unions USING COVERING INDEX idx_union_tree (tree_id=?)`

Rows returned 1, rows read 2599.

## Known cost: counts

The tree summary counts people and partnerships with `count(*)`. SQLite walks a covering index to
count, so it reads one index entry per row (5,324 and 2,599 above). That is linear in the tree and
is the only part of a page load that is. It is acceptable at the sizes Epoch targets; if trees grow
far past that, keep counters on the `trees` row instead of counting (Phase 8, performance).

## Writes read a scoped snapshot (ADR-055)

Most edits now plan over the closure of the records they name (`ScopedRowLoader`), not the whole
tree. The kinds still planned over a full `TreeRows` snapshot (`ChangeStore.loadRows`) are listed in
ADR-055 and in `write-scope/*.ts`. The relationship intent planner is scoped from a seed derived
from the intent (`write-scope/intent.ts`), so "add partner" below has fallen with the rest. A
partnership edit, `add_parent`, and an edit of a shared note, a task or a repository load twice,
or three times for a note on a repository (ADR-055, "follow-up load", "evidence follow-up").

### Write cost (ADR-055 baseline)

Recorded 2026-10-16 by `src/lib/server/services/write-cost.record.test.ts` (`RECORD_WRITE_COST=1`,
`--silent=false`), through the real services over a counting wrapper of the D1 binding. Rows are
summed from every result; a round trip is one `batch()` or one standalone statement. The count
includes the access checks, the load, the commit and the follow-up read, not only the load. Wall
time is local wrangler SQLite, so only its ratio between the trees means anything.

| Tree | Write | Rows returned | Round trips | Wall ms |
| --- | --- | ---: | ---: | ---: |
| The Simpsons | fact edit | 123 | 18 | 47 |
| The Simpsons | undo of the fact edit | 126 | 22 | 67 |
| The Simpsons | name edit | 123 | 18 | 44 |
| The Simpsons | person update (update_person) | 126 | 21 | 53 |
| The Simpsons | add partner | 126 | 21 | 53 |
| Corpus (5,324 people) | fact edit | 34412 | 18 | 574 |
| Corpus (5,324 people) | undo of the fact edit | 34415 | 22 | 431 |
| Corpus (5,324 people) | name edit | 34412 | 18 | 400 |
| Corpus (5,324 people) | person update (update_person) | 34415 | 21 | 485 |
| Corpus (5,324 people) | add partner | 34415 | 21 | 634 |

After ADR-055 (recorded 2026-10-16, same test). The edited person is new, with one name and one
fact, so the rows are close to the minimum; a person with many partnerships, children and citations
reads more, but in proportion to that person, not to the tree. A scoped load is three to five
sequential batches, so round trips fall less than rows. The partnership edit, add parent, shared
note edit and task update rows were added with the follow-up loads and have no baseline row. The
shared note is used on the person and the task is about the person, so neither follows a source or a
repository; each reads the person's family and evidence, which is the 19 and 20 rows. Add parent
reads every `parent_child` row for its cycle check, which is the 11,205 on the corpus; the other
rows are bounded by the family.

| Tree | Write | Rows returned | Round trips | Wall ms |
| --- | --- | ---: | ---: | ---: |
| The Simpsons | fact edit | 7 | 7 | 39 |
| The Simpsons | undo of the fact edit | 10 | 10 | 34 |
| The Simpsons | name edit | 7 | 7 | 28 |
| The Simpsons | person update (update_person) | 9 | 9 | 30 |
| The Simpsons | add partner | 11 | 9 | 29 |
| The Simpsons | partnership edit (update_union) | 23 | 9 | 47 |
| The Simpsons | add parent | 81 | 14 | 63 |
| The Simpsons | shared note edit (update_shared_note) | 19 | 9 | 40 |
| The Simpsons | task update (update_task) | 20 | 10 | 45 |
| Corpus (5,324 people) | fact edit | 7 | 7 | 18 |
| Corpus (5,324 people) | undo of the fact edit | 10 | 10 | 38 |
| Corpus (5,324 people) | name edit | 7 | 7 | 19 |
| Corpus (5,324 people) | person update (update_person) | 9 | 9 | 23 |
| Corpus (5,324 people) | add partner | 11 | 9 | 23 |
| Corpus (5,324 people) | partnership edit (update_union) | 23 | 9 | 32 |
| Corpus (5,324 people) | add parent | 11205 | 14 | 131 |
| Corpus (5,324 people) | shared note edit (update_shared_note) | 19 | 9 | 34 |
| Corpus (5,324 people) | task update (update_task) | 20 | 10 | 31 |

## Name search (S6)

`RelationshipRepository.searchPeople` matches every stored name. The other filter is a `LIKE`, which
cannot use an index, so the `+tree_id` trick above is wrong here: with it `EXPLAIN QUERY PLAN`
reads `SCAN n` (every name of every tree) then `SEARCH i USING INDEX sqlite_autoindex_individuals_1`;
with a plain `tree_id = ?` it reads `SEARCH i USING INDEX idx_ind_tree` then
`SEARCH n USING INDEX idx_person_name_person`, so the work is bounded by one tree. The plain form is
used. Search is still linear in the tree's people, which is fine for this phase's corpora.

## Search (S7)

Recorded 2026-10-01 by `src/lib/server/repositories/search-plans.test.ts`. It inserts **two** trees
into one database (5,324 people and 419 people, both with stored names, XREFs and places from
`insertCorpus(..., { shouldNameThePeople: true })`) and runs each query against both. The small tree
is the witness: on one tree a query that scans every tree and one that scans a single tree read the
same rows, but a query that read the big tree to answer the small one would read far more than the
small tree holds. The test asserts rows read stays within `6 × (people + names + events)` of the
tree asked about, and that no plan line is a scan of a table (a CTE's own scan is not one).

Regenerate with `WRITE_QUERY_PLANS=plans.txt npx vitest run --project server src/lib/server/repositories/search-plans.test.ts`.

### What the measurement found

- **Baseline (S6 `searchPeople`, tree of 9,809 people):** the display-name half read 9,810 rows and
  the stored-name half read 30,930. Linear in the tree, correctly bounded to it.
- **The first version of the place and date filter read 951,241 rows to answer a 419-person tree**
  and 12.8 million for the big one. The partnership branch was written as a join
  `union_partners up join events e on e.entity_type = 'FAMILY' and e.entity_id = up.union_id`, and
  SQLite drove it from `events` by `(entity_type = ?)` alone: every family event of every tree, for
  every person. `EXPLAIN QUERY PLAN` called it `SEARCH e USING INDEX idx_event_entity (entity_type=?)`,
  not a scan. The fix is structural: `exists (select 1 from union_partners up where up.person_id =
  i.id and exists (select 1 from events e where e.entity_type = 'FAMILY' and e.entity_id =
  up.union_id and …))`, so the partner index leads and the event lookup uses both index columns.
  Now 2,784 rows for the small tree.
- **The XREF lookup read 419 rows** (the whole small tree) because SQLite chose `idx_ind_tree` over
  `idx_ind_xref` for `tree_id = ? and xref_id in (…)`. `indexed by idx_ind_xref` makes it 5 rows.
- **No index was added.** Every name, place and date search is linear in one tree's people, names and
  events (about four to eight rows read per person), which is the same order as the S6 search it
  replaces and acceptable at the sizes this phase targets. A `LIKE '%…%'` cannot use an index, and
  an index on `events.place` or on the date bounds would not help the partnership branch or the
  substring match.

### Plans and rows read

| Query | Small tree (419 people) returned / read | Big tree (5,324 people) returned / read |
|---|---|---|
| name, two words | 6 / 1,768 | 2 / 22,079 |
| name, one letter | 26 / 3,035 | 26 / 40,325 |
| surname with a stored married name | 5 / 1,758 | 26 / 22,198 |
| place | 26 / 2,784 | 26 / 35,560 |
| year range | 26 / 2,124 | 26 / 35,153 |
| place and year range | 21 / 2,916 | 26 / 38,033 |
| name, place and year range | 0 / 1,869 | 2 / 23,854 |
| XREF | 1 / 5 | |

Name queries plan as `SEARCH i USING INDEX idx_ind_tree (tree_id=?)` (the display-name candidates),
`UNION ALL`, `SEARCH i USING INDEX idx_ind_tree` then `SEARCH n USING INDEX idx_person_name_person
(person_id=?)` (the stored names), a `GROUP BY` over the candidates for each person's best name, and
a temp B-tree for the order. Place and date queries add `CORRELATED SCALAR SUBQUERY` lines for
`SEARCH e USING INDEX idx_event_entity (entity_type=? AND entity_id=?)` and, for partnership facts,
`SEARCH up USING INDEX idx_union_partner_person (person_id=?)` with an `EXISTS` event search.

### Known cost

Search ranks every candidate in the tree before `LIMIT`, because ranking after a capped fetch would
drop the exact match of a short query ("a"). That is linear in the tree per keystroke (debounced in
the UI). Past tens of thousands of people it needs an indexed, normalised name column; that is a
Phase 8 decision with numbers, not a guess now.

## Name index (ADR-049)

Recorded 2026-10-14 on the two-tree corpus of the S7 section (small tree 419 people, big tree 5,324).
"Before" is the S7 `LIKE '%…%'` statement from `HEAD` run on the same database; "after" is the
`name_fts` MATCH. Each row is D1's `rows_read` for the search with a page limit of 25. Both forms
return the same people in the same order: the full result lists (limit 5,000) were compared for 28
cases (one, two and three words, a mixed-case word, a surname, a one-letter word, a word with no
match, both tree sizes, owner and restricted viewer), and all were equal.

The S7 table above predates `ae263ec`, which replaced the corpus's surnames and removed "Brown", so
its "name, two words" row no longer finds anyone. The rows below are for the current corpus.

| Query | Small tree before / after | Big tree before / after |
|---|---|---|
| name "ann", owner | 1,793 / 94 | 22,868 / 1,419 |
| name "ann", restricted viewer | 1,831 / 132 | 23,478 / 2,029 |
| name "ann ash", owner | 1,748 / 14 | 22,200 / 220 |
| name "ann ash", restricted viewer | 1,754 / 20 | 22,301 / 321 |
| surname "ashton", owner | 1,816 / 133 | 22,688 / 1,079 |
| surname "ashton", restricted viewer | 1,884 / 201 | 23,183 / 1,574 |
| name "a" (one letter, LIKE path, unchanged) | 2,994 / 2,994 | 39,992 / 39,992 |

Rows read after the change grow with the number of matching names, not with the tree: the match
itself reads only the hits, and each hit costs one `person_names` lookup and one `individuals` lookup.

### Where the tree goes: in the match, not after it

The tree is a column of the index, so it can be part of the MATCH (`tree_id : "<uuid>" AND name :
"…"`) or filtered after it (`name : "…" AND tree_id = ?`). Measured on the same corpus, small tree:

| Term | Tree in the MATCH: returned / read | Tree filtered after: returned / read |
|---|---|---|
| "ann" | 27 / 27 | 27 / 436 |
| "ashson" | 5 / 5 | 5 / 47 |

After the match, every tree's hits are read before the tree check, so the small tree pays for the
whole index. The tree in the MATCH is the form used. For the big tree the tree-in-match form reads 409 rows for "ann",
one per hit.

### Plan

- `name, two words (small tree)`: `SCAN name_fts VIRTUAL TABLE INDEX 0:M4` (the MATCH; this line is
  what the plan test's table-scan check exempts, and only for a MATCH), then
  `SEARCH n USING INDEX sqlite_autoindex_person_names_1 (id=?) LEFT-JOIN` per hit, `USE TEMP B-TREE FOR
  GROUP BY` for each person's best name, and the ordinary `SEARCH i USING INDEX` for the page.

### Known cost

- Name writes write index rows as well: a person's name is one FTS row and one key row, and an
  import writes one of each per name and per person. Both trees together hold 12,328 index rows (one
  per name and per person), and the triggers find each row through `name_fts_key`, so a write reads
  only its own rows.
- Bulk writes pay for the index. A raw insert of 5,000 people took 1.5 s with the triggers against
  0.23 s without; 50,000 took 69 s (the export test seeds 55,000, and its hook limit was raised for
  it). The cost is superlinear. Part of it is likely the 34 trigram postings each row takes for
  `tree_id`, which must be indexed for the match; that was not measured separately. Measure a
  replace-mode import on the deployed database before relying on it.
- Two-letter and one-letter words still read every name in the tree, as before (the trigram index
  cannot match fewer than three characters).
- `rows_read` for a MATCH is D1's own count; the 2026-10-14 numbers come from the local D1 that the
  tests run against. The deployed database has not been measured.

Regenerate with `WRITE_QUERY_PLANS=plans.txt npx vitest run --project server src/lib/server/repositories/search-plans.test.ts`.

## Lists (S7)

Recorded by `src/lib/server/repositories/list-plans.test.ts` on the same two-tree setup as search
(small tree 419 people and 484 stored names, about 900 rows; big tree 5,324 people, about 11,400
rows). Regenerate with `WRITE_QUERY_PLANS=plans.txt npx vitest run --project server src/lib/server/repositories/list-plans.test.ts`.

### Indexes decided with numbers

| Query | Without a new index | With it |
|---|---|---|
| individuals by surname, any page | 10,648 rows read (`USE TEMP B-TREE FOR ORDER BY`: the page sorts the whole tree, at every offset) | 51 at offset 0; `offset + 51` deeper |
| individuals by given name | 10,648, same reason | 51 |

Migration 0010 (expand-only, two `CREATE INDEX`es, no table rebuild) adds
`idx_ind_tree_surname (tree_id, surname COLLATE NOCASE, given_name COLLATE NOCASE, id)` and
`idx_ind_tree_given (tree_id, given_name COLLATE NOCASE, surname COLLATE NOCASE, id)`. `id` ends each
so the order is total (stable pages) and the index covers the page query; `COLLATE NOCASE` because a
list sorted "Brown, brown, Browns" by byte order is wrong and an index only serves an `ORDER BY` with
the same collation. Each costs one extra index write per person written.

**Rejected:** an index on `person_names (surname COLLATE NOCASE, person_id)` for the surname filter.
It made the filter fast, but `person_names` has no `tree_id`, so it reads every tree's rows for a
common surname; the filter instead joins through `individuals` to keep to one tree.

### Plans and rows read

| Query | Small tree returned / read | Big tree returned / read |
|---|---|---|
| individuals by surname, first page | 51 / 51 | 51 / 51 |
| individuals by given name, first page | 51 / 51 | 51 / 51 |
| individuals by surname, page 100 (offset 4,950) | 0 / 420 | 51 / 5,001 |
| individuals of one surname (filter) | 19 / 1,743 | 51 / 17,194 |
| surname list | 51 / 3,119 | 51 / 34,898 |
| partnership list, first page | 51 / 51 | 51 / 51 |

First pages are `SEARCH i USING COVERING INDEX idx_ind_tree_surname (tree_id=?)` with no sort step
(the test asserts no `TEMP B-TREE FOR ORDER BY`); the partnership list reads the tree index in rowid
order. Then the person records for the page come from the bounded id reads.

### Known costs

- **Offset pagination is linear in the offset.** A deep page reads `offset + 51` index entries (5,001
  for offset 4,950), never more than the tree. A keyset cursor on `(surname, given_name, id)` would
  read 51, but `NULL` surnames compare false and the cursor would need encoding; the offset form is
  simple and bounded, so it stays until a tree is large enough to notice.
- **The surname filter and the surname list are linear in one tree** (3.2x and 6.5x the tree's
  people read), because the distinct surnames and their per-person counts have to be computed across
  every stored name. No list loads the tree or returns more than a page; the aggregate is the price
  of "every stored name". Denormalised surname counters are Phase 8 if a tree needs them.
- Unsurnamed people sort first (`NULL` first in the index), not last, because an expression in the
  `ORDER BY` would lose the index.

## Visibility (S8, ADR-015)

For a contributor or a viewer every read below also carries the visibility predicate
(`repositories/visibility.ts`): two correlated lookups on `idx_event_entity` per person examined,
about 4.5 index rows each. Owners, managers and editors run the unfiltered query, whose numbers are
the S7 ones above. The predicate never reads another tree: the lookup is by the person's own id.
The plan tests measure both viewers on the same two trees (small: 419 people, 903 with names; big:
5,324 people, 11,425) and fail on a table scan or on a read beyond the bounds in the tests.

| Read | Everyone, small / big | Restricted, small / big |
|---|---|---|
| People list, first page (surname order) | 51 / 51 | 217 / 259 |
| People list, first page (given-name order) | 51 / 51 | 209 / 253 |
| People list, page 100 | 419 / 5,001 | 1,793 / 23,285 |
| One surname's people | 1,740 / 17,196 | 1,808 / 17,409 |
| Surname list, first page | 3,116 / 34,901 | 5,864 / 67,569 |
| Partnership list, first page | 51 / 51 | 650 / 648 |
| Search: name, two words | 1,765 / 22,082 | 1,785 / 22,090 |
| Search: one letter | 3,032 / 40,328 | 4,046 / 54,676 |
| Search: place | 2,781 / 35,563 | 7,191 / 86,963 |
| Search: year range | 2,122 / 35,154 | 5,163 / 82,943 |
| Search: place and year range | 2,913 / 38,036 | 7,383 / 91,531 |
| XREF lookup | 5 | 7 |

- **A name search pays almost nothing** because the predicate is applied after ranking, to the people
  the name filter already kept. A place or year search pays about 2.3 times: a restricted viewer may
  match a partnership's marriage only when every partner is visible, so each candidate's partnerships
  look up their partners' events too (a search for a private couple's wedding year must not find the
  visible partner; `privacy-reads.test.ts`). Still one tree's worth, never another's.
- **The surname list pays most** (about 12 rows per person on the big tree, against 6.5 before),
  because it aggregates over every person. If a tree outgrows that, the stored-column alternative in
  ADR-015 is the next step, and only the predicate changes.
- **The partnership list's first page** costs 650 rows instead of 51: each union row looks up both
  partners' events.
- **A contributor's predicate has a third term** (`created_by is <them>`, their own people stay
  visible, ADR-015) and is measured as a second restricted shape beside the viewer's. The numbers
  above are the same for both, to the row, and `list-plans.test.ts` and `search-plans.test.ts` hold
  the answers of the two identical on trees where nobody is a creator. That check exists because the
  first form of the term, `created_by = <them>`, was null for a person with no author and turned
  "private" into "unknown" under `not`: it read fewer rows only because it let a private partner's
  partnership through, which `privacy-reads.test.ts` now covers for a contributor too.

## Wider focus window (S16, ADR-030): `side` and `origins`

The 3D views ask the focus window for two more groups: `side` (`collateralDepth`, 0 to 2) draws
the siblings of every drawn ancestor with their partners, and their children at 2; `origins`
(`shouldIncludePartnerOrigins`) draws the focus person's partners' parents and siblings. They add
**no lookup and no index**. `loadFocusWindow` already runs the selection over what it has loaded and
loads the neighbourhood of every person the selection draws that it has not loaded, so a wider
selection only means more rounds over the same statements (`individualsIn`, `partnerRowsOf*`,
`linksBy`, `eventsOf`, `namesOf`), each already plan-tested above as index-proportional.
`focus-window.test.ts` holds three things:

- the window's layout equals the whole tree's for the new option sets, on every fixture and on
  sample people of the 5,324-person tree;
- a window with both options on reads under a fifth of the tree's rows and settles in under 12
  rounds;
- the privacy matrix covers both options (`privacy-wide-focus.test.ts`): privacy is applied in
  memory to the loaded rows, as everywhere else, so a restricted viewer pays nothing extra and is
  sent nothing more than through the hourglass.

Measured on the 5,324-person tree (rows read, D1 round trips), default view against both options on:

| Focus | Default view | `side=2&origins=1` |
|---|---|---|
| The root person | 104 rows, 21 trips | 104 rows, 21 trips |
| A remarried person in the middle | 1,117 rows, 21 trips | 1,183 rows, 21 trips |
| A leaf | 26 rows, 9 trips | 53 rows, 13 trips |

The root has no ancestors, so there are no aunts and no partner origins to add. The cost is the
extra rows of the people drawn; it does not grow with the size of the tree.

## Kin window (S10): relationship, pedigree and descendants

`loadKinWindow` (`services/kin-window.ts`) follows parent links outwards one generation per round,
then loads people, birth and death events, names and partnerships for the people it found. It reads
through the same lookups as the focus window (`linksBy`, `individualsIn`, `eventsOf`, `namesOf`,
`partnerRowsOf*`), each already plan-tested as index-proportional, and stops at a generation limit
and at 3,000 people. `kin-plans.test.ts` runs it against the big tree (5,324 people, nine
generations) with a counting D1 and holds the cost to 40 rows per person loaded.

| Read | People loaded | Statements | Rows read |
|---|---|---|---|
| Ancestors of one person, 20 generations (relationship) | 18 | 15 | 161 |
| Ancestors of two people and their partners (relationship) | 29 | 15 | 276 |
| Pedigree, 8 generations | 15 | 11 | 132 |
| Descendants of a founder, 8 generations, with partners | 42 | 14 | 552 |

About 9 to 13 rows per person, a handful of batches, and no read of another tree. A read that wants
only one direction does not look in the other, which is why they are one statement lighter than
when the window checked both. The restricted
viewer pays nothing extra here: privacy is applied in memory to the rows loaded, as for the record
pages, not in the queries. A pedigree of eight generations can hold 255 people and a descendant
chart of a prolific founder more; the 3,000 ceiling bounds the worst case and the chart then says
more lies beyond.

## Places (S10, ADR-018; records S11, ADR-019)

The new index `idx_event_place` did not move any earlier read: the list and search tables above were
re-measured with it in place and are unchanged (it did change the unspecified order of the two
whole-tree event loads that had no `ORDER BY`, now stated as insertion order).

A place is the text on a fact, grouped without regard to ASCII case, so the place list is an
aggregate over the tree's events (linear in the tree, like the surname list) and a place page is a
lookup on `idx_event_place (tree_id, place collate nocase)` (migration 0015). Visibility comes from
`andVisible` for a person's fact and an all-partners-visible test for a partnership's, so a place
only private people or a couple with a private partner give is absent. The viewer and the contributor
(whose predicate has the creator term) are measured separately and compared; their answers are
identical. Small tree: 769 events; big: 9,591 (`place-plans.test.ts`).

| Read | Everyone, small / big | Restricted, small / big |
|---|---|---|
| Place list, first page | 2,788 / 35,038 | 6,482 / 79,837 |
| Place list, filtered by a substring | 1,697 / 20,839 | 2,116 / 25,544 |
| Facts at one place, first page (the commonest place) | 473 / 4,973 | 892 / 9,422 |

Since S11 a place is its record (`events.place_id`): the list groups by it and a place page reads `idx_event_place_id` after one lookup of the record by `idx_place_key`, which is why the facts read cost about 1.5 times what it did. The list is unchanged in cost.

The facts read is in proportion to the facts at that place, not the tree: the page orders them by
date, so every fact at the place is read to return a page. The restricted list pays about 2.3 times
for looking up each fact's person; the plan test bounds it at 12 rows per event, and the corpus has
only ten distinct places, so a real tree's list has more rows and the same cost.

## Data-quality report (S13, ADR-021)

The report is not a paged read: it loads every row of the tree once (`ChangeStore.loadRows`, seven
indexed reads by `tree_id`, the same as an export or a mutation) and runs the rules in memory, so its
cost is linear in the tree and independent of the number of findings. The only other query is the
tree's dismissals, one indexed read on `idx_quality_dismissal_key (tree_id, finding_key)`. Dismissing
runs the report's checks first (to refuse a key that is not a current finding) and then one upsert.
The longest rule is the loop check, an iterative Tarjan over the parent links, linear in them and
tested on a 20,000-link chain.

## Person merge (S14, ADR-022)

A review, a preview and a merge each load the tree's rows once (`ChangeStore.loadRows`), as every
command does, and plan in memory; nothing new is read per record. The write is one batch of at most
300 row operations (`MAX_PERSON_MERGE_OPS`), plus the place-record statements for moved facts, and
the mark copy is one read and chunked inserts on `idx_uq_person_mark`. The possible-duplicates rule
groups the tree's people by name in one pass and compares birth spans only inside a group.

## Evidence (ADR-028)

A person's citations are four bounded reads in one batch (the person, their names, their facts and
the links where they are the child), each led by `idx_citation_subject (subject_kind, subject_id,
sort_order)` and joined by primary key; sources for their labels are one `id IN (...)` read. A source's
citations are paged by `idx_citation_source`. The sources list pages on `idx_source_title`. For a
viewer who sees everyone these are the whole cost. For a restricted viewer the list and counts also
evaluate `with vp` (the visible people of the tree, as the tree summary counts do) once per request.
These were not run against the 5,300-person corpus; the plan test there does not yet cover them.

A check of a few known sources (one source's page, `visibleSourcesAmong`, the source counts of a
page of repositories) tests each source against its own citations: the per-source test is
correlated to the source row and led by `idx_citation_source`, where the list form reads every
citation of the tree. `src/lib/server/repositories/visibility-plans.test.ts` holds the plan; on a
733-person tree whose citations all hang off two sources, one source with three citations read
3,232 rows against 7,614 in the list form. Almost all of what is left is `vp`, still the whole tree's
visible people; removing it would mean testing each citation's people by lookup, as tasks do. The
lists themselves keep the uncorrelated form, which would otherwise run once per source of the tree.

## Notes and research tasks (ADR-030)

Measured by `src/lib/server/repositories/note-task-plans.test.ts` over the 5,300-person corpus ("big")
and a small tree beside it, with one inline note on every third of up to 1,500 people, a shared note
for about every thirty of them (five uses each) and a task for about every twelfth. Rows read:

| Read | Everyone, small / big | Restricted (viewer or contributor), small / big |
|---|---|---|
| A person's own notes (one subject) | 3 / 3 | not filtered: a visible person's notes are visible |
| Shared notes list, first page | 13 / 26 | 1,949 / 23,863 |
| Use counts of five shared notes | 35 / 35 | 1,853 / 23,345 |
| Open tasks, first page | 36 / 127 | 92 / 330 |
| Tasks assigned to me | 14 / 51 | 41 / 138 |
| Task counts by status | 34 / 126 | 140 / 516 |
| Tasks about one person | 2 / 2 | not filtered |

- **Indexes led by the tree.** With the subject index as `(subject_kind, subject_id, sort_order)` and a
  separate `tree_id` index, SQLite chose the tree index for a person's own notes and read 751 rows of
  the big tree. Both note indexes now start with `tree_id`, and the tree-wide load uses them as a prefix.
- **Tasks are judged by lookup.** A task's person, fact or partnership is looked up and its people
  tested with the person predicate, task by task. Through the named visible sets the same restricted
  list read 123,244 rows for 26 tasks. Only a task about a source or a shared note reads the sets.
- **Notes for a restricted viewer cost a pass over the visible sets** (people, names, facts, links,
  citations, sources, repositories, notes: CTEs, evaluated once per request), about 24,000 rows on the
  big tree, as the sources list does. They are named sets because the per-record form nested past D1's
  100 levels of expression. A person page pays it only when it shows a shared note. One shared note's
  page narrows the notes set (`vo`) to that note's own attachments by `idx_note_attachment_note`;
  the sets it is tested against are not narrowed, since `hu` hides and a narrowed one would show.
  `hu` (partnerships with a hidden partner) is led by the tree's unions on `idx_union_tree`:
  `union_partners` has no tree index, and before this it read the partner links of every tree.
- **Mutations** load the notes, attachments and tasks tables with the rest of the tree
  (`ChangeStore.loadRows`, two more indexed reads by `tree_id`); a fact's note and a task are each
  one row, so the planning work is unchanged. The 300-record limit applies to note changes.

## Request round trips (2026-11-20 baseline)

| Case | Statements | Round trips |
|---|---|---|
| Sign-in check, existing member of one tree (`admission-member`) | 4 | 4 |
| Tree scope, viewer (`tree-scope-viewer`) | 3 | 3 |
| Tree scope, three checks after one resolve (`tree-scope-x3`) | 7 | 7 |

These come from `src/lib/server/testing/query-budget.test.ts` on a local D1, counted by `src/lib/server/db/counting-d1.ts`.

After the admission batch, the admission cache and the per-request tree-scope memo (ADR-085):

| Case | Round trips |
|---|---|
| Sign-in check, returning member, cold isolate | 1 |
| Sign-in check, returning member, within 60 s on the same isolate | 0 |
| Tree scope asked three times in one request (segment, membership, settings once each) | 3 |
| The same without a request memo (jobs, workflows) | 6 |

`query-budget.test.ts` now enforces these, so a change that adds a sequential read fails the gate.
