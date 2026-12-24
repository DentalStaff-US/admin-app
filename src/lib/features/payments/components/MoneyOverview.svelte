<script lang="ts">
	/**
	 * Payments › Overview: what came in and went out over a date range, what's
	 * still owed, and where collected money sits in Stripe.
	 */
	import { AlertTriangle, ArrowDownToLine, Banknote, CircleDollarSign, Clock, Landmark, Receipt, Undo2 } from 'lucide-svelte';
	import Notice from '$dtss/Notice.svelte';
	import Section from '$dtss/Section.svelte';
	import StatTile from '$dtss/StatTile.svelte';
	import ColumnChart, { type Column } from '$features/dashboard/components/ColumnChart.svelte';
	import { RANGE_PRESETS, usd, usdTile, type MoneySummary } from '../money';

	let { summary, url }: { summary: MoneySummary; url: URL } = $props();

	const rangeDays = $derived(
		Math.round((Date.parse(`${summary.range.to}T00:00:00Z`) - Date.parse(`${summary.range.from}T00:00:00Z`)) / 86_400_000) + 1
	);
	function presetHref(days: number): string {
		const to = new Date(`${summary.range.to}T12:00:00Z`);
		const from = new Date(to);
		from.setUTCDate(to.getUTCDate() - (days - 1));
		const u = new URL(url);
		u.searchParams.set('tab', 'overview');
		u.searchParams.set('from', from.toISOString().slice(0, 10));
		u.searchParams.set('to', summary.range.to);
		return `${u.pathname}${u.search}`;
	}
	const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
	const longDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

	type Bucket = { key: string; label: string; tick: string; billed: number; collected: number };
	const monthName = (d: string, style: 'short' | 'long') =>
		new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: style, ...(style === 'long' ? { year: 'numeric' } : {}), timeZone: 'UTC' });
	/** Days up to ~6 weeks, weeks up to ~4 months, months beyond. */
	const grain = $derived(summary.daily.length <= 45 ? 'day' : summary.daily.length <= 120 ? 'week' : 'month');
	const buckets = $derived.by((): Bucket[] => {
		const days = summary.daily;
		if (grain === 'day') return days.map((d) => ({ key: d.date, label: shortDay(d.date), tick: shortDay(d.date), billed: d.billedCents, collected: d.collectedCents }));
		const groups = new Map<string, Bucket>();
		days.forEach((d, i) => {
			const key = grain === 'week' ? days[i - (i % 7)].date : d.date.slice(0, 7);
			const b =
				groups.get(key) ??
				(grain === 'week'
					? { key, label: `Week of ${shortDay(key)}`, tick: shortDay(key), billed: 0, collected: 0 }
					: { key, label: monthName(d.date, 'long'), tick: monthName(d.date, 'short'), billed: 0, collected: 0 });
			b.billed += d.billedCents;
			b.collected += d.collectedCents;
			groups.set(key, b);
		});
		return [...groups.values()];
	});
	const columns = (key: 'billed' | 'collected', label: string): Column[] =>
		buckets.map((b) => ({ key: b.key, label: b.label, tick: b.tick, segments: [{ key, label, value: b[key] / 100, fill: 'fill-primary', swatch: 'bg-primary' }] }));
	const dollarsTile = (n: number) => usdTile(Math.round(n * 100));
	const inStripe = $derived(summary.funds.pendingCents + summary.funds.availableCents + summary.funds.inTransitCents);
</script>

