<script lang="ts">
	import { lifespanAxis, lifespanSegments } from '#lib/charts/lifespan-layout.js';
	import { dateReader } from '#lib/components/date-format.js';
	import type { LifespanDate, LifespanFact, LifespanPerson } from '#lib/shared/charts.js';

	interface Props {
		/** People by generation, the subject's own first. */
		generations: LifespanPerson[][];
		/** Where a name leads: the chart of that person. Not called for a "Private" entry. */
		hrefFor: (personId: string) => string;
	}

	let { generations, hrefFor }: Props = $props();

	const formatDate = dateReader();
	const FACT_WORDS: Record<LifespanFact, string> = {
		BIRT: 'born',
		CHR: 'christened',
		BAPM: 'baptised',
		DEAT: 'died',
		BURI: 'buried',
		CREM: 'cremated'
	};
	const phrase = (date: LifespanDate | null) =>
		date ? `${FACT_WORDS[date.type]} ${formatDate(date.text)}` : null;
	const datesOf = (person: LifespanPerson) =>
		[phrase(person.birth), phrase(person.death)].filter(Boolean).join(', ') || 'no dates recorded';

	const now = new Date().getFullYear() + 1;
	const rows = $derived(
		generations.map((people) =>
			people.map((person) => ({ person, segments: lifespanSegments(person, now) }))
		)
	);
	const axis = $derived(lifespanAxis(rows.flat().map((row) => row.segments)));
	const percent = (year: number) => (axis ? ((year - axis.from) / (axis.to - axis.from)) * 100 : 0);
</script>

<!-- The rows are a real list with every name and date in words, so the bars are hidden from assistive
	technology rather than described a second time. -->
<div
	class="lifespans rounded-xl border border-stone-200 bg-white p-3 text-sm print:border-0 print:p-0"
	data-testid="lifespans"
>
	{#each rows as people, i (i)}
		<section aria-labelledby="lifespans-{i}">
			<!-- The years repeat for each generation: one axis at the top scrolls away on a long chart. -->
			<div class="row mt-3 break-after-avoid">
				<h2 id="lifespans-{i}" class="font-semibold text-stone-800">Generation {i + 1}</h2>
				{#if axis}
					<div class="track text-xs text-stone-600" aria-hidden="true">
						{#each axis.ticks as tick, t (tick)}
							<span
								class="absolute {t === 0
									? ''
									: t === axis.ticks.length - 1
										? '-translate-x-full'
										: '-translate-x-1/2'}"
								style:left="{percent(tick)}%">{tick}</span
							>
						{/each}
					</div>
				{/if}
			</div>
			<ol>
				{#each people as { person, segments } (person.id)}
					<li class="row break-inside-avoid py-1" data-testid="lifespan">
						<div class="min-w-0">
							{#if person.isPrivate}
								<span class="text-stone-600 italic">Private</span>
							{:else}
								<a href={hrefFor(person.id)} class="font-medium text-emerald-900 hover:underline"
									>{person.name}</a
								>
								<span class="block text-xs text-stone-600">{datesOf(person)}</span>
							{/if}
						</div>
						{#if axis && segments.length > 0}
							<div class="track" aria-hidden="true">
								{#each axis.ticks as tick (tick)}
									<span class="absolute inset-y-0 w-px bg-stone-200" style:left="{percent(tick)}%"
									></span>
								{/each}
								{#each segments as segment (segment.from)}
									<span
										class="bar {segment.kind}"
										class:min-w-0.5={segments.length === 1}
										style:left="{percent(segment.from)}%"
										style:width="{percent(segment.to) - percent(segment.from)}%"
									></span>
								{/each}
							</div>
						{/if}
					</li>
				{/each}
			</ol>
		</section>
	{/each}
</div>

<style>
	.row {
		display: grid;
		align-items: center;
		column-gap: 1rem;
	}
	.track {
		position: relative;
		align-self: stretch;
		min-height: 1.25rem;
	}
	/* Beside the name once there is room; under it on a phone, where a bar needs the whole width. */
	@media (width >= 40rem) {
		.row {
			grid-template-columns: 16rem minmax(0, 1fr);
		}
		.track {
			grid-column: 2;
		}
	}
	.bar {
		position: absolute;
		inset-block-start: calc(50% - 0.4375rem);
		height: 0.875rem;
		/* Browsers drop backgrounds on paper, which would print an empty chart. */
		print-color-adjust: exact;
	}
	.known {
		background: var(--color-emerald-700);
	}
	.possible {
		background: var(--color-emerald-300);
	}
	.open-start {
		background: linear-gradient(to left, var(--color-emerald-300), transparent);
	}
	.open-end {
		background: linear-gradient(to right, var(--color-emerald-300), transparent);
	}
</style>
