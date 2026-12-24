import { api, handleApiError, unwrap } from '$lib/server/api';
import { readPaymentsTab } from '$features/payments/money';
import { requireWagesViewer } from './wages/access';
import type { PageServerLoad } from './$types';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = (v: string | null) => (v && DAY.test(v) ? v : undefined);
const list = (v: string | null) => (v ? v : undefined);

/**
 * Admin Payments: money totals, the ledger, Stripe payouts and what needs
 * attention, all read from platform-api (/v1/admin/payments/*). The health
 * count is loaded on every tab for the tab badge.
 */
export const load: PageServerLoad = async (event) => {
	requireWagesViewer(event.locals.user);
	const url = event.url;
	const tab = readPaymentsTab(url.searchParams.get('tab'));
	const client = api(event, 'admin');
	const from = day(url.searchParams.get('from'));
	const to = day(url.searchParams.get('to'));
	const cursor = url.searchParams.get('cursor') ?? undefined;

	try {
		const health = unwrap(await client.GET('/payments/health'));
		if (tab === 'overview') {
			const summary = unwrap(await client.GET('/payments/summary', { params: { query: { from, to } } }));
			return { tab, health, summary };
		}
		if (tab === 'ledger') {
			const filters = {
				kind: list(url.searchParams.get('kind')),
				source: list(url.searchParams.get('source')),
				clientId: url.searchParams.get('clientId') ?? undefined,
				from,
				to
			};
			const ledger = unwrap(await client.GET('/payments/ledger', { params: { query: { ...filters, cursor, limit: 50 } } }));
			return { tab, health, ledger, filters: { ...filters, cursor: cursor ?? null } };
		}
		if (tab === 'payouts') {
			const payouts = unwrap(await client.GET('/payments/payouts', { params: { query: { cursor, limit: 50 } } }));
			return { tab, health, payouts, cursor: cursor ?? null };
		}
		return { tab, health };
	} catch (err) {
		return handleApiError(event, err);
	}
};