<div class="space-y-6">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<p class="text-sm text-muted-foreground">{longDay(summary.range.from)} – {longDay(summary.range.to)} · New York time</p>
		<nav aria-label="Date range" class="inline-flex rounded-md bg-muted p-1 text-sm">
			{#each RANGE_PRESETS as p (p.days)}
				<a
					href={presetHref(p.days)}
					aria-current={rangeDays === p.days ? 'true' : undefined}
					class="rounded px-3 py-1 font-semibold text-muted-foreground hover:text-foreground aria-[current]:bg-card aria-[current]:text-foreground aria-[current]:shadow-card"
					data-sveltekit-noscroll>{p.label}</a
				>
			{/each}
		</nav>
	</div>

	{#if summary.ledgerSince && summary.ledgerSince.slice(0, 10) > summary.range.from}
		<Notice tone="info" title="The ledger starts {longDay(summary.ledgerSince.slice(0, 10))}">
			Collected, refunded and payout totals count ledger entries, so they cover money movements from that date on (plus anything the Stripe backfill
			recorded). Billed, fees and what's outstanding come from invoices and payments and cover the whole range.
		</Notice>
	{/if}

	<div class="grid grid-cols-2 gap-3 lg:grid-cols-4">
		<StatTile label="Billed" value={usdTile(summary.billedCents)} icon={Receipt} hint="Invoices created in the range, excluding voided ones." href="/invoices" />
		<StatTile label="Collected" value={usdTile(summary.collectedCents)} icon={CircleDollarSign} hint="Card, bank and paper payments received in the range." />
		<StatTile label="Net after fees & refunds" value={usdTile(summary.netCents)} icon={Banknote} hint="Collected, minus refunds and Stripe's processing fees." />
		<StatTile
			label="Outstanding"
			value={usdTile(summary.outstandingCents)}
			icon={Clock}
			tone={summary.overdueCents > 0 ? 'warning' : undefined}
			hint="Everything still owed on open invoices right now, whatever the range."
			href="/invoices?tab=open"
		>
			{#snippet detail()}
				<span class="text-xs text-muted-foreground"
					>{summary.openInvoices} open{#if summary.overdueInvoices}, <a href="/invoices?tab=overdue" class="font-semibold text-status-warning-fg hover:underline"
							>{usd(summary.overdueCents)} overdue</a
						>{/if}</span
				>
			{/snippet}
		</StatTile>
	</div>

	<div class="grid gap-6 lg:grid-cols-3">
		<Section title="Billed and collected" description={grain === 'day' ? 'By day' : grain === 'week' ? 'By week' : 'By month'} class="min-w-0 lg:col-span-2">
			<div class="space-y-5">
				<div>
					<p class="flex items-baseline justify-between gap-2 text-sm">
						<span class="font-semibold">Collected</span><span class="font-extrabold tabular-nums">{usdTile(summary.collectedCents)}</span>
					</p>
					<ColumnChart columns={columns('collected', 'Collected')} label="Collected by {grain}" format={dollarsTile} height={130} class="mt-1" />
				</div>
				<div>
					<p class="flex items-baseline justify-between gap-2 text-sm">
						<span class="font-semibold">Billed</span><span class="font-extrabold tabular-nums">{usdTile(summary.billedCents)}</span>
					</p>
					<ColumnChart columns={columns('billed', 'Billed')} label="Billed by {grain}" format={dollarsTile} height={100} class="mt-1" />
				</div>
			</div>
		</Section>

		<div class="space-y-6">
			<Section title="Money flow" description="In the selected range">
				<dl class="space-y-2 text-sm">
					<div class="flex justify-between gap-3"><dt class="text-muted-foreground">Collected ({summary.paymentsCount} payments)</dt><dd class="font-semibold tabular-nums">{usd(summary.collectedCents)}</dd></div>
					<div class="flex justify-between gap-3"><dt class="flex items-center gap-1.5 text-muted-foreground"><Undo2 class="size-3.5" aria-hidden="true" />Refunded</dt><dd class="tabular-nums">−{usd(summary.refundedCents)}</dd></div>
					<div class="flex justify-between gap-3"><dt class="text-muted-foreground">Stripe fees</dt><dd class="tabular-nums">−{usd(summary.feesCents)}</dd></div>
					<div class="flex justify-between gap-3 border-t pt-2"><dt class="font-semibold">Net</dt><dd class="font-extrabold tabular-nums">{usd(summary.netCents)}</dd></div>
					<div class="flex justify-between gap-3 pt-2"><dt class="flex items-center gap-1.5 text-muted-foreground"><Landmark class="size-3.5" aria-hidden="true" />Paid out to the bank</dt><dd class="tabular-nums">{usd(summary.paidOutCents)}</dd></div>
					<div class="flex justify-between gap-3"><dt class="text-muted-foreground">Affiliate transfers</dt><dd class="tabular-nums">{usd(summary.affiliateTransfersCents)}</dd></div>
				</dl>
			</Section>

			<Section title="In Stripe now" description="Collected, not yet in the bank">
				<dl class="space-y-2 text-sm">
					<div class="flex justify-between gap-3"><dt class="text-muted-foreground">Pending (not yet available)</dt><dd class="tabular-nums">{usd(summary.funds.pendingCents)}</dd></div>
					<div class="flex justify-between gap-3"><dt class="text-muted-foreground">Available for payout</dt><dd class="tabular-nums">{usd(summary.funds.availableCents)}</dd></div>
					<div class="flex justify-between gap-3"><dt class="flex items-center gap-1.5 text-muted-foreground"><ArrowDownToLine class="size-3.5" aria-hidden="true" />On the way to the bank</dt><dd class="tabular-nums">{usd(summary.funds.inTransitCents)}</dd></div>
					<div class="flex justify-between gap-3 border-t pt-2"><dt class="font-semibold">Total</dt><dd class="font-extrabold tabular-nums">{usd(inStripe)}</dd></div>
				</dl>
			</Section>

			{#if summary.overdueInvoices > 0}
				<Notice tone="warning" title="{summary.overdueInvoices} overdue invoice{summary.overdueInvoices === 1 ? '' : 's'}">
					<p class="flex items-center gap-1.5"><AlertTriangle class="size-4" aria-hidden="true" />{usd(summary.overdueCents)} past its due date. <a href="/invoices?tab=overdue" class="font-semibold underline">See them</a></p>
				</Notice>
			{/if}
		</div>
	</div>
</div>
