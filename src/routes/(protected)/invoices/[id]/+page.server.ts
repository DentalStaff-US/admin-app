import { message, superValidate } from 'sveltekit-superforms/server';
import { redirect, fail } from '@sveltejs/kit';
import { randomUUID } from 'node:crypto';
import type { PageServerLoad, RequestEvent } from './$types';
import { USER_ROLES } from '$lib/config/constants';
import {
	getInvoiceById,
	getInvoiceByIdAdmin,
	getPaperTransactionsByInvoiceId,
	voidTimesheetWithInvoice
} from '$lib/server/database/queries/requisitions';
import { getClientProfilebyUserId } from '$lib/server/database/queries/clients';
import { setFlash } from 'sveltekit-flash-message/server';
import { z } from 'zod';
import { recordView } from '$lib/server/audit/audit';
import { getActivityForEntity } from '$lib/server/audit/queries';
import { can } from '$lib/authz';
import { checkIsAdmin } from '$lib/_helpers/checkIsAdmin';
import { api, ApiError, unwrap } from '$lib/server/api';
import { logger } from '$lib/server/logger';
import {
	toPaymentView,
	toStripePayments,
	UNREACHABLE_VIEW,
	type InvoicePaymentView,
	type StripePaymentView
} from '$lib/server/payments/apiViews';

/** Money now moves through platform-api (sprint 2). Each submit gets its own Idempotency-Key. */
const key = (what: string, invoiceId: string) => `${what}-${invoiceId}-${randomUUID()}`;
/** The API's refusal message (gate reason, "already voided"…), or a generic fallback. */
const apiMessage = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);
const apiStatus = (err: unknown) => (err instanceof ApiError && err.status < 500 ? err.status : 500);

const RecordTransactionSchema = z.object({
	invoiceId: z.string().min(1),
	amount: z.string().transform((val) => {
		const parsed = parseFloat(val);
		if (isNaN(parsed) || parsed <= 0) throw new Error('Amount must be a positive number');
		return parsed;
	}),
	transactionType: z.enum(['PAYMENT', 'REFUND', 'ADJUSTMENT']).default('PAYMENT'),
	batchNumber: z.string().optional(),
	notes: z.string().optional()
});

const ReversePaymentSchema = z.object({
	invoiceId: z.string().min(1),
	amount: z.string().transform((val) => {
		const parsed = parseFloat(val);
		if (isNaN(parsed) || parsed <= 0) throw new Error('Amount must be a positive number');
		return parsed;
	}),
	reason: z.string().min(1, 'A reason is required')
});

const RefundPaymentSchema = z.object({
	paymentIntentId: z.string().startsWith('pi_'),
	// Dollars; blank = refund everything still refundable on that payment.
	amount: z
		.string()
		.optional()
		.transform((v) => (v && v.trim() ? Math.round(parseFloat(v) * 100) : undefined))
		.refine((v) => v === undefined || (Number.isFinite(v) && v > 0), 'Amount must be positive'),
	reason: z.enum(['duplicate', 'requested_by_customer']).default('requested_by_customer'),
	note: z.string().trim().optional()
});

const VoidInvoiceSchema = z.object({
	invoiceId: z.string().min(1),
	// Optional — the admin may void without a note. Falls back to a default reason.
	reason: z.string().trim().optional()
});

