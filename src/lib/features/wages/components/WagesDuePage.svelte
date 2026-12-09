<script lang="ts">
	/**
	 * Wages Due (Payments): one row per professional per week from approved
	 * timesheets. Select rows to mark wages paid (or due again) in bulk, like the
	 * workday schedule's bulk actions. Each name opens that week's breakdown.
	 */
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { CircleDollarSign, PartyPopper, SearchX, Wallet } from 'lucide-svelte';
	import ConfirmDialog from '$dtss/ConfirmDialog.svelte';
	import DataTable from '$dtss/DataTable.svelte';
	import EmptyState from '$dtss/EmptyState.svelte';
	import Page from '$dtss/Page.svelte';
	import PageHeader from '$dtss/PageHeader.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import TabsWithCounts from '$dtss/TabsWithCounts.svelte';
	import { pageHrefFor, withParam, type DataColumn } from '$dtss/tableState';
	import { Button } from '$lib/components/ui/button';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import ListToolbar from '$features/timesheets/components/ListToolbar.svelte';
	import { hoursText } from '$features/timesheets/timesheets';
	import { WAGE_TABS, centsText, type WageTab, type WageWeek } from '../wageWeeks';

	type Row = Omit<WageWeek, 'lines'>;

	let {
		rows,
		tab,
		counts,
		search = '',
		page,
		pageSize,
		total,
		dueTotalCents,
		canMark,
		url
	}: {
		rows: Row[];
		tab: WageTab;
		counts: Record<WageTab, number>;
		search?: string;
		page: number;
		pageSize: number;
		total: number;
		dueTotalCents: number;
		canMark: boolean;
		url: URL;
	} = $props();

	const tabs = $derived(
		WAGE_TABS.map((t) => ({
			value: t.value,
			label: t.label,
			href: withParam(url, 'tab', t.value),
			count: counts[t.value],
			tone: t.value === 'due' && counts.due ? ('warning' as const) : undefined
		}))
	);

	// Selection is scoped to the rows on screen, so a bulk change never touches
	// rows you can't see.
	let selected = $state<Set<string>>(new Set());
	$effect(() => {
		const keys = new Set(rows.map((r) => r.key));
		const kept = [...selected].filter((k) => keys.has(k));
		if (kept.length !== selected.size) selected = new Set(kept);
	});
	const allSelected = $derived(rows.length > 0 && rows.every((r) => selected.has(r.key)));
	function toggle(key: string) {
		const next = new Set(selected);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		selected = next;
	}
	const toggleAll = () => (selected = allSelected ? new Set() : new Set(rows.map((r) => r.key)));
	const clear = () => (selected = new Set());

	const chosen = $derived(rows.filter((r) => selected.has(r.key)));
	const chosenDue = $derived(chosen.filter((r) => r.status === 'DUE'));
	const chosenPaid = $derived(chosen.filter((r) => r.status === 'PAID'));
	const plural = (n: number, word = 'week') => `${n} ${word}${n === 1 ? '' : 's'}`;

	let paidOpen = $state(false);
	let dueOpen = $state(false);
	let submitting = $state(false);
	const submit: SubmitFunction = () => {
		submitting = true;
		return async ({ result, update }) => {
			submitting = false;
			if (result.type === 'success') {
				paidOpen = dueOpen = false;
				clear();
			}
			await update();
		};
	};

	const detailHref = (r: Row) => `/payments/wages/${encodeURIComponent(r.candidateId)}/${r.weekBeginDate}`;

	const columns = $derived<DataColumn<Row>[]>([
		...(canMark ? [{ id: 'select', header: 'Select', srOnlyHeader: true, cell: selectCell, class: 'w-10' }] : []),
		{ id: 'professional', header: 'Professional', cell: nameCell },
		{ id: 'week', header: 'Week', value: (r) => r.weekLabel, class: 'whitespace-nowrap' },
		{ id: 'hours', header: 'Hours', value: (r) => hoursText(r.hours), numeric: true },
		{ id: 'regular', header: 'Reg hours', value: (r) => hoursText(r.regularHours), numeric: true },
		{ id: 'overtime', header: 'OT hours', value: (r) => hoursText(r.overtimeHours), numeric: true },
		{ id: 'total', header: 'Total', cell: totalCell, numeric: true },
		{ id: 'status', header: 'Status', cell: statusCell }
	]);
</script>

