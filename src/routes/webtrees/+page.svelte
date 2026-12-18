<script lang="ts">
	import Descent from '#lib/components/Descent.svelte';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import RichText from '#lib/components/RichText.svelte';
	import SiteFooter from '#lib/components/SiteFooter.svelte';
	import {
		OUT_OF_SCOPE,
		SITE_URL,
		WEBTREES_DIFFERENCES,
		WEBTREES_LEFT_OUT,
		WEBTREES_NOT_YET,
		WEBTREES_PAGE,
		WEBTREES_SHARED
	} from '#lib/site.js';

	const TABLES = [
		{
			id: 'different',
			title: 'Done differently',
			lede: 'The same job, done another way.',
			epochHeading: 'Epoch',
			rows: WEBTREES_DIFFERENCES
		},
		{
			id: 'left-out',
			title: 'Left out on purpose',
			lede: 'What webtrees has and Epoch does not mean to add.',
			epochHeading: 'Epoch, and why',
			rows: WEBTREES_LEFT_OUT
		}
	];
</script>

<svelte:head>
	<title>{WEBTREES_PAGE.title} · Epoch</title>
	<meta name="description" content={WEBTREES_PAGE.description} />
	<link rel="canonical" href="{SITE_URL}{WEBTREES_PAGE.path}" />
	<meta property="og:type" content="website" />
	<meta property="og:site_name" content="Epoch" />
	<meta property="og:title" content="{WEBTREES_PAGE.title} · Epoch" />
	<meta property="og:description" content={WEBTREES_PAGE.description} />
	<meta property="og:url" content="{SITE_URL}{WEBTREES_PAGE.path}" />
	<meta property="og:image" content="{SITE_URL}/brand/og-image.png" />
	<meta name="twitter:card" content="summary_large_image" />
</svelte:head>

<PageHeader title={WEBTREES_PAGE.title} lede={WEBTREES_PAGE.lede} />

