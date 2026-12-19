import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { USER_ROLES } from '$lib/config/constants';
import { logger } from '$lib/server/logger';
import { api, ApiError, unwrap } from '$lib/server/api';

/**
 * A practice opening Stripe Checkout to save (or, with `intent: 'replace'`,
 * change) its card or bank account. platform-api does the Stripe work
 * (/v1/practice/payments/billing/setup-session); this keeps the URL the UI
 * already posts to.
 */
export const POST: RequestHandler = async (event) => {
	const user = event.locals.user;
	if (!user) throw error(401, 'Unauthorized');
	if (user.role !== USER_ROLES.CLIENT && user.role !== USER_ROLES.CLIENT_STAFF) {
		throw error(403, 'Only clients can set up their own billing');
	}

	let replace = false;
	try {
		const body = await event.request.clone().json();
		replace = body?.intent === 'replace';
	} catch {
		// No body — a first-time setup.
	}

	try {
		const r = unwrap(await api(event, 'practice').POST('/payments/billing/setup-session', { body: { intent: replace ? 'replace' : 'setup' } }));
		if (r.alreadySetUp || !r.url) return json({ alreadySetUp: true, message: 'Billing is already set up.' });
		return json({ url: r.url });
	} catch (err) {
		logger.error('stripe setup-customer-self failed', { error: err, distinctId: user.id });
		if (err instanceof ApiError && err.status === 403) throw error(403, 'Only the practice owner or a practice admin can set up billing');
		throw error(500, 'Failed to create setup session');
	}
};
