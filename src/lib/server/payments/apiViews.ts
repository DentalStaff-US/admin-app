/**
 * platform-api's invoice payment state, in the shapes the invoice page already
 * renders (so the components didn't change in the sprint 2 move). Money comes
 * back from the API in cents; the page works in dollars.
 */
import type { components } from '$lib/server/api/generated/admin';

type PaymentState = components['schemas']['InvoicePaymentState'];

export type InvoicePaymentView = {
	gate: { allowed: true } | { allowed: false; reason: string };
	inFlight: { status: string; methodType: string | null; since: Date } | null;
	refundable: { paymentIntentId: string; amount: number; refundableAmount: number; methodType: string | null; paidAt: Date }[];
	stripeReachable: boolean;
};

export type StripePaymentView = { id: string; amount: number; status: string; paidAt: Date; reference: string | null };

/** Every money control fails closed when billing can't be reached. */
export const UNREACHABLE_VIEW: InvoicePaymentView = {
	gate: { allowed: false, reason: "Couldn't reach billing — try again shortly." },
	inFlight: null,
	refundable: [],
	stripeReachable: false
};

export function toPaymentView(s: PaymentState): InvoicePaymentView {
	return {
		gate: s.canCharge ? { allowed: true } : { allowed: false, reason: s.chargeBlockedReason ?? 'Not available' },
		inFlight: s.inFlight ? { status: s.inFlight.status, methodType: s.inFlight.methodType, since: new Date(s.inFlight.since) } : null,
		refundable: s.refundable.map((r) => ({
			paymentIntentId: r.paymentIntentId,
			amount: r.amountCents / 100,
			refundableAmount: r.refundableCents / 100,
			methodType: r.methodType,
			paidAt: new Date(r.paidAt)
		})),
		stripeReachable: s.stripeReachable
	};
}

export function toStripePayments(s: PaymentState): StripePaymentView[] {
	return s.stripePayments.map((p) => ({ id: p.id, amount: p.amountCents / 100, status: p.status, paidAt: new Date(p.paidAt), reference: p.reference }));
}
