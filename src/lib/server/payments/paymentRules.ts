/**
 * Pure rules for deciding whether money may be taken on an invoice.
 *
 * Stripe is the source of truth: every input here is built from a LIVE read of
 * Stripe (see stripeLiveState.ts), never from our cached `invoices` row. Our DB
 * status can lag a webhook by seconds or, if a delivery was lost, forever — and
 * deciding "is it safe to charge?" from a stale cache is how a practice gets
 * charged twice.
 */

/** A PaymentIntent's status as Stripe reports it. */
export type LivePaymentStatus =
	| 'requires_payment_method'
	| 'requires_confirmation'
	| 'requires_action'
	| 'processing'
	| 'requires_capture'
	| 'succeeded'
	| 'canceled';

export type LivePayment = {
	paymentIntentId: string;
	status: LivePaymentStatus;
	/** cents */
	amount: number;
	/** cents already refunded on this payment's charge */
	amountRefunded: number;
	methodType: string | null;
	createdAt: Date;
	disputed: boolean;
};

export type LiveInvoiceState = {
	stripeInvoiceId: string;
	status: 'draft' | 'open' | 'paid' | 'uncollectible' | 'void';
	/** cents */
	amountDue: number;
	/** cents */
	amountPaid: number;
	/** cents */
	amountRemaining: number;
	attemptCount: number;
	payments: LivePayment[];
};

export type SiblingInvoice = {
	invoiceNumber: string;
	/** null = Stripe couldn't be reached for this sibling. */
	live: LiveInvoiceState | null;
};

export type PaymentGate = { allowed: true } | { allowed: false; reason: string };

// `requires_confirmation` is deliberately absent: Stripe leaves a finalized
// invoice's PaymentIntent there whenever the customer has a saved payment
// method, i.e. "unpaid, nobody has tried yet". `invoices.pay` confirms that
// same PaymentIntent, so it can't double-charge.
const ACTIVE_ATTEMPT: ReadonlySet<LivePaymentStatus> = new Set([
	'processing',
	'requires_action',
	'requires_capture'
]);

const fmtDate = (d: Date) =>
	d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });

/** The payment attempt that is already in flight, if any. */
export function inFlightPayment(state: LiveInvoiceState): LivePayment | null {
	return state.payments.find((p) => ACTIVE_ATTEMPT.has(p.status)) ?? null;
}

/** True when this invoice has collected money or is in the middle of collecting it. */
export function isCollectingOrCollected(state: LiveInvoiceState): boolean {
	return (
		state.status === 'paid' ||
		state.amountPaid > 0 ||
		inFlightPayment(state) !== null ||
		state.payments.some((p) => p.status === 'succeeded')
	);
}

function inFlightReason(p: LivePayment): string {
	const method = p.methodType === 'us_bank_account' ? 'Bank (ACH) payment' : 'A payment';
	if (p.status === 'processing') return `${method} is already processing (started ${fmtDate(p.createdAt)}).`;
	return 'A payment is waiting on the customer to confirm it.';
}

/**
 * May we start a new charge on this invoice (admin "Process payment", or show
 * the client a Pay button)? Fails closed: when Stripe can't be read, the answer
 * is no.
 *
 * A succeeded *partial* payment does not block — `invoices.pay` only ever
 * charges `amount_remaining`, so collecting the rest can't double-charge.
 * What does block is anything that could make a second charge for the same
 * money: an attempt still in flight, an open dispute, or a sibling invoice for
 * the same work that has already been paid or is being paid.
 */
