<script lang="ts">
	import { ArrowLeft } from 'lucide-svelte';
	import DataTable from '$dtss/DataTable.svelte';
	import FactGrid from '$dtss/FactGrid.svelte';
	import Page from '$dtss/Page.svelte';
	import PageHeader from '$dtss/PageHeader.svelte';
	import RecordLink from '$dtss/RecordLink.svelte';
	import Section from '$dtss/Section.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import { recordHref } from '$dtss/recordHref';
	import type { DataColumn } from '$dtss/tableState';
	import { usd, type StripePayoutDetail } from '$features/payments/money';

	let { data } = $props();
	const p = $derived(data.detail.payout);
	type Payment = StripePayoutDetail['payments'][number];
	const day = (d: string | null) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—');
	const admin = { isAdmin: true };

	const columns: DataColumn<Payment>[] = [
		{ id: 'invoice', header: 'Invoice', cell: invoiceCell },
		{ id: 'practice', header: 'Practice', cell: practiceCell },
		{ id: 'paid', header: 'Paid', value: (r) => day(r.succeededAt), class: 'whitespace-nowrap tabular-nums' },
		{ id: 'method', header: 'Method', value: (r) => (r.paymentMethodType === 'us_bank_account' ? 'Bank' : r.paymentMethodType === 'card' ? 'Card' : (r.paymentMethodType ?? '—')) },
		{ id: 'amount', header: 'Amount', value: (r) => usd(r.amountCents), numeric: true },
		{ id: 'fee', header: 'Fee', value: (r) => (r.feeCents == null ? '—' : usd(r.feeCents)), numeric: true },
		{ id: 'net', header: 'Net', value: (r) => (r.netCents == null ? '—' : usd(r.netCents)), numeric: true, class: 'font-semibold' }
	];
</script>

{#snippet invoiceCell(r: Payment)}<RecordLink href={recordHref.invoice(r.invoiceId)}>{r.invoiceNumber ?? 'Invoice'}</RecordLink>{/snippet}
{#snippet practiceCell(r: Payment)}<RecordLink href={recordHref.practice(admin, r.clientId)}>{r.practiceName ?? '—'}</RecordLink>{/snippet}
{#snippet statusCell()}<StatusBadge status={p.status} />{/snippet}

<svelte:head><title>Payout {usd(p.amountCents)}</title></svelte:head>
<Page>
	<a href="/payments?tab=payouts" class="inline-flex items-center gap-1 text-sm font-semibold text-primary-dark hover:underline"><ArrowLeft class="size-4" aria-hidden="true" /> Payouts</a>
	<PageHeader title="Payout of {usd(p.amountCents)}" description={`Stripe payout ${p.id}`} />
	<FactGrid
		facts={[
			{ label: 'Status', cell: statusCell },
			{ label: 'Arrives', value: day(p.arrivalDate) },
			{ label: 'Started', value: day(p.createdAt) },
			{ label: 'Payments in it', value: p.paymentCount ? `${p.paymentCount} · ${usd(p.paymentsNetCents)} net` : 'None matched yet' }
		]}
	/>
	{#if p.failureMessage}<p class="text-sm text-destructive">{p.failureMessage}</p>{/if}
	<Section title="Payments in this payout" flush>
		<DataTable rows={data.detail.payments} {columns} key={(r) => r.id} caption="Payments in this payout" />
	</Section>
</Page>
