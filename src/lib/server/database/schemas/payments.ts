/**
 * Stripe money movement: inbound webhook event ledger, one row per payment
 * attempt on an invoice, and payouts to the bank.
 *
 * Declared here because this app owns the schema of the shared DB until the
 * API's sprint 8. The tables are written only by dtss-api `features/payments`
 * (from sprint 2); this app does not read or write them. Stripe is the source
 * of truth for every row — they are a cache, written from a fresh read of
 * Stripe, never from a webhook payload alone.
 *
 * Money convention: decimal(10,2) DOLLARS, matching `invoices`.
 *
 * The two invoice-number sequences are declared with pgSequence so
 * `drizzle-kit push` creates and keeps them (an undeclared sequence is treated
 * as stale and push tries to DROP it).
 */
import {
	pgTable,
	pgEnum,
	pgSequence,
	text,
	timestamp,
	boolean,
	integer,
	decimal,
	uuid,
	index,
	date
} from 'drizzle-orm/pg-core';
import { invoiceTable } from './requisition';

/* -------------------------------------------------------------------------- */
/* Invoice numbering                                                          */
/* -------------------------------------------------------------------------- */

// INV-<7 digits>. Starts above every legacy `INV-<last 6 ms digits>` number, so
// the two schemes can never collide.
export const invoiceNumberSeq = pgSequence('invoice_number_seq', {
	startWith: 1000000,
	increment: 1,
	minValue: 1,
	maxValue: '9223372036854775807',
	cache: 1,
	cycle: false
});

// PAPER-<year>-<n>. The live max is moved past with
// db-scripts/set-paper-invoice-sequence.sql (user-run) before first use.
export const paperInvoiceNumberSeq = pgSequence('paper_invoice_number_seq', {
	startWith: 1000,
	increment: 1,
	minValue: 1,
	maxValue: '9223372036854775807',
	cache: 1,
	cycle: false
});

/* -------------------------------------------------------------------------- */
/* webhook_events — inbound webhook ledger + idempotency                      */
/* -------------------------------------------------------------------------- */

export const webhookEventStatusEnum = pgEnum('webhook_event_status', [
	'RECEIVED',
	'PROCESSED',
	'FAILED',
	'IGNORED'
]);
export type WebhookEventStatus = (typeof webhookEventStatusEnum.enumValues)[number];

export const webhookEventTable = pgTable(
	'webhook_events',
	{
		// The provider's own event id (Stripe evt_…). Other providers (Twilio,
		// Documenso) can share this table later; their ids don't overlap Stripe's.
		id: text('id').primaryKey(),
		provider: text('provider').notNull().default('stripe'),
		type: text('type').notNull(),
		objectId: text('object_id'),
		livemode: boolean('livemode').notNull().default(false),
		providerCreatedAt: timestamp('provider_created_at', { withTimezone: true, mode: 'date' }).notNull(),
		status: webhookEventStatusEnum('status').notNull().default('RECEIVED'),
		attempts: integer('attempts').notNull().default(1),
		error: text('error'),
		receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' })
	},
	(t) => ({
		statusIdx: index('webhook_events_status_idx').on(t.status, t.receivedAt),
		objectIdx: index('webhook_events_object_idx').on(t.objectId)
	})
);

/* -------------------------------------------------------------------------- */
/* stripe_payouts                                                             */
/* -------------------------------------------------------------------------- */

export const stripePayoutStatusEnum = pgEnum('stripe_payout_status', [
	'PENDING',
	'IN_TRANSIT',
	'PAID',
	'FAILED',
	'CANCELED'
]);
export type StripePayoutStatus = (typeof stripePayoutStatusEnum.enumValues)[number];

export const stripePayoutTable = pgTable(
	'stripe_payouts',
	{
		id: text('id').primaryKey(), // po_…
		amount: decimal('amount', { precision: 10, scale: 2 }).notNull(),
		currency: text('currency').notNull().default('usd'),
		status: stripePayoutStatusEnum('status').notNull(),
		method: text('method'), // standard | instant
		automatic: boolean('automatic').notNull().default(true),
		arrivalDate: date('arrival_date', { mode: 'string' }),
		stripeCreatedAt: timestamp('stripe_created_at', { withTimezone: true, mode: 'date' }).notNull(),
		failureCode: text('failure_code'),
		failureMessage: text('failure_message'),
		/** When we last read this payout from Stripe — stale reads never overwrite newer ones. */
		observedAt: timestamp('observed_at', { withTimezone: true, mode: 'date' }).notNull(),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow()
	},
	(t) => ({
		statusIdx: index('stripe_payouts_status_idx').on(t.status),
		arrivalIdx: index('stripe_payouts_arrival_idx').on(t.arrivalDate)
	})
);