export const load: PageServerLoad = async (event) => {
	const user = event.locals.user;
	if (!user) redirect(302, '/auth/sign-in');

	if (checkIsAdmin(user.role)) {
		const invoiceDetails = await getInvoiceByIdAdmin(event.params.id);
		const transactionForm = await superValidate(RecordTransactionSchema);
		const paperTransactions = await getPaperTransactionsByInvoiceId(event.params.id);
		const activity = invoiceDetails ? await getActivityForEntity('INVOICES', event.params.id) : [];
		// Live from Stripe via platform-api (the source of truth): decides whether
		// "Process payment" is offered, what can be refunded, and the payment
		// history; refreshes our cached row if it drifted. Fails closed.
		let payment: InvoicePaymentView | null = null;
		let stripePayments: StripePaymentView[] = [];
		if (invoiceDetails) {
			try {
				const state = unwrap(
					await api(event, 'admin').GET('/payments/invoices/{invoiceId}/payment-state', { params: { path: { invoiceId: event.params.id } } })
				);
				payment = toPaymentView(state);
				stripePayments = toStripePayments(state);
			} catch (err) {
				logger.error('invoice payment state unavailable', { error: err, invoiceId: event.params.id });
				payment = UNREACHABLE_VIEW;
			}
		}
		if (invoiceDetails) {
			void recordView({
				entityType: 'INVOICES',
				entityId: event.params.id,
				metadata: {
					status: invoiceDetails.invoice.status,
					invoiceType: invoiceDetails.invoice.invoiceType,
					amount: invoiceDetails.invoice.amountDue
				}
			});
		}
		return {
			user,
			invoice: invoiceDetails,
			transactionForm,
			paperTransactions,
			stripePayments,
			activity,
			payment
		};
	}

	if (user.role === USER_ROLES.CLIENT) {
		if (!user.completedOnboarding) redirect(302, '/onboarding/client/company');
		const client = await getClientProfilebyUserId(user.id);
		const invoiceDetails = await getInvoiceById(event.params.id, client.id);
		const paperTransactions = await getPaperTransactionsByInvoiceId(event.params.id);
		// Same live gate as admin: the Pay button only appears when a new payment
		// can't double-charge (nothing processing, no paid duplicate).
		let payment: InvoicePaymentView | null = null;
		if (invoiceDetails) {
			try {
				payment = toPaymentView(
					unwrap(await api(event, 'practice').GET('/payments/invoices/{invoiceId}/payment-state', { params: { path: { invoiceId: event.params.id } } }))
				);
			} catch (err) {
				logger.error('invoice payment state unavailable', { error: err, invoiceId: event.params.id });
				payment = UNREACHABLE_VIEW;
			}
		}
		// This is the row the client can't argue with: their own account opened
		// their own invoice. Only written when the scoped lookup actually found it.
		if (invoiceDetails) {
			void recordView({
				entityType: 'INVOICES',
				entityId: event.params.id,
				metadata: {
					status: invoiceDetails.invoice.status,
					invoiceType: invoiceDetails.invoice.invoiceType,
					amount: invoiceDetails.invoice.amountDue,
					clientId: client.id
				}
			});
		}
		return {
			user,
			invoice: invoiceDetails,
			transactionForm: null,
			paperTransactions,
			stripePayments: [],
			activity: [],
			payment
		};
	}

	return {
		user,
		invoice: null,
		transactionForm: null,
		paperTransactions: [],
		stripePayments: [],
		activity: [],
		payment: null
	};
};

