import { describe, expect, it } from 'vitest';
import {
	canProcessPayment,
	invoicePayIdempotencyKey,
	isCollectingOrCollected,
	overdueReminderDecision,
	refundableCents,
	type LiveInvoiceState,
	type LivePayment
} from './paymentRules';

const open = (over: Partial<LiveInvoiceState> = {}): LiveInvoiceState => ({
	stripeInvoiceId: 'in_1',
	status: 'open',
	amountDue: 42318,
	amountPaid: 0,
	amountRemaining: 42318,
	attemptCount: 0,
	payments: [],
	...over
});

const payment = (over: Partial<LivePayment> = {}): LivePayment => ({
	paymentIntentId: 'pi_1',
	status: 'succeeded',
	amount: 42318,
	amountRefunded: 0,
	methodType: 'card',
	createdAt: new Date('2026-11-18T15:00:00Z'),
	disputed: false,
	...over
});

describe('canProcessPayment', () => {
	it('allows an open invoice with a balance and no attempts', () => {
		expect(canProcessPayment(open())).toEqual({ allowed: true });
	});

	it('fails closed when Stripe could not be read', () => {
		const gate = canProcessPayment(null);
		expect(gate.allowed).toBe(false);
	});

	it.each(['paid', 'void', 'uncollectible', 'draft'] as const)('blocks a %s invoice', (status) => {
		expect(canProcessPayment(open({ status })).allowed).toBe(false);
	});

	it('blocks when nothing remains', () => {
		expect(canProcessPayment(open({ amountRemaining: 0 })).allowed).toBe(false);
	});

	it('blocks while an ACH payment is processing', () => {
		const gate = canProcessPayment(
			open({ payments: [payment({ status: 'processing', methodType: 'us_bank_account' })] })
		);
		expect(gate).toMatchObject({ allowed: false });
		expect(!gate.allowed && gate.reason).toMatch(/ACH.*processing/);
	});

	it('blocks while the customer must confirm a payment', () => {
		expect(
			canProcessPayment(open({ payments: [payment({ status: 'requires_action' })] })).allowed
		).toBe(false);
	});

	it('allows charging an untried invoice whose PaymentIntent awaits confirmation', () => {
		const gate = canProcessPayment(
			open({ payments: [payment({ status: 'requires_confirmation' })] })
		);
		expect(gate).toEqual({ allowed: true });
	});

	it('allows collecting the remainder after a partial payment', () => {
		const gate = canProcessPayment(
			open({ amountPaid: 20000, amountRemaining: 22318, payments: [payment({ amount: 20000 })] })
		);
		expect(gate).toEqual({ allowed: true });
	});

	it('allows a retry after a failed attempt', () => {
		const gate = canProcessPayment(
			open({ attemptCount: 1, payments: [payment({ status: 'requires_payment_method' })] })
		);
		expect(gate).toEqual({ allowed: true });
	});

	it('blocks when a payment is disputed', () => {
		expect(
			canProcessPayment(open({ amountPaid: 1, payments: [payment({ disputed: true })] })).allowed
		).toBe(false);
	});

	it('blocks a duplicate whose sibling is already paid', () => {
		const gate = canProcessPayment(open(), [
			{ invoiceNumber: 'INV-807895', live: open({ status: 'paid', amountPaid: 42318, amountRemaining: 0 }) }
		]);
		expect(gate).toMatchObject({ allowed: false });
		expect(!gate.allowed && gate.reason).toContain('INV-807895');
	});

	it('blocks a duplicate whose sibling payment is still processing', () => {
		const gate = canProcessPayment(open(), [
			{ invoiceNumber: 'INV-809115', live: open({ payments: [payment({ status: 'processing' })] }) }
		]);
		expect(gate.allowed).toBe(false);
	});

	it('fails closed when a sibling cannot be read', () => {
		expect(canProcessPayment(open(), [{ invoiceNumber: 'INV-1', live: null }]).allowed).toBe(false);
	});

	it('ignores an unpaid sibling', () => {
		expect(canProcessPayment(open(), [{ invoiceNumber: 'INV-1', live: open() }])).toEqual({
			allowed: true
		});
	});
});

describe('isCollectingOrCollected', () => {
	it('is false for a fresh open invoice', () => {
		expect(isCollectingOrCollected(open())).toBe(false);
	});
	it('is true once any amount is paid', () => {
		expect(isCollectingOrCollected(open({ amountPaid: 1 }))).toBe(true);
	});
});

describe('invoicePayIdempotencyKey', () => {
	it('is stable for the same attempt and changes on the next', () => {
		const a = invoicePayIdempotencyKey({ stripeInvoiceId: 'in_1', attemptCount: 0 });
		expect(invoicePayIdempotencyKey({ stripeInvoiceId: 'in_1', attemptCount: 0 })).toBe(a);
		expect(invoicePayIdempotencyKey({ stripeInvoiceId: 'in_1', attemptCount: 1 })).not.toBe(a);
	});
});

describe('refundableCents', () => {
	it('is the unrefunded remainder of a succeeded payment', () => {
		expect(refundableCents(payment({ amountRefunded: 10000 }))).toBe(32318);
	});
	it('is zero for a disputed or unsucceeded payment', () => {
		expect(refundableCents(payment({ disputed: true }))).toBe(0);
		expect(refundableCents(payment({ status: 'processing' }))).toBe(0);
	});
});

describe('overdueReminderDecision', () => {
	const base = { invoiceType: 'STRIPE' as const, amountPaid: 0, paperPayments: 0, live: open(), siblings: [] };

	it('sends for an overdue invoice with no payment activity', () => {
		expect(overdueReminderDecision(base)).toEqual({ send: true });
	});
	it('skips while an ACH payment is processing', () => {
		expect(
			overdueReminderDecision({ ...base, live: open({ payments: [payment({ status: 'processing', methodType: 'us_bank_account' })] }) })
		).toEqual({ send: false, reason: 'PAYMENT_PROCESSING' });
	});
	it('skips once anything has been paid', () => {
		expect(overdueReminderDecision({ ...base, amountPaid: 50 }).send).toBe(false);
		expect(overdueReminderDecision({ ...base, live: open({ amountPaid: 100 }) }).send).toBe(false);
	});
	it('still reminds after a failed attempt', () => {
		expect(
			overdueReminderDecision({ ...base, live: open({ attemptCount: 1, payments: [payment({ status: 'requires_payment_method' })] }) })
		).toEqual({ send: true });
	});
	it('skips a duplicate whose sibling was paid', () => {
		expect(
			overdueReminderDecision({ ...base, siblings: [{ invoiceNumber: 'INV-1', live: open({ status: 'paid', amountPaid: 1 }) }] })
		).toEqual({ send: false, reason: 'DUPLICATE_OF_COLLECTED' });
	});
	it('skips when Stripe cannot be read', () => {
		expect(overdueReminderDecision({ ...base, live: null })).toEqual({ send: false, reason: 'STRIPE_UNREACHABLE' });
	});
	it('reminds a paper invoice with no recorded payments, skips one with a payment', () => {
		expect(overdueReminderDecision({ ...base, invoiceType: 'PAPER', live: null })).toEqual({ send: true });
		expect(overdueReminderDecision({ ...base, invoiceType: 'PAPER', live: null, paperPayments: 1 }).send).toBe(false);
	});
});
