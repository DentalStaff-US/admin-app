import { fail, redirect } from '@sveltejs/kit';
import { REF_COOKIE_NAME, parseRefCookie } from '$lib/server/affiliate/cookie';
import {
	ENTERED_REFERRAL_NOT_FOUND,
	UNMATCHED_REFERRAL_MESSAGE,
	noteUnmatchedReferral,
	resolveReferralForSignup
} from '$lib/server/affiliate/signup';
import { applyAttribution } from '$lib/server/database/queries/affiliates';
import { setFlash } from 'sveltekit-flash-message/server';
import { setError, superValidate } from 'sveltekit-superforms/server';
import { auth } from '$lib/server/auth';
import { APIError } from 'better-auth/api';

import { signUpSchema } from '$lib/config/zod-schemas';
import db from '$lib/server/database/drizzle';
import { desc, eq } from 'drizzle-orm';
import {
	companyStaffInviteLocations,
	userInviteTable,
	userTable
} from '$lib/server/database/schemas/auth';
import {
	clientStaffLocationTable,
	clientStaffProfileTable
} from '$lib/server/database/schemas/client.js';
import { getClientIdByCompanyId } from '$lib/server/database/queries/clients.js';
import type { PageServerLoad, RequestEvent } from './$types';
import { getUserTimezone } from '$lib/_helpers/UTCTimezoneUtils';
import { USER_ROLES } from '$lib/config/constants';
import { logger } from '$lib/server/logger';

/** `?invite=<token>`; the legacy `?invite=true` carries no token (the cookie does). */
function inviteTokenFrom(param: string | null): string | null {
	return param && param !== 'true' && /^[A-Za-z0-9-]{16,128}$/.test(param) ? param : null;
}

/** `?invite=<token>`; the legacy `?invite=true` carries no token (the cookie does). */
function inviteTokenFrom(param: string | null): string | null {
	return param && param !== 'true' && /^[A-Za-z0-9-]{16,128}$/.test(param) ? param : null;
}

export const load: PageServerLoad = async (event) => {
	if (event.locals.user) {
		redirect(302, '/dashboard');
	}

	const queryParams = event.url.searchParams;
	const email = queryParams.get('email');
	const inviteParam = queryParams.get('invite');
	const inviteToken = inviteTokenFrom(inviteParam);

	const form = await superValidate(event, signUpSchema);

	if (inviteToken) {
		// A dead invite goes back to the invite page, which says why (used, withdrawn, expired).
		const [row] = await db
			.select({ email: userInviteTable.email, expiresAt: userInviteTable.expiresAt })
			.from(userInviteTable)
			.where(eq(userInviteTable.token, inviteToken))
			.limit(1);
		if (!row || new Date() > new Date(row.expiresAt)) redirect(303, `/auth/invite/${encodeURIComponent(inviteToken)}`);
		form.data.email = row.email;
	} else if (email && inviteParam) {
		form.data.email = email;
	}

	return {
		signupForm: form,
		// Invited staff, and anyone who arrived on a referral link, don't get the
		// optional "Referral code or partner's email" field.
		askReferral:
			!inviteParam && !queryParams.has('ref') && parseRefCookie(event.cookies.get(REF_COOKIE_NAME)) === null
	};
};

