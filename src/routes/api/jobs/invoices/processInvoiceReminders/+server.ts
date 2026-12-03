import { json, type RequestHandler } from '@sveltejs/kit';
import { CRON_SECRET } from '$env/static/private';
import { verifyJobRequest } from '$lib/server/jobs/sign';
import { tryWithAdvisoryLock } from '$lib/server/jobs/withAdvisoryLock';
import { sendOverdueInvoiceReminders } from '$lib/server/invoices/overdueReminders';
import { logger } from '$lib/server/logger';

export const POST: RequestHandler = async ({ request }) => {
	const verified = verifyJobRequest(request.headers, 'processInvoiceReminders', CRON_SECRET);
	if (!verified.ok) {
		return new Response(`Unauthorized: ${verified.reason}`, { status: 401 });
	}
	try {
		const run = await tryWithAdvisoryLock('job:processInvoiceReminders', () =>
			sendOverdueInvoiceReminders()
		);
		if (!run) return json({ success: true, skipped: 'already running' });

		logger.event('cron_processInvoiceReminders_completed', {
			overdue_count: run.overdue,
			notified: run.notified,
			skipped: run.skipped,
			failure_count: run.failures.length
		});
		return json({ success: true, ...run });
	} catch (error) {
		logger.error('processInvoiceReminders job failed', { error });
		return new Response('Internal Server Error', { status: 500 });
	}
};
