<script lang="ts">
	import ChartPage from '#lib/components/charts/ChartPage.svelte';
	import GenerationStepper from '#lib/components/charts/GenerationStepper.svelte';
	import LifespanChart from '#lib/components/charts/LifespanChart.svelte';
	import {
		chartAddress,
		LIFESPAN_DIRECTIONS,
		MAX_LIFESPAN_GENERATIONS,
		type LifespanDirection
	} from '#lib/shared/charts.js';
	import { treeLinkSlug } from '#lib/shared/tree-slug.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const subject = $derived(data.chart.generations[0]![0]!);
	const LABELS: Record<LifespanDirection, string> = {
		ancestors: 'Ancestors',
		descendants: 'Descendants'
	};
	const address = (
		id: string,
		generations = data.generations,
		direction: LifespanDirection = data.direction
	) => `${chartAddress(data.summary.tree, id, 'lifespans', generations)}&direction=${direction}`;
	const notice = $derived(
		data.chart.isCut
			? 'The chart stopped at its size limit, so some people are missing. Choose fewer generations, or start from someone else.'
			: data.chart.hasMore
				? `Further ${data.direction} exist beyond the last generation shown.`
				: null
	);
</script>

{#snippet controls()}
	<nav aria-label="Direction" class="flex items-center gap-1">
		<span class="mr-1 font-semibold text-stone-700">Show</span>
		{#each LIFESPAN_DIRECTIONS as direction (direction)}
			<a
				href={address(subject.id, data.generations, direction)}
				aria-current={direction === data.direction ? 'page' : undefined}
				class="rounded-lg border px-3 py-1 font-semibold {direction === data.direction
					? 'border-emerald-700 bg-emerald-50 text-emerald-900'
					: 'border-stone-300 text-emerald-900 hover:bg-stone-100'}">{LABELS[direction]}</a
			>
		{/each}
	</nav>
	<GenerationStepper
		label="Generations"
		value={data.generations}
		max={MAX_LIFESPAN_GENERATIONS}
		hrefFor={(n) => address(subject.id, n)}
	/>
{/snippet}

<ChartPage
	treeId={data.summary.tree.id}
	treeSlug={treeLinkSlug(data.summary.tree)}
	treeName={data.summary.tree.name}
	{subject}
	style="lifespans"
	heading="Lifespans of {subject.name}'s {data.direction}"
	hint="Solid: alive for certain. Pale: within the range of an inexact date. Fading: that end is not known."
	generations={data.generations}
	{controls}
	{notice}
>
	<LifespanChart generations={data.chart.generations} hrefFor={(id) => address(id)} />
</ChartPage>
