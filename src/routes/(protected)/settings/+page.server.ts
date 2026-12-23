import { PARTNER_PORTAL_URL } from '$lib/config/portal';
import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { getAffiliateSettingsStatus } from '$lib/server/affiliate/status';
import { getClientSignatureViews, latestPerKind } from '$lib/server/signatures/view';
import { setError, superValidate, message } from 'sveltekit-superforms/server';
import { setFlash } from 'sveltekit-flash-message/server';
import { auth } from '$lib/server/auth';
import { changePassword } from '$lib/server/accounts/changePassword';
import {
	billingContactSchema,
	clientCompanySchema,
	clientProfileSchema,
	userSchema,
	userUpdatePasswordSchema
} from '$lib/config/zod-schemas';
import { updateUser } from '$lib/server/database/queries/users';
import { USER_ROLES } from '$lib/config/constants.js';
import {
	deleteClientDocument,
	getAllClientLocationsByCompanyId,
	getAllClientStaffProfiles,
	getClientCompanyByClientId,
	getClientDocuments,
	getClientProfileByStaffUserId,
	getClientProfilebyUserId,
	getClientStaffProfilebyClientId,
	getClientStaffProfilebyUserId,
	getPendingInvitesForCompany,
	getStaffLocationsWithMeta,
	inviteStaffUsersToAccount,
	emailsWithAccounts,
	existingAccountInviteMessage,
	resendInvite,
	revokeInvite,
	setStaffLocations,
	updateClientCompany,
	updateClientProfile,
	uploadClientDocument
} from '$lib/server/database/queries/clients.js';
import { getClientBillingInfo } from '$lib/server/database/queries/billing.js';
import db from '$lib/server/database/drizzle.js';
import { eq } from 'drizzle-orm';
import {
	clientCompanyTable,
	clientDocumentUploadsTable
} from '$lib/server/database/schemas/client.js';
import { EmailService } from '$lib/server/email/emailService';
import { syncStripeCustomerBillingEmail } from '$lib/server/billing/recipients';
import { z } from 'zod';
import { hasTypedConfirmation } from '$lib/server/confirmation';
import { newStaffInvitesSchema } from '$lib/features/settings/server/team';
import { resolveInviteLocations } from '$features/people/inviteLocations';
import { checkIsAdmin } from '$lib/_helpers/checkIsAdmin';

const avatarUrlSchema = z.object({ url: z.string(), isForUser: z.boolean().default(true) });
const userProfileSchema = userSchema.pick({
	firstName: true,
	lastName: true,
	email: true
});

