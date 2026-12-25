<script lang="ts">
	import RecordLink from '$dtss/RecordLink.svelte';
	import { recordHref } from '$dtss/recordHref';
	import { UserPlus } from 'lucide-svelte';
	import ConfirmDialog from '$dtss/ConfirmDialog.svelte';
	import DataTable from '$dtss/DataTable.svelte';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';
	import EmptyState from '$dtss/EmptyState.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import type { DataColumn } from '$dtss/tableState';
	import { referredTypeLabel, shortDate } from './people';

	export type ReferralRow = {
		id: string;
		referredUserId?: string;
		referredName?: string | null;
		referredEmail: string | null;
		referredRole: string | null;
		attributionSource?: string | null;
		status: string;
		rejectedReason?: string | null;
		signedUpAt?: Date | string | null;
	};

	let {
		referrals,
		canRemove = false
	}: {
		referrals: ReferralRow[];
		/** Shows Remove on live referrals; posts ?/unlinkUser on the affiliate page. */
		canRemove?: boolean;
	} = $props();

	const columns: DataColumn<ReferralRow>[] = $derived([
		{ id: 'referred', header: 'Referred', cell: referredCell },
		{ id: 'type', header: 'Type', value: (r) => referredTypeLabel(r.referredRole) },
		{ id: 'source', header: 'Source', cell: sourceCell },
		{ id: 'status', header: 'Status', cell: statusCell },
		{ id: 'joined', header: 'Joined', value: (r) => shortDate(r.signedUpAt), class: 'tabular-nums' },
		...(canRemove ? [{ id: 'remove', header: '', cell: removeCell, class: 'text-right' }] : [])
	]);

	let removing = $state<ReferralRow | null>(null);
	let removeOpen = $state(false);
	let removeReason = $state('');
	const removable = (r: ReferralRow) => canRemove && r.status !== 'REJECTED' && !!r.referredUserId;
	function askRemove(r: ReferralRow) {
		removing = r;
		removeReason = '';
		removeOpen = true;
	}
</script>

{#snippet removeCell(r: ReferralRow)}
	{#if removable(r)}<Button variant="ghost" size="sm" on:click={() => askRemove(r)}>Remove</Button>{/if}
{/snippet}

{#snippet referredCell(r: ReferralRow)}
	<span class="block font-semibold"><RecordLink href={recordHref.user({ isAdmin: true }, r.referredUserId)}>{r.referredName ?? '—'}</RecordLink></span>
	<span class="block text-xs text-muted-foreground">{r.referredEmail}</span>
{/snippet}
{#snippet sourceCell(r: ReferralRow)}<code class="text-xs">{r.attributionSource ?? '—'}</code>{/snippet}
{#snippet statusCell(r: ReferralRow)}
	<StatusBadge status={r.status} />
	{#if r.rejectedReason}<span class="mt-1 block text-xs text-muted-foreground">{r.rejectedReason}</span>{/if}
{/snippet}

{#snippet mobile(r: ReferralRow)}
	<div class="flex items-start justify-between gap-3">
		<div class="min-w-0">
			<p class="font-semibold">{r.referredName ?? r.referredEmail ?? '—'}</p>
			<p class="truncate text-sm text-muted-foreground">{referredTypeLabel(r.referredRole)} · joined {shortDate(r.signedUpAt)}</p>
			{#if r.rejectedReason}<p class="text-xs text-muted-foreground">{r.rejectedReason}</p>{/if}
		</div>
		<div class="flex shrink-0 flex-col items-end gap-1 whitespace-nowrap">
			<StatusBadge status={r.status} />
			{#if removable(r)}<Button variant="ghost" size="sm" on:click={() => askRemove(r)}>Remove</Button>{/if}
		</div>
	</div>
{/snippet}

{#snippet empty()}
	<EmptyState icon={UserPlus} title="No referrals yet" description="People this affiliate refers show up here when they sign up." />
{/snippet}

<DataTable rows={referrals} {columns} key={(r) => r.id} caption="Referrals" {empty} {mobile} />

{#if canRemove}
	<ConfirmDialog
		bind:open={removeOpen}
		title="Remove {removing?.referredName ?? removing?.referredEmail ?? 'this referral'}?"
		description="Invoices they pay from now on earn this affiliate nothing. Commission already earned stays. You can link them again later."
	>
		{#snippet confirm()}
			<form method="POST" action="?/unlinkUser" class="grid w-full gap-3 sm:w-80">
				<input type="hidden" name="userId" value={removing?.referredUserId ?? ''} />
				<div class="grid gap-1.5 text-left">
					<Label for="ref-remove-reason">Reason (kept in the account history)</Label>
					<Input id="ref-remove-reason" name="reason" required minlength={3} maxlength={300} bind:value={removeReason} />
				</div>
				<Button type="submit" variant="destructive" class="min-h-11 sm:min-h-10" disabled={removeReason.trim().length < 3}>Remove referral</Button>
			</form>
		{/snippet}
	</ConfirmDialog>
{/if}
