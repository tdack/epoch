import { describe, expect, it } from 'vitest';
import { layoutDescendants, layoutPedigree, CARD } from '../../charts/chart-layout';
import { buildDescendants, buildLifespans, buildPedigree } from './descent-charts';
import { treeRows } from '../testing/rows';

// Heap order of a 3-generation pedigree: me, father, mother, paternal grandfather and grandmother, maternal ...
const rows = treeRows({
	people: [
		{ id: 'me' },
		{ id: 'dad', sex: 'M' },
		{ id: 'mum', sex: 'F' },
		{ id: 'gpa', sex: 'M' },
		{ id: 'gma', sex: 'F' },
		{ id: 'sib' },
		{ id: 'kid' },
		{ id: 'adopter', sex: 'F' }
	],
	links: [
		{ parentId: 'mum', childId: 'me' },
		{ parentId: 'dad', childId: 'me' },
		{ parentId: 'gma', childId: 'dad' },
		{ parentId: 'gpa', childId: 'dad' },
		{ parentId: 'dad', childId: 'sib' },
		{ parentId: 'me', childId: 'kid' },
		{ parentId: 'adopter', childId: 'me', type: 'adoptive' }
	]
} as never);
const context = { rows, placeholderIds: new Set<string>() };
const names = (slots: Array<{ name: string } | null>) => slots.map((s) => s?.name ?? null);

describe('the pedigree', () => {
	it("puts the person first and each person's parents at 2i+1 and 2i+2, father before mother", () => {
		const dto = buildPedigree(context, 'me', 3)!;
		expect(names(dto.slots)).toEqual(['me', 'dad', 'mum', 'gpa', 'gma', null, null]);
		expect(dto.hasMoreAbove).toBe(false);
	});
	it('prefers biological parents when there are more than two', () => {
		expect(names(buildPedigree(context, 'me', 2)!.slots)).toEqual(['me', 'dad', 'mum']);
	});
	it('says when there are more ancestors above the last generation drawn', () => {
		expect(buildPedigree(context, 'me', 2)!.hasMoreAbove).toBe(true);
	});
	it('puts a lone mother in the second slot', () => {
		const only = treeRows({
			people: [{ id: 'c' }, { id: 'm', sex: 'F' }],
			links: [{ parentId: 'm', childId: 'c' }]
		} as never);
		expect(names(buildPedigree({ rows: only, placeholderIds: new Set() }, 'c', 2)!.slots)).toEqual([
			'c',
			null,
			'm'
		]);
	});
	it('is absent for a person who is not in the rows, and shows a placeholder as Private with nothing else', () => {
		expect(buildPedigree(context, 'nobody', 3)).toBeNull();
		const shown = buildPedigree({ rows, placeholderIds: new Set(['dad']) }, 'me', 2)!;
		expect(shown.slots[1]).toMatchObject({
			id: 'dad',
			isPrivate: true,
			name: 'Private',
			birth: null,
			death: null
		});
	});
});

describe('the descendants', () => {
	it('lists children below their parent, to the depth asked, and says when more lie beyond', () => {
		const down = buildDescendants(context, 'dad', 3)!;
		expect(down.root.children.map((c) => c.person.name).sort()).toEqual(['me', 'sib']);
		expect(
			down.root.children.find((c) => c.person.name === 'me')!.children.map((c) => c.person.name)
		).toEqual(['kid']);
		expect(down.hasMoreBelow).toBe(false);
		expect(buildDescendants(context, 'dad', 2)!.hasMoreBelow).toBe(true);
	});
	it('puts children oldest first: a baptism stands in for a birth, undated last, a hidden birth as undated', () => {
		const family = treeRows({
			people: [
				{ id: 'p' },
				{ id: 'late', birth: '1 MAR 1930' },
				{ id: 'none' },
				{ id: 'early', birth: 'ABT 1920' },
				{ id: 'bapt' },
				{ id: 'hidden', birth: '1900' }
			],
			events: [
				{ id: 'chr', entityId: 'bapt', type: 'CHR', dateRaw: '1925', dateSort: '1925-01-01' }
			],
			links: ['late', 'none', 'early', 'bapt', 'hidden'].map((childId) => ({
				parentId: 'p',
				childId
			}))
		} as never);
		const order = (placeholderIds: string[]) =>
			buildDescendants(
				{ rows: family, placeholderIds: new Set(placeholderIds) },
				'p',
				2
			)!.root.children.map((c) => c.person.id);
		expect(order([])).toEqual(['hidden', 'early', 'bapt', 'late', 'none']);
		expect(order(['hidden'])).toEqual(['early', 'bapt', 'late', 'none', 'hidden']);
	});
	it('is absent for an unknown person', () => {
		expect(buildDescendants(context, 'nobody', 3)).toBeNull();
	});
});

