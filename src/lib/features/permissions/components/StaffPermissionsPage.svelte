<script lang="ts">
	import Notice from '$dtss/Notice.svelte';
	import Section from '$dtss/Section.svelte';
	import TabsWithCounts from '$dtss/TabsWithCounts.svelte';
	import { cn } from '$lib/utils';
	import PermissionGrid from './PermissionGrid.svelte';
	import { roleRows, summarize, userRows, type RoleState, type UserState } from '../permissionsView';

	type Role = { roleKey: string; label: string; editable: boolean; permissions: RoleState[] };
	type Member = { userId: string; name: string; email: string; staffRole: string | null };

	let {
		roles,
		selectedKey,
		members,
		member,
		memberPermissions,
		unavailable
	}: {
		roles: Role[];
		selectedKey: string | null;
		members: Member[];
		/** The staff member whose overrides are open, if any. */
		member: Member | null;
		memberPermissions: { editable: boolean; roleLabel: string | null; permissions: UserState[] } | null;
		unavailable: boolean;
	} = $props();

	const ROLE_LABELS: Record<string, string> = {
		CLIENT_ADMIN: 'Practice admin',
		CLIENT_MANAGER: 'Practice manager',
		CLIENT_EMPLOYEE: 'Practice employee'
	};

	const selected = $derived(roles.find((r) => r.roleKey === selectedKey) ?? null);
	// Nothing in this app reads practice permissions yet: everything applies as pages move.
	const rows = $derived(
		member && memberPermissions
			? userRows(memberPermissions.permissions, () => false)
			: selected
				? roleRows(selected.permissions, () => false)
				: []
	);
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

<div class="grid gap-6">
	<div>
		<h2 class="text-h2">Staff permissions</h2>
		<p class="mt-1 text-sm text-muted-foreground">
			What your staff may do. Set it for a role, then adjust for one person if they need more or less. You can only allow what you can do yourself.
		</p>
	</div>

	<Notice tone="pending" title="Saved now, applies as pages move to the new platform">
		These settings are stored and will take effect area by area over the coming weeks. Until then your staff keep the access they have today.
	</Notice>

	{#if unavailable}
		<Notice tone="warning" title="Permissions can’t be loaded">The permissions service isn’t reachable right now. Try again in a minute.</Notice>
	{:else}
		{#if members.length}
			<Section title="One person" description="Allow or block something for a single staff member.">
				<ul class="flex flex-wrap gap-2">
					{#each members as m (m.userId)}
						<li>
							<a
								href="?member={m.userId}"
								aria-current={member?.userId === m.userId ? 'page' : undefined}
								class={cn(
									'inline-flex items-center gap-2 rounded-full border px-3 py-1 text-sm font-semibold hover:bg-muted',
									member?.userId === m.userId && 'border-primary bg-primary-soft'
								)}
							>
								{m.name}
								<span class="text-xs font-normal text-muted-foreground">{ROLE_LABELS[m.staffRole ?? ''] ?? 'Staff'}</span>
							</a>
						</li>
					{/each}
				</ul>
			</Section>
		{/if}

		{#if member && memberPermissions}
			<div class="flex flex-wrap items-center justify-between gap-2">
				<p class="text-sm text-muted-foreground">
					<span class="font-semibold text-foreground">{member.name}</span>
					({memberPermissions.roleLabel ?? 'Staff'}): {counts.held} of {counts.total} allowed{counts.changed ? `, ${counts.changed} set for them alone` : ''}.
				</p>
				<a href="?role={member.staffRole ?? ''}" class="text-sm font-semibold text-primary-dark hover:underline">Back to roles</a>
			</div>
			<PermissionGrid rows={rows} action="?/setOverride" editable={memberPermissions.editable} withExpiry hidden={{ userId: member.userId }} subject={member.name} />
		{:else if selected}
			<TabsWithCounts {tabs} active={selected.roleKey} label="Staff roles" />
			<p class="text-sm text-muted-foreground">
				{selected.label}: {counts.held} of {counts.total} allowed{counts.changed ? `, ${counts.changed} changed for your practice` : ''}.
			</p>
			<PermissionGrid rows={rows} action="?/setRule" editable={selected.editable} hidden={{ roleKey: selected.roleKey }} subject="every {selected.label.toLowerCase()}" />
		{/if}
	{/if}
</div>