{#snippet selectCell(r: Row)}
	<Checkbox checked={selected.has(r.key)} onCheckedChange={() => toggle(r.key)} aria-label="Select {r.professional}, {r.weekLabel}" />
{/snippet}

{#snippet nameCell(r: Row)}
	<a href={detailHref(r)} class="font-semibold text-primary-dark hover:underline">{r.professional}</a>
{/snippet}

{#snippet totalCell(r: Row)}
	<span class="tabular-nums">{centsText(r.totalCents)}</span>
	{#if r.expensesCents}<span class="block text-xs text-muted-foreground">incl. {centsText(r.expensesCents)} expenses</span>{/if}
{/snippet}

{#snippet statusCell(r: Row)}
	<div class="flex flex-wrap items-center gap-1.5">
		<StatusBadge status={r.status === 'DUE' ? 'WAGES_DUE' : 'WAGES_PAID'} />
		{#if r.status === 'DUE' && r.paidTimesheetIds.length}
			<span class="text-xs text-muted-foreground">{r.paidTimesheetIds.length} of {r.paidTimesheetIds.length + r.dueTimesheetIds.length} paid</span>
		{/if}
	</div>
{/snippet}

{#snippet mobile(r: Row)}
	<div class="flex items-start gap-3">
		{#if canMark}{@render selectCell(r)}{/if}
		<div class="min-w-0 flex-1">
			<a href={detailHref(r)} class="block truncate font-semibold text-primary-dark hover:underline">{r.professional}</a>
			<p class="text-sm text-muted-foreground">{r.weekLabel}</p>
			<p class="text-sm tabular-nums text-muted-foreground">
				{hoursText(r.hours)} h · {hoursText(r.regularHours)} reg · {hoursText(r.overtimeHours)} OT
			</p>
		</div>
		<div class="flex shrink-0 flex-col items-end gap-1.5">
			<span class="font-semibold tabular-nums">{centsText(r.totalCents)}</span>
			<StatusBadge status={r.status === 'DUE' ? 'WAGES_DUE' : 'WAGES_PAID'} />
		</div>
	</div>
{/snippet}

{#snippet tabsSnippet()}
	<TabsWithCounts label="Wages status" active={tab} {tabs} />
{/snippet}

{#snippet toolbar()}
	<div class="flex flex-col gap-3">
		<ListToolbar {url} {search} placeholder="Search professional, practice or requisition #" />
		{#if canMark && rows.length > 0}
			<div class="flex flex-wrap items-center gap-2">
				<label class="inline-flex items-center gap-2 text-sm font-medium">
					<Checkbox checked={allSelected ? true : selected.size ? 'indeterminate' : false} onCheckedChange={toggleAll} aria-label="Select all weeks on this page" />
					Select all
				</label>
				{#if selected.size > 0}
					<span class="text-sm font-semibold">{plural(selected.size)} selected</span>
					{#if chosenDue.length}
						<Button size="sm" class="gap-1" on:click={() => (paidOpen = true)}>
							<CircleDollarSign class="size-4" aria-hidden="true" /> Mark {plural(chosenDue.length)} paid
						</Button>
					{/if}
					{#if chosenPaid.length}
						<Button variant="outline" size="sm" on:click={() => (dueOpen = true)}>Mark {plural(chosenPaid.length)} due</Button>
					{/if}
					<Button variant="ghost" size="sm" on:click={clear}>Clear</Button>
				{/if}
			</div>
		{/if}
	</div>
{/snippet}

{#snippet empty()}
	{#if search}
		<EmptyState icon={SearchX} title="No matching weeks" description={`Nothing matches “${search}” in this tab.`}>
			<Button variant="outline" href={withParam(url, 'search', null)}>Clear search</Button>
		</EmptyState>
	{:else if tab === 'due'}
		<EmptyState icon={PartyPopper} title="No wages due" description="Every approved timesheet has its wages marked paid." />
	{:else}
		<EmptyState icon={Wallet} title="Nothing here yet" description="Weeks appear once a professional's timesheet is approved." />
	{/if}
{/snippet}

<Page>
	<PageHeader
		title="Wages due"
		description="What each professional is owed per week from approved timesheets: regular and overtime hours at their rate, plus approved expenses."
	>
		{#snippet actions()}
			<div class="text-right">
				<p class="text-xs font-semibold uppercase text-muted-foreground">Total due</p>
				<p class="text-h2 tabular-nums">{centsText(dueTotalCents)}</p>
			</div>
		{/snippet}
	</PageHeader>
	<DataTable
		{rows}
		{columns}
		key={(r) => r.key}
		caption="Wages per professional per week"
		pagination={{ page, pageSize, total, href: (p) => pageHrefFor(url, p) }}
		tabs={tabsSnippet}
		{toolbar}
		{empty}
		{mobile}
	/>
</Page>

<ConfirmDialog
	bind:open={paidOpen}
	title={`Mark ${plural(chosenDue.length)} paid?`}
	description={`Marks wages paid on every approved timesheet in ${plural(chosenDue.length)}, ${centsText(chosenDue.reduce((s, r) => s + r.totalCents, 0))} in total (weeks already part-paid count their full total here). Each change is recorded in the timesheet's history.`}
>
	{#snippet confirm({ ready })}
		<form method="POST" action="?/markPaid" use:enhance={submit}>
			{#each chosenDue as r (r.key)}<input type="hidden" name="week" value={r.key} />{/each}
			<Button type="submit" class="w-full sm:w-auto" disabled={!ready || submitting}>{submitting ? 'Saving…' : 'Mark paid'}</Button>
		</form>
	{/snippet}
</ConfirmDialog>

<ConfirmDialog
	bind:open={dueOpen}
	title={`Mark ${plural(chosenPaid.length)} due again?`}
	description="Moves wages on these weeks' timesheets back to due. Each change is recorded in the timesheet's history."
>
	{#snippet confirm({ ready })}
		<form method="POST" action="?/markDue" use:enhance={submit}>
			{#each chosenPaid as r (r.key)}<input type="hidden" name="week" value={r.key} />{/each}
			<Button type="submit" variant="outline" class="w-full sm:w-auto" disabled={!ready || submitting}>{submitting ? 'Saving…' : 'Mark due'}</Button>
		</form>
	{/snippet}
</ConfirmDialog>
