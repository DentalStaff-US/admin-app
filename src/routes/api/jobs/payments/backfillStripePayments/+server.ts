import { json, type RequestHandler } from '@sveltejs/kit';
import { CRON_SECRET } from '$env/static/private';
import { verifyJobRequest } from '$lib/server/jobs/sign';
import { serviceApi, unwrap } from '$lib/server/api';
import { logger } from '$lib/server/logger';

/** Manual (npm run job -- backfillStripePayments), after migration 0075+: pulls payment history from Stripe into invoice_payments, resumable. Run until done is true. Never emails. The work (and its lock) is in platform-api; this is the cron shell. */
export const POST: RequestHandler = async ({ request }) => {
	const verified = verifyJobRequest(request.headers, 'backfillStripePayments', CRON_SECRET);
	if (!verified.ok) return new Response(`Unauthorized: ${verified.reason}`, { status: 401 });
	const requestId = request.headers.get('x-request-id');
	try {
		const run = unwrap(await serviceApi(requestId, { timeoutMs: 9 * 60_000 }).POST('/payments/jobs/backfill', { params: { query: { budgetSeconds: 480 } } }));
		logger.event('cron_backfillStripePayments_completed', { ...run, failures: run.failures.length });
		return json({ success: true, ...run });
	} catch (error) {
		logger.error('backfillStripePayments job failed', { error });
		return new Response('Internal Server Error', { status: 500 });
	}
};
