import { and, count, eq, lt } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import {
	invoiceTable,
	paperInvoiceTransactionTable
} from '$lib/server/database/schemas/requisition';
import { notifyOverdueInvoice } from '$lib/server/notifications/transactional';
import { overdueReminderDecision, type ReminderSkipReason } from '$lib/server/payments/paymentRules';
import { cachedInvoiceState, cachedSiblingInvoices } from '$lib/server/payments/cachedState';
import { logger } from '$lib/server/logger';

export type OverdueReminderRun = {
	overdue: number;
	notified: number;
	skipped: Partial<Record<ReminderSkipReason, number>>;
	failures: Array<{ invoiceId: string; error: string }>;
};

async function successfulPaperPayments(invoiceId: string): Promise<number> {
	const [row] = await db
		.select({ n: count() })
		.from(paperInvoiceTransactionTable)
		.where(
			and(
				eq(paperInvoiceTransactionTable.invoiceId, invoiceId),
				eq(paperInvoiceTransactionTable.transactionType, 'PAYMENT'),
				eq(paperInvoiceTransactionTable.status, 'SUCCESSFUL')
			)
		);
	return Number(row?.n ?? 0);
}

/**
 * Email the practice about each overdue invoice — but only where nothing has
 * happened on it payment-wise (see overdueReminderDecision). Stripe invoices are
 * checked live against Stripe, not our cached status.
 */
export async function sendOverdueInvoiceReminders(now: Date = new Date()): Promise<OverdueReminderRun> {
	const today = new Date(now);
	today.setHours(0, 0, 0, 0);

	const overdue = await db
		.select()
		.from(invoiceTable)
		.where(and(eq(invoiceTable.status, 'open'), lt(invoiceTable.dueDate, today)));

	const run: OverdueReminderRun = { overdue: overdue.length, notified: 0, skipped: {}, failures: [] };

	// Per-invoice failures shouldn't kill the whole batch — keep going and report at end.
	for (const invoice of overdue) {
		try {
			const isStripe = invoice.invoiceType !== 'PAPER' && !!invoice.stripeInvoiceId;
			const [live, siblings, paperPayments] = await Promise.all([
				// From our cache, reconciled from Stripe by platform-api. Never synced
				// yet → null → no reminder (fails closed, as an unreachable Stripe did).
				isStripe ? cachedInvoiceState(invoice.id) : Promise.resolve(null),
				cachedSiblingInvoices({ invoiceId: invoice.id, timesheetId: invoice.timesheetId }),
				isStripe ? Promise.resolve(0) : successfulPaperPayments(invoice.id)
			]);

			const decision = overdueReminderDecision({
				invoiceType: isStripe ? 'STRIPE' : 'PAPER',
				amountPaid: Number(invoice.amountPaid ?? 0),
				paperPayments,
				live,
				siblings
			});
			if (!decision.send) {
				run.skipped[decision.reason] = (run.skipped[decision.reason] ?? 0) + 1;
				continue;
			}

			await notifyOverdueInvoice(invoice);
			run.notified++;
		} catch (err) {
			logger.error('overdue reminder failed', { error: err, invoiceId: invoice.id });
			run.failures.push({
				invoiceId: invoice.id,
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	return run;
}
