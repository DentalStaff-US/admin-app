<script lang="ts">
	import { settingsSections, settingsViewFor, SettingsShell, STAFF_PERMISSIONS_SECTION_ID } from '$features/settings';
	import { StaffPermissionsPage } from '$features/permissions';

	let { data } = $props();

	// Its own route, in the same settings nav as the other practice sections.
	const view = $derived(settingsViewFor(data.user?.role, Boolean(data.isOfficeAdmin)) ?? 'client');
	const sections = $derived(settingsSections(view, { affiliate: data.affiliateVisible }));
</script>

<svelte:head><title>Staff permissions | DTSS</title></svelte:head>

<SettingsShell {sections} activeId={STAFF_PERMISSIONS_SECTION_ID} explicit>
	<StaffPermissionsPage
		roles={data.roles}
		selectedKey={data.selectedKey}
		members={data.members}
		member={data.member}
		memberPermissions={data.memberPermissions}
		unavailable={data.unavailable}
	/>
</SettingsShell>
