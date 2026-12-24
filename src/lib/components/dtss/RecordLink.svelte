<script lang="ts">
	/**
	 * A related record's name: a link when the viewer can open it (see
	 * recordHref), plain text otherwise. `raised` lifts it above a card's
	 * stretched row link so both stay clickable.
	 */
	import type { Snippet } from 'svelte';
	import { cn } from '$lib/utils';

	let {
		href,
		strong = false,
		raised = false,
		class: className = '',
		children
	}: { href: string | null | undefined; strong?: boolean; raised?: boolean; class?: string; children: Snippet } = $props();
</script>

{#if href}
	<a {href} class={cn('text-primary-dark hover:underline', strong && 'font-semibold', raised && 'relative z-10', className)}>{@render children()}</a>
{:else}
	<span class={className}>{@render children()}</span>
{/if}
