<script lang="ts">
	import { Pencil } from 'lucide-svelte';
	import Notice from '$dtss/Notice.svelte';
	import Section from '$dtss/Section.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';
	import { statusLabel } from '$tokens/status';

	/**
	 * Who referred this practice or professional, and (for super admins) a way to
	 * link, move or remove it. Posts `?/setAffiliate`; a move comes back as
	 * `referralMove` and asks once more, because future commission changes hands.
	 */
	type Referral = { affiliateId: string; pid: number | null; name: string | null; status: string; source: string } | null;
	type Option = { id: string; pid: number | null; name: string | null; status: string };

	let {
		referral,
		affiliateOptions,
		canManage,
		form
	}: {
		referral: Referral;
		affiliateOptions: Option[] | null;
		canManage: boolean;
		form: Record<string, unknown> | null;
	} = $props();

	const move = $derived(form?.referralMove as { affiliateId: string; reason: string; message: string } | undefined);
	const error = $derived(form?.referralError as string | undefined);
	let editing = $state(false);
	let choice = $state('');
	$effect.pre(() => {
		if (move) choice = move.affiliateId;
		if (move || error) editing = true;
	});

	const label = (a: { pid: number | null; name: string | null }) => [a.pid != null ? `#${a.pid}` : null, a.name].filter(Boolean).join(' ');
	$effect.pre(() => {
		if (!editing) choice = move?.affiliateId ?? referral?.affiliateId ?? '';
	});
	const sourceLabel = (source: string) =>
		({ MANUAL: 'set by an admin', SELF_REPORTED: 'entered by them at signup' })[source] ?? 'from their referral link';
	const unchanged = $derived(choice === (referral?.affiliateId ?? ''));
</script>

<Section title="Referred by" description="The affiliate who earns commission on invoices this account pays. Changes apply to invoices paid from then on; commission already earned never moves.">
	{#snippet actions()}
		{#if canManage && !editing}
			<Button variant="outline" size="sm" class="gap-2" on:click={() => (editing = true)}><Pencil class="size-4" aria-hidden="true" />Change</Button>
		{/if}
	{/snippet}

	<div class="space-y-4">
		<p class="flex flex-wrap items-center gap-2 text-sm">
			{#if referral}
				<a href="/admin/menu/affiliates/{referral.affiliateId}" class="font-semibold text-primary-dark hover:underline">{label(referral)}</a>
				{#if referral.status === 'PENDING'}<StatusBadge status="PENDING" label="Flagged for review" />{/if}
				<span class="text-muted-foreground">· {sourceLabel(referral.source)}</span>
			{:else}
				<span class="text-muted-foreground">No affiliate</span>
			{/if}
		</p>

		{#if canManage && editing && affiliateOptions}
			<form method="POST" action="?/setAffiliate" class="grid gap-3 sm:max-w-xl">
				{#if error}<Notice tone="negative" alert>{error}</Notice>{/if}
				<div class="grid gap-1.5">
					<Label for="referred-by">Affiliate</Label>
					<select
						id="referred-by"
						name="affiliateId"
						bind:value={choice}
						disabled={Boolean(move)}
						class="h-10 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-70"
					>
						<option value="">No affiliate</option>
						{#each affiliateOptions as a (a.id)}
							<option value={a.id}>{label(a)}{a.status === 'ACTIVE' ? '' : ` (${statusLabel(a.status)}: earns nothing until active)`}</option>
						{/each}
					</select>
					{#if move}<input type="hidden" name="affiliateId" value={move.affiliateId} />{/if}
				</div>
				<div class="grid gap-1.5">
					<Label for="referred-by-reason">Reason (kept in the account history)</Label>
					<Input id="referred-by-reason" name="reason" required minlength={3} maxlength={300} value={move?.reason ?? ''} readonly={Boolean(move)} />
				</div>
				{#if move}
					<Notice tone="warning" title="Move them?">{move.message} Commission they've already earned stays where it is.</Notice>
					<input type="hidden" name="confirmMove" value="true" />
				{/if}
				<div class="flex flex-wrap gap-2">
					<Button type="submit" disabled={!move && unchanged}>{move ? 'Move them' : 'Save'}</Button>
					{#if move || error}
						<!-- Reload to drop the action result. -->
						<Button variant="ghost" href="?">Cancel</Button>
					{:else}
						<Button type="button" variant="ghost" on:click={() => (editing = false)}>Cancel</Button>
					{/if}
				</div>
			</form>
		{/if}
	</div>
</Section>
