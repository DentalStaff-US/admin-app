/**
 * Stripe Connect (Express) for affiliate payouts.
 *
 * Express gives us Stripe-hosted KYC/identity verification and Stripe issues the
 * affiliate's 1099 — which is why 1099 generation is not on our roadmap at all.
 *
 * NOTE: `affiliate_profiles.stripe_connect_account_id` holds an `acct_…` id and
 * is completely unrelated to `users.stripe_customer_id` /
 * `client_subscriptions.stripe_customer_id`, which are `cus_…` customers used to
 * BILL clients. Money in and money out are different objects; do not conflate.
 */
import { eq } from 'drizzle-orm';
import type Stripe from 'stripe';
import { serviceApi, unwrap } from '$lib/server/api';
import db from '$lib/server/database/drizzle';
import { affiliateProfileTable } from '$lib/server/database/schemas/affiliate';
import { logger } from '$lib/server/logger';

/**
 * Create the connected account if needed, then return a fresh onboarding link.
 * Account Links are single-use and short-lived, so this runs every time the
 * affiliate clicks "set up payouts". The Stripe work is platform-api's
 * (/v1/system/payments/connect/onboarding-link); this app keeps the program.
 */
export async function createConnectOnboardingLink(input: {
	affiliateId: string;
	email: string | null;
	returnUrl: string;
	refreshUrl: string;
}): Promise<{ url: string }> {
	const r = unwrap(await serviceApi().POST('/payments/connect/onboarding-link', { body: input }));
	if (!r.url) throw new Error('platform-api returned no onboarding link');
	return { url: r.url };
}

/**
 * Persist capability state from an `account.updated` webhook.
 *
 * `requirements.currently_due` is stored so the portal can tell the affiliate
 * exactly what Stripe still wants from them, rather than a generic "incomplete".
 *
 * `payouts_enabled` is the gate the payout run checks — until it is true the
 * affiliate's balance simply carries.
 */
export async function syncConnectAccount(account: Stripe.Account): Promise<void> {
	const affiliateId = account.metadata?.affiliateId;

	const where = affiliateId
		? eq(affiliateProfileTable.id, affiliateId)
		: eq(affiliateProfileTable.stripeConnectAccountId, account.id);

	const result = await db
		.update(affiliateProfileTable)
		.set({
			connectChargesEnabled: Boolean(account.charges_enabled),
			connectPayoutsEnabled: Boolean(account.payouts_enabled),
			connectDetailsSubmitted: Boolean(account.details_submitted),
			connectRequirementsDue: account.requirements?.currently_due ?? [],
			connectUpdatedAt: new Date(),
			updatedAt: new Date()
		})
		.where(where)
		.returning({ id: affiliateProfileTable.id });

	if (result.length === 0) {
		logger.warn('account.updated for an unknown affiliate connect account', {
			stripe_account_id: account.id
		});
		return;
	}

	logger.info('affiliate connect account synced', {
		affiliateId: result[0].id,
		payouts_enabled: account.payouts_enabled,
		details_submitted: account.details_submitted
	});
}

/**
 * One-time login link to the affiliate's Express Dashboard (bank details,
 * payout history, 1099), via platform-api. Null when there is no connected
 * account yet, so the caller can fall back to onboarding.
 */
export async function createConnectDashboardLink(affiliateId: string): Promise<string | null> {
	return unwrap(await serviceApi().POST('/payments/connect/dashboard-link', { body: { affiliateId } })).url;
}

/**
 * Reconcile an affiliate's Connect flags straight from Stripe (via
 * platform-api, which also writes them): the safety net for a missed
 * account.updated webhook. Null when there is no connected account.
 */
export async function reconcileConnectFromStripe(
	affiliateId: string
): Promise<{ payoutsEnabled: boolean; detailsSubmitted: boolean } | null> {
	const r = unwrap(await serviceApi().POST('/payments/connect/reconcile', { body: { affiliateId } }));
	return r.linked ? { payoutsEnabled: r.payoutsEnabled, detailsSubmitted: r.detailsSubmitted } : null;
}