<main>
	<section class="compare" aria-label="Epoch compared with webtrees">
		<div class="wrap">
			<Descent />

			<div class="intro">
				{#each WEBTREES_PAGE.paragraphs as paragraph (paragraph)}
					<p><RichText text={paragraph} /></p>
				{/each}
			</div>

			<section class="part" aria-labelledby="shared-title">
				<h2 id="shared-title">Familiar from webtrees</h2>
				<p class="sub">What a family moving from webtrees will find in Epoch too.</p>
				<ul class="dots columns">
					{#each WEBTREES_SHARED as item (item)}
						<li>{item}</li>
					{/each}
				</ul>
			</section>

			{#each TABLES as table (table.id)}
				<section class="part" aria-labelledby="{table.id}-title">
					<h2 id="{table.id}-title">{table.title}</h2>
					<p class="sub">{table.lede}</p>
					<table>
						<colgroup><col class="topic" /><col /><col /></colgroup>
						<thead>
							<tr>
								<td></td>
								<th scope="col">webtrees</th>
								<th scope="col">{table.epochHeading}</th>
							</tr>
						</thead>
						<tbody>
							{#each table.rows as row (row.topic)}
								<tr>
									<th scope="row">{row.topic}</th>
									<td>{row.webtrees}</td>
									<td><RichText text={row.epoch} /></td>
								</tr>
							{/each}
						</tbody>
					</table>
					{#if table.id === 'left-out'}
						<p class="note">{OUT_OF_SCOPE}</p>
					{/if}
				</section>
			{/each}

			<section class="part" aria-labelledby="not-yet-title">
				<h2 id="not-yet-title">Not yet</h2>
				<p class="sub">webtrees has these and Epoch plans them, but has not built them.</p>
				<ul class="dots columns open">
					{#each WEBTREES_NOT_YET as item (item)}
						<li>{item}</li>
					{/each}
				</ul>
			</section>
		</div>
	</section>
</main>

<SiteFooter title={WEBTREES_PAGE.closeTitle} actionLabel={WEBTREES_PAGE.closeAction} />

<style>
	.wrap {
		max-width: var(--measure);
		margin: 0 auto;
		padding: 0 var(--gutter) var(--section-gap);
	}

	.intro {
		max-width: 68ch;
		display: flex;
		flex-direction: column;
		gap: 18px;
	}

	.intro p {
		margin: 0;
		font-size: var(--site-lede);
		line-height: 1.6;
		color: var(--stone-strong);
	}

	.part {
		margin-top: clamp(48px, 6vw, 72px);
		padding-top: clamp(24px, 3vw, 32px);
		border-top: 1px solid var(--stone-edge);
	}

	h2 {
		margin: 0;
		font-size: var(--site-h2);
		line-height: 1.2;
		letter-spacing: -0.01em;
	}

	.sub {
		margin: 6px 0 20px;
		color: var(--stone-text);
	}

	.dots {
		margin: 0;
		padding: 0;
		list-style: none;
	}

	.columns {
		columns: 2;
		column-gap: clamp(32px, 5vw, 64px);
	}

	.dots li {
		position: relative;
		break-inside: avoid;
		padding: 9px 0 9px 22px;
		border-bottom: 1px solid var(--stone-rule);
		line-height: 1.5;
		color: var(--stone-strong);
	}

	/* The mark's partner disc; open rings for what is still to come. */
	.dots li::before {
		content: '';
		position: absolute;
		left: 2px;
		top: 1.05em;
		width: 7px;
		height: 7px;
		border-radius: 9999px;
		background: var(--emerald-800);
	}

	.open li::before {
		background: transparent;
		box-shadow: inset 0 0 0 1.5px var(--emerald-800);
	}

	table {
		width: 100%;
		border-collapse: collapse;
		background: var(--field-white);
		border: 1px solid var(--stone-rule);
		border-radius: 12px;
		overflow: hidden;
		table-layout: fixed;
		font-size: var(--site-small);
		line-height: 1.55;
	}

	.topic {
		width: 22%;
	}

	th,
	td {
		padding: 14px 16px;
		text-align: left;
		vertical-align: top;
		border-bottom: 1px solid var(--stone-rule);
	}

	tbody tr:last-child th,
	tbody tr:last-child td {
		border-bottom: 0;
	}

	thead th {
		font-size: var(--site-label);
		font-weight: 700;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--stone-text);
		background: var(--stone-shelf);
	}

	thead td {
		background: var(--stone-shelf);
	}

	tbody th {
		font-weight: 700;
		color: var(--stone-ink);
	}

	td {
		color: var(--stone-strong);
	}

	/* Epoch's column carries the emerald, so the eye reads across to it. */
	td:last-child {
		color: var(--stone-body);
		border-left: 3px solid var(--emerald-800);
	}

	td :global(code) {
		font-size: 0.9375em;
		color: var(--emerald-900);
	}

	.note {
		margin: 16px 0 0;
		max-width: 68ch;
		font-size: var(--site-small);
		color: var(--stone-text);
	}

	@media (max-width: 860px) {
		.columns {
			columns: 1;
		}

		thead,
		colgroup {
			display: none;
		}

		table,
		tbody,
		tr,
		th,
		td {
			display: block;
			width: auto;
		}

		tbody th {
			padding-bottom: 4px;
			border-bottom: 0;
		}

		td {
			padding-top: 6px;
			border-bottom: 0;
		}

		td:last-child {
			margin: 0 16px 0;
			padding-left: 12px;
		}

		tbody tr {
			padding-bottom: 14px;
			border-bottom: 1px solid var(--stone-rule);
		}

		tbody tr:last-child {
			border-bottom: 0;
		}

		/* Without the column headings, each cell names whose it is. */
		td::before {
			display: block;
			font-size: var(--site-label);
			font-weight: 700;
			letter-spacing: 0.06em;
			text-transform: uppercase;
			color: var(--stone-text);
		}

		td:nth-of-type(1)::before {
			content: 'webtrees';
		}

		td:last-child::before {
			content: 'Epoch';
			color: var(--emerald-800);
		}
	}
</style>
