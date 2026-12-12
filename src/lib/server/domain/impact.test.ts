import { describe, expect, it } from 'vitest';
import { describeImpact } from './impact';
import type { RowOp } from './change-log';
import { treeRows } from '../testing/rows';

describe('describeImpact', () => {
	it('works out the partners a deleted partnership names', () => {
		const rows = treeRows({
			people: [
				{ id: 'a', givenName: 'Ann', surname: 'Ash' },
				{ id: 'b', givenName: 'Bob', surname: 'Birch' }
			],
			unions: [{ id: 'u1', partners: ['a', 'b'] }]
		});
		const ops: RowOp[] = [{ table: 'unions', id: 'u1', before: { id: 'u1' }, after: null }];
		const impact = describeImpact('Delete partnership', rows, ops);
		expect(impact.people.map((p) => p.id).sort()).toEqual(['a', 'b']);
	});

	it('stays fast over a whole tree with many partnerships', () => {
		const ids = Array.from({ length: 2000 }, (_, i) => `p${i}`);
		const rows = treeRows({
			people: ids.map((id) => ({ id, givenName: id, surname: 'X' })),
			unions: ids.map((id, i) => ({ id: `u${id}`, partners: [id, ids[(i + 1) % ids.length]!] }))
		});
		const ops: RowOp[] = ids.map((id) => ({
			table: 'unions' as const,
			id: `u${id}`,
			before: { id: `u${id}` },
			after: null
		}));
		const started = Date.now();
		const impact = describeImpact('Delete partnerships', rows, ops);
		expect(Date.now() - started).toBeLessThan(5000);
		// Every person is a partner of two deleted partnerships and so affected.
		expect(impact.people).toHaveLength(2000);
	});
});
