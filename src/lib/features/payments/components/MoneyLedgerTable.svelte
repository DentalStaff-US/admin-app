<script lang="ts">
	/**
	 * Payments › Ledger: every money event, newest first. Filters and paging
	 * live in the URL (a plain GET form), so a filtered view can be shared.
	 */
	import { BookOpen } from 'lucide-svelte';
	import DataTable from '$dtss/DataTable.svelte';
	import EmptyState from '$dtss/EmptyState.svelte';
	import RecordLink from '$dtss/RecordLink.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import { recordHref } from '$dtss/recordHref';
	import type { DataColumn } from '$dtss/tableState';
	import { Button } from '$lib/components/ui/button';
	import { cn } from '$lib/utils';
	import { LEDGER_KIND_LABEL, LEDGER_KIND_STATUS, LEDGER_SOURCE_LABEL, signedUsd, usd, type LedgerItem, type LedgerPage } from '../money';

	let {
		ledger,
		filters,
		url
	}: {
		ledger: LedgerPage;
		filters: { kind?: string; source?: string; clientId?: string; from?: string; to?: string; cursor: string | null };
		url: URL;
	} = $props();

	const admin = { isAdmin: true };
	const when = (iso: string) =>
		new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
	const filtered = $derived(!!(filters.kind || filters.source || filters.clientId || filters.from || filters.to));
	const pageHref = (cursor: string | null) => {
		const u = new URL(url);
		if (cursor) u.searchParams.set('cursor', cursor);
		else u.searchParams.delete('cursor');
		return `${u.pathname}${u.search}`;
	};
	/** Payouts and affiliate transfers move the platform's own money on; they show where it went, unsigned. */
	const transferTo = (r: LedgerItem) => (r.kind === 'PAYOUT_PAID' ? 'bank' : r.kind === 'AFFILIATE_TRANSFER' ? 'affiliate' : null);
	/** The amount billed on an invoice-created row lives in metadata; the row itself moves no money. */
	const billedOf = (r: LedgerItem) => {
		const v = Number((r.metadata as Record<string, unknown>)?.amountDue);
		return r.kind === 'INVOICE_CREATED' && v ? v : null;
	};

	const columns: DataColumn<LedgerItem>[] = [
		{ id: 'when', header: 'When', value: (r) => when(r.occurredAt), class: 'whitespace-nowrap tabular-nums' },
		{ id: 'kind', header: 'Event', cell: kindCell, class: 'whitespace-nowrap' },
		{ id: 'amount', header: 'Amount', cell: amountCell, numeric: true },
		{ id: 'reference', header: 'Reference', cell: invoiceCell },
		{ id: 'practice', header: 'Practice', cell: practiceCell },
		{ id: 'source', header: 'Source', cell: sourceCell }
	];
</script>

