/**
 * Billing goes through platform-api (sprint 2). When this app decides to bill
 * (a timesheet approval), it freezes an invoice DRAFT — the lines, amounts,
 * recipient and method it already computed — and queues it on the shared
 * outbox in the SAME transaction as the decision. platform-api bills it
 * (createInvoiceForSource), so an approval never fails because Stripe or the
 * API is down: the request waits and is retried (MN-5).
 *
 * After the transaction commits, `nudgeInvoiceRequest` asks the API to bill it
 * right away, so the invoice usually exists before the page reloads.
 *
 * The draft shape is platform-api's InvoiceDraftSchema
 * (features/payments/invoicing.ts); the API validates it.
 */
import { outboxEventTable } from '$lib/server/database/schemas/platform';
import { ApiError, serviceApi, unwrap } from '$lib/server/api';
import { logger } from '$lib/server/logger';

export const INVOICE_REQUESTED = 'payments.invoice.requested';

export type InvoiceLineCategory = 'LABOR_REGULAR' | 'LABOR_OVERTIME' | 'EXPENSE' | 'ADMIN_FEE' | 'PROCESSING_FEE' | 'PLACEMENT_FEE' | 'OTHER';

export type InvoiceDraft = {
	source: { type: 'timesheet' | 'placement' | 'one_off' | 'subscription'; id: string; decidedAt: string };
	clientId: string;
	actorUserId: string | null;
	method: 'STRIPE' | 'PAPER';
	stripeCustomerId: string | null;
	customerEmail?: string | null;
	customerName?: string | null;
	dueDate: string;
	description:
		| {
				kind: 'timesheet';
				candidateName: string;
				companyName: string | null;
				requisitionId: number | null;
				timesheetId: string;
				regularHours: number;
				overtimeHours: number;
				hasAdminFee: boolean;
				disciplineName?: string | null;
				disciplineAbbreviation?: string | null;
		  }
		| { kind: 'text'; text: string };
	stripeLines: { amountInCents: number; description: string; category?: InvoiceLineCategory; quantity?: number; unitAmountInCents?: number }[];
	paperLines: {
		id: string;
		description: string | null;
		quantity: number;
		rate: number;
		unit_amount: number;
		unit_amount_excluding_tax: number;
		amount: number;
		currency: string;
		type: 'paper';
		category?: InvoiceLineCategory;
	}[];
	metadata: Record<string, string>;
	timesheet: { id: string; requisitionId: number | null; candidateId: string; weekBeginDate: string } | null;
	requisitionId: number | null;
	candidateId: string | null;
	sourceColumn: 'timesheet' | 'manual' | 'recurring' | 'other';
};

export const invoiceRequestKey = (d: InvoiceDraft) => `invoice:${d.source.type}:${d.source.id}:${new Date(d.source.decidedAt).getTime()}`;

/** Queue the draft inside the caller's transaction. Returns the outbox event id (the same one if already queued). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function queueInvoiceRequest(tx: any, draft: InvoiceDraft): Promise<string | null> {
	const [row] = await tx
		.insert(outboxEventTable)
		.values({ topic: INVOICE_REQUESTED, payload: { draft }, dedupeKey: invoiceRequestKey(draft) })
		.onConflictDoNothing()
		.returning({ id: outboxEventTable.id });
	return row?.id ?? null;
}

export type NudgeOutcome =
	| { state: 'invoiced'; invoiceId: string; invoiceNumber: string }
	/** Queued; platform-api's drain will bill it within a minute or two. */
	| { state: 'queued'; reason: string };

/** Ask platform-api to bill a queued request now. Never throws: the request stays queued either way. */
export async function nudgeInvoiceRequest(eventId: string | null): Promise<NudgeOutcome> {
	if (!eventId) return { state: 'queued', reason: 'already queued' };
	try {
		const r = unwrap(await serviceApi().POST('/payments/invoices', { body: { eventId } }));
		if ((r.outcome === 'created' || r.outcome === 'exists') && r.invoiceId && r.invoiceNumber) {
			return { state: 'invoiced', invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber };
		}
		return { state: 'queued', reason: r.outcome === 'stale' ? 'superseded' : r.state };
	} catch (err) {
		logger.warn('invoice request nudge failed; the outbox will retry', {
			eventId,
			error: err instanceof ApiError ? `${err.status} ${err.code}: ${err.message}` : err
		});
		return { state: 'queued', reason: err instanceof ApiError ? err.code : 'unreachable' };
	}
}
