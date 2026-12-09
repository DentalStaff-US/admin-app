import { error, redirect } from '@sveltejs/kit';
import { can } from '$lib/authz';
import { checkIsAdmin } from '$lib/_helpers/checkIsAdmin';

/** Staff who can see money (ADMIN view-only, SUPERADMIN); marking needs wages.markPaid. */
export function requireWagesViewer(user: App.Locals['user']) {
	if (!user) redirect(302, '/auth/sign-in');
	if (!checkIsAdmin(user.role) || !can(user, 'invoices.read')) error(403, 'Not authorized');
	return { user, canMark: can(user, 'wages.markPaid') };
}