describe('the lifespans', () => {
	const ids = (dto: ReturnType<typeof buildLifespans>) =>
		dto!.generations.map((people) => people.map((p) => p.id));

	it('lists every recorded parent by generation, and says when more lie beyond', () => {
		const up = buildLifespans(context, 'me', 'ancestors', 3)!;
		expect(ids(up).map((g) => g.sort())).toEqual([
			['me'],
			['adopter', 'dad', 'mum'],
			['gma', 'gpa']
		]);
		expect(up).toMatchObject({ hasMore: false, isCut: false });
		expect(buildLifespans(context, 'me', 'ancestors', 2)!.hasMore).toBe(true);
		expect(ids(buildLifespans(context, 'dad', 'descendants', 3))[2]).toEqual(['kid']);
		expect(buildLifespans(context, 'nobody', 'ancestors', 3)).toBeNull();
	});
	it('lists someone reached by two lines once, and ends on a cycle', () => {
		const folded = treeRows({
			people: ['c', 'a', 'b', 'shared'].map((id) => ({ id })),
			links: [
				{ parentId: 'a', childId: 'c' },
				{ parentId: 'b', childId: 'c' },
				{ parentId: 'shared', childId: 'a' },
				{ parentId: 'shared', childId: 'b' },
				{ parentId: 'c', childId: 'shared' }
			]
		} as never);
		const dto = buildLifespans({ rows: folded, placeholderIds: new Set() }, 'c', 'ancestors', 8);
		expect(ids(dto)[2]).toEqual(['shared']);
		expect(dto).toMatchObject({ hasMore: false });
	});
	it('stops at the size limit and says so', () => {
		const cut = buildLifespans(context, 'me', 'ancestors', 3, 3)!;
		expect(cut.generations.flat()).toHaveLength(3);
		expect(cut.isCut).toBe(true);
	});
	it('takes a baptism or burial when there is no dated birth or death, and nothing from a placeholder', () => {
		const dated = treeRows({
			people: [{ id: 'p' }],
			events: [
				{ id: 'b', entityId: 'p', type: 'BIRT', dateRaw: '(unknown)' },
				{ id: 'c', entityId: 'p', type: 'CHR', dateRaw: 'ABT 1850' },
				{ id: 'd', entityId: 'p', type: 'BURI', dateRaw: 'BEF 1900' }
			]
		} as never);
		const read = (placeholderIds: string[]) =>
			buildLifespans({ rows: dated, placeholderIds: new Set(placeholderIds) }, 'p', 'ancestors', 1)!
				.generations[0]![0];
		expect(read([])).toMatchObject({
			birth: { type: 'CHR', text: 'ABT 1850' },
			death: { type: 'BURI', from: null }
		});
		expect(read(['p'])).toMatchObject({ name: 'Private', birth: null, death: null });
	});
});

describe('layout', () => {
	it('puts each pedigree generation in its own column and centres a person between their parents', () => {
		const layout = layoutPedigree(buildPedigree(context, 'me', 3)!.slots, 3);
		const at = (key: string) => layout.cards.find((c) => c.key === key)!;
		expect(at('s0').x).toBe(0);
		expect(at('s1').x).toBe(CARD.width + CARD.columnGap);
		expect(at('s3').x).toBe(2 * (CARD.width + CARD.columnGap));
		expect(at('s1').y).toBeCloseTo((at('s3').y + at('s4').y) / 2);
		expect(at('s0').y).toBeCloseTo((at('s1').y + at('s2').y) / 2);
		// Mum has no recorded parents, so her slot's two children are empty and draw no edge.
		expect(layout.edges.filter((e) => e.from === 's2')).toEqual([]);
		expect(layout.height).toBeGreaterThan(0);
	});
	it('gives descendant leaves their own rows and centres a parent on its children', () => {
		const layout = layoutDescendants(buildDescendants(context, 'dad', 3)!.root);
		const by = (name: string) => layout.cards.find((c) => c.person.name === name)!;
		expect(by('dad').x).toBe(0);
		expect(by('kid').x).toBe(2 * (CARD.width + CARD.columnGap));
		expect(
			new Set(
				layout.cards
					.filter((c) => c.person.name !== 'dad' && c.person.name !== 'me')
					.map((c) => c.y)
			).size
		).toBe(2);
		expect(by('me').y).toBe(by('kid').y);
		expect(layout.edges).toHaveLength(3);
	});
});
