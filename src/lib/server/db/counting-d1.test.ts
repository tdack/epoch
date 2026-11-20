import { beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../testing/d1';
import { getDb, trees } from './index';
import { countingD1 } from './counting-d1';

let t: TestDatabase;
beforeAll(async () => {
	t = await createTestDatabase();
});

describe('countingD1', () => {
	it('counts drizzle reads, one get and a two-statement batch as 4 statements in 3 round trips', async () => {
		const { db, counts } = countingD1(t.d1);
		const drizzle = getDb(db);

		await drizzle.select().from(trees);
		await drizzle.select().from(trees).limit(1).get();
		await drizzle.batch([drizzle.select().from(trees), drizzle.select().from(trees)]);

		expect(counts).toEqual({ statements: 4, roundTrips: 3 });
	});
});