/* -------------------------------------------------------------------------- */
/* invoice_payments — one row per Stripe PaymentIntent on an invoice          */
/* -------------------------------------------------------------------------- */

/**
 * Where the payment attempt is. A PaymentIntent that failed and is waiting for
 * a new method reads FAILED; when the customer retries it moves on again.
 * SUCCEEDED and CANCELED are final.
 */
export const invoicePaymentStatusEnum = pgEnum('invoice_payment_status', [
	'REQUIRES_ACTION',
	'PROCESSING',
	'SUCCEEDED',
	'FAILED',
	'CANCELED'
]);
export type InvoicePaymentStatus = (typeof invoicePaymentStatusEnum.enumValues)[number];

/** Where the collected money is, once a payment has SUCCEEDED. */
export const paymentFundsStatusEnum = pgEnum('payment_funds_status', [
	'PENDING', // in Stripe, not yet available (before available_on)
	'AVAILABLE', // in the Stripe balance, waiting for a payout
	'IN_TRANSIT', // in a payout on its way to the bank
	'PAID_OUT', // payout arrived
	'PAYOUT_FAILED' // payout bounced; money returned to the Stripe balance
]);
export type PaymentFundsStatus = (typeof paymentFundsStatusEnum.enumValues)[number];

export const invoicePaymentTable = pgTable(
	'invoice_payments',
	{
		id: uuid('id').notNull().defaultRandom().primaryKey(),
		invoiceId: uuid('invoice_id')
			.references(() => invoiceTable.id, { onDelete: 'restrict' })
			.notNull(),
		stripePaymentIntentId: text('stripe_payment_intent_id').notNull().unique(),
		stripeChargeId: text('stripe_charge_id'),
		paymentMethodType: text('payment_method_type'), // card | us_bank_account | …

		status: invoicePaymentStatusEnum('status').notNull(),
		fundsStatus: paymentFundsStatusEnum('funds_status'),

		currency: text('currency').notNull().default('usd'),
		amount: decimal('amount', { precision: 10, scale: 2 }).notNull(),
		amountRefunded: decimal('amount_refunded', { precision: 10, scale: 2 }).notNull().default('0'),
		fee: decimal('fee', { precision: 10, scale: 2 }),
		net: decimal('net', { precision: 10, scale: 2 }),
		balanceTransactionId: text('balance_transaction_id'),
		availableOn: timestamp('available_on', { withTimezone: true, mode: 'date' }),
		payoutId: text('payout_id').references(() => stripePayoutTable.id, { onDelete: 'set null' }),

		disputeId: text('dispute_id'),
		disputeStatus: text('dispute_status'),
		disputeReason: text('dispute_reason'),
		disputeEvidenceDueBy: timestamp('dispute_evidence_due_by', { withTimezone: true, mode: 'date' }),

		failureCode: text('failure_code'),
		failureMessage: text('failure_message'),

		initiatedAt: timestamp('initiated_at', { withTimezone: true, mode: 'date' }).notNull(),
		succeededAt: timestamp('succeeded_at', { withTimezone: true, mode: 'date' }),
		failedAt: timestamp('failed_at', { withTimezone: true, mode: 'date' }),
		/** When we last read this payment from Stripe — stale reads never overwrite newer ones. */
		observedAt: timestamp('observed_at', { withTimezone: true, mode: 'date' }).notNull(),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow()
	},
	(t) => ({
		invoiceIdx: index('invoice_payments_invoice_idx').on(t.invoiceId),
		statusIdx: index('invoice_payments_status_idx').on(t.status),
		fundsIdx: index('invoice_payments_funds_status_idx').on(t.fundsStatus),
		payoutIdx: index('invoice_payments_payout_idx').on(t.payoutId),
		chargeIdx: index('invoice_payments_charge_idx').on(t.stripeChargeId),
		succeededIdx: index('invoice_payments_succeeded_idx').on(t.succeededAt)
	})
);

export type InvoicePaymentRow = typeof invoicePaymentTable.$inferSelect;
export type StripePayoutRow = typeof stripePayoutTable.$inferSelect;