{#snippet kindCell(r: LedgerItem)}<StatusBadge status={LEDGER_KIND_STATUS[r.kind]} label={LEDGER_KIND_LABEL[r.kind]} />{/snippet}
{#snippet amountCell(r: LedgerItem)}
	{#if transferTo(r)}
		<!-- The platform's own money moving out of Stripe: not a loss, so no minus sign. -->
		<span class="whitespace-nowrap text-muted-foreground">{usd(Math.abs(r.amountCents))} <span class="text-xs">to {transferTo(r)}</span></span>
	{:else if r.amountCents !== 0}
		<span class={cn('whitespace-nowrap font-semibold', r.amountCents > 0 ? 'text-status-positive-fg' : 'text-foreground')}>{signedUsd(r.amountCents)}</span>
	{:else if billedOf(r)}
		<span class="whitespace-nowrap text-muted-foreground" title="Billed, not yet collected">{usd(Math.round(billedOf(r)! * 100))} billed</span>
	{:else}<span class="text-muted-foreground">—</span>{/if}
{/snippet}
{#snippet invoiceCell(r: LedgerItem)}
	{#if r.invoiceId}<RecordLink href={recordHref.invoice(r.invoiceId)}>{r.invoiceNumber ?? 'Invoice'}</RecordLink>
	{:else if r.stripeObjectId?.startsWith('po_')}<RecordLink href={`/payments/payouts/${r.stripeObjectId}`}>Payout …{r.stripeObjectId.slice(-6)}</RecordLink>
	{:else if r.stripeObjectId}<code class="text-xs text-muted-foreground">{r.stripeObjectId}</code>{:else}—{/if}
{/snippet}
{#snippet practiceCell(r: LedgerItem)}
	{#if r.practiceName}<RecordLink href={recordHref.practice(admin, r.clientId)}>{r.practiceName}</RecordLink>{:else}<span class="text-muted-foreground">—</span>{/if}
{/snippet}
{#snippet sourceCell(r: LedgerItem)}<span class="text-xs text-muted-foreground">{LEDGER_SOURCE_LABEL[r.source] ?? r.source}</span>{/snippet}

{#snippet mobile(r: LedgerItem)}
	<div class="flex items-start justify-between gap-3">
		<div class="min-w-0 space-y-1">
			<StatusBadge status={LEDGER_KIND_STATUS[r.kind]} label={LEDGER_KIND_LABEL[r.kind]} />
			<p class="truncate text-sm">
				{#if r.invoiceId}<RecordLink raised href={recordHref.invoice(r.invoiceId)}>{r.invoiceNumber ?? 'Invoice'}</RecordLink>{/if}
				{#if r.practiceName}<span class="text-muted-foreground"> · </span><RecordLink raised href={recordHref.practice(admin, r.clientId)}>{r.practiceName}</RecordLink>{/if}
			</p>
			<p class="text-xs text-muted-foreground">{when(r.occurredAt)} · {LEDGER_SOURCE_LABEL[r.source] ?? r.source}</p>
		</div>
		<p class={cn('shrink-0 font-semibold tabular-nums', r.amountCents > 0 && 'text-status-positive-fg', transferTo(r) && 'font-normal text-muted-foreground')}>
			{transferTo(r) ? `${usd(Math.abs(r.amountCents))} to ${transferTo(r)}` : r.amountCents ? signedUsd(r.amountCents) : '—'}
		</p>
	</div>
{/snippet}

{#snippet toolbar()}
	<form method="GET" class="flex flex-wrap items-end gap-3 text-sm">
		<input type="hidden" name="tab" value="ledger" />
		{#if filters.clientId}<input type="hidden" name="clientId" value={filters.clientId} />{/if}
		<label class="flex flex-col gap-1">
			<span class="text-xs font-semibold text-muted-foreground">Event</span>
			<select name="kind" class="h-9 rounded-md border bg-background px-2" value={filters.kind ?? ''}>
				<option value="">All events</option>
				<option value="PAYMENT_SUCCEEDED,PAPER_PAYMENT">Money in (payments)</option>
				<option value="REFUND,PAPER_REVERSAL">Refunds and reversals</option>
				<option value="PAYOUT_PAID,PAYOUT_FAILED">Payouts</option>
				{#each Object.entries(LEDGER_KIND_LABEL) as [value, label] (value)}<option {value}>{label}</option>{/each}
			</select>
		</label>
		<label class="flex flex-col gap-1">
			<span class="text-xs font-semibold text-muted-foreground">Source</span>
			<select name="source" class="h-9 rounded-md border bg-background px-2" value={filters.source ?? ''}>
				<option value="">All sources</option>
				{#each Object.entries(LEDGER_SOURCE_LABEL) as [value, label] (value)}<option {value}>{label}</option>{/each}
			</select>
		</label>
		<label class="flex flex-col gap-1">
			<span class="text-xs font-semibold text-muted-foreground">From</span>
			<input type="date" name="from" value={filters.from ?? ''} class="h-9 rounded-md border bg-background px-2" />
		</label>
		<label class="flex flex-col gap-1">
			<span class="text-xs font-semibold text-muted-foreground">To</span>
			<input type="date" name="to" value={filters.to ?? ''} class="h-9 rounded-md border bg-background px-2" />
		</label>
		<Button type="submit" variant="outline" size="sm" class="h-9">Apply</Button>
		{#if filtered}<a href="?tab=ledger" class="pb-2 font-semibold text-primary-dark hover:underline">Clear</a>{/if}
	</form>
{/snippet}

{#snippet empty()}
	<EmptyState icon={BookOpen} title={filtered ? 'Nothing matches these filters' : 'No money events yet'} description="Every invoice, payment, refund and payout is recorded here as it happens." />
{/snippet}

<div class="space-y-3">
	<DataTable rows={ledger.items} {columns} key={(r) => r.id} caption="Money ledger" {toolbar} {mobile} {empty} />
	{#if filters.cursor || ledger.nextCursor}
		<div class="flex justify-between gap-3 text-sm">
			{#if filters.cursor}<a href={pageHref(null)} class="font-semibold text-primary-dark hover:underline">← Newest</a>{:else}<span></span>{/if}
			{#if ledger.nextCursor}<a href={pageHref(ledger.nextCursor)} class="font-semibold text-primary-dark hover:underline">Older →</a>{/if}
		</div>
	{/if}
</div>