export const actions = {
	default: async (event: RequestEvent) => {
		const form = await superValidate(event, signUpSchema);

		if (!form.valid) {
			return fail(400, {
				form
			});
		}

		try {
			let inviteData: {
				token: string;
				email: string;
				invitedRole: string;
				companyId: string | null;
				staffRole: string | null;
				locations: string[];
			} | null = null;

			// The invite comes from the link (?invite=<token>), falling back to the
			// cookie the invite page sets (admin precedence) for links sent before.
			const staffInviteCookie = event.cookies.get('staff_invite');
			const adminInviteCookie = event.cookies.get('admin_invite');
			const inviteParam = event.url.searchParams.get('invite');
			let cookieToken: string | null = null;
			try {
				const raw = adminInviteCookie ?? staffInviteCookie;
				cookieToken = raw ? (String(JSON.parse(raw)?.token ?? '') || null) : null;
			} catch {
				cookieToken = null;
			}
			const token = inviteTokenFrom(inviteParam) ?? cookieToken;

			// Arrived from an invite but it can't be found: never fall through to
			// creating a practice-owner account instead of a team member.
			if (!token && inviteParam) {
				const message = "We couldn't find your invitation. Please open the link in your invitation email again.";
				setFlash({ type: 'error', message }, event);
				return setError(form, 'email', message);
			}

			// The role, practice and locations always come from the invite row,
			// never the request, so a forged link or cookie can't grant anything.
			if (token) {
				const [row] = await db
					.select({
						email: userInviteTable.email,
						invitedRole: userInviteTable.invitedRole,
						companyId: userInviteTable.companyId,
						staffRole: userInviteTable.staffRole,
						expiresAt: userInviteTable.expiresAt
					})
					.from(userInviteTable)
					.where(eq(userInviteTable.token, token))
					.limit(1);
				if (!row || new Date() > new Date(row.expiresAt)) {
					setFlash({ type: 'error', message: 'This invitation has already been used or has expired.' }, event);
					return setError(form, 'email', 'This invitation has already been used or has expired.');
				}
				if (row.email.toLowerCase() !== form.data.email.toLowerCase()) {
					setFlash({ type: 'error', message: 'The email address does not match the invitation.' }, event);
					return setError(form, 'email', 'Please use the email address from your invitation.');
				}
				const granted = await db
					.select({ locationId: companyStaffInviteLocations.locationId })
					.from(companyStaffInviteLocations)
					.where(eq(companyStaffInviteLocations.token, token))
					.orderBy(desc(companyStaffInviteLocations.isPrimary));
				inviteData = {
					token,
					email: row.email,
					invitedRole: row.invitedRole,
					companyId: row.companyId,
					staffRole: row.staffRole,
					locations: granted.map((g) => g.locationId)
				};
			}

			const email = form.data.email.toLowerCase();
			// Invited users get their invited role + are auto-verified (they arrived
			// via an email link) and skip onboarding; everyone else is a CLIENT.
			const role = inviteData ? inviteData.invitedRole : USER_ROLES.CLIENT;
			const verified = Boolean(inviteData);
			const completedOnboarding = Boolean(inviteData);

			// Create the user + credential account + session via Better Auth.
			// The custom Argon2id hasher in auth.ts is used for the password.
			// sveltekitCookies sets the session cookie automatically.
			const signUpResult = await auth.api.signUpEmail({
				headers: event.request.headers,
				body: {
					email,
					password: form.data.password,
					name: `${form.data.firstName} ${form.data.lastName}`.trim(),
					firstName: form.data.firstName,
					lastName: form.data.lastName
				}
			});

			const newUserId = signUpResult.user.id;

			// Resolve the affiliate referral before opening the transaction — the
			// decision needs DB reads, but the WRITE belongs inside the transaction
			// below so a user is either fully set up and attributed, or neither.
			const referral = await resolveReferralForSignup({
				cookieValue: event.cookies.get(REF_COOKIE_NAME),
				urlCode: event.url.searchParams.get('ref'),
				enteredReferral: form.data.referralCode,
				hasInvite: Boolean(inviteData),
				signupUserId: newUserId,
				signupEmail: email,
				signupRole: role
			});

			// Apply the fields Better Auth signUp can't set directly (role is
			// admin-plane; verified/onboarding are input:false), plus invite setup.
			await db.transaction(async (tx) => {
				await tx
					.update(userTable)
					.set({
						role,
						verified,
						completedOnboarding,
						timezone: getUserTimezone(),
						updatedAt: new Date()
					})
					.where(eq(userTable.id, newUserId));

				if (inviteData) {
					if (inviteData.invitedRole === USER_ROLES.CLIENT_STAFF) {
						const { companyId, staffRole } = inviteData;
						if (!companyId || !staffRole) throw new Error('Staff invite has no practice or staff role');
						const clientId = await getClientIdByCompanyId(companyId);
						if (!clientId) {
							throw new Error(`No client found for company ID: ${companyId}`);
						}

						const [staffProfile] = await tx
							.insert(clientStaffProfileTable)
							.values({
								id: crypto.randomUUID(),
								userId: newUserId,
								companyId,
								clientId: clientId,
								staffRole: staffRole as typeof clientStaffProfileTable.$inferInsert.staffRole
							})
							.returning();

						if (inviteData.locations.length) await tx.insert(clientStaffLocationTable).values(
							inviteData.locations.map((locationId: string, i: number) => ({
								id: crypto.randomUUID(),
								companyId,
								staffId: staffProfile.id,
								locationId,
								isPrimary: i === 0
							}))
						);

						await tx
							.update(companyStaffInviteLocations)
							.set({ token: null })
							.where(eq(companyStaffInviteLocations.token, inviteData.token));
					}
					// Mark the invite as used.
					await tx
						.update(userInviteTable)
						.set({ token: null })
						.where(eq(userInviteTable.token, inviteData.token));
				}

				await applyAttribution(referral, { referredUserId: newUserId, referredRole: role }, tx);
			});

			const referralUnmatched = referral.action === 'SKIP' && referral.reason === ENTERED_REFERRAL_NOT_FOUND;
			if (referralUnmatched) await noteUnmatchedReferral(newUserId, form.data.referralCode ?? '');

			// Clear invite cookies.
			if (staffInviteCookie) event.cookies.delete('staff_invite', { path: '/' });
			if (adminInviteCookie) event.cookies.delete('admin_invite', { path: '/' });
			// The referral is permanent in the DB now; the cookie has done its job.
			event.cookies.delete(REF_COOKIE_NAME, { path: '/' });

			logger.event('user_signed_up', {
				distinctId: newUserId,
				role,
				via_invite: Boolean(inviteData),
				invited_role: inviteData?.invitedRole ?? null,
				$set: { role }
			});

			if (inviteData) {
				setFlash(
					{ type: 'success', message: 'Account created successfully. Welcome to the team!' },
					event
				);
			} else {
				// Non-invited users must verify their email — Better Auth issues the
				// link via the sendVerificationEmail callback in auth.ts.
				try {
					await auth.api.sendVerificationEmail({
						headers: event.request.headers,
						body: { email, callbackURL: '/auth/verify/success' }
					});
				} catch (err) {
					logger.error('verification email send failed at signup', {
						error: err,
						distinctId: newUserId,
						email
					});
				}
				setFlash(
					{
						type: 'success',
						message: `Account created. Please check your email to verify your account.${referralUnmatched ? ` ${UNMATCHED_REFERRAL_MESSAGE}` : ''}`
					},
					event
				);
			}
		} catch (e) {
			// Better Auth surfaces duplicate email / weak password as APIError.
			if (e instanceof APIError) {
				logger.error('auth.sign-up failed', { error: e.message, email: form.data.email });
				return setError(form, 'email', 'A user with that email already exists.');
			}
			logger.error('auth.sign-up failed', { error: e, email: form.data.email });
			setFlash({ type: 'error', message: 'Account was not able to be created.' }, event);
			return setError(form, 'email', 'A user with that email already exists.');
		}
		return { form };
	}
};
