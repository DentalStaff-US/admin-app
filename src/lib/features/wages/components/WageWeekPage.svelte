<script lang="ts">
	/**
	 * One professional's week (Wages due → name): the assignments they worked,
	 * with regular and overtime hours and the amount owed for each, and totals.
	 * Marks the whole week paid or due through the Wages due page's actions.
	 */
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { ArrowLeft, CircleDollarSign } from 'lucide-svelte';
	import ConfirmDialog from '$dtss/ConfirmDialog.svelte';
	import Page from '$dtss/Page.svelte';
	import PageHeader from '$dtss/PageHeader.svelte';
	import RecordLink from '$dtss/RecordLink.svelte';
	import { recordHref } from '$dtss/recordHref';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import { Button } from '$lib/components/ui/button';
	import { hoursText } from '$features/timesheets/timesheets';
	import { centsText, type WageWeek } from '../wageWeeks';

	let { week, canMark }: { week: WageWeek; canMark: boolean } = $props();

	const isDue = $derived(week.status === 'DUE');
	let confirmOpen = $state(false);
	let submitting = $state(false);
	const submit: SubmitFunction = () => {
		submitting = true;
		return async ({ result, update }) => {
			submitting = false;
			if (result.type === 'success') confirmOpen = false;
			await update();
		};
	};
	const paidOn = (d: Date | string) =>
		new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
	const requisitionLabel = (l: WageWeek['lines'][number]) =>
		[l.requisitionTitle || l.discipline, l.requisitionId ? `#${l.requisitionId}` : null].filter(Boolean).join(' ') || '—';
</script>

<Page>
	<a href="/payments/wages" class="inline-flex items-center gap-1 text-sm font-semibold text-primary-dark hover:underline">
		<ArrowLeft class="size-4" aria-hidden="true" /> Wages due
	</a>
	<PageHeader title={week.professional} description={`Week of ${week.weekLabel}`}>
		{#snippet actions()}
			<StatusBadge status={isDue ? 'WAGES_DUE' : 'WAGES_PAID'} />
			<Button variant="outline" href={recordHref.professional({ isAdmin: true }, week.candidateId)}>View profile</Button>
			{#if canMark}
				{#if isDue}
					<Button class="gap-1" on:click={() => (confirmOpen = true)}><CircleDollarSign class="size-4" aria-hidden="true" /> Mark week paid</Button>
				{:else}
					<Button variant="outline" on:click={() => (confirmOpen = true)}>Mark week due</Button>
				{/if}
			{/if}
		{/snippet}
	</PageHeader>

	<div class="overflow-hidden rounded-lg border bg-card shadow-card">
		<div class="overflow-x-auto">
			<table class="w-full text-sm">
				<caption class="sr-only">Assignments worked this week</caption>
				<thead class="border-b bg-muted/50 text-left text-xs font-semibold uppercase text-muted-foreground">
					<tr>
						<th scope="col" class="px-4 py-3">Practice</th>
						<th scope="col" class="px-4 py-3">Requisition</th>
						<th scope="col" class="px-4 py-3">Week</th>
						<th scope="col" class="px-4 py-3 text-right">Reg hours</th>
						<th scope="col" class="px-4 py-3 text-right">OT hours</th>
						<th scope="col" class="px-4 py-3 text-right">Amount</th>
						<th scope="col" class="px-4 py-3"><span class="sr-only">Timesheet</span></th>
					</tr>
				</thead>
				<tbody class="divide-y">
					{#each week.lines as l (l.timesheetId)}
						<tr>
							<td class="px-4 py-3">
								{#if l.companyName || l.locationName}
									<RecordLink href={recordHref.practice({ isAdmin: true }, l.clientId)}>{l.companyName ?? ''}</RecordLink>{#if l.companyName && l.locationName}{' · '}{/if}<RecordLink
										href={recordHref.location({ isAdmin: true }, { clientId: l.clientId, locationId: l.locationId })}>{l.locationName ?? ''}</RecordLink
									>
								{:else}{l.practice ?? '—'}{/if}
							</td>
							<td class="px-4 py-3">
								{#if l.requisitionId}<a href="/requisitions/{l.requisitionId}" class="hover:underline">{requisitionLabel(l)}</a>{:else}{requisitionLabel(l)}{/if}
							</td>
							<td class="whitespace-nowrap px-4 py-3">{week.weekLabel}</td>
							<td class="px-4 py-3 text-right tabular-nums">{hoursText(l.regularHours)}</td>
							<td class="px-4 py-3 text-right tabular-nums">{hoursText(l.overtimeHours)}</td>
							<td class="px-4 py-3 text-right tabular-nums">
								{centsText(l.totalCents)}
								{#if l.approvedExpensesCents}<span class="block text-xs text-muted-foreground">incl. {centsText(l.approvedExpensesCents)} expenses</span>{/if}
								<span class="block text-xs text-muted-foreground">{l.wagesPaid ? (l.wagesPaidAt ? `Paid ${paidOn(l.wagesPaidAt)}` : 'Paid') : 'Due'} · ${l.rate}/h</span>
							</td>
							<td class="px-4 py-3 text-right"><a href="/timesheets/{l.timesheetId}" class="text-primary-dark hover:underline">Timesheet</a></td>
						</tr>
					{/each}
				</tbody>
				<tfoot class="border-t-2 font-semibold">
					<tr>
						<th scope="row" colspan="3" class="px-4 py-3 text-left">Total</th>
						<td class="px-4 py-3 text-right tabular-nums">{hoursText(week.regularHours)}</td>
						<td class="px-4 py-3 text-right tabular-nums">{hoursText(week.overtimeHours)}</td>
						<td class="px-4 py-3 text-right tabular-nums">{centsText(week.totalCents)}</td>
						<td></td>
					</tr>
				</tfoot>
			</table>
		</div>
	</div>
	<p class="text-sm text-muted-foreground">
		Overtime is paid at 1.5× past 40 hours per requisition per week, as billed. Amounts include approved expenses.
	</p>
</Page>

<ConfirmDialog
	bind:open={confirmOpen}
	title={isDue ? `Mark ${week.professional}'s week paid?` : `Mark ${week.professional}'s week due again?`}
	description={isDue
		? `Marks wages paid on ${week.dueTimesheetIds.length} approved timesheet${week.dueTimesheetIds.length === 1 ? '' : 's'} for ${week.weekLabel}. Each change is recorded in the timesheet's history.`
		: `Moves wages for ${week.weekLabel} back to due. Each change is recorded in the timesheet's history.`}
>
	{#snippet confirm({ ready })}
		<form method="POST" action={isDue ? '/payments/wages?/markPaid' : '/payments/wages?/markDue'} use:enhance={submit}>
			<input type="hidden" name="week" value={week.key} />
			<Button type="submit" class="w-full sm:w-auto" disabled={!ready || submitting}>{submitting ? 'Saving…' : isDue ? 'Mark paid' : 'Mark due'}</Button>
		</form>
	{/snippet}
</ConfirmDialog>
