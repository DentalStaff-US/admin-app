<script lang="ts">
	import { page } from '$app/state';
	import PaymentsPage from '$features/payments/components/PaymentsPage.svelte';

	let { data } = $props();
</script>

<svelte:head><title>Payments</title></svelte:head>
<PaymentsPage {data} url={page.url} />
