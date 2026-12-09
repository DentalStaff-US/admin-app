<script lang="ts">
	import WageWeekPage from '$features/wages/components/WageWeekPage.svelte';

	let { data } = $props();
</script>

<svelte:head><title>{data.week.professional} · Wages | DTSS</title></svelte:head>

<WageWeekPage week={data.week} canMark={data.canMark} />
