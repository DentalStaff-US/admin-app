import type Stripe from 'stripe';
import { and, eq, ne } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import { invoiceTable } from '$lib/server/database/schemas/requisition';
import { stripe } from '$lib/server/stripe';
import { logger } from '$lib/server/logger';
import type {
	LiveInvoiceState,
	LivePayment,
	LivePaymentStatus,
	SiblingInvoice
} from './paymentRules';

// Same per-request pin as stripe.ts — the installed SDK predates the typed
// InvoicePayments resource, so it's read through rawRequest.
const INVOICE_PAYMENTS_API_VERSION = '2026-03-25.dahlia';

type RawInvoicePayment = {
	payment?: { type?: string; payment_intent?: string | null };
};

/** Every PaymentIntent Stripe has attached to this invoice, across API versions. */
async function paymentIntentIdsFor(invoice: Stripe.Invoice): Promise<string[]> {
	const ids = new Set<string>();
	// Older API versions expose the invoice's current PaymentIntent directly.
	const legacy = (invoice as unknown as { payment_intent?: string | { id: string } | null })
		.payment_intent;
	if (typeof legacy === 'string') ids.add(legacy);
	else if (legacy?.id) ids.add(legacy.id);

	// Newer versions list every payment (including earlier failed/processing
	// attempts) through InvoicePayments.
	const query = new URLSearchParams({ invoice: invoice.id!, limit: '100' }).toString();
	const res = (await stripe.rawRequest('GET', `/v1/invoice_payments?${query}`, undefined, {
		apiVersion: INVOICE_PAYMENTS_API_VERSION
	})) as unknown as { data?: RawInvoicePayment[] };
	for (const p of res?.data ?? []) {
		if (p.payment?.payment_intent) ids.add(p.payment.payment_intent);
	}
	return [...ids];
}

function toLivePayment(pi: Stripe.PaymentIntent): LivePayment {
	const charge = typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
	return {
		paymentIntentId: pi.id,
		status: pi.status as LivePaymentStatus,
		amount: pi.amount,
		amountRefunded: charge?.amount_refunded ?? 0,
		methodType: charge?.payment_method_details?.type ?? pi.payment_method_types?.[0] ?? null,
		createdAt: new Date(pi.created * 1000),
		disputed: charge?.disputed ?? false
	};
}

/**
 * Read an invoice's state straight from Stripe: status, balances, and every
 * payment attempt with its live status. THROWS on any Stripe error — callers
 * decide how to fail (the payment gate fails closed).
 */
export async function loadLiveInvoiceState(stripeInvoiceId: string): Promise<LiveInvoiceState> {
	const invoice = await stripe.invoices.retrieve(stripeInvoiceId);
	const piIds = await paymentIntentIdsFor(invoice);
	const intents = await Promise.all(
		piIds.map((id) => stripe.paymentIntents.retrieve(id, { expand: ['latest_charge'] }))
	);
	return {
		stripeInvoiceId,
		status: (invoice.status ?? 'draft') as LiveInvoiceState['status'],
		amountDue: invoice.amount_due,
		amountPaid: invoice.amount_paid,
		amountRemaining: invoice.amount_remaining,
		attemptCount: invoice.attempt_count ?? 0,
		payments: intents.map(toLivePayment)
	};
}

/** Like loadLiveInvoiceState, but `null` (logged) instead of a throw. */
export async function tryLoadLiveInvoiceState(
	stripeInvoiceId: string
): Promise<LiveInvoiceState | null> {
	try {
		return await loadLiveInvoiceState(stripeInvoiceId);
	} catch (error) {
		logger.error('stripe live invoice read failed', { error, stripeInvoiceId });
		return null;
	}
}

/**
 * Every OTHER invoice billing the same timesheet, with its live Stripe state.
 * Looks in our DB and also asks Stripe directly (metadata.timesheetId), so an
 * orphan Stripe invoice that never got a DB row — the shape of the Nov 2026
 * duplicate-charge incident — still counts.
 */
export async function loadSiblingInvoices(opts: {
	invoiceId: string;
	stripeInvoiceId: string | null;
	timesheetId: string | null;
}): Promise<SiblingInvoice[]> {
	if (!opts.timesheetId) return [];

	const rows = await db
		.select({
			invoiceNumber: invoiceTable.invoiceNumber,
			stripeInvoiceId: invoiceTable.stripeInvoiceId,
			invoiceType: invoiceTable.invoiceType,
			status: invoiceTable.status,
			amountPaid: invoiceTable.amountPaid
		})
		.from(invoiceTable)
		.where(
			and(
				eq(invoiceTable.timesheetId, opts.timesheetId),
				ne(invoiceTable.id, opts.invoiceId),
				ne(invoiceTable.status, 'void')
			)
		);

	const seen = new Set<string>(opts.stripeInvoiceId ? [opts.stripeInvoiceId] : []);
	const siblings: SiblingInvoice[] = [];

	for (const row of rows) {
		if (row.stripeInvoiceId) {
			seen.add(row.stripeInvoiceId);
			siblings.push({
				invoiceNumber: row.invoiceNumber,
				live: await tryLoadLiveInvoiceState(row.stripeInvoiceId)
			});
		} else {
			// Paper sibling: no Stripe state, so describe it from our ledger.
			const paid = row.status === 'paid' || Number(row.amountPaid ?? 0) > 0;
			siblings.push({
				invoiceNumber: row.invoiceNumber,
				live: {
					stripeInvoiceId: '',
					status: paid ? 'paid' : 'open',
					amountDue: 0,
					amountPaid: paid ? 1 : 0,
					amountRemaining: 0,
					attemptCount: 0,
					payments: []
				}
			});
		}
	}

	// Stripe-side orphans. Search is eventually consistent (~1 min) and may be
	// unavailable on some accounts — it's a supplement to the DB lookup, so a
	// failure here is logged rather than blocking.
	try {
		const found = await stripe.invoices.search({
			query: `metadata['timesheetId']:'${opts.timesheetId}'`,
			limit: 20
		});
		for (const inv of found.data) {
			if (!inv.id || seen.has(inv.id) || inv.status === 'void') continue;
			seen.add(inv.id);
			siblings.push({
				invoiceNumber: inv.number ?? inv.id,
				live: await tryLoadLiveInvoiceState(inv.id)
			});
		}
	} catch (error) {
		logger.warn('stripe invoice search for siblings failed', {
			error,
			timesheetId: opts.timesheetId
		});
	}

	return siblings;
}

/**
 * Non-void Stripe invoices that already bill this timesheet, read from Stripe
 * itself. Used as a pre-flight before creating a new one.
 */
export async function findLiveStripeInvoicesForTimesheet(timesheetId: string): Promise<Stripe.Invoice[]> {
	const found = await stripe.invoices.search({
		query: `metadata['timesheetId']:'${timesheetId}'`,
		limit: 20
	});
	return found.data.filter((inv) => inv.status !== 'void' && inv.status !== 'draft');
}
