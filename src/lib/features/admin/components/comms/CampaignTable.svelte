<script lang="ts">
	// Server-paged campaign list. Tabs, filters, sort and page all live in the
	// URL (the load reads them through readCampaignListQuery), so a view can be
	// shared and Back works. Nothing here holds list state of its own.
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { Megaphone, Search, X } from 'lucide-svelte';
	import DataTable from '$dtss/DataTable.svelte';
	import EmptyState from '$dtss/EmptyState.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import TabsWithCounts from '$dtss/TabsWithCounts.svelte';
	import { pageHrefFor, sortHrefFor, withParam, type DataColumn } from '$dtss/tableState';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import SelectField from './SelectField.svelte';
	import {
		MASS_NOTIFICATIONS_PATH,
		audienceLabel,
		campaignSender,
		channelLabel,
		formatDateTime,
		hasCampaignFilters,
		type CampaignListQuery,
		type CampaignRow,
		type CampaignSource
	} from './comms';

	let {
		campaigns,
		total,
		counts,
		query,
		pageSize
	}: {
		campaigns: CampaignRow[];
		total: number;
		counts: Record<CampaignSource, number>;
		query: CampaignListQuery;
		pageSize: number;
	} = $props();

	// Typing doesn't navigate on every key; a short pause puts the term in the URL.
	// svelte-ignore state_referenced_locally
	let term = $state(query.search);
	$effect(() => {
		term = query.search;
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	function onSearchInput() {
		clearTimeout(timer);
		timer = setTimeout(() => setParam('q', term.trim()), 300);
	}

	function setParam(name: string, value: string) {
		goto(withParam(page.url, name, value), { keepFocus: true, noScroll: true, replaceState: true });
	}

	const sourceTabs = $derived(
		(
			[
				{ value: 'manual', label: 'Sent by admins' },
				{ value: 'automated', label: 'Automated' },
				{ value: 'all', label: 'All' }
			] as const
		).map((t) => ({
			...t,
			count: counts[t.value],
			// 'manual' is the default, so it's the bare URL.
			href: withParam(page.url, 'source', t.value === 'manual' ? '' : t.value)
		}))
	);

	const statusOptions = [
		{ value: '', label: 'Any status' },
		{ value: 'active', label: 'In progress' },
		{ value: 'completed', label: 'Completed' },
		{ value: 'stopped', label: 'Cancelled or failed' }
	];
	const audienceOptions = [
		{ value: '', label: 'Any audience' },
		{ value: 'CANDIDATE', label: 'Professionals' },
		{ value: 'CLIENT', label: 'Practices' }
	];
	const channelOptions = [
		{ value: '', label: 'Any channel' },
		{ value: 'SMS', label: 'SMS' },
		{ value: 'EMAIL', label: 'Email' }
	];

	const filtered = $derived(hasCampaignFilters(query));

	function clearFilters() {
		term = '';
		const next = new URL(page.url);
		for (const p of ['status', 'audience', 'channel', 'q', 'page']) next.searchParams.delete(p);
		goto(`${next.pathname}${next.search}`, { noScroll: true, replaceState: true });
	}

	const columns: DataColumn<CampaignRow>[] = [
		{ id: 'name', header: 'Name', cell: nameCell, sortable: true },
		{ id: 'sender', header: 'Sent by', value: campaignSender, class: 'whitespace-nowrap text-muted-foreground' },
		{ id: 'audience', header: 'Audience', cell: audienceCell, class: 'whitespace-nowrap' },
		{ id: 'status', header: 'Status', cell: status, sortable: true },
		{ id: 'sent', header: 'Sent', value: (c) => c.sentCount, numeric: true },
		{ id: 'failed', header: 'Failed', value: (c) => c.failedCount, numeric: true },
		{ id: 'total', header: 'Total', value: (c) => c.recipientCount, numeric: true, sortable: true },
		{ id: 'created', header: 'Created', value: (c) => formatDateTime(c.createdAt), sortable: true, class: 'whitespace-nowrap text-muted-foreground' }
	];
</script>

{#snippet nameCell(c: CampaignRow)}
	<span class="block">{c.name}</span>
	{#if c.subject}<span class="block max-w-xs truncate text-xs font-normal text-muted-foreground">{c.subject}</span>{/if}
{/snippet}

{#snippet audienceCell(c: CampaignRow)}
	{audienceLabel(c.audience)} <span class="text-muted-foreground">· {channelLabel(c.channel)}</span>
{/snippet}

{#snippet status(c: CampaignRow)}<StatusBadge status={c.status} />{/snippet}

{#snippet mobile(c: CampaignRow)}
	<div class="flex items-start justify-between gap-3">
		<div class="min-w-0">
			<p class="truncate font-semibold">{c.name}</p>
			<p class="text-sm text-muted-foreground">
				{audienceLabel(c.audience)} · {channelLabel(c.channel)} · {campaignSender(c)}
			</p>
			<p class="mt-1 text-sm tabular-nums">
				{c.sentCount} sent · {c.failedCount} failed · {c.recipientCount} total
			</p>
			<p class="text-caption text-muted-foreground">{formatDateTime(c.createdAt)}</p>
		</div>
		<StatusBadge status={c.status} />
	</div>
{/snippet}

{#snippet tabs()}
	<TabsWithCounts tabs={sourceTabs} active={query.source} label="Who sent it" />
{/snippet}

{#snippet toolbar()}
	<div class="flex flex-col gap-2 lg:flex-row lg:items-center">
		<div class="relative w-full lg:max-w-xs">
			<Search class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
			<Input
				type="search"
				placeholder="Search name or subject"
				aria-label="Search mass notifications"
				class="pl-9"
				bind:value={term}
				on:input={onSearchInput}
			/>
		</div>
		<div class="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:flex">
			<SelectField
				id="campaign-status"
				label="Status"
				class="lg:w-48"
				options={statusOptions}
				bind:value={() => query.status, (v) => setParam('status', v ?? '')}
			/>
			<SelectField
				id="campaign-audience"
				label="Audience"
				class="lg:w-44"
				options={audienceOptions}
				bind:value={() => query.audience, (v) => setParam('audience', v ?? '')}
			/>
			<SelectField
				id="campaign-channel"
				label="Channel"
				class="lg:w-40"
				options={channelOptions}
				bind:value={() => query.channel, (v) => setParam('channel', v ?? '')}
			/>
		</div>
		{#if filtered}
			<Button type="button" variant="ghost" size="sm" class="self-start lg:self-auto" on:click={clearFilters}>
				<X class="mr-1 size-4" aria-hidden="true" /> Clear filters
			</Button>
		{/if}
	</div>
{/snippet}

{#snippet empty()}
	{#if filtered}
		<p class="py-8 text-center text-sm text-muted-foreground">
			No mass notifications match these filters.
			<button type="button" class="font-semibold text-primary-dark hover:underline" onclick={clearFilters}>Clear filters</button>
		</p>
	{:else if query.source === 'automated'}
		<EmptyState
			icon={Megaphone}
			title="No automated sends yet"
			description="Onboarding nudges and licence reminders show up here once the scheduled jobs queue them."
		/>
	{:else}
		<EmptyState
			icon={Megaphone}
			title="No mass notifications yet"
			description="Send a targeted SMS or email to professionals or practices. You preview who it reaches before anything goes out."
		>
			<Button href="{MASS_NOTIFICATIONS_PATH}/create">New mass notification</Button>
		</EmptyState>
	{/if}
{/snippet}

<DataTable
	rows={campaigns}
	{columns}
	key={(c) => c.id}
	rowHref={(c) => `${MASS_NOTIFICATIONS_PATH}/${c.id}`}
	rowLabel={(c) => `Open ${c.name}`}
	caption="Mass notifications"
	sort={query.sort}
	sortHref={(col) => sortHrefFor(page.url, query.sort, col)}
	pagination={{ page: query.page, pageSize, total, href: (p) => pageHrefFor(page.url, p) }}
	{tabs}
	{toolbar}
	{mobile}
	{empty}
/>
