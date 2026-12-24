import { api, handleApiError, unwrap } from '$lib/server/api';
import { requireWagesViewer } from '../../wages/access';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	requireWagesViewer(event.locals.user);
	try {
		const detail = unwrap(await api(event, 'admin').GET('/payments/payouts/{payoutId}', { params: { path: { payoutId: event.params.payoutId } } }));
		return { detail };
	} catch (err) {
		return handleApiError(event, err);
	}
};
