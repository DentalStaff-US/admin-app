<script lang="ts">
	/** Admin Payments: the money in the platform, from platform-api's ledger and caches. */
	import { Wallet } from 'lucide-svelte';
	import Page from '$dtss/Page.svelte';
	import PageHeader from '$dtss/PageHeader.svelte';
	import TabsWithCounts from '$dtss/TabsWithCounts.svelte';
	import { Button } from '$lib/components/ui/button';
	import { PAYMENTS_TABS, type LedgerPage, type MoneyHealth, type MoneySummary, type PaymentsTab, type StripePayoutPage } from '../money';
	import MoneyHealthList from './MoneyHealthList.svelte';
	import MoneyLedgerTable from './MoneyLedgerTable.svelte';
	import MoneyOverview from './MoneyOverview.svelte';
	import StripePayoutsTable from './StripePayoutsTable.svelte';

	let {
		data,
		url
	}: {
		data: {
			tab: PaymentsTab;
			health: MoneyHealth;
			summary?: MoneySummary;
			ledger?: LedgerPage;
			filters?: { kind?: string; source?: string; clientId?: string; from?: string; to?: string; cursor: string | null };
			payouts?: StripePayoutPage;
			cursor?: string | null;
		};
		url: URL;
	} = $props();

	const tabs = $derived(
		PAYMENTS_TABS.map((t) => ({
			value: t.value,
			label: t.label,
			href: `/payments?tab=${t.value}`,
			count: t.value === 'health' ? data.health.issueCount : undefined,
			tone: t.value === 'health' && data.health.issueCount > 0 ? ('warning' as const) : undefined
		}))
	);
</script>

<Page>
	<PageHeader title="Payments" description="Money in and out of the platform: what was billed and collected, every money event, payouts to the bank, and what needs attention.">
		{#snippet actions()}
			<Button variant="outline" href="/payments/wages" class="gap-1"><Wallet class="size-4" aria-hidden="true" /> Wages due</Button>
		{/snippet}
	</PageHeader>
	<TabsWithCounts label="Payments views" active={data.tab} {tabs} />

	{#if data.tab === 'overview' && data.summary}
		<MoneyOverview summary={data.summary} {url} />
	{:else if data.tab === 'ledger' && data.ledger && data.filters}
		<MoneyLedgerTable ledger={data.ledger} filters={data.filters} {url} />
	{:else if data.tab === 'payouts' && data.payouts}
		<StripePayoutsTable payouts={data.payouts} cursor={data.cursor ?? null} {url} />
	{:else if data.tab === 'health'}
		<MoneyHealthList health={data.health} />
	{/if}
</Page>
