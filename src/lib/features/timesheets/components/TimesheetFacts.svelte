<script lang="ts">
	/** FactGrid header for a timesheet: professional, practice, week, totals. */
	import FactGrid from '$dtss/FactGrid.svelte';
	import RecordLink from '$dtss/RecordLink.svelte';
	import { recordHref } from '$dtss/recordHref';
	import { hoursText, usd } from '../timesheets';

	let {
		professional,
		professionalHref = null,
		professionalDetail,
		practice,
		practiceHref = null,
		practiceDetail,
		requisitionId = null,
		week,
		hours,
		total,
		estimate = true
	}: {
		professional: string;
		/** Set for admins (the profile page is admin-only). */
		professionalHref?: string | null;
		/** e.g. the PUID (admin) or email (practice). */
		professionalDetail?: string | null;
		practice: string;
		practiceHref?: string | null;
		/** Shown as a "Req #" link after practiceDetail. */
		requisitionId?: number | null;
		/** e.g. the discipline and request number. */
		practiceDetail?: string | null;
		week: string;
		hours: number;
		total: number;
		/** Before approval the invoice figure is a preview. */
		estimate?: boolean;
	} = $props();
</script>

{#snippet who()}
	<span class="block whitespace-normal break-words"><RecordLink href={professionalHref}>{professional}</RecordLink></span>
	{#if professionalDetail}<span class="block whitespace-normal break-all text-sm font-normal text-muted-foreground">{professionalDetail}</span>{/if}
{/snippet}
{#snippet where()}
	<span class="block whitespace-normal break-words"><RecordLink href={practiceHref}>{practice}</RecordLink></span>
	{#if practiceDetail || requisitionId}<span class="block whitespace-normal break-words text-sm font-normal text-muted-foreground"
			>{practiceDetail ?? ''}{#if practiceDetail && requisitionId}{' · '}{/if}{#if requisitionId}<RecordLink href={recordHref.requisition(requisitionId)}>Req #{requisitionId}</RecordLink>{/if}</span
		>{/if}
{/snippet}
{#snippet weekCell()}
	<span class="block whitespace-normal">{week}</span>
{/snippet}
{#snippet totals()}
	<span class="block">{hoursText(hours)} h</span>
	<span class="block whitespace-normal text-sm font-normal text-muted-foreground">{usd(total)} {estimate ? 'est. invoice' : 'invoiced'}</span>
{/snippet}

<FactGrid
	facts={[
		{ label: 'Professional', cell: who },
		{ label: 'Practice', cell: where },
		{ label: 'Week', cell: weekCell },
		{ label: 'Total', cell: totals }
	]}
/>
