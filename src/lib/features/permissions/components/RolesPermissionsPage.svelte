<script lang="ts">
	import Notice from '$dtss/Notice.svelte';
	import Page from '$dtss/Page.svelte';
	import PageHeader from '$dtss/PageHeader.svelte';
	import TabsWithCounts from '$dtss/TabsWithCounts.svelte';
	import PermissionGrid from './PermissionGrid.svelte';
	import { roleRows, summarize, type RoleState } from '../permissionsView';

	type Role = { roleKey: string; label: string; editable: boolean; permissions: RoleState[] };

	let {
		roles,
		selectedKey,
		inUse,
		unavailable
	}: { roles: Role[]; selectedKey: string | null; inUse: string[]; unavailable: boolean } = $props();

	const selected = $derived(roles.find((r) => r.roleKey === selectedKey) ?? null);
	const isAdmin = $derived(selected?.roleKey === 'ADMIN');
	// Only ADMIN's rules change this app today; practice and professional rules
	// apply as their pages move to the API.
	const rows = $derived(selected ? roleRows(selected.permissions, (n) => isAdmin && inUse.includes(n)) : []);
	const counts = $derived(summarize(rows));
	const tabs = $derived(
		roles.map((r) => ({
			value: r.roleKey,
			label: r.label,
			href: `?role=${r.roleKey}`,
			count: r.permissions.filter((p) => p.rule !== null).length || null
		}))
	);
</script>

<Page>
	<PageHeader
		title="Roles & permissions"
		description="What each role may do across the platform. Changes apply to everyone in the role within a minute; for one person, use their profile."
	/>

	{#if unavailable}
		<Notice tone="warning" title="Permissions can’t be loaded">
			The permissions service isn’t reachable right now, so admins are on the built-in defaults. Try again in a minute.
		</Notice>
	{:else if selected}
		<div class="grid gap-6">
			<TabsWithCounts {tabs} active={selected.roleKey} label="Roles" />

			{#if !selected.editable}
				<Notice title="Super admins hold every permission">Their access can’t be narrowed. Make someone an admin to limit what they can do.</Notice>
			{:else}
				<p class="text-sm text-muted-foreground">
					{selected.label}: {counts.held} of {counts.total} allowed{counts.changed ? `, ${counts.changed} changed from the default` : ''}.
				</p>
				{#if !isAdmin}
					<Notice tone="pending" title="Applies as practice and professional pages move to the new platform">
						Rules for {selected.label.toLowerCase()}s are saved now and take effect area by area as those pages move over. Practices can narrow these further for their own staff.
					</Notice>
				{/if}
			{/if}

			<PermissionGrid
				{rows}
				action="?/setRule"
				editable={selected.editable}
				hidden={{ roleKey: selected.roleKey }}
				subject="every {selected.label.toLowerCase()}"
			/>
		</div>
	{/if}
</Page>
