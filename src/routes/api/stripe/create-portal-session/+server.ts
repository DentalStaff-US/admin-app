import type { RequestHandler } from './$types';
import { json, error } from '@sveltejs/kit';
import { USER_ROLES } from '$lib/config/constants';
import { logger } from '$lib/server/logger';
import { api, ApiError, unwrap } from '$lib/server/api';

/** The Stripe billing portal for the signed-in practice, via platform-api. */
export const POST: RequestHandler = async (event) => {
	const user = event.locals.user;
	if (!user) throw error(401, 'Unauthorized');
	if (user.role !== USER_ROLES.CLIENT && user.role !== USER_ROLES.CLIENT_STAFF) {
		throw error(403, 'Only clients can manage billing');
	}
	try {
		const r = unwrap(await api(event, 'practice').POST('/payments/billing/portal-session'));
		return json({ url: r.url });
	} catch (err) {
		logger.error('stripe billing portal session creation failed', { error: err, distinctId: user.id });
		if (err instanceof ApiError && err.status === 409) throw error(400, 'No Stripe customer ID found');
		if (err instanceof ApiError && err.status === 403) throw error(403, 'Only the practice owner or a practice admin can manage billing');
		throw error(500, 'Error creating portal session');
	}
};
