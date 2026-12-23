// src/routes/auth/invite/[token]/+page.server.ts
import { and, desc, eq, sql } from 'drizzle-orm';
import { fail, redirect } from '@sveltejs/kit';
import db from '$lib/server/database/drizzle.js';
import {
	companyStaffInviteLocations,
	userInviteTable,
	userTable
} from '$lib/server/database/schemas/auth';
import { getClientCompanyById } from '$lib/server/database/queries/clients';
import { clientCompanyTable, clientProfileTable, clientStaffProfileTable } from '$lib/server/database/schemas/client';
import type { RequestEvent } from './$types';
import { USER_ROLES } from '$lib/config/constants';
import { logger } from '$lib/server/logger';
import { isStaffRole } from '$lib/authz';

/** The page renders `message` as HTML (for the sign-in link), so names go in escaped. */
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const SIGN_IN = '<a href="/auth/sign-in" class="underline">sign in</a>';

/** Whether this user already belongs to the company, as its owner or as staff. */
async function belongsToCompany(userId: string, companyId: string): Promise<boolean> {
	const [owner] = await db
		.select({ id: clientCompanyTable.id })
		.from(clientCompanyTable)
		.innerJoin(clientProfileTable, eq(clientProfileTable.id, clientCompanyTable.clientId))
		.where(and(eq(clientCompanyTable.id, companyId), eq(clientProfileTable.userId, userId)))
		.limit(1);
	if (owner) return true;
	const [staff] = await db
		.select({ id: clientStaffProfileTable.id })
		.from(clientStaffProfileTable)
		.where(and(eq(clientStaffProfileTable.companyId, companyId), eq(clientStaffProfileTable.userId, userId)))
		.limit(1);
	return !!staff;
}

export async function load(event: RequestEvent) {
	const token = event.params.token;

	try {
		// Get the invite details
		const [invite] = await db
			.select()
			.from(userInviteTable)
			.where(eq(userInviteTable.token, token));

		if (!invite) {
			// Accepting an invite clears its token, so an accepted invite lands here
			// too: people go back to the invite email to get into the app.
			return {
				status: 'error',
				heading: 'Invitation already used',
				message: `This invitation has already been accepted, or it was withdrawn. If you've set up your account, please ${SIGN_IN}. Otherwise, ask the practice to send you a new invitation.`
			};
		}

		// Check if invite has expired
		if (new Date() > new Date(invite.expiresAt)) {
			return {
				status: 'error',
				heading: 'Invitation Expired',
				message:
					'This invitation has expired. Please contact your administrator for a new invitation.'
			};
		}

		// Check if the email is already registered
		const [existingUser] = await db
			.select({ id: userTable.id, email: userTable.email })
			.from(userTable)
			.where(eq(sql`lower(${userTable.email})`, invite.email.toLowerCase()));

		if (existingUser) {
			const company = invite.companyId ? await getClientCompanyById(invite.companyId).catch(() => null) : null;
			const practice = esc(company?.companyName ?? 'this practice');
			// Usually the practice's own login (or a shared office inbox) was invited.
			if (invite.companyId && (await belongsToCompany(existingUser.id, invite.companyId))) {
				return {
					status: 'error',
					type: 'error',
					heading: 'You already have access',
					message: `${esc(invite.email)} already has access to ${practice}, so there's nothing to accept. Please ${SIGN_IN}.`
				};
			}
			return {
				status: 'error',
				type: 'error',
				heading: 'This email already has an account',
				message: `An account already uses ${esc(invite.email)}, so it can't join ${practice} as a team member. You can ${SIGN_IN} to use that account, or ask ${practice} to invite a different email address.`
			};
		}
		if (invite.companyId && invite.staffRole) {
			// Get the location assignments
			const locationAssignments = await db
				.select()
				.from(companyStaffInviteLocations)
				.where(eq(companyStaffInviteLocations.token, token))
				.orderBy(desc(companyStaffInviteLocations.isPrimary));

			const company = await getClientCompanyById(invite.companyId);

			// Return the invite data to display on the page
			return {
				status: 'success',
				type: 'client',
				invite: {
					email: invite.email,
					company: company.companyName,
					companyId: invite.companyId,
					staffRole: invite.staffRole,
					locations: locationAssignments.map((la) => la.locationId)
				}
			};
		} else {
			return {
				status: 'success',
				type: 'admin',
				invite: {
					email: invite.email,
					invitedRole: invite.invitedRole
				}
			};
		}
	} catch (error) {
		logger.error('auth.invite.load failed', { error, token });
		return {
			status: 'error',
			type: 'error',
			heading: 'Error Processing Invitation',
			message:
				'There was a problem processing your invitation. Please try again or contact support.'
		};
	}
}

