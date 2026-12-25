import { describe, expect, it } from 'vitest';
import type { LifespanDate } from '../shared/charts';
import { parseDateValue } from '../shared/date-value';
import { lifespanAxis, lifespanSegments } from './lifespan-layout';

const date = (text: string): LifespanDate => {
	const { sortStart, sortEnd } = parseDateValue(text);
	return { type: 'BIRT', text, from: sortStart, to: sortEnd };
};
/** Each part as `kind from-to`, to the nearest year. */
const parts = (birth: string | null, death: string | null, now = 2027) =>
	lifespanSegments(
		{ birth: birth ? date(birth) : null, death: death ? date(death) : null },
		now
	).map((s) => `${s.kind} ${Math.round(s.from)}-${Math.round(s.to)}`);

describe('a lifespan bar', () => {
	it('is solid only between the latest birth and the earliest death', () => {
		expect(parts('BET 1850 AND 1855', '1900')).toEqual([
			'possible 1850-1856',
			'known 1856-1900',
			'possible 1900-1901'
		]);
		expect(parts('1 JAN 1850', 'AFT 1900')).toEqual([
			'possible 1850-1850',
			'known 1850-1901',
			'open-end 1901-1926'
		]);
	});
	it('claims nothing as certain when an end is missing or unbounded towards the other', () => {
		expect(parts('1850', null)).toEqual(['possible 1850-1851', 'open-end 1851-1876']);
		expect(parts(null, '1900')).toEqual(['open-start 1875-1900', 'possible 1900-1901']);
		expect(parts('1850', 'BEF 1900')).not.toContainEqual(expect.stringContaining('known'));
		expect(parts('AFT 1850', 'BEF 1900')).toEqual(['possible 1851-1900']);
		expect(parts('1900', '1900')).toEqual(['possible 1900-1901']);
	});
	it('never fades past the present, so no future is drawn for a recent birth', () => {
		expect(parts('2015', null)).toEqual(['possible 2015-2016', 'open-end 2016-2027']);
	});
	it('is absent with no usable date, and does not run backwards when death is before birth', () => {
		expect(parts(null, null)).toEqual([]);
		expect(parts('(unknown)', null)).toEqual([]);
		for (const s of lifespanSegments({ birth: date('1900'), death: date('1850') }, 2027))
			expect(s.to).toBeGreaterThan(s.from);
	});
});

describe('the axis', () => {
	it('holds every bar between round years, with few enough ticks to label', () => {
		const axis = lifespanAxis([
			lifespanSegments({ birth: date('1767'), death: date('1840') }, 2027),
			lifespanSegments({ birth: date('1990'), death: null }, 2027),
			[]
		])!;
		expect(axis).toMatchObject({ from: 1750, to: 2050 });
		expect(axis.ticks).toEqual([1750, 1800, 1850, 1900, 1950, 2000, 2050]);
	});
	it('has width for a single short life, and is absent when nobody has a date', () => {
		const axis = lifespanAxis([
			lifespanSegments({ birth: date('1 MAR 1900'), death: date('2 MAR 1900') }, 2027)
		])!;
		expect(axis.to).toBeGreaterThan(axis.from);
		expect(lifespanAxis([[], []])).toBeNull();
	});
});
