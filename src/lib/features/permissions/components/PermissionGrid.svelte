<script lang="ts">
	import { enhance } from '$app/forms';
	import Section from '$dtss/Section.svelte';
	import { Button } from '$lib/components/ui/button';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';
	import { Textarea } from '$lib/components/ui/textarea';
	import { cn } from '$lib/utils';
	import { changeOptions, groupRows, settingLabel, type Change, type GridRow } from '../permissionsView';

	let {
		rows,
		action,
		editable,
		withExpiry = false,
		hidden = {},
		subject
	}: {
		rows: GridRow[];
		/** Form action the change posts to, e.g. "?/setRule". */
		action: string;
		/** False: read only (super admins, yourself, or no right to edit). */
		editable: boolean;
		/** Personal overrides can end on a date; role rules can't. */
		withExpiry?: boolean;
		/** Extra fields the action needs (roleKey, userId). */
		hidden?: Record<string, string>;
		/** Who the change is for, in the dialog title: "Admin", "Jane Smith". */
		subject: string;
	} = $props();

	const groups = $derived(groupRows(rows));

	let open = $state(false);
	let row = $state<GridRow | null>(null);
	let choice = $state<Change>('DEFAULT');
	let reason = $state('');
	let expiresOn = $state('');
	let submitting = $state(false);
	let error = $state<string | null>(null);

	function edit(r: GridRow) {
		row = r;
		choice = r.setting ?? 'DEFAULT';
		reason = r.reason ?? '';
		expiresOn = r.expiresAt ? r.expiresAt.slice(0, 10) : '';
		error = null;
		open = true;
	}

	const until = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
</script>

<div class="grid gap-6">
	{#each groups as group (group.area)}
		<Section title={group.label} flush>
			<ul class="divide-y">
				{#each group.rows as r (r.name)}
					<li class="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3 sm:px-6">
						<div class="min-w-0 flex-1">
							<p class="text-sm font-semibold">{r.description}</p>
							<p class="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
								<span class="font-mono">{r.name}</span>
								{#if !r.inUse}<span>· applies as this area moves to the new platform</span>{/if}
							</p>
							{#if r.setting && (r.reason || r.expiresAt)}
								<p class="mt-1 text-xs text-muted-foreground">
									{#if r.reason}“{r.reason}”{/if}
									{#if r.expiresAt}{r.reason ? ' · ' : ''}until {until(r.expiresAt)}{/if}
								</p>
							{/if}
						</div>
						<span
							class={cn(
								'rounded-full border px-2.5 py-0.5 text-xs font-bold',
								r.setting
									? 'border-primary/30 bg-primary-soft text-foreground'
									: 'border-transparent bg-muted text-muted-foreground'
							)}>{settingLabel(r)}</span
						>
						<span
							class={cn(
								'w-24 text-right text-sm font-semibold',
								r.effective ? 'text-status-positive-fg' : 'text-muted-foreground'
							)}>{r.effective ? 'Allowed' : 'Not allowed'}</span
						>
						{#if editable && (r.grantable || r.setting || r.effective)}
							<Button variant="outline" size="sm" on:click={() => edit(r)}>Change</Button>
						{:else if editable}
							<span class="w-[4.5rem] text-right text-xs text-muted-foreground" title="Can’t be allowed for this role">Locked</span>
						{/if}
					</li>
				{/each}
			</ul>
		</Section>
	{/each}
</div>

<Dialog.Root bind:open>
	<Dialog.Content class="max-w-lg">
		{#if row}
			<Dialog.Header>
				<Dialog.Title>{row.description}</Dialog.Title>
				<Dialog.Description>For {subject}. The change is recorded with your name and reason.</Dialog.Description>
			</Dialog.Header>
			<form
				method="POST"
				{action}
				class="grid gap-4"
				use:enhance={() => {
					submitting = true;
					return async ({ result, update }) => {
						submitting = false;
						if (result.type === 'failure') {
							error = (result.data?.message as string) ?? 'That change didn’t save.';
							return;
						}
						open = false;
						await update();
					};
				}}
			>
				{#each Object.entries(hidden) as [name, value] (name)}
					<input type="hidden" {name} {value} />
				{/each}
				<input type="hidden" name="permission" value={row.name} />

				<fieldset class="grid gap-2">
					<legend class="mb-1 text-sm font-semibold">Setting</legend>
					{#each changeOptions(row) as option (option.value)}
						<label class={cn('flex items-center gap-3 rounded-md border px-3 py-2 text-sm', option.disabled && 'opacity-50')}>
							<input type="radio" name="effect" value={option.value} bind:group={choice} disabled={option.disabled} />
							{option.label}
						</label>
					{/each}
					{#if !row.grantable}
						<p class="text-xs text-muted-foreground">This can’t be allowed for this role, only blocked.</p>
					{/if}
				</fieldset>

				{#if withExpiry && choice !== 'DEFAULT'}
					<div class="grid gap-2">
						<Label for="expiresOn">Until (optional)</Label>
						<Input id="expiresOn" name="expiresOn" type="date" bind:value={expiresOn} />
						<p class="text-xs text-muted-foreground">Leave empty to keep it until someone changes it back.</p>
					</div>
				{/if}

				<div class="grid gap-2">
					<Label for="reason">Reason (optional)</Label>
					<Textarea id="reason" name="reason" rows={2} maxlength={500} bind:value={reason} placeholder="Why, for the record history" />
				</div>

				{#if error}<p role="alert" class="text-sm text-destructive">{error}</p>{/if}

				<Dialog.Footer class="gap-2">
					<Button type="button" variant="outline" on:click={() => (open = false)}>Cancel</Button>
					<Button type="submit" disabled={submitting}>{submitting ? 'Saving…' : 'Save'}</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
