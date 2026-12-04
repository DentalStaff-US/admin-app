<script lang="ts">
	import { RolesPermissionsPage } from '$features/permissions';

	let { data } = $props();
</script>

<RolesPermissionsPage roles={data.roles} selectedKey={data.selectedKey} inUse={data.inUse} unavailable={data.unavailable} />