export const actions = {
	handleAdminInvite: async (event: RequestEvent) => {
		const token = event.params.token;
		const [invite] = await db
			.select()
			.from(userInviteTable)
			.where(eq(userInviteTable.token, token));
		try {
			if (!invite || new Date() > new Date(invite.expiresAt)) {
				return fail(400, {
					message: 'Invalid or expired invitation'
				});
			}
			// A team invite carries ADMIN or SUPERADMIN, chosen by the super admin
			// who sent it. Anything else on a no-company invite is refused.
			if (!isStaffRole(invite.invitedRole)) {
				return fail(400, { message: 'Invalid or expired invitation' });
			}
			const inviteData = {
				token,
				email: invite.email,
				invitedRole: invite.invitedRole
			};
			event.cookies.set('admin_invite', JSON.stringify(inviteData), {
				path: '/',
				maxAge: 60 * 15, // 15 minutes
				httpOnly: true,
				secure: process.env.NODE_ENV === 'production',
				sameSite: 'lax'
			});
			logger.event('invitation_accepted', {
				distinctId: invite.referrerId ?? 'unknown',
				invite_type: 'admin',
				invited_role: invite.invitedRole
			});
		} catch (error) {
			logger.error('auth.invite.handleAdminInvite failed', { error, token });
			return fail(500, {
				message: 'Error processing invitation. Please try again.'
			});
		}
		// Redirect to registration page
		// The invite travels in the link, not only the 15-minute cookie, so a slow
		// sign-up or a switch of browser can't lose it.
		return redirect(302, `/auth/sign-up?email=${encodeURIComponent(invite.email)}&invite=${encodeURIComponent(token)}`);
	},
	handleClientInvite: async (event: RequestEvent) => {
		const token = event.params.token;
		const [invite] = await db
			.select()
			.from(userInviteTable)
			.where(eq(userInviteTable.token, token));

		try {
			// Get the invite details again (to prevent tampering)

			if (!invite || new Date() > new Date(invite.expiresAt)) {
				return fail(400, {
					message: 'Invalid or expired invitation'
				});
			}

			// Store invite data in session for use during registration
			const locationAssignments = await db
				.select()
				.from(companyStaffInviteLocations)
				.where(eq(companyStaffInviteLocations.token, token))
				.orderBy(desc(companyStaffInviteLocations.isPrimary));

			const inviteData = {
				token,
				email: invite.email,
				companyId: invite.companyId,
				staffRole: invite.staffRole,
				invitedRole: invite.invitedRole,
				locations: locationAssignments.map((la) => la.locationId)
			};

			event.cookies.set('staff_invite', JSON.stringify(inviteData), {
				path: '/',
				maxAge: 60 * 15, // 15 minutes
				httpOnly: true,
				secure: process.env.NODE_ENV === 'production',
				sameSite: 'lax'
			});

			logger.event('invitation_accepted', {
				distinctId: invite.referrerId ?? 'unknown',
				invite_type: 'client_staff',
				invited_role: invite.invitedRole,
				staff_role: invite.staffRole,
				company_id: invite.companyId,
				location_count: locationAssignments.length
			});
		} catch (error) {
			logger.error('auth.invite.handleClientInvite failed', { error, token });
			return fail(500, {
				message: 'Error processing invitation. Please try again.'
			});
		}
		// Redirect to registration page
		// The invite travels in the link, not only the 15-minute cookie, so a slow
		// sign-up or a switch of browser can't lose it.
		return redirect(302, `/auth/sign-up?email=${encodeURIComponent(invite.email)}&invite=${encodeURIComponent(token)}`);
	}
};
