<script lang="ts">
	/** Payments › Health: what needs a person, newest first. */
	import { CheckCircle } from 'lucide-svelte';
	import EmptyState from '$dtss/EmptyState.svelte';
	import RecordLink from '$dtss/RecordLink.svelte';
	import Section from '$dtss/Section.svelte';
	import StatusBadge from '$dtss/StatusBadge.svelte';
	import { recordHref } from '$dtss/recordHref';
	import { HEALTH_KIND_LABEL, URGENT_HEALTH, type MoneyHealth } from '../money';

	let { health }: { health: MoneyHealth } = $props();

	const admin = { isAdmin: true };
	const when = (iso: string | null) =>
		iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' }) : '';
</script>

<div class="space-y-4">
	<p class="text-sm text-muted-foreground">
		Last Stripe event {health.lastWebhookAt ? when(health.lastWebhookAt) : 'never'} · last sync {health.lastSyncAt ? when(health.lastSyncAt) : 'never'}
	</p>
	{#if health.issueCount === 0}
		<EmptyState icon={CheckCircle} title="All clear" description="No failed Stripe events, stuck invoices, failed payments, disputes or out-of-sync invoices." />
	{:else}
		<Section title="{health.issueCount} item{health.issueCount === 1 ? '' : 's'} to look at" flush>
			<ul class="divide-y">
				{#each health.issues as issue, i (i)}
					<li class="flex flex-col gap-1 px-5 py-3 sm:flex-row sm:items-start sm:justify-between sm:px-6">
						<div class="min-w-0 space-y-1">
							<div class="flex flex-wrap items-center gap-2">
								<StatusBadge status={URGENT_HEALTH.has(issue.kind) ? 'FAILED' : 'PENDING'} label={HEALTH_KIND_LABEL[issue.kind]} />
								<span class="font-semibold">{issue.title}</span>
							</div>
							{#if issue.detail}<p class="break-words text-sm text-muted-foreground">{issue.detail}</p>{/if}
							{#if issue.invoiceId}
								<p class="text-sm">
									<RecordLink href={recordHref.invoice(issue.invoiceId)}>{issue.invoiceNumber ?? 'Open invoice'}</RecordLink>
									{#if issue.clientId}<span class="text-muted-foreground"> · </span><RecordLink href={recordHref.practice(admin, issue.clientId)}>Practice</RecordLink>{/if}
								</p>
							{/if}
						</div>
						<span class="shrink-0 text-xs tabular-nums text-muted-foreground">{when(issue.at)}</span>
					</li>
				{/each}
			</ul>
		</Section>
	{/if}
</div>
