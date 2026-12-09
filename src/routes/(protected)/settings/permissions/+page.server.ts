import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { USER_ROLES } from '$lib/config/constants';
import { PARTNER_PORTAL_URL } from '$lib/config/portal';
import { getAffiliateSettingsStatus } from '$lib/server/affiliate/status';
import { api, unwrap } from '$lib/server/api';
import { apiFailure } from '$lib/server/authz/apiFailure';
import { parseChangeForm } from '$lib/server/authz/changeForm';
import {
	getAllClientStaffProfiles,
	getClientCompanyByClientId,
	getClientProfileByStaffUserId,
	getClientProfilebyUserId,
	getClientStaffProfilebyUserId
} from '$lib/server/database/queries/clients';

/**
 * Practice settings › Staff permissions: what the practice's staff roles, or one
 * staff member, may do. Practice owners and practice admins only (same rule as
 * Team). The API enforces who may change what; this page only shows it.
 */
async function practiceOf(user: NonNullable<App.Locals['user']>) {
	if (user.role !== USER_ROLES.CLIENT && user.role !== USER_ROLES.CLIENT_STAFF) return null;
	const staffProfile = user.role === USER_ROLES.CLIENT_STAFF ? await getClientStaffProfilebyUserId(user.id) : null;
	if (user.role === USER_ROLES.CLIENT_STAFF && staffProfile?.staffRole !== 'CLIENT_ADMIN') return null;
	const clientProfile = user.role === USER_ROLES.CLIENT ? await getClientProfilebyUserId(user.id) : await getClientProfileByStaffUserId(user.id);
	const company = clientProfile?.id ? await getClientCompanyByClientId(clientProfile.id) : null;
	return company ?? null;
}

export const load = async (event) => {
	const user = event.locals.user;
	if (!user) redirect(302, '/auth/sign-in');
	const company = await practiceOf(user);
	if (!company) redirect(302, '/settings');

	const members = (await getAllClientStaffProfiles(company.id))
		.filter((row) => row.user.id !== user.id)
		.map((row) => ({
			userId: row.user.id,
			name: [row.user.firstName, row.user.lastName].filter(Boolean).join(' ') || row.user.email,
			email: row.user.email,
			staffRole: row.profile.staffRole ?? null
		}));

	const affiliateStatus = await getAffiliateSettingsStatus(user.id, user.role, PARTNER_PORTAL_URL).catch(() => null);
	const base = {
		members,
		isOfficeAdmin: true,
		affiliateVisible: Boolean(affiliateStatus?.programEnabled && affiliateStatus?.eligible)
	};

	try {
		const client = api(event, 'practice');
		const { items: roles } = unwrap(await client.GET('/access/staff-roles'));
		const member = members.find((m) => m.userId === event.url.searchParams.get('member')) ?? null;
		const memberPermissions = member
			? unwrap(await client.GET('/access/staff/{userId}/permissions', { params: { path: { userId: member.userId } } }))
			: null;
		const selected = roles.find((r) => r.roleKey === event.url.searchParams.get('role')) ?? roles[0];
		return { ...base, roles, selectedKey: selected?.roleKey ?? null, member, memberPermissions, unavailable: false };
	} catch (err) {
		console.error('[staff permissions] could not load from platform-api', err);
		return { ...base, roles: [], selectedKey: null, member: null, memberPermissions: null, unavailable: true };
	}
};

async function change(event: RequestEvent, kind: 'rule' | 'override') {
	const user = event.locals.user;
	if (!user || !(await practiceOf(user))) return fail(403, { message: 'Only the practice owner or a practice admin can change staff permissions.' });

	const form = await event.request.formData();
	const parsed = parseChangeForm(form, { withExpiry: kind === 'override' });
	if (!parsed.ok) return fail(400, { message: parsed.message });
	const { permission, effect, reason, expiresAt } = parsed.change;

	try {
		const client = api(event, 'practice');
		if (kind === 'rule') {
			const roleKey = String(form.get('roleKey') ?? '');
			unwrap(await client.PUT('/access/staff-roles/{roleKey}/permissions/{permission}', { params: { path: { roleKey, permission } }, body: { effect, reason } }));
		} else {
			const userId = String(form.get('userId') ?? '');
			unwrap(await client.PUT('/access/staff/{userId}/permissions/{permission}', { params: { path: { userId, permission } }, body: { effect, reason, expiresAt } }));
		}
	} catch (err) {
		return apiFailure(err);
	}
	return { success: true };
}

export const actions = {
	setRule: (event) => change(event, 'rule'),
	setOverride: (event) => change(event, 'override')
};
