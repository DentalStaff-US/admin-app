import { fail, redirect } from '@sveltejs/kit';
import { apiNameOf, can, ALL_PERMISSIONS } from '$lib/authz';
import { api, unwrap } from '$lib/server/api';
import { apiFailure } from '$lib/server/authz/apiFailure';
import { parseChangeForm } from '$lib/server/authz/changeForm';
import { forgetAdminPermissions } from '$lib/server/authz/effective';

/** API names this app checks today; the rest apply as areas move to the API. */
const IN_USE = ALL_PERMISSIONS.map(apiNameOf);

export const load = async (event) => {
	const user = event.locals.user;
	if (!user) redirect(302, '/auth/sign-in');
	if (!can(user, 'roles.manage')) redirect(302, '/admin/menu');

	try {
		const { items } = unwrap(await api(event, 'admin').GET('/access/roles'));
		const selected = items.find((r) => r.roleKey === event.url.searchParams.get('role')) ?? items.find((r) => r.roleKey === 'ADMIN') ?? items[0];
		return { roles: items, selectedKey: selected?.roleKey ?? null, inUse: IN_USE, unavailable: false };
	} catch (err) {
		console.error('[roles] could not load from platform-api', err);
		return { roles: [], selectedKey: null, inUse: IN_USE, unavailable: true };
	}
};

export const actions = {
	setRule: async (event) => {
		const user = event.locals.user;
		if (!user || !can(user, 'roles.manage')) return fail(403, { message: 'Only a super admin can change what roles may do.' });

		const form = await event.request.formData();
		const roleKey = String(form.get('roleKey') ?? '');
		const parsed = parseChangeForm(form);
		if (!parsed.ok) return fail(400, { message: parsed.message });
		const { permission, effect, reason } = parsed.change;

		try {
			unwrap(
				await api(event, 'admin').PUT('/access/roles/{roleKey}/permissions/{permission}', {
					params: { path: { roleKey, permission } },
					body: { effect, reason }
				})
			);
		} catch (err) {
			return apiFailure(err);
		}
		// A role rule changes every ADMIN's permissions: drop them all from the cache.
		forgetAdminPermissions();
		return { success: true };
	}
};
