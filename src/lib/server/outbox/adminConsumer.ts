/**
 * The admin app's half of the outbox (02 §8). platform-api's payments feature
 * queues side effects this app still owns under `app.admin.*` topics, in the
 * same transaction as the money change; this drains them every minute.
 *
 * At-least-once, like the API's drain: each handler is idempotent or harmless
 * to repeat (commission accrual/reversal and requisition status are
 * idempotent; an email may in rare cases repeat after a crash mid-send).
 * Failures back off 30 s → 6 h and go DEAD after 10 attempts, logged for a
 * person. Topics without a handler here stay PENDING (never lost).
 */
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import { outboxEventTable } from '$lib/server/database/schemas/platform';
import { logger } from '$lib/server/logger';
import {
	notifyInvoiceCreated,
	notifyInvoicePaymentProcessed,
	notifyInvoicePaymentProcessing,
	notifyInvoiceVoided,
	notifyMiscellaneousTransaction
} from '$lib/server/notifications/transactional';
import { accrueCommissionForPaidInvoice, reverseCommissionForInvoice } from '$lib/server/affiliate/accrual';
import { syncRequisitionPaymentStatus } from '$lib/server/requisitions/paymentStatus';

type Payload = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : String(v ?? ''));

/** Topic → handler. Names match platform-api's features/payments/effects.ts ADMIN_TOPICS. */
export const ADMIN_OUTBOX_HANDLERS: Record<string, (p: Payload) => Promise<unknown>> = {
	'app.admin.payments.invoice-voided-email': (p) => notifyInvoiceVoided(str(p.invoiceId), str(p.reason)),
	'app.admin.payments.payment-succeeded-email': (p) => notifyInvoicePaymentProcessed(str(p.invoiceId)),
	'app.admin.payments.payment-processing-email': (p) => notifyInvoicePaymentProcessing(str(p.invoiceId), Number(p.amount ?? 0)),
	'app.admin.payments.invoice-created-email': (p) =>
		notifyInvoiceCreated({ invoiceId: str(p.invoiceId), hostedUrl: (p.hostedUrl as string | null) ?? null, dueDate: (p.dueDate as string | null) ?? null }),
	'app.admin.payments.misc-transaction-email': (p) =>
		notifyMiscellaneousTransaction({
			invoiceId: str(p.invoiceId),
			transactionType: p.transactionType as 'PAYMENT' | 'REFUND' | 'ADJUSTMENT',
			amount: Number(p.amount ?? 0),
			notes: (p.notes as string | null) ?? null
		}),
	'app.admin.affiliate.commission-accrue': (p) => accrueCommissionForPaidInvoice(str(p.invoiceId)),
	'app.admin.affiliate.commission-reverse': (p) => reverseCommissionForInvoice(str(p.invoiceId), str(p.reason)),
	'app.admin.requisitions.payment-status-sync': (p) => syncRequisitionPaymentStatus((p.requisitionId as number | null) ?? null, null),
	'app.admin.analytics.event': async (p) => {
		logger.event(str(p.event), { distinctId: (p.distinctId as string | null) ?? 'system', ...((p.properties as Payload) ?? {}) });
	}
};

export const MAX_ATTEMPTS = 10;
export const backoffMs = (attempt: number) => Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 6 * 3600_000);

export type DrainResult = { delivered: number; failed: number; dead: number };

/** One pass. Call under the job's advisory lock so only one drainer runs. */
export async function drainAdminOutbox(now = new Date(), limit = 50): Promise<DrainResult> {
	const topics = Object.keys(ADMIN_OUTBOX_HANDLERS);
	const due = await db
		.select({ id: outboxEventTable.id, topic: outboxEventTable.topic, payload: outboxEventTable.payload, attempts: outboxEventTable.attempts })
		.from(outboxEventTable)
		.where(and(eq(outboxEventTable.status, 'PENDING'), lte(outboxEventTable.availableAt, now), inArray(outboxEventTable.topic, topics)))
		.orderBy(asc(outboxEventTable.createdAt))
		.limit(limit);

	const r: DrainResult = { delivered: 0, failed: 0, dead: 0 };
	for (const e of due) {
		const attempt = e.attempts + 1;
		try {
			await ADMIN_OUTBOX_HANDLERS[e.topic]!((e.payload ?? {}) as Payload);
			await db.update(outboxEventTable).set({ status: 'DONE', processedAt: sql`now()`, lastError: null, attempts: attempt }).where(eq(outboxEventTable.id, e.id));
			r.delivered++;
		} catch (err) {
			const dead = attempt >= MAX_ATTEMPTS;
			const error = err instanceof Error ? err.message : String(err);
			await db
				.update(outboxEventTable)
				.set({ status: dead ? 'DEAD' : 'PENDING', attempts: attempt, availableAt: new Date(now.getTime() + backoffMs(attempt)), lastError: error.slice(0, 2000) })
				.where(eq(outboxEventTable.id, e.id));
			if (dead) {
				r.dead++;
				logger.error('admin outbox event dead; needs a person', { eventId: e.id, topic: e.topic, attempt, error });
			} else {
				r.failed++;
				logger.warn('admin outbox event failed; will retry', { eventId: e.id, topic: e.topic, attempt, error });
			}
		}
	}
	return r;
}
