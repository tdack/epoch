import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';

export interface D1Counts {
	statements: number;
	roundTrips: number;
}

/** Statement methods that each cost one round trip to D1. `bind` returns a statement and costs none. */
const ROUND_TRIP_READS = new Set<PropertyKey>(['first', 'all', 'run', 'raw']);

/**
 * A measuring aid for tests and the request log: wraps a D1 binding and counts the statements it runs
 * and the round trips they cost, so a change can be shown to cut them. Each statement method adds one
 * to both counts, `batch` adds its statement count and one round trip, and `exec` adds one to each.
 * Everything else passes through untouched, so `drizzle(db)` works unchanged. It costs nothing per
 * statement beyond those two increments, so `hooks.server.ts` wraps every request's binding with it
 * and logs the tally (ADR-085).
 *
 * `bind` returns a new statement in D1, so the wrapper must wrap that too; `batch` is given the
 * unwrapped statements, since D1 checks that they came from its own `prepare`.
 */
export function countingD1(
	d1: D1Database,
	/** Shared with another wrapper, so two bindings add to one tally. */
	counts: D1Counts = { statements: 0, roundTrips: 0 }
): { db: D1Database; counts: D1Counts } {
	const originals = new WeakMap<object, D1PreparedStatement>();

	const countRoundTrip = (statements: number) => {
		counts.statements += statements;
		counts.roundTrips += 1;
	};

	const wrapStatement = (stmt: D1PreparedStatement): D1PreparedStatement => {
		const wrapped: D1PreparedStatement = new Proxy(stmt, {
			get(target, prop) {
				if (prop === 'bind') {
					return (...values: unknown[]) => wrapStatement(target.bind(...values));
				}
				const value: unknown = Reflect.get(target, prop);
				if (ROUND_TRIP_READS.has(prop) && typeof value === 'function') {
					return (...args: unknown[]) => {
						countRoundTrip(1);
						return Reflect.apply(value, target, args);
					};
				}
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		originals.set(wrapped, stmt);
		return wrapped;
	};

	const db: D1Database = new Proxy(d1, {
		get(target, prop) {
			if (prop === 'prepare') {
				return (query: string) => wrapStatement(target.prepare(query));
			}
			if (prop === 'batch') {
				return (statements: D1PreparedStatement[]) => {
					countRoundTrip(statements.length);
					return target.batch(statements.map((stmt) => originals.get(stmt) ?? stmt));
				};
			}
			if (prop === 'exec') {
				return (query: string) => {
					countRoundTrip(1);
					return target.exec(query);
				};
			}
			const value: unknown = Reflect.get(target, prop);
			return typeof value === 'function' ? value.bind(target) : value;
		}
	});

	return { db, counts };
}
