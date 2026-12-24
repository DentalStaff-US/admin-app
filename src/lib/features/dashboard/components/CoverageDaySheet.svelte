<script lang="ts">
	// That day's shifts at one location (10 §3.2). Admins assign an open shift
	// right here, through the workday page's own assign dialog and action.
	import RecordLink from '$dtss/RecordLink.svelte';
	import { recordHref } from '$dtss/recordHref';
	import * as Sheet from '$lib/components/ui/sheet';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import { Button } from '$lib/components/ui/button';
	import { formatDateOnly, formatTimeRange } from '../format';
	import { statusHint } from '../hints';
	import type { CoverageCell } from '../coverage';
	import type { CoverageShift } from '../types';
	import WorkdayAssignDialog from '$lib/features/requisitions/components/WorkdayAssignDialog.svelte';

	let {
		open = $bindable(false),
		cell,
		title,
		audience = 'admin',
		searchRadiusMiles = 60
	}: {
		open?: boolean;
		cell: CoverageCell | null;
		title: string;
		audience?: 'admin' | 'practice';
		searchRadiusMiles?: number;
	} = $props();

	let assignOpen = $state(false);
	let assigning = $state<CoverageShift | null>(null);

	function assign(s: CoverageShift) {
		assigning = s;
		assignOpen = true;
	}

	const weekday = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
</script>

<Sheet.Root bind:open>
	<Sheet.Content side="right" class="flex w-full flex-col gap-0 p-0 sm:max-w-md">
		{#if cell}
			<Sheet.Header class="border-b px-6 py-4 text-left">
				<Sheet.Title class="text-h2">{title}</Sheet.Title>
				<Sheet.Description>
					{formatDateOnly(cell.date, 'EEEE, MMM d')} · {cell.filled} of {cell.total} filled
				</Sheet.Description>
			</Sheet.Header>
			<ul class="flex-1 divide-y overflow-y-auto">
				{#each cell.shifts as s (s.id)}
					<li class="flex items-start justify-between gap-3 px-6 py-4">
						<div class="min-w-0">
							<p class="font-semibold"><RecordLink href={recordHref.workday(s.requisitionId, s.id)}>{s.disciplineName}</RecordLink></p>
							<p class="text-sm tabular-nums text-muted-foreground">{formatTimeRange(s.dayStart, s.dayEnd, s.timezone)}</p>
							<p class="mt-1 text-sm">
								{#if s.professionalName}<RecordLink href={recordHref.professional({ isAdmin: true }, s.candidateId)}>{s.professionalName}</RecordLink>{:else}<span class="text-muted-foreground">Nobody booked yet</span>{/if}
							</p>
						</div>
						<div class="flex shrink-0 flex-col items-end gap-2">
							<StatusBadge status={s.status} hint={statusHint(s.status, audience)} />
							{#if audience === 'admin' && s.status === 'OPEN'}
								<Button size="sm" on:click={() => assign(s)}>Assign</Button>
							{:else}
								<Button size="sm" variant="ghost" href="/requisitions/{s.requisitionId}">View requisition</Button>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</Sheet.Content>
</Sheet.Root>

{#if audience === 'admin'}
	<WorkdayAssignDialog
		bind:open={assignOpen}
		lazy
		mode="assign"
		actionPath={assigning ? `/requisitions/${assigning.requisitionId}/workday/${assigning.id}` : ''}
		requisitionId={assigning?.requisitionId}
		recurrenceDayId={assigning?.id}
		requiredDisciplineId={assigning?.disciplineId ?? null}
		shiftDates={assigning ? [assigning.date] : []}
		shiftWeekdayName={assigning ? weekday(assigning.date) : 'that day'}
		radiusMiles={searchRadiusMiles}
	/>
{/if}
