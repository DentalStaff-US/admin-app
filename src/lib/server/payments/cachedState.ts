/**
 * Invoice payment state from OUR cache (invoices + invoice_payments), which
 * platform-api's reconcile keeps in step with Stripe (webhooks + hourly sync).
 * For read-only, low-stakes uses in this app — overdue reminders, the
 * requisition billing tab — after Stripe access moved to the API. Anything
 * that takes or returns money goes through the API, which reads Stripe live.
 */
import { and, eq, inArray, ne } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import { invoiceTable } from '$lib/server/database/schemas/requisition';
import { invoicePaymentTable } from '$lib/server/database/schemas/payments';
import type { LiveInvoiceState, LivePayment, LivePaymentStatus, SiblingInvoice } from './paymentRules';

const STATUS: Record<string, LivePaymentStatus> = {
	PROCESSING: 'processing',
	REQUIRES_ACTION: 'requires_action',
	SUCCEEDED: 'succeeded',
	FAILED: 'requires_payment_method',
	CANCELED: 'canceled'
};
const cents = (v: string | null | undefined) => Math.round(Number(v ?? 0) * 100);

type InvoiceRow = { id: string; stripeInvoiceId: string | null; stripeStatus: string | null; status: string; amountDue: string | null; amountPaid: string | null; amountRemaining: string | null; attemptCount: number | null; paidAt: Date | null };

async function paymentsFor(invoiceIds: string[]) {
	if (invoiceIds.length === 0) return new Map<string, (typeof invoicePaymentTable.$inferSelect)[]>();
	const rows = await db.select().from(invoicePaymentTable).where(inArray(invoicePaymentTable.invoiceId, invoiceIds));
	const by = new Map<string, (typeof invoicePaymentTable.$inferSelect)[]>();
	for (const r of rows) by.set(r.invoiceId, [...(by.get(r.invoiceId) ?? []), r]);
	return by;
}

function toState(inv: InvoiceRow, payments: (typeof invoicePaymentTable.$inferSelect)[]): LiveInvoiceState {
	return {
		stripeInvoiceId: inv.stripeInvoiceId ?? '',
		status: ((inv.stripeStatus ?? inv.status) as LiveInvoiceState['status']) ?? 'open',
		amountDue: cents(inv.amountDue),
		amountPaid: cents(inv.amountPaid),
		amountRemaining: cents(inv.amountRemaining),
		attemptCount: inv.attemptCount ?? 0,
		payments: payments.map(
			(p): LivePayment => ({
				paymentIntentId: p.stripePaymentIntentId,
				status: STATUS[p.status] ?? 'requires_payment_method',
				amount: cents(p.amount),
				amountRefunded: cents(p.amountRefunded),
				methodType: p.paymentMethodType,
				createdAt: p.initiatedAt,
				disputed: !!p.disputeId && !['won', 'warning_closed'].includes(p.disputeStatus ?? '')
			})
		)
	};
}

const columns = {
	id: invoiceTable.id,
	invoiceNumber: invoiceTable.invoiceNumber,
	stripeInvoiceId: invoiceTable.stripeInvoiceId,
	stripeStatus: invoiceTable.stripeStatus,
	status: invoiceTable.status,
	invoiceType: invoiceTable.invoiceType,
	amountDue: invoiceTable.amountDue,
	amountPaid: invoiceTable.amountPaid,
	amountRemaining: invoiceTable.amountRemaining,
	attemptCount: invoiceTable.attemptCount,
	paidAt: invoiceTable.paidAt
};

/** A Stripe invoice's state as last reconciled, or null when we've never synced it. */
export async function cachedInvoiceState(invoiceId: string): Promise<LiveInvoiceState | null> {
	const [inv] = await db.select({ ...columns, stripeSyncedAt: invoiceTable.stripeSyncedAt }).from(invoiceTable).where(eq(invoiceTable.id, invoiceId)).limit(1);
	if (!inv || !inv.stripeInvoiceId || !inv.stripeSyncedAt) return null;
	return toState(inv, (await paymentsFor([inv.id])).get(inv.id) ?? []);
}

/** Every OTHER live invoice billing the same timesheet, with its cached state. */
export async function cachedSiblingInvoices(opts: { invoiceId: string; timesheetId: string | null }): Promise<SiblingInvoice[]> {
	if (!opts.timesheetId) return [];
	const rows = await db
		.select(columns)
		.from(invoiceTable)
		.where(and(eq(invoiceTable.timesheetId, opts.timesheetId), ne(invoiceTable.id, opts.invoiceId), ne(invoiceTable.status, 'void')));
	const pays = await paymentsFor(rows.map((r) => r.id));
	return rows.map((r) => {
		if (r.stripeInvoiceId) return { invoiceNumber: r.invoiceNumber, live: toState(r, pays.get(r.id) ?? []) };
		// Paper sibling: described from our ledger, as before.
		const paid = r.status === 'paid' || Number(r.amountPaid ?? 0) > 0;
		return {
			invoiceNumber: r.invoiceNumber,
			live: { stripeInvoiceId: '', status: paid ? 'paid' : 'open', amountDue: 0, amountPaid: paid ? 1 : 0, amountRemaining: 0, attemptCount: 0, payments: [] }
		};
	});
}

/** Settled Stripe payments on these invoices, oldest first (the requisition billing tab). */
export async function cachedSucceededPayments(invoiceIds: string[]) {
	const by = await paymentsFor(invoiceIds);
	return [...by.entries()].flatMap(([invoiceId, ps]) =>
		ps
			.filter((p) => p.status === 'SUCCEEDED')
			.map((p) => ({ invoiceId, id: p.stripePaymentIntentId, amount: Number(p.amount), paidAt: p.succeededAt ?? p.initiatedAt, reference: p.stripeChargeId ?? p.stripePaymentIntentId }))
	);
}
