<script lang="ts">
	import { page } from '$app/state';
	import WagesDuePage from '$features/wages/components/WagesDuePage.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Wages due | DTSS</title></svelte:head>

<WagesDuePage
	rows={data.rows}
	tab={data.tab}
	counts={data.counts}
	search={data.search}
	page={data.page}
	pageSize={data.pageSize}
	total={data.total}
	dueTotalCents={data.dueTotalCents}
	canMark={data.canMark}
	url={page.url}
/>
