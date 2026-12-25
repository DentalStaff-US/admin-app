/**
 * Admin Payments page and dashboard money card: shapes (from the platform-api
 * contract), labels and formatting. Money arrives as integer cents (CT-5).
 */
import type { components } from '$lib/server/api/generated/admin';

type S = components['schemas'];
export type MoneySummary = S['MoneySummary'];
export type LedgerItem = S['LedgerItem'];
export type LedgerPage = S['LedgerPage'];
export type StripePayout = S['StripePayout'];
export type StripePayoutPage = S['StripePayoutPage'];
export type StripePayoutDetail = S['StripePayoutDetail'];
export type MoneyHealth = S['MoneyHealth'];
export type HealthIssue = MoneyHealth['issues'][number];

const exact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const whole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

/** Row money: "$1,560.00". */
export const usd = (cents: number) => exact.format(cents / 100);

/** Tile money: "$9,820", "$48.2k", "$1.3M". */
export function usdTile(cents: number): string {
	const dollars = cents / 100;
	const abs = Math.abs(dollars);
	const sign = dollars < 0 ? '-' : '';
	const trim = (n: number) => n.toFixed(1).replace(/\.0$/, '');
	if (abs >= 999_950) return `${sign}$${trim(abs / 1_000_000)}M`;
	if (abs >= 10_000) return `${sign}$${trim(abs / 1_000)}k`;
	return whole.format(dollars);
}

/** Signed row money with an explicit + for money in. */
export const signedUsd = (cents: number) => (cents > 0 ? `+${usd(cents)}` : usd(cents));

export const PAYMENTS_TABS = [
	{ value: 'overview', label: 'Overview' },
	{ value: 'ledger', label: 'Ledger' },
	{ value: 'payouts', label: 'Payouts' },
	{ value: 'health', label: 'Health' }
] as const;
export type PaymentsTab = (typeof PAYMENTS_TABS)[number]['value'];

export function readPaymentsTab(value: string | null): PaymentsTab {
	return PAYMENTS_TABS.find((t) => t.value === value)?.value ?? 'overview';
}

export const RANGE_PRESETS = [
	{ days: 7, label: '7 days' },
	{ days: 30, label: '30 days' },
	{ days: 90, label: '90 days' },
	{ days: 365, label: '12 months' }
] as const;

export const LEDGER_KIND_LABEL: Record<LedgerItem['kind'], string> = {
	INVOICE_CREATED: 'Invoice created',
	INVOICE_FINALIZED: 'Invoice finalized',
	INVOICE_VOIDED: 'Invoice voided',
	PAYMENT_PROCESSING: 'Payment processing',
	PAYMENT_SUCCEEDED: 'Payment received',
	PAYMENT_FAILED: 'Payment failed',
	REFUND: 'Refund',
	DISPUTE_OPENED: 'Dispute opened',
	DISPUTE_CLOSED: 'Dispute closed',
	PAPER_PAYMENT: 'Paper payment',
	PAPER_REVERSAL: 'Paper payment reversed',
	PAYOUT_PAID: 'Payout to bank',
	PAYOUT_FAILED: 'Payout failed',
	AFFILIATE_TRANSFER: 'Affiliate transfer'
};

/** The status → tone map's vocabulary, so the badges match the rest of the app. */
export const LEDGER_KIND_STATUS: Record<LedgerItem['kind'], string> = {
	INVOICE_CREATED: 'open',
	INVOICE_FINALIZED: 'open',
	INVOICE_VOIDED: 'void',
	PAYMENT_PROCESSING: 'PROCESSING',
	PAYMENT_SUCCEEDED: 'paid',
	PAYMENT_FAILED: 'FAILED',
	REFUND: 'CANCELED',
	DISPUTE_OPENED: 'FAILED',
	DISPUTE_CLOSED: 'CLOSED',
	PAPER_PAYMENT: 'paid',
	PAPER_REVERSAL: 'CANCELED',
	PAYOUT_PAID: 'PAID',
	PAYOUT_FAILED: 'FAILED',
	AFFILIATE_TRANSFER: 'PAID'
};

export const LEDGER_SOURCE_LABEL: Record<string, string> = {
	WEBHOOK: 'Stripe',
	ACTION: 'In app',
	SYNC: 'Sync',
	BACKFILL: 'Backfill'
};

export const HEALTH_KIND_LABEL: Record<HealthIssue['kind'], string> = {
	WEBHOOK_FAILED: 'Stripe event failed',
	WEBHOOK_STUCK: 'Stripe event not processed',
	INVOICE_REQUEST_RETRYING: 'Invoice retrying',
	INVOICE_REQUEST_DEAD: 'Invoice not created',
	FOLLOW_UP_RETRYING: 'Follow-up retrying',
	FOLLOW_UP_DEAD: 'Follow-up gave up',
	PAYMENT_FAILED: 'Payment failed',
	DISPUTE_OPEN: 'Open dispute',
	OUT_OF_SYNC: 'Out of sync with Stripe'
};

/** Things that need a person now (vs. retries that will likely clear on their own). */
export const URGENT_HEALTH: ReadonlySet<HealthIssue['kind']> = new Set([
	'WEBHOOK_FAILED',
	'INVOICE_REQUEST_DEAD',
	'FOLLOW_UP_DEAD',
	'DISPUTE_OPEN'
]);
