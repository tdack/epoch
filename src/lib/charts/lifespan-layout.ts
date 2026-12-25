/**
 * Where a lifespan bar and its axis go, in years. Pure, so how an uncertain date is drawn is tested
 * without a page. Only the part of a life that is certain is drawn solid: from the latest day the
 * person can have been born to the earliest they can have died (ADR-004, ADR-086).
 */

import type { LifespanDate, LifespanPerson } from '../shared/charts';

/** How far a bar fades past a date that nothing bounds, in years. A drawing length, not an estimate. */
const OPEN_END_YEARS = 25;

const MAX_TICKS = 7;
const TICK_STEPS_YEARS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];

/** `possible` is within a date's own bounds; an `open` part fades out because no bound is recorded. */
type SegmentKind = 'known' | 'possible' | 'open-start' | 'open-end';

export interface LifespanSegment {
	from: number;
	to: number;
	kind: SegmentKind;
}

/** A `YYYY-MM-DD` as a decimal year; the end of the day for an upper bound, so 1900 is a year wide. */
function yearOf(iso: string, isEnd = false): number {
	const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
	return year + (month - 1) / 12 + (day - (isEnd ? 0 : 1)) / 372;
}

const lower = (date: LifespanDate | null) => (date?.from ? yearOf(date.from) : null);
const upper = (date: LifespanDate | null) => (date?.to ? yearOf(date.to, true) : null);

/** The parts of a person's bar in order, none past `now`; empty when neither end can be placed. */
export function lifespanSegments(
	{ birth, death }: Pick<LifespanPerson, 'birth' | 'death'>,
	now: number
): LifespanSegment[] {
	const [bornFrom, bornBy] = [lower(birth), upper(birth)];
	const [diedFrom, diedBy] = [lower(death), upper(death)];
	const placed = [bornFrom, bornBy, diedFrom, diedBy].filter((year) => year !== null);
	if (placed.length === 0) return [];

	const start = bornFrom ?? Math.min(...placed) - OPEN_END_YEARS;
	const end = diedBy ?? Math.min(Math.max(...placed) + OPEN_END_YEARS, now);
	const startKind: SegmentKind = bornFrom === null ? 'open-start' : 'possible';
	const endKind: SegmentKind = diedBy === null ? 'open-end' : 'possible';

	const segments: LifespanSegment[] =
		bornBy !== null && diedFrom !== null && bornBy < diedFrom
			? [
					{ from: start, to: bornBy, kind: startKind },
					{ from: bornBy, to: diedFrom, kind: 'known' },
					{ from: diedFrom, to: end, kind: endKind }
				]
			: splitAt(bornBy ?? diedFrom, { start, end, startKind, endKind });
	return segments.filter((s) => s.to > s.from);
}

/** A bar with nothing certain in it: one part up to `middle` and one after, or one part when there is no middle. */
function splitAt(
	middle: number | null,
	bar: { start: number; end: number; startKind: SegmentKind; endKind: SegmentKind }
): LifespanSegment[] {
	if (middle === null)
		return [
			{
				from: bar.start,
				to: bar.end,
				kind: bar.startKind === 'open-start' ? bar.startKind : bar.endKind
			}
		];
	return [
		{ from: bar.start, to: middle, kind: bar.startKind },
		{ from: middle, to: bar.end, kind: bar.endKind }
	];
}

export interface LifespanAxis {
	from: number;
	to: number;
	/** Round years, evenly spaced, from the first to the last of the axis. */
	ticks: number[];
}

/** The shortest axis on round years that holds every bar; null when there is none to hold. */
export function lifespanAxis(bars: ReadonlyArray<readonly LifespanSegment[]>): LifespanAxis | null {
	const all = bars.flat();
	if (all.length === 0) return null;
	const first = Math.min(...all.map((s) => s.from));
	const last = Math.max(...all.map((s) => s.to));
	const step =
		TICK_STEPS_YEARS.find(
			(years) => Math.ceil(last / years) - Math.floor(first / years) < MAX_TICKS
		) ?? TICK_STEPS_YEARS.at(-1)!;
	const from = Math.floor(first / step) * step;
	const to = Math.ceil(last / step) * step;
	return {
		from,
		to,
		ticks: Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => from + i * step)
	};
}
