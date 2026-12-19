// /routes/api/stripe/setup-customer/+server.ts
//
// Admin-initiated billing setup. Thin wrapper over the shared helpers —
// everything below the auth check is intentionally identical to the
// client-initiated `setup-customer-self` endpoint. Any divergence here means
// the two paths can produce different DB state for the same client, which is
// the regression class we just unwound (Ginny — admin "Resend Link" reset
// her pending bit despite Stripe already having her payment method).

import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { api, unwrap } from '$lib/server/api';
import { getClientProfileById } from '$lib/server/database/queries/clients';
import { logger } from '$lib/server/logger';
import { EmailService } from '$lib/server/email/emailService';
import { EMAIL_TEMPLATES } from '$lib/server/email/templates';
import { can } from '$lib/authz';

export const POST: RequestHandler = async (event) => {
	const { request, locals } = event;
	const user = locals.user;

	// Sends the practice its payment-setup link: practice onboarding, not a money movement.
	if (!user || !can(user, 'practices.manage')) {
		throw error(403, 'Unauthorized');
	}

	let requestedClientId: string | undefined;
	try {
		const { clientId } = await request.json();
		requestedClientId = clientId;

		if (!clientId) {
			throw error(400, 'Client ID is required');
		}

		const clientData = await getClientProfileById(clientId);
		if (!clientData) {
			throw error(404, 'Client not found');
		}

		// Reconcile first: if Stripe already has this customer with a default
		// payment method, short-circuit without resetting pending=true or
		// creating a stale Checkout session. This heals drift caused by
		// previous "Resend Link" clicks AND keeps repeat clicks idempotent.
		// platform-api: heals the setup state from Stripe, creates/updates the
		// customer and returns a Checkout setup link. This app emails it.
		const setup = unwrap(
			await api(event, 'admin').POST('/payments/clients/{clientId}/billing/setup-session', { params: { path: { clientId } } })
		);
		if (setup.alreadySetUp || !setup.url) {
			return json({ alreadySetUp: true, message: 'Client is already set up.' });
		}
		const url = setup.url;

		let emailed = false;
		try {
			const emailService = new EmailService();
			const t = EMAIL_TEMPLATES.billingSetupLinkEmail({
				clientName: `${clientData.user.firstName} ${clientData.user.lastName}`,
				setupLink: url
			});
			const result = await emailService.sendEmail({
				to: [{ email: clientData.user.email }],
				subject: t.subject,
				html: t.htmlEmail,
				text: t.textEmail
			});
			emailed = result.success;
			if (!result.success) {
				logger.error('setup-customer: setup link email did not send', {
					clientId,
					email: clientData.user.email,
					result
				});
			}
		} catch (emailErr) {
			logger.error('setup-customer: failed to email setup link', {
				error: emailErr,
				clientId,
				email: clientData.user.email
			});
		}

		return json({ url, emailed, emailedTo: clientData.user.email });
	} catch (err) {
		// Pass through SvelteKit HttpErrors (400/403/404) — they're expected client errors.
		if (err && typeof err === 'object' && 'status' in err && 'body' in err) {
			throw err;
		}
		logger.error('stripe setup-customer failed', {
			error: err,
			clientId: requestedClientId,
			distinctId: user.id
		});
		throw error(500, 'Failed to create setup session');
	}
};
