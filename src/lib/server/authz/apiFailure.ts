import { fail } from '@sveltejs/kit';
import { ApiError } from '$lib/server/api';

/** A failed API call → a form failure the permission screens can show. */
export function apiFailure(err: unknown, fallback = 'That change didn’t save. Try again.') {
	if (err instanceof ApiError) {
		if (err.status === 403) return fail(403, { message: 'You don’t have permission to make that change.' });
		if (err.status >= 400 && err.status < 500) return fail(err.status, { message: err.message || fallback });
		console.error('[permissions] API error', err.code, err.requestId);
		return fail(502, { message: fallback });
	}
	console.error('[permissions] platform-api unreachable', err);
	return fail(503, { message: 'The permissions service isn’t reachable right now. Try again in a minute.' });
}