export async function load(event) {
	const user = event.locals.user;

	if (!user) {
		return fail(400, {
			error: 'You must be signed in to view this page.'
		});
	}
	if (checkIsAdmin(user.role)) {
		const userProfileForm = await superValidate(event, userProfileSchema);
		const passwordForm = await superValidate(event, userUpdatePasswordSchema);
		const avatarForm = await superValidate(event, avatarUrlSchema);

		userProfileForm.data = {
			firstName: user.firstName,
			lastName: user.lastName,
			email: user.email
		};
		return {
			user,
			passwordForm,
			userProfileForm,
			avatarForm
		};
	}

	if (user.role === USER_ROLES.CLIENT || user.role === USER_ROLES.CLIENT_STAFF) {
		const clientProfile =
			user.role === USER_ROLES.CLIENT
				? await getClientProfilebyUserId(user.id)
				: await getClientProfileByStaffUserId(user.id);
		const clientCompany = await getClientCompanyByClientId(clientProfile?.id);
		const staffProfile =
			user.role === USER_ROLES.CLIENT_STAFF ? await getClientStaffProfilebyUserId(user.id) : null;

		let billingInfo = null;
		if (user.role === USER_ROLES.CLIENT) {
			try {
				billingInfo = await getClientBillingInfo(clientProfile?.id);
			} catch (err) {
				console.error('Error fetching billing info:', err);
			}
		}
		const hasAdminRights =
			user.role === USER_ROLES.CLIENT || staffProfile?.staffRole === 'CLIENT_ADMIN';

		const staff = hasAdminRights ? await getAllClientStaffProfiles(clientCompany.id) : null;
		const companyLocations = hasAdminRights
			? await getAllClientLocationsByCompanyId(clientCompany.id)
			: [];
		const pendingInvites = hasAdminRights
			? await getPendingInvitesForCompany(clientCompany.id)
			: [];
		const staffWithLocations =
			hasAdminRights && staff
				? await Promise.all(
						staff.map(async (member) => {
							const assignments = await getStaffLocationsWithMeta(member.profile.id);
							return {
								...member,
								locationAssignments: assignments.map((a) => ({
									locationId: a.locationId,
									isPrimary: !!a.isPrimary,
									locationName: a.locationName
								}))
							};
						})
					)
				: staff;

		const avatarForm = await superValidate(event, avatarUrlSchema);
		const profileForm = await superValidate(event, clientProfileSchema);
		const companyForm = await superValidate(event, clientCompanySchema);
		const userProfileForm = await superValidate(event, userProfileSchema);
		const subscriptionForm = null;
		const passwordForm = await superValidate(event, userUpdatePasswordSchema);
		const billingContactForm = await superValidate(event, billingContactSchema);

		const documents = await getClientDocuments(clientProfile?.id);
		// Agreements are signed by the client owner, so only they see the panel.
		const signatureRequests =
			user.role === USER_ROLES.CLIENT
				? latestPerKind(
						await getClientSignatureViews(clientProfile?.id, { userId: user.id, isAdmin: false })
					)
				: [];

		userProfileForm.data = {
			firstName: user.firstName,
			lastName: user.lastName,
			email: user.email
		};
		profileForm.data = {
			cell_phone: clientProfile?.cellPhone
		};
		companyForm.data = {
			companyName: clientCompany.companyName as string,
			companyDescription: clientCompany.companyDescription as string,
			companyLogo: clientCompany.companyLogo as string,
			baseLocation: clientCompany.baseLocation as string,
			website: clientCompany.website ?? '',
			operatingHours: JSON.stringify(clientCompany.operatingHours)
		};
		billingContactForm.data = {
			billingEmail: clientCompany.billingEmail ?? '',
			billingContactName: clientCompany.billingContactName ?? '',
			billingStreetOne: clientCompany.billingStreetOne ?? '',
			billingStreetTwo: clientCompany.billingStreetTwo ?? '',
			billingCity: clientCompany.billingCity ?? '',
			billingState: clientCompany.billingState ?? '',
			billingZipcode: clientCompany.billingZipcode ?? ''
		};

		// Affiliate card data — status and link only; everything else is in the
		// portal. Never throws: a settings page must not fail over this.
		const affiliateStatus = await getAffiliateSettingsStatus(
			user.id,
			user.role,
			PARTNER_PORTAL_URL
		).catch(() => ({ programEnabled: false, eligible: false, enrolled: false }));

		return {
			user,
			affiliateStatus,
			partnerPortalUrl: '/affiliate-portal',
			billingContactForm,
			profile: clientProfile,
			company: clientCompany,
			profileForm,
			companyForm,
			userProfileForm,
			subscriptionForm,
			passwordForm,
			billingInfo,
			staffProfile,
			hasAdminRights,
			staff: staffWithLocations,
			companyLocations,
			pendingInvites,
			avatarForm,
			documents: documents || [],
			signatureRequests
		};
	}
}

