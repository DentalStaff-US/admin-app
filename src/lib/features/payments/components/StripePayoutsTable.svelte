<script lang="ts">
	/** Payments › Payouts: money leaving the Stripe balance for the bank account. */
	import { Landmark } from 'lucide-svelte';
	import DataTable from '$dtss/DataTable.svelte';
	import EmptyState from '$dtss/EmptyState.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import type { DataColumn } from '$dtss/tableState';
	import { usd, type StripePayout, type StripePayoutPage } from '../money';

	let { payouts, cursor, url }: { payouts: StripePayoutPage; cursor: string | null; url: URL } = $props();

	const day = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—');
	const pageHref = (c: string | null) => {
		const u = new URL(url);
		if (c) u.searchParams.set('cursor', c);
		else u.searchParams.delete('cursor');
		return `${u.pathname}${u.search}`;
	};

	const columns: DataColumn<StripePayout>[] = [
		{ id: 'arrival', header: 'Arrives', value: (p) => day(p.arrivalDate), class: 'whitespace-nowrap tabular-nums' },
		{ id: 'amount', header: 'Amount', value: (p) => usd(p.amountCents), numeric: true, class: 'font-semibold' },
		{ id: 'status', header: 'Status', cell: statusCell },
		{ id: 'payments', header: 'Payments in it', value: (p) => (p.paymentCount ? `${p.paymentCount} · ${usd(p.paymentsNetCents)} net` : '—') },
		{ id: 'created', header: 'Started', value: (p) => day(p.createdAt), class: 'whitespace-nowrap tabular-nums text-muted-foreground' }
	];
</script>

{#snippet statusCell(p: StripePayout)}
	<StatusBadge status={p.status} />
	{#if p.failureMessage}<span class="mt-1 block text-xs text-destructive">{p.failureMessage}</span>{/if}
{/snippet}
{#snippet mobile(p: StripePayout)}
	<div class="flex items-start justify-between gap-3">
		<div>
			<p class="font-semibold tabular-nums">{usd(p.amountCents)}</p>
			<p class="text-sm text-muted-foreground">Arrives {day(p.arrivalDate)}{p.paymentCount ? ` · ${p.paymentCount} payments` : ''}</p>
		</div>
		<StatusBadge status={p.status} />
	</div>
{/snippet}
{#snippet empty()}
	<EmptyState icon={Landmark} title="No payouts yet" description="Stripe pays the collected balance out to the bank on its schedule; each payout appears here." />
{/snippet}

<div class="space-y-3">
	<DataTable
		rows={payouts.items}
		{columns}
		key={(p) => p.id}
		rowHref={(p) => `/payments/payouts/${p.id}`}
		rowLabel={(p) => `Open payout of ${usd(p.amountCents)} arriving ${day(p.arrivalDate)}`}
		caption="Stripe payouts"
		{mobile}
		{empty}
	/>
	{#if cursor || payouts.nextCursor}
		<div class="flex justify-between gap-3 text-sm">
			{#if cursor}<a href={pageHref(null)} class="font-semibold text-primary-dark hover:underline">← Newest</a>{:else}<span></span>{/if}
			{#if payouts.nextCursor}<a href={pageHref(payouts.nextCursor)} class="font-semibold text-primary-dark hover:underline">Older →</a>{/if}
		</div>
	{/if}
</div>
