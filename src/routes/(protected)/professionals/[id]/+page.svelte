<script lang="ts">
	import { ProfessionalDetailPage } from '$features/people';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<ProfessionalDetailPage {data} form={form as Record<string, unknown> | null} />