export const actions = {
	avatarUpload: async (event: RequestEvent) => {
		const { locals } = event;
		const { user } = locals;

		if (!user) {
			redirect(302, '/sign-in');
		}

		const form = await superValidate(event, avatarUrlSchema);

		if (!form.valid) {
			return fail(400, { form });
		}

		const url = form.data.url;
		const isForUser = form.data.isForUser;
		console.log({ urlOnServer: url, isForUser });

		// update user profile or company logo based on isForUser flag

		try {
			if (isForUser) {
				console.log('updating user avatar');
				const result = await updateUser(user.id, { avatarUrl: url });
			} else {
				let clientId;

				if (user.role === USER_ROLES.CLIENT) {
					const clientProfile = await getClientProfilebyUserId(user.id);
					clientId = clientProfile.id;
				} else {
					const staffProfile = await getClientStaffProfilebyUserId(user.id);
					clientId = staffProfile.clientId;
				}
				const company = await getClientCompanyByClientId(clientId);
				if (!company) {
					throw new Error('Company not found for user');
				}
				// update company logo
				await updateClientCompany(company.id, { companyLogo: url });
			}
			setFlash({ type: 'success', message: 'Avatar updated Successfully' }, event);
			return message(form, 'Avatar updated Successfully');
		} catch (err) {
			console.error(err);
			setFlash({ type: 'error', message: 'Failed to update profile.' }, event);
			setError(form, 'Something went wrong');
		}
	},
	updatePassword: async (event) => {
		const user = event.locals.user;
		const form = await superValidate(event, userUpdatePasswordSchema);

		if (!form.valid || !user) {
			return fail(400, {
				form
			});
		}

		if (form.data.newPassword !== form.data.confirmPassword) return fail(400, { form });

		// Through Better Auth (the account table, where sign-in reads it). Writing
		// users.password here was a pre-Better Auth leftover: the change
		// "succeeded" but sign-in kept the old password.
		const result = await changePassword(auth.api, event.request.headers, form.data.password, form.data.newPassword);
		if (!result.ok) {
			if (result.reason === 'invalid-current') {
				setFlash({ type: 'error', message: 'Invalid Password.' }, event);
				return setError(form, 'Current password is invalid.');
			}
			if (result.reason === 'length') {
				return setError(form, 'newPassword', 'The new password must be between 8 and 128 characters.');
			}
			return setError(form, 'There was a problem changing your password. Please contact support if you need further help.');
		}
		setFlash({ type: 'success', message: 'Password update successful.' }, event);
	},
	updateUser: async (event) => {
		const user = event.locals.user;
		const formData = await event.request.formData();
		const userForm = await superValidate(formData, userProfileSchema);
		const clientForm = await superValidate(formData, clientProfileSchema);

		if (!userForm.valid || !user) {
			return fail(400, {
				form: userForm
			});
		}

		const emailService = new EmailService();

		//add user to db
		try {
			const user = event.locals.user;
			if (user) {
				await updateUser(user.id, {
					firstName: userForm.data.firstName,
					lastName: userForm.data.lastName,
					email: userForm.data.email
				});
				const clientProfile =
					user.role === USER_ROLES.CLIENT
						? await getClientProfilebyUserId(user.id)
						: await getClientProfileByStaffUserId(user.id);
				if (clientProfile) {
					await updateClientProfile(clientProfile?.id, {
						cellPhone: clientForm.data.cell_phone
					});
				}
				setFlash({ type: 'success', message: 'Profile update successful.' }, event);
			}

			if (user?.email !== userForm.data.email) {
				if (user) {
					await updateUser(user?.userId, {
						verified: false
					});
					// New address must be re-verified — Better Auth issues the link.
					await auth.api.sendVerificationEmail({
						headers: event.request.headers,
						body: { email: userForm.data.email, callbackURL: '/auth/verify/success' }
					});
					await emailService.sendPossibleHijackEmail(userForm.data.email, user?.email);
				}
			}
		} catch (e) {
			console.error(e);
			return setError(userForm, 'There was a problem updating your profile.');
		}
		console.log('profile updated successfully');
		return message(userForm, 'Profile updated successfully.');
	},
	updateCompany: async (event) => {
		const user = event.locals.user;
		const form = await superValidate(event, clientCompanySchema);

		console.log({ form });

		if (!form.valid || !user) {
			return fail(400, {
				form
			});
		}

		try {
			// Get the client profile
			const clientProfile =
				user.role === USER_ROLES.CLIENT
					? await getClientProfilebyUserId(user.id)
					: await getClientProfileByStaffUserId(user.id);
			const clientCompany = await getClientCompanyByClientId(clientProfile?.id);

			if (!clientProfile) {
				return setError(form, 'Client profile not found.');
			}

			// Handle file upload if there's a new company logo
			// let companyLogo = form.data.companyLogo;
			// const formData = await event.request.formData();
			// const logoFile = formData.get('companyLogo');

			// Only process if it's an actual file (not string)
			// if (logoFile && typeof logoFile !== 'string' && logoFile.size > 0) {
			// 	// Here you would typically:
			// 	// 1. Upload the file to your storage (S3, local filesystem, etc.)
			// 	// 2. Get the URL or path of the uploaded file
			// 	// 3. Set companyLogo to that URL/path

			// 	// This is a placeholder - implement your file upload logic here
			// 	// companyLogo = await uploadFile(logoFile);

			// 	console.log('New logo file detected, would process upload here');
			// }

			// Parse operating hours from JSON string to object
			let operatingHours;
			try {
				operatingHours = JSON.parse(form.data.operatingHours);
			} catch (e) {
				console.error('Error parsing operating hours:', e);
				return setError(form, 'Invalid operating hours format.');
			}

			// Update the company details in the database
			// This assumes you have an updateCompany function in your queries
			// If not, you'll need to create one
			console.log(operatingHours);
			const [updates] = await db
				.update(clientCompanyTable)
				.set({
					companyName: form.data.companyName,
					companyDescription: form.data.companyDescription,
					// companyLogo: companyLogo,
					baseLocation: form.data.baseLocation,
					website: form.data.website || null,
					operatingHours: operatingHours // Store as object, not JSON string
				})
				.where(eq(clientCompanyTable.id, clientCompany.id))
				.returning();

			console.log(updates);
			setFlash({ type: 'success', message: 'Company details updated successfully.' }, event);
			return message(form, 'Company details updated successfully.');
		} catch (e) {
			console.error('Error updating company details:', e);
			return setError(form, 'There was a problem updating company details.');
		}
	},
	/**
	 * Settings → Billing. Sets where invoices go, independently of the account
	 * owner's login email (Settings → Profile Details). Blank clears it and falls
	 * delivery back to the account email.
	 */
	updateBillingContact: async (event) => {
		const user = event.locals.user;
		const form = await superValidate(event, billingContactSchema);

		if (!form.valid || !user) {
			return fail(400, { form });
		}

		try {
			const clientProfile =
				user.role === USER_ROLES.CLIENT
					? await getClientProfilebyUserId(user.id)
					: await getClientProfileByStaffUserId(user.id);

			if (!clientProfile) {
				return setError(form, 'Client profile not found.');
			}

			// Billing is an account-owner / client-admin concern; regular staff must
			// not be able to redirect where the company's invoices are sent.
			const staffProfile =
				user.role === USER_ROLES.CLIENT_STAFF ? await getClientStaffProfilebyUserId(user.id) : null;
			const canEditBilling =
				user.role === USER_ROLES.CLIENT || staffProfile?.staffRole === 'CLIENT_ADMIN';

			if (!canEditBilling) {
				return setError(form, 'You do not have permission to change billing details.');
			}

			const clientCompany = await getClientCompanyByClientId(clientProfile.id);

			await db
				.update(clientCompanyTable)
				.set({
					billingEmail: form.data.billingEmail || null,
					billingContactName: form.data.billingContactName || null,
					billingStreetOne: form.data.billingStreetOne || null,
					billingStreetTwo: form.data.billingStreetTwo || null,
					billingCity: form.data.billingCity || null,
					billingState: form.data.billingState || null,
					billingZipcode: form.data.billingZipcode || null,
					updatedAt: new Date()
				})
				.where(eq(clientCompanyTable.id, clientCompany.id));

			// Best-effort: keep Stripe's receipts/dunning pointed at the same
			// address. A Stripe failure must not fail the client's save.
			await syncStripeCustomerBillingEmail(clientProfile.id).catch((err) =>
				console.error('Error syncing billing email to Stripe:', err)
			);

			setFlash({ type: 'success', message: 'Billing contact updated successfully.' }, event);
			return message(form, 'Billing contact updated successfully.');
		} catch (e) {
			console.error('Error updating billing contact:', e);
			return setError(form, 'There was a problem updating the billing contact.');
		}
	},
	sendClientStaffInvites: async (event) => {
		// Log the raw form data first
		const formData = await event.request.formData();

		// Parse the invitees from the form data
		const rawInvitees = formData.get('invitees');

		const user = event.locals.user;

		if (!user) {
			return fail(401);
		}
		// Only the owner or CLIENT_ADMIN staff manage the team.
		const inviter = user.role === USER_ROLES.CLIENT_STAFF ? await getClientStaffProfilebyUserId(user.id) : null;
		if (user.role !== USER_ROLES.CLIENT && inviter?.staffRole !== 'CLIENT_ADMIN') {
			return fail(403, { error: 'Not allowed' });
		}

		const invitees = rawInvitees ? JSON.parse(rawInvitees.toString()) : [];

		const form = await superValidate(
			{ invitees }, // Pass the parsed data
			newStaffInvitesSchema
		);

		if (!form.valid) {
			console.log('Form validation errors:', form.errors);
			return fail(400, { form });
		}

		try {
			const { invitees } = form.data;
			const INVITE_EXPIRATION_DAYS = 7;
			const expiresAt = new Date();
			expiresAt.setDate(expiresAt.getDate() + INVITE_EXPIRATION_DAYS);

			// CLIENT_ADMIN staff invite on the owner's behalf (they reach /team too).
			const client =
				user.role === USER_ROLES.CLIENT
					? await getClientProfilebyUserId(user.id)
					: await getClientProfileByStaffUserId(user.id);
			if (!client) throw new Error('Client profile not found');
			const company = await getClientCompanyByClientId(client.id);
			const locations = resolveInviteLocations(
				formData.get('locationIds')?.toString(),
				formData.get('primaryLocationId')?.toString(),
				await getAllClientLocationsByCompanyId(company.id)
			);
			if (!locations.ok) {
				return fail(400, { form, inviteError: locations.message });
			}

			// Format invites for our invite function
			const invites = invitees.map((invitee: { email: string; staffRole: string }) => ({
				id: crypto.randomUUID().toString(), // Generate a unique ID for each invite
				email: invitee.email.toLowerCase(),
				staffRole: invitee.staffRole,
				invitedRole: 'CLIENT_STAFF', // This is their platform role
				referrerRole: user.role as 'CANDIDATE' | 'CLIENT_STAFF' | 'SUPERADMIN' | 'ADMIN' | 'CLIENT',
				referrerId: user.id,
				expiresAt: expiresAt
			}));

			const taken = await emailsWithAccounts(invites.map((i: { email: string }) => i.email));
			if (taken.length) {
				const message = existingAccountInviteMessage(taken);
				setFlash({ type: 'error', message }, event);
				return fail(400, { form, inviteError: message });
			}

			// Send invites
			const results = await inviteStaffUsersToAccount(locations.locationIds, invites);

			// Check for any failures
			const failedInvites = results.filter((result) => !result.success);

			if (failedInvites.length > 0) {
				const failedEmails = failedInvites.map((f) => f.email).join(', ');
				setFlash(
					{
						type: 'error',
						message: `Some invitations could not be sent: ${failedEmails}. Please try again or contact support.`
					},
					event
				);
			} else {
				setFlash(
					{
						type: 'success',
						message: `Successfully sent ${results.length} staff invitation${results.length > 1 ? 's' : ''}.`
					},
					event
				);
			}
			// complete onboarding
			await updateUser(user.id, { completedOnboarding: true });
		} catch (error) {
			console.error('Error sending staff invites:', error);
			setFlash(
				{
					type: 'error',
					message: 'There was a problem sending the invitations. Please try again.'
				},
				event
			);

			return fail(500, {
				form,
				inviteError: 'The invitations could not be sent. Please try again.'
			});
		}

		// Stay on the team list (settings or /team) so the new invites show as pending.
		return { form };
	},
	uploadClientDocument: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user) return fail(403);

		const clientProfile =
			user.role === USER_ROLES.CLIENT
				? await getClientProfilebyUserId(user.id)
				: await getClientProfileByStaffUserId(user.id);

		if (!clientProfile) {
			return fail(404, { error: 'Client profile not found' });
		}

		if (user.role === USER_ROLES.CLIENT_STAFF) {
			const staffProfile = await getClientStaffProfilebyUserId(user.id);
			if (
				staffProfile?.staffRole !== 'CLIENT_ADMIN' &&
				staffProfile?.staffRole !== 'CLIENT_MANAGER'
			) {
				return fail(403);
			}
		}

		const formData = await event.request.formData();
		const uploadUrl = formData.get('uploadUrl') as string;
		const filename = formData.get('filename') as string;
		const type = formData.get('type') as 'LICENSE' | 'CERTIFICATE' | 'AGREEMENT' | 'OTHER';

		try {
			await uploadClientDocument({
				clientId: clientProfile.id,
				uploadUrl,
				filename,
				type,
				adminOnly: false
			});
			setFlash({ type: 'success', message: 'Document uploaded successfully' }, event);
			return { success: true };
		} catch (err) {
			console.error(err);
			setFlash({ type: 'error', message: 'Failed to upload document' }, event);
			return fail(500, { error: 'Failed to upload document' });
		}
	},

	deleteClientDocument: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user) return fail(403);

		if (user.role === USER_ROLES.CLIENT_STAFF) {
			const staffProfile = await getClientStaffProfilebyUserId(user.id);
			if (
				staffProfile?.staffRole !== 'CLIENT_ADMIN' &&
				staffProfile?.staffRole !== 'CLIENT_MANAGER'
			) {
				return fail(403);
			}
		}

		const formData = await event.request.formData();
		const documentId = formData.get('documentId') as string;

		// A hard delete: the dialog posts the typed word (03 › ConfirmDialog).
		if (!hasTypedConfirmation(formData)) {
			return fail(400, { error: 'Type DELETE to confirm.' });
		}

		const clientProfile =
			user.role === USER_ROLES.CLIENT
				? await getClientProfilebyUserId(user.id)
				: await getClientProfileByStaffUserId(user.id);
		if (!clientProfile) return fail(404, { error: 'Client profile not found' });

		try {
			// Fetch doc first to check adminOnly
			const [doc] = await db
				.select()
				.from(clientDocumentUploadsTable)
				.where(eq(clientDocumentUploadsTable.id, documentId));

			// Only this practice's own documents.
			if (!doc || doc.clientId !== clientProfile.id) return fail(404, { error: 'Document not found' });
			if (doc.adminOnly) return fail(403, { error: 'Cannot delete admin-locked document' });

			await deleteClientDocument(documentId);
			setFlash({ type: 'success', message: 'Document deleted' }, event);
			return { success: true };
		} catch (err) {
			console.error(err);
			setFlash({ type: 'error', message: 'Failed to delete document' }, event);
			return fail(500, { error: 'Failed to delete document' });
		}
	},
	updateStaffLocations: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user) return fail(401, { error: 'Unauthorized' });

		// Only the CLIENT account owner or a CLIENT_ADMIN staff can reassign
		// teammates' locations.
		const isClient = user.role === USER_ROLES.CLIENT;
		const staffSelf =
			user.role === USER_ROLES.CLIENT_STAFF ? await getClientStaffProfilebyUserId(user.id) : null;
		const isClientAdmin = staffSelf?.staffRole === 'CLIENT_ADMIN';
		if (!isClient && !isClientAdmin) {
			return fail(403, { error: 'Not allowed' });
		}

		const clientProfile =
			user.role === USER_ROLES.CLIENT
				? await getClientProfilebyUserId(user.id)
				: await getClientProfileByStaffUserId(user.id);
		if (!clientProfile) return fail(404, { error: 'Client profile not found' });
		const company = await getClientCompanyByClientId(clientProfile.id);
		if (!company) return fail(404, { error: 'Company not found' });

		const formData = await event.request.formData();
		const staffId = formData.get('staffId') as string;
		const locationIdsRaw = formData.get('locationIds') as string;
		const primaryLocationId = (formData.get('primaryLocationId') as string) || null;
		let locationIds: string[] = [];
		try {
			const parsed = JSON.parse(locationIdsRaw);
			locationIds = Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
		} catch {
			return fail(400, { error: 'Invalid locationIds' });
		}
		if (!staffId) return fail(400, { error: 'Missing staffId' });

		try {
			await setStaffLocations({
				staffId,
				companyId: company.id,
				locationIds,
				primaryLocationId:
					primaryLocationId && primaryLocationId.length > 0 ? primaryLocationId : null
			});
			setFlash({ type: 'success', message: 'Staff locations updated' }, event);
			return { success: true };
		} catch (err) {
			if (err && typeof err === 'object' && 'status' in err && 'body' in err) {
				throw err;
			}
			console.error('settings updateStaffLocations failed', err);
			setFlash({ type: 'error', message: 'Failed to update staff locations' }, event);
			return fail(500, { error: 'Internal error' });
		}
	},

	resendStaffInvite: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user) return fail(401, { error: 'Unauthorized' });

		const isClient = user.role === USER_ROLES.CLIENT;
		const staffSelf =
			user.role === USER_ROLES.CLIENT_STAFF ? await getClientStaffProfilebyUserId(user.id) : null;
		const isClientAdmin = staffSelf?.staffRole === 'CLIENT_ADMIN';
		if (!isClient && !isClientAdmin) return fail(403, { error: 'Not allowed' });

		const clientProfile = isClient
			? await getClientProfilebyUserId(user.id)
			: await getClientProfileByStaffUserId(user.id);
		if (!clientProfile) return fail(404, { error: 'Client profile not found' });
		const company = await getClientCompanyByClientId(clientProfile.id);
		if (!company) return fail(404, { error: 'Company not found' });

		const formData = await event.request.formData();
		const inviteId = formData.get('inviteId') as string;
		if (!inviteId) return fail(400, { error: 'Missing inviteId' });

		try {
			const result = await resendInvite(inviteId, company.id);
			if (!result?.success) {
				setFlash({ type: 'error', message: 'Failed to resend invite' }, event);
				return fail(500, { error: 'Resend failed' });
			}
			setFlash({ type: 'success', message: 'Invite email resent' }, event);
			return { success: true };
		} catch (err) {
			if (err && typeof err === 'object' && 'status' in err && 'body' in err) throw err;
			console.error('settings resendStaffInvite failed', err);
			setFlash({ type: 'error', message: 'Failed to resend invite' }, event);
			return fail(500, { error: 'Internal error' });
		}
	},

	revokeStaffInvite: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user) return fail(401, { error: 'Unauthorized' });

		const isClient = user.role === USER_ROLES.CLIENT;
		const staffSelf =
			user.role === USER_ROLES.CLIENT_STAFF ? await getClientStaffProfilebyUserId(user.id) : null;
		const isClientAdmin = staffSelf?.staffRole === 'CLIENT_ADMIN';
		if (!isClient && !isClientAdmin) return fail(403, { error: 'Not allowed' });

		const clientProfile = isClient
			? await getClientProfilebyUserId(user.id)
			: await getClientProfileByStaffUserId(user.id);
		if (!clientProfile) return fail(404, { error: 'Client profile not found' });
		const company = await getClientCompanyByClientId(clientProfile.id);
		if (!company) return fail(404, { error: 'Company not found' });

		const formData = await event.request.formData();
		const inviteId = formData.get('inviteId') as string;
		if (!inviteId) return fail(400, { error: 'Missing inviteId' });

		try {
			await revokeInvite(inviteId, company.id);
			setFlash({ type: 'success', message: 'Invite revoked' }, event);
			return { success: true };
		} catch (err) {
			if (err && typeof err === 'object' && 'status' in err && 'body' in err) throw err;
			console.error('settings revokeStaffInvite failed', err);
			setFlash({ type: 'error', message: 'Failed to revoke invite' }, event);
			return fail(500, { error: 'Internal error' });
		}
	}
};
