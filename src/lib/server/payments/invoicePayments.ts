import { eq } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import { invoiceTable } from '$lib/server/database/schemas/requisition';
import { stripe } from '$lib/server/stripe';
import { tryWithAdvisoryLock } from '$lib/server/jobs/withAdvisoryLock';
import { logger } from '$lib/server/logger';
import {
	canProcessPayment,
	inFlightPayment,
	invoicePayIdempotencyKey,
	refundableCents,
	type LiveInvoiceState,
	type PaymentGate
} from './paymentRules';
import { loadSiblingInvoices, tryLoadLiveInvoiceState } from './stripeLiveState';

type InvoiceRef = {
	id: string;
	stripeInvoiceId: string | null;
	invoiceType: 'STRIPE' | 'PAPER' | null;
	timesheetId: string | null;
	status: string;
	paidAt: Date | null;
};

/** What the invoice page needs to render the payment controls safely. */
export type InvoicePaymentView = {
	gate: PaymentGate;
	/** The attempt currently in flight (ACH processing / customer action), if any. */
	inFlight: { status: string; methodType: string | null; since: Date } | null;
	/** Succeeded payments that can still be refunded (admin refund control). */
	refundable: { paymentIntentId: string; amount: number; refundableAmount: number; methodType: string | null; paidAt: Date }[];
	/** Stripe was readable — false means every control fails closed. */
	stripeReachable: boolean;
};

const NOT_STRIPE: InvoicePaymentView = {
	gate: { allowed: false, reason: 'Paper invoice — record payments manually.' },
	inFlight: null,
	refundable: [],
	stripeReachable: true
};

/**
 * Bring our cached invoice row in line with Stripe. Stripe is the source of
 * truth; this only copies what it says. `paidAt` is taken from Stripe's own
 * transition time and set once.
 */
export async function syncInvoiceRowFromLive(
	invoice: Pick<InvoiceRef, 'id' | 'status' | 'paidAt'>,
	live: LiveInvoiceState,
	paidAtFromStripe?: Date | null
): Promise<void> {
	await db
		.update(invoiceTable)
		.set({
			status: live.status,
			stripeStatus: live.status,
			amountDue: (live.amountDue / 100).toFixed(2),
			amountPaid: (live.amountPaid / 100).toFixed(2),
			amountRemaining: (live.amountRemaining / 100).toFixed(2),
			attemptCount: live.attemptCount,
			updatedAt: new Date(),
			...(live.status === 'paid' && !invoice.paidAt
				? { paidAt: paidAtFromStripe ?? new Date() }
				: {})
		})
		.where(eq(invoiceTable.id, invoice.id));
}

/**
 * Read the invoice live from Stripe, refresh our cached row if it drifted, and
 * decide what payment controls are safe to offer. Never throws.
 */
export async function loadInvoicePaymentView(invoice: InvoiceRef): Promise<InvoicePaymentView> {
	if (invoice.invoiceType === 'PAPER' || !invoice.stripeInvoiceId) return NOT_STRIPE;

	const live = await tryLoadLiveInvoiceState(invoice.stripeInvoiceId);
	let siblings: Awaited<ReturnType<typeof loadSiblingInvoices>> = [];
	try {
		siblings = await loadSiblingInvoices({
			invoiceId: invoice.id,
			stripeInvoiceId: invoice.stripeInvoiceId,
			timesheetId: invoice.timesheetId
		});
	} catch (error) {
		logger.error('sibling invoice lookup failed', { error, invoiceId: invoice.id });
		siblings = [{ invoiceNumber: 'a related invoice', live: null }];
	}

	// Never un-void: a duplicate we retired after refunding it stays `paid` in
	// Stripe, and must not come back to life on the next page view.
	if (live && live.status !== invoice.status && invoice.status !== 'void') {
		try {
			await syncInvoiceRowFromLive(invoice, live);
		} catch (error) {
			logger.error('invoice cache refresh from Stripe failed', { error, invoiceId: invoice.id });
		}
	}

	const active = live ? inFlightPayment(live) : null;
	return {
		gate: canProcessPayment(live, siblings),
		inFlight: active
			? { status: active.status, methodType: active.methodType, since: active.createdAt }
			: null,
		refundable: (live?.payments ?? [])
			.filter((p) => refundableCents(p) > 0)
			.map((p) => ({
				paymentIntentId: p.paymentIntentId,
				amount: p.amount / 100,
				refundableAmount: refundableCents(p) / 100,
				methodType: p.methodType,
				paidAt: p.createdAt
			})),
		stripeReachable: live !== null
	};
}

export type ChargeOutcome =
	| { kind: 'refused'; reason: string }
	| { kind: 'busy' }
	| { kind: 'charged'; live: LiveInvoiceState; paidAt: Date | null };

/**
 * Charge an invoice's default payment method — the ONLY way the app starts a
 * charge on a Stripe invoice. Re-reads Stripe and re-runs the gate under a
 * per-invoice lock immediately before paying (the button state is advisory),
 * and pays with an idempotency key, so a double click, two admins, or a retry
 * can never produce a second charge.
 */
