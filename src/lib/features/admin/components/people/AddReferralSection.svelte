<script lang="ts">
	import Notice from '$dtss/Notice.svelte';
	import Section from '$dtss/Section.svelte';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';

	/**
	 * Link a practice or professional to this affiliate by their sign-in email.
	 * If they're referred by someone else, the action answers with `moveFrom` and
	 * this asks once more before moving them (future commission changes hands).
	 */
	let {
		name,
		form
	}: {
		/** The affiliate, for the copy. */
		name: string;
		/** The page's action result. */
		form: { email?: string; reason?: string; moveFrom?: string; linkError?: string; linked?: boolean } | null;
	} = $props();

	const moving = $derived(Boolean(form?.moveFrom));
	const email = $derived(form?.linked ? '' : (form?.email ?? ''));
	const reason = $derived(form?.linked ? '' : (form?.reason ?? ''));
</script>

<Section
	title="Add a referral"
	description="Link a practice or professional to {name}. Invoices they pay from now on earn this affiliate commission; nothing already earned moves. Practices are linked through the account owner's email."
>
	<form method="POST" action="?/linkUser" class="grid gap-3 sm:max-w-xl">
		{#if form?.linkError}<Notice tone="negative" alert>{form.linkError}</Notice>{/if}
		<div class="grid gap-1.5">
			<Label for="ref-email">Their sign-in email</Label>
			<Input id="ref-email" name="email" type="email" required value={email} readonly={moving} autocomplete="off" />
		</div>
		<div class="grid gap-1.5">
			<Label for="ref-reason">Reason (kept in the account history)</Label>
			<Input id="ref-reason" name="reason" required minlength={3} maxlength={300} value={reason} readonly={moving} placeholder="e.g. Referred in person at the March meetup" />
		</div>
		{#if moving}
			<Notice tone="warning" title="Move them to {name}?">{form?.moveFrom} Commission they've already earned stays where it is.</Notice>
			<input type="hidden" name="confirmMove" value="true" />
			<div class="flex flex-wrap gap-2">
				<Button type="submit">Move them to {name}</Button>
				<Button variant="ghost" href="?">Cancel</Button>
			</div>
		{:else}
			<Button type="submit" variant="outline" class="justify-self-start">Add referral</Button>
		{/if}
	</form>
</Section>
