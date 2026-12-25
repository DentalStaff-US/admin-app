import { json, type RequestHandler } from '@sveltejs/kit';
import { CRON_SECRET } from '$env/static/private';
import { verifyJobRequest } from '$lib/server/jobs/sign';
import { tryWithAdvisoryLock } from '$lib/server/jobs/withAdvisoryLock';
import { drainAdminOutbox } from '$lib/server/outbox/adminConsumer';
import { logger } from '$lib/server/logger';

/** Every minute: deliver the side effects platform-api queued for this app (emails, commission, requisition status). */
export const POST: RequestHandler = async ({ request }) => {
	const verified = verifyJobRequest(request.headers, 'drainAdminOutbox', CRON_SECRET);
	if (!verified.ok) return new Response(`Unauthorized: ${verified.reason}`, { status: 401 });
	try {
		const run = await tryWithAdvisoryLock('job:drainAdminOutbox', () => drainAdminOutbox());
		if (!run) return json({ success: true, skipped: 'already running' });
		if (run.delivered || run.failed || run.dead) logger.info('admin outbox drained', run);
		return json({ success: true, ...run });
	} catch (error) {
		logger.error('drainAdminOutbox job failed', { error });
		return new Response('Internal Server Error', { status: 500 });
	}
};
