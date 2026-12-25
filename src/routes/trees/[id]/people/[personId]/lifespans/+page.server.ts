import { generationsParam } from '#lib/api/load-helpers.js';
import { treeServerLoad } from '#lib/server/http/page-load.js';
import { ChartService } from '#lib/server/services/chart-service.js';
import {
	DEFAULT_CHART_GENERATIONS,
	LIFESPAN_DIRECTIONS,
	MAX_LIFESPAN_GENERATIONS
} from '#lib/shared/charts.js';
import type { PageServerLoad } from './$types';

/** The depth and direction live in the address, as the other charts' depth does. */
export const load: PageServerLoad = treeServerLoad(
	{ failure: 'Failed to load the chart', allowPublicVisitor: true },
	async ({ db, ctx, treeId }, { params, url }) => {
		const generations = generationsParam(url, 'generations', {
			fallback: DEFAULT_CHART_GENERATIONS,
			max: MAX_LIFESPAN_GENERATIONS
		});
		const asked = url.searchParams.get('direction');
		const direction = LIFESPAN_DIRECTIONS.find((d) => d === asked) ?? 'ancestors';
		return {
			chart: await new ChartService(db).lifespans(
				treeId,
				params.personId,
				direction,
				generations,
				ctx
			),
			direction,
			generations
		};
	}
);