export async function chargeInvoice(invoice: InvoiceRef): Promise<ChargeOutcome> {
	if (invoice.invoiceType === 'PAPER' || !invoice.stripeInvoiceId) {
		return { kind: 'refused', reason: 'Only Stripe invoices can be charged.' };
	}
	const stripeInvoiceId = invoice.stripeInvoiceId;

	const outcome = await tryWithAdvisoryLock(`invoice-pay:${invoice.id}`, async (): Promise<ChargeOutcome> => {
		const live = await tryLoadLiveInvoiceState(stripeInvoiceId);
		const siblings = await loadSiblingInvoices({
			invoiceId: invoice.id,
			stripeInvoiceId,
			timesheetId: invoice.timesheetId
		});
		const gate = canProcessPayment(live, siblings);
		if (!gate.allowed || !live) {
			return { kind: 'refused', reason: gate.allowed ? 'Stripe unreachable.' : gate.reason };
		}

		const paid = await stripe.invoices.pay(
			stripeInvoiceId,
			{},
			{ idempotencyKey: invoicePayIdempotencyKey(live) }
		);
		// Re-read so a bank payment shows as PROCESSING rather than being assumed paid.
		const after = (await tryLoadLiveInvoiceState(stripeInvoiceId)) ?? {
			...live,
			status: (paid.status ?? live.status) as LiveInvoiceState['status'],
			amountPaid: paid.amount_paid,
			amountRemaining: paid.amount_remaining
		};
		const paidAtUnix = paid.status_transitions?.paid_at;
		return { kind: 'charged', live: after, paidAt: paidAtUnix ? new Date(paidAtUnix * 1000) : null };
	});

	return outcome ?? { kind: 'busy' };
}

/**
 * After a refund: is this a DUPLICATE (its timesheet has another live invoice)
 * whose every payment is now fully refunded? Then it should be retired — our row
 * voided. Stripe can't void a paid invoice, so Stripe keeps saying `paid`; our
 * row records that the money went back.
 */
export async function isRefundedDuplicate(
	invoice: Pick<InvoiceRef, 'stripeInvoiceId' | 'timesheetId'>,
	liveInvoicesForTimesheet: number
): Promise<boolean> {
	if (!invoice.stripeInvoiceId || !invoice.timesheetId || liveInvoicesForTimesheet < 2) return false;
	const live = await tryLoadLiveInvoiceState(invoice.stripeInvoiceId);
	if (!live) return false;
	const collected = live.payments.filter((p) => p.status === 'succeeded');
	return collected.length > 0 && collected.every((p) => p.amountRefunded >= p.amount);
}

export type RefundOutcome =
	| { kind: 'refused'; reason: string }
	| { kind: 'busy' }
	| { kind: 'refunded'; refundId: string; amount: number; status: string | null };

/**
 * Refund (part of) one succeeded payment on this invoice. Verifies against
 * Stripe that the payment belongs to this invoice and how much is still
 * refundable, under a per-invoice lock, with an idempotency key — so the same
 * refund can't be issued twice.
 */
export async function refundInvoicePayment(
	invoice: InvoiceRef,
	args: { paymentIntentId: string; amountCents?: number; reason: 'duplicate' | 'requested_by_customer'; note?: string; actorUserId: string }
): Promise<RefundOutcome> {
	if (invoice.invoiceType === 'PAPER' || !invoice.stripeInvoiceId) {
		return { kind: 'refused', reason: 'Paper payments are reversed with "Reverse payment".' };
	}
	const stripeInvoiceId = invoice.stripeInvoiceId;

	const outcome = await tryWithAdvisoryLock(`invoice-refund:${invoice.id}`, async (): Promise<RefundOutcome> => {
		const live = await tryLoadLiveInvoiceState(stripeInvoiceId);
		if (!live) return { kind: 'refused', reason: "Couldn't confirm the payment with Stripe. Try again shortly." };
		const payment = live.payments.find((p) => p.paymentIntentId === args.paymentIntentId);
		if (!payment) return { kind: 'refused', reason: 'That payment does not belong to this invoice.' };
		const available = refundableCents(payment);
		if (available <= 0) {
			return {
				kind: 'refused',
				reason: payment.disputed
					? 'This payment is disputed — resolve it through the dispute.'
					: 'Nothing left to refund on this payment.'
			};
		}
		const amount = args.amountCents ?? available;
		if (amount <= 0 || amount > available) {
			return { kind: 'refused', reason: `You can refund at most $${(available / 100).toFixed(2)}.` };
		}

		const refund = await stripe.refunds.create(
			{
				payment_intent: payment.paymentIntentId,
				amount,
				reason: args.reason,
				metadata: {
					invoiceId: invoice.id,
					refundedBy: args.actorUserId,
					...(args.note ? { note: args.note.slice(0, 450) } : {})
				}
			},
			// Already-refunded total is part of the key: an identical click lands
			// on the same refund, a later deliberate second partial refund doesn't.
			{ idempotencyKey: `refund:${payment.paymentIntentId}:${amount}:${payment.amountRefunded}` }
		);
		return { kind: 'refunded', refundId: refund.id, amount: amount / 100, status: refund.status };
	});

	return outcome ?? { kind: 'busy' };
}