export function canProcessPayment(
	live: LiveInvoiceState | null,
	siblings: SiblingInvoice[] = []
): PaymentGate {
	if (!live) {
		return { allowed: false, reason: "Couldn't confirm this invoice's status with Stripe. Try again shortly." };
	}
	switch (live.status) {
		case 'paid':
			return { allowed: false, reason: 'Already paid in Stripe.' };
		case 'void':
			return { allowed: false, reason: 'Voided in Stripe.' };
		case 'uncollectible':
			return { allowed: false, reason: 'Marked uncollectible in Stripe.' };
		case 'draft':
			return { allowed: false, reason: 'Not finalized in Stripe yet.' };
	}
	if (live.amountRemaining <= 0) {
		return { allowed: false, reason: 'Nothing left to collect.' };
	}
	const active = inFlightPayment(live);
	if (active) return { allowed: false, reason: inFlightReason(active) };
	if (live.payments.some((p) => p.disputed)) {
		return { allowed: false, reason: 'A payment on this invoice is disputed.' };
	}
	for (const sibling of siblings) {
		if (!sibling.live) {
			return {
				allowed: false,
				reason: `Couldn't confirm duplicate invoice ${sibling.invoiceNumber} with Stripe. Try again shortly.`
			};
		}
		if (isCollectingOrCollected(sibling.live)) {
			return {
				allowed: false,
				reason: `Duplicate of ${sibling.invoiceNumber}, which has already been paid or is being paid. Void this one instead.`
			};
		}
	}
	return { allowed: true };
}

/**
 * Idempotency key for `stripe.invoices.pay`. Two clicks (or two admins) racing
 * on the same attempt produce the same key, so Stripe performs ONE charge and
 * returns the same result to both. A later, legitimate retry after a failed
 * charge has a higher attempt_count and gets a fresh key.
 */
export function invoicePayIdempotencyKey(live: Pick<LiveInvoiceState, 'stripeInvoiceId' | 'attemptCount'>): string {
	return `invoice-pay:${live.stripeInvoiceId}:${live.attemptCount}`;
}

/**
 * How much of a payment may still be refunded (cents). Only a succeeded,
 * undisputed payment is refundable — a disputed one is resolved through the
 * dispute, or the money goes back twice.
 */
export function refundableCents(p: LivePayment): number {
	if (p.status !== 'succeeded' || p.disputed) return 0;
	return Math.max(0, p.amount - p.amountRefunded);
}

export type ReminderSkipReason =
	| 'PAYMENT_PROCESSING'
	| 'PAYMENT_RECORDED'
	| 'DISPUTED'
	| 'DUPLICATE_OF_COLLECTED'
	| 'NOT_OPEN_IN_STRIPE'
	| 'STRIPE_UNREACHABLE';

export type ReminderDecision = { send: true } | { send: false; reason: ReminderSkipReason };

/**
 * Should today's overdue reminder go out? Only when the invoice is overdue AND
 * nothing has happened on it payment-wise: no payment in flight (an ACH debit
 * takes days — nagging a practice that already paid is how they end up paying
 * twice), nothing collected, no dispute, and no duplicate of it already paid.
 * A FAILED attempt doesn't count as activity — the money is still owed.
 * For Stripe invoices, `live` is read from Stripe; when Stripe can't be read we
 * skip (a missed reminder is cheap, a wrong one isn't).
 */
export function overdueReminderDecision(input: {
	invoiceType: 'STRIPE' | 'PAPER';
	/** Our cached amount_paid, dollars. */
	amountPaid: number;
	/** SUCCESSFUL paper PAYMENT transactions. */
	paperPayments: number;
	live: LiveInvoiceState | null;
	siblings: SiblingInvoice[];
}): ReminderDecision {
	if (input.amountPaid > 0 || input.paperPayments > 0) return { send: false, reason: 'PAYMENT_RECORDED' };
	if (input.siblings.some((s) => s.live && isCollectingOrCollected(s.live))) {
		return { send: false, reason: 'DUPLICATE_OF_COLLECTED' };
	}
	if (input.invoiceType === 'PAPER') return { send: true };

	const live = input.live;
	if (!live) return { send: false, reason: 'STRIPE_UNREACHABLE' };
	if (live.status !== 'open') return { send: false, reason: 'NOT_OPEN_IN_STRIPE' };
	if (inFlightPayment(live)) return { send: false, reason: 'PAYMENT_PROCESSING' };
	if (live.payments.some((p) => p.disputed)) return { send: false, reason: 'DISPUTED' };
	if (live.amountPaid > 0 || live.payments.some((p) => p.status === 'succeeded')) {
		return { send: false, reason: 'PAYMENT_RECORDED' };
	}
	return { send: true };
}