export const actions = {
	adminProcessInvoice: async (event: RequestEvent) => {
		const id = event.params.id;
		const user = event.locals.user;
		if (!user || !can(user, 'payments.record')) redirect(302, '/auth/sign-in');

		try {
			// platform-api re-reads Stripe and re-checks the gate (status, anything
			// processing, paid duplicates) under a per-invoice lock, then pays with a
			// Stripe idempotency key. Our DB status is never what decides to take money.
			const r = unwrap(
				await api(event, 'admin').POST('/payments/invoices/{invoiceId}/charge', {
					params: { path: { invoiceId: id }, header: { 'idempotency-key': key('charge', id) } }
				})
			);
			if (r.status === 'processing') {
				// Bank (ACH) payments settle over a few business days; the webhook
				// finishes the job when Stripe confirms.
				setFlash({ type: 'success', message: 'Payment started — processing with the bank. It usually settles in 3–5 business days.' }, event);
				return { success: true };
			}
			setFlash({ type: 'success', message: 'Invoice paid' }, event);
			return { success: true };
		} catch (err) {
			logger.error('invoice charge failed', { error: err, invoiceId: id, distinctId: user.id });
			const msg = apiMessage(err, 'Failed to process invoice');
			setFlash({ type: 'error', message: msg }, event);
			return fail(apiStatus(err), { error: msg });
		}
	},

	refundPayment: async (event: RequestEvent) => {
		const id = event.params.id;
		const user = event.locals.user;
		if (!user || !can(user, 'payments.record')) redirect(302, '/auth/sign-in');

		const parsed = RefundPaymentSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) {
			const msg = parsed.error.issues[0]?.message ?? 'Invalid refund';
			setFlash({ type: 'error', message: msg }, event);
			return fail(400, { error: msg });
		}

		try {
			const r = unwrap(
				await api(event, 'admin').POST('/payments/invoices/{invoiceId}/refunds', {
					params: { path: { invoiceId: id }, header: { 'idempotency-key': key('refund', id) } },
					body: {
						paymentIntentId: parsed.data.paymentIntentId,
						reason: parsed.data.reason,
						...(parsed.data.amount ? { amountCents: parsed.data.amount } : {}),
						...(parsed.data.note ? { note: parsed.data.note } : {})
					}
				})
			);
			setFlash(
				{
					type: 'success',
					message: `Refund of $${(r.amountCents / 100).toFixed(2)} issued.${r.retiredDuplicate ? ' This duplicate invoice is now voided.' : ''} Card refunds usually reach the customer in 5–10 business days.`
				},
				event
			);
			return { success: true };
		} catch (err) {
			logger.error('refund failed', { error: err, invoiceId: id, distinctId: user.id });
			const msg = apiMessage(err, 'Refund failed');
			setFlash({ type: 'error', message: msg }, event);
			return fail(apiStatus(err), { error: msg });
		}
	},

	recordPaperTransaction: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user || !can(user, 'payments.record')) redirect(302, '/auth/sign-in');

		const form = await superValidate(event, RecordTransactionSchema);
		if (!form.valid) {
			setFlash({ type: 'error', message: 'Invalid transaction data' }, event);
			return { form };
		}
		const { invoiceId, amount, transactionType, batchNumber, notes } = form.data;

		try {
			unwrap(
				await api(event, 'admin').POST('/payments/invoices/{invoiceId}/paper-transactions', {
					params: { path: { invoiceId }, header: { 'idempotency-key': key('paper', invoiceId) } },
					body: { amountCents: Math.round(amount * 100), transactionType, batchNumber: batchNumber || null, notes: notes ?? null }
				})
			);
			setFlash({ type: 'success', message: 'Transaction recorded successfully' }, event);
			return message(form, 'Transaction recorded successfully');
		} catch (err) {
			logger.error('paper transaction failed', { error: err, invoiceId, distinctId: user.id });
			setFlash({ type: 'error', message: apiMessage(err, 'Failed to record transaction') }, event);
			return fail(apiStatus(err), { form });
		}
	},

	// Reverse an erroneously-recorded paper payment — sends the invoice back to owed.
	reversePaperPayment: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user || !can(user, 'payments.record')) redirect(302, '/auth/sign-in');

		const form = await superValidate(event, ReversePaymentSchema);
		if (!form.valid) {
			setFlash({ type: 'error', message: 'Invalid reversal data' }, event);
			return fail(400, { form });
		}
		const { invoiceId, amount, reason } = form.data;

		try {
			unwrap(
				await api(event, 'admin').POST('/payments/invoices/{invoiceId}/paper-reversals', {
					params: { path: { invoiceId }, header: { 'idempotency-key': key('reverse', invoiceId) } },
					body: { amountCents: Math.round(amount * 100), reason }
				})
			);
			setFlash({ type: 'success', message: 'Payment reversed successfully' }, event);
			return message(form, 'Payment reversed successfully');
		} catch (err) {
			logger.error('paper reversal failed', { error: err, invoiceId, distinctId: user.id });
			setFlash({ type: 'error', message: apiMessage(err, 'Failed to reverse payment') }, event);
			return fail(apiStatus(err), { form });
		}
	},

	// Void an invoice, paper or Stripe. platform-api decides with Stripe (never a
	// paid or processing one) and emails the practice once. When it was its
	// timesheet's only invoice, the sheet is retired here so its workdays
	// regenerate a fresh DRAFT for correction.
	voidInvoice: async (event: RequestEvent) => {
		const user = event.locals.user;
		if (!user || !can(user, 'invoices.void')) redirect(302, '/auth/sign-in');

		const form = await superValidate(event, VoidInvoiceSchema);
		if (!form.valid) {
			setFlash({ type: 'error', message: 'Unable to void invoice' }, event);
			return fail(400, { form });
		}
		const { invoiceId } = form.data;
		// Reason is optional in the dialog; store a default when the admin leaves it blank.
		const reason = form.data.reason?.trim() || 'No reason provided.';

		try {
			const r = unwrap(
				await api(event, 'admin').POST('/payments/invoices/{invoiceId}/void', {
					params: { path: { invoiceId }, header: { 'idempotency-key': key('void', invoiceId) } },
					body: { reason }
				})
			);
			if (r.timesheetCleanup) {
				// The invoice is already void; this retires the sheet and releases its workdays.
				await voidTimesheetWithInvoice(r.timesheetCleanup, user.id, async () => {});
			}
			setFlash({ type: 'success', message: 'Invoice voided successfully' }, event);
			return message(form, 'Invoice voided successfully');
		} catch (err) {
			logger.error('invoice void failed', { error: err, invoiceId, distinctId: user.id });
			const detail =
				err instanceof ApiError
					? err.message
					: err && typeof err === 'object' && 'body' in err
						? (err as { body?: { message?: string } }).body?.message
						: (err as Error)?.message;
			setFlash({ type: 'error', message: detail ? `Failed to void invoice: ${detail}` : 'Failed to void invoice' }, event);
			return fail(apiStatus(err), { form });
		}
	}
};
