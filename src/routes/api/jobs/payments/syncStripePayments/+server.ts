import { json, type RequestHandler } from '@sveltejs/kit';
import { CRON_SECRET } from '$env/static/private';
import { verifyJobRequest } from '$lib/server/jobs/sign';
import { serviceApi, unwrap } from '$lib/server/api';
import { logger } from '$lib/server/logger';

/** Hourly: platform-api re-reads from Stripe whatever can still change (open invoices, recent payouts, settled funds, failed webhook events). Never emails. The work (and its lock) is in platform-api; this is the cron shell. */
export const POST: RequestHandler = async ({ request }) => {
	const verified = verifyJobRequest(request.headers, 'syncStripePayments', CRON_SECRET);
	if (!verified.ok) return new Response(`Unauthorized: ${verified.reason}`, { status: 401 });
	const requestId = request.headers.get('x-request-id');
	try {
		const run = unwrap(await serviceApi(requestId, { timeoutMs: 5 * 60_000 }).POST('/payments/jobs/sync'));
		logger.event('cron_syncStripePayments_completed', { ...run, failures: run.failures.length });
		return json({ success: true, ...run });
	} catch (error) {
		logger.error('syncStripePayments job failed', { error });
		return new Response('Internal Server Error', { status: 500 });
	}
};
