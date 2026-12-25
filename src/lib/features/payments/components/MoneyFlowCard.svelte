<script lang="ts">
	/** Dashboard money card: the last 30 days at a glance, and anything that needs a person. Opens /payments. */
	import { AlertTriangle, CheckCircle } from 'lucide-svelte';
	import Section from '$dtss/Section.svelte';
	import ColumnChart, { type Column } from '$features/dashboard/components/ColumnChart.svelte';
	import { usd, usdTile, type MoneyHealth, type MoneySummary } from '../money';

	let { summary, health }: { summary: MoneySummary; health: MoneyHealth } = $props();

	const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
	const columns = $derived<Column[]>(
		summary.daily.map((d) => ({
			key: d.date,
			label: shortDay(d.date),
			segments: [{ key: 'collected', label: 'Collected', value: d.collectedCents / 100, fill: 'fill-primary', swatch: 'bg-primary' }]
		}))
	);
	const rows = $derived([
		{ label: 'Billed', value: summary.billedCents },
		{ label: 'Collected', value: summary.collectedCents },
		{ label: 'Fees & refunds', value: -(summary.feesCents + summary.refundedCents) },
		{ label: 'Net', value: summary.netCents, strong: true }
	]);
</script>

<Section title="Money, last 30 days" description="From the payments ledger">
	{#snippet actions()}<a href="/payments" class="text-sm font-semibold text-primary-dark hover:underline" aria-label="Open Payments">Open payments</a>{/snippet}
	<div class="space-y-4">
		<ColumnChart {columns} label="Collected by day, last 30 days" format={(n) => usdTile(Math.round(n * 100))} height={90} />
		<dl class="grid grid-cols-2 gap-x-6 gap-y-1.5 text-sm">
			{#each rows as r (r.label)}
				<dt class="text-muted-foreground">{r.label}</dt>
				<dd class="text-right tabular-nums" class:font-extrabold={r.strong}>{usd(r.value)}</dd>
			{/each}
			<dt class="border-t pt-1.5 text-muted-foreground">Outstanding now</dt>
			<dd class="border-t pt-1.5 text-right tabular-nums">
				{usd(summary.outstandingCents)}
				{#if summary.overdueInvoices}<a href="/invoices?tab=overdue" class="block text-xs font-semibold text-status-warning-fg hover:underline">{usd(summary.overdueCents)} overdue</a>{/if}
			</dd>
		</dl>
		{#if health.issueCount > 0}
			<a href="/payments?tab=health" class="flex items-center gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm font-semibold text-status-warning-fg hover:underline">
				<AlertTriangle class="size-4" aria-hidden="true" />{health.issueCount} money item{health.issueCount === 1 ? '' : 's'} need{health.issueCount === 1 ? 's' : ''} attention
			</a>
		{:else}
			<p class="flex items-center gap-2 text-sm text-muted-foreground"><CheckCircle class="size-4 text-status-positive-fg" aria-hidden="true" />No failed payments, stuck invoices or disputes</p>
		{/if}
	</div>
</Section>
