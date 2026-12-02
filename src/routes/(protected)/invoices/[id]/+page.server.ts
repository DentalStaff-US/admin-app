import { message, superValidate } from 'sveltekit-superforms/server';
import {
	accrueCommissionForPaidInvoice,
	reverseCommissionForInvoice
} from '$lib/server/affiliate/accrual';
import { voidStripeInvoice, getStripeInvoicePayments } from '$lib/server/stripe';
import {
	chargeInvoice,
	loadInvoicePaymentView,
	isRefundedDuplicate,
	refundInvoicePayment,
	syncInvoiceRowFromLive,
	type InvoicePaymentView
} from '$lib/server/payments/invoicePayments';
import { isCollectingOrCollected } from '$lib/server/payments/paymentRules';
import { tryLoadLiveInvoiceState } from '$lib/server/payments/stripeLiveState';
import { redirect, fail } from '@sveltejs/kit';
import type { PageServerLoad, RequestEvent } from './$types';
import { USER_ROLES } from '$lib/config/constants';
import {
	getInvoiceById,
	getInvoiceByIdAdmin,
	getPaperTransactionsByInvoiceId,
	getLiveInvoicesForTimesheet,
	voidTimesheetWithInvoice
} from '$lib/server/database/queries/requisitions';
import { getClientProfilebyUserId } from '$lib/server/database/queries/clients';
import { syncRequisitionPaymentStatus } from '$lib/server/requisitions/paymentStatus';
import { setFlash } from 'sveltekit-flash-message/server';
import { z } from 'zod';
import db from '$lib/server/database/drizzle';
import {
	invoiceTable,
	paperInvoiceTransactionTable
} from '$lib/server/database/schemas/requisition';
import { eq } from 'drizzle-orm';
import {
	notifyInvoicePaymentProcessed,
	notifyMiscellaneousTransaction
} from '$lib/server/notifications/transactional';
import { voidInvoiceAndNotify } from '$lib/server/invoices/voidNotify';
import { writeActionHistory } from '$lib/server/database/queries/admin';
import { recordView } from '$lib/server/audit/audit';
import { getActivityForEntity } from '$lib/server/audit/queries';
import { can } from '$lib/authz';
import { checkIsAdmin } from '$lib/_helpers/checkIsAdmin';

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
		// Read-through the Stripe payment ledger for the per-payment history — admin
		// only, and only for Stripe invoices that have a Stripe id.
		const stripePayments =
			invoiceDetails?.invoice?.invoiceType !== 'PAPER' && invoiceDetails?.invoice?.stripeInvoiceId
				? await getStripeInvoicePayments(invoiceDetails.invoice.stripeInvoiceId)
				: [];
		const activity = invoiceDetails ? await getActivityForEntity('INVOICES', event.params.id) : [];
		// Live from Stripe (the source of truth): decides whether "Process
		// payment" is offered, and refreshes our cached row if it drifted.
		const payment: InvoicePaymentView | null = invoiceDetails
			? await loadInvoicePaymentView(invoiceDetails.invoice)
			: null;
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
		const payment: InvoicePaymentView | null = invoiceDetails
			? await loadInvoicePaymentView(invoiceDetails.invoice)
			: null;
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

		const invoice = await getInvoiceByIdAdmin(id);
		if (!invoice) redirect(302, '/invoices');

		try {
			// chargeInvoice re-reads Stripe and re-checks the gate (status, anything
			// processing, paid duplicates) under a per-invoice lock, then pays with an
			// idempotency key. Our DB status is never what decides to take money.
			const outcome = await chargeInvoice(invoice.invoice);

			if (outcome.kind === 'busy') {
				const msg = 'A payment for this invoice is already being processed. Refresh in a moment.';
				setFlash({ type: 'error', message: msg }, event);
				return fail(409, { error: msg });
			}
			if (outcome.kind === 'refused') {
				setFlash({ type: 'error', message: `Payment not started: ${outcome.reason}` }, event);
				return fail(409, { error: outcome.reason });
			}

			const { live, paidAt } = outcome;
			await syncInvoiceRowFromLive(invoice.invoice, live, paidAt);

			const processing = live.status !== 'paid';
			await writeActionHistory({
				table: 'INVOICES',
				userId: user.id,
				action: 'PAYMENT_RECORDED',
				entityId: id,
				beforeState: { status: invoice.invoice.status, amountPaid: invoice.invoice.amountPaid },
				afterState: { status: live.status, amountPaid: (live.amountPaid / 100).toFixed(2) },
				metadata: {
					via: 'STRIPE_PAY',
					stripeInvoiceId: invoice.invoice.stripeInvoiceId,
					amountPaid: (live.amountPaid / 100).toFixed(2),
					processing,
					timesheetId: invoice.invoice.timesheetId ?? null
				}
			});

			// A perm placement paid in full should stop reading "Payment Required".
			await syncRequisitionPaymentStatus(invoice.invoice.requisitionId, user.id);

			if (processing) {
				// Bank (ACH) payments settle over a few business days; the webhook
				// finishes the job when Stripe confirms.
				setFlash(
					{ type: 'success', message: 'Payment started — processing with the bank. It usually settles in 3–5 business days.' },
					event
				);
				return { success: true };
			}

			try {
				await notifyInvoicePaymentProcessed(id);
			} catch (notifyErr) {
				console.error('payment-processed email failed (payment stands):', notifyErr);
			}
			setFlash({ type: 'success', message: 'Invoice paid' }, event);
			return { success: true };
		} catch (err) {
			console.error('Error processing invoice:', err);
			setFlash(
				{
					type: 'error',
					message: `Failed to process invoice: ${(err as { raw?: { message?: string } })?.raw?.message ?? 'Unknown error'}`
				},
				event
			);
			return fail(400, { error: 'Failed to process invoice' });
		}
	},

	refundPayment: async (event: RequestEvent) => {
		const id = event.params.id;
		const user = event.locals.user;
		if (!user || !can(user, 'payments.record')) redirect(302, '/auth/sign-in');

		const invoice = await getInvoiceByIdAdmin(id);
		if (!invoice) redirect(302, '/invoices');

		const parsed = RefundPaymentSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) {
			const msg = parsed.error.issues[0]?.message ?? 'Invalid refund';
			setFlash({ type: 'error', message: msg }, event);
			return fail(400, { error: msg });
		}

		try {
			const outcome = await refundInvoicePayment(invoice.invoice, {
				paymentIntentId: parsed.data.paymentIntentId,
				amountCents: parsed.data.amount,
				reason: parsed.data.reason,
				note: parsed.data.note,
				actorUserId: user.id
			});
			if (outcome.kind === 'busy') {
				const msg = 'A refund for this invoice is already being processed. Refresh in a moment.';
				setFlash({ type: 'error', message: msg }, event);
				return fail(409, { error: msg });
			}
			if (outcome.kind === 'refused') {
				setFlash({ type: 'error', message: `Refund not issued: ${outcome.reason}` }, event);
				return fail(409, { error: outcome.reason });
			}

			await writeActionHistory({
				table: 'INVOICES',
				userId: user.id,
				action: 'PAYMENT_REVERSED',
				entityId: id,
				metadata: {
					via: 'STRIPE_REFUND',
					stripeRefundId: outcome.refundId,
					refundStatus: outcome.status,
					paymentIntentId: parsed.data.paymentIntentId,
					amount: outcome.amount.toFixed(2),
					reason: parsed.data.reason,
					note: parsed.data.note ?? null,
					timesheetId: invoice.invoice.timesheetId ?? null
				}
			});

			// A fully refunded duplicate is retired (voided on our side) so the
			// timesheet is left with the one invoice that stands.
			let retired = false;
			if (invoice.invoice.timesheetId) {
				const siblings = await getLiveInvoicesForTimesheet(invoice.invoice.timesheetId);
				if (await isRefundedDuplicate(invoice.invoice, siblings.length)) {
					const reason = 'Duplicate invoice — payment refunded.';
					await voidInvoiceAndNotify(id, reason);
					await writeActionHistory({
						table: 'INVOICES',
						userId: user.id,
						action: 'VOID',
						entityId: id,
						beforeState: { status: invoice.invoice.status },
						afterState: { status: 'void' },
						metadata: { reason, duplicate: true, refunded: true }
					});
					retired = true;
				}
			}

			setFlash(
				{
					type: 'success',
					message: `Refund of $${outcome.amount.toFixed(2)} issued.${retired ? ' This duplicate invoice is now voided.' : ''} Card refunds usually reach the customer in 5–10 business days.`
				},
				event
			);
			return { success: true };
		} catch (err) {
			console.error('Error refunding payment:', err);
			setFlash(
				{
					type: 'error',
					message: `Refund failed: ${(err as { raw?: { message?: string } })?.raw?.message ?? 'Unknown error'}`
				},
				event
			);
			return fail(400, { error: 'Refund failed' });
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
			// Fetch current invoice state
			const [currentInvoice] = await db
				.select({
					status: invoiceTable.status,
					amountRemaining: invoiceTable.amountRemaining,
					amountPaid: invoiceTable.amountPaid,
					total: invoiceTable.total,
					timesheetId: invoiceTable.timesheetId,
					requisitionId: invoiceTable.requisitionId
				})
				.from(invoiceTable)
				.where(eq(invoiceTable.id, invoiceId))
				.limit(1);

			if (!currentInvoice) {
				setFlash({ type: 'error', message: 'Invoice not found' }, event);
				return { form };
			}

			// A voided invoice is dead — no payments/refunds/adjustments may post
			// against it.
			if (currentInvoice.status === 'void') {
				setFlash(
					{ type: 'error', message: 'Cannot record a transaction on a voided invoice' },
					event
				);
				return fail(400, { form });
			}

			const currentRemaining = parseFloat(String(currentInvoice.amountRemaining ?? 0));
			const currentPaid = parseFloat(String(currentInvoice.amountPaid ?? 0));

			// Calculate new balances based on transaction type
			let newRemaining: number;
			let newPaid: number;
			let newStatus: 'open' | 'paid' = 'open';

			if (transactionType === 'PAYMENT') {
				newRemaining = Math.max(0, currentRemaining - amount);
				newPaid = currentPaid + amount;
			} else if (transactionType === 'REFUND') {
				newRemaining = currentRemaining + amount;
				newPaid = Math.max(0, currentPaid - amount);
			} else {
				// ADJUSTMENT
				newRemaining = Math.max(0, currentRemaining - amount);
				newPaid = currentPaid + amount;
			}

			if (newRemaining <= 0) newStatus = 'paid';

			// Write transaction record
			const transactionId = crypto.randomUUID();
			await db.insert(paperInvoiceTransactionTable).values({
				id: transactionId,
				invoiceId,
				timesheetId: null,
				batchNumber: batchNumber || null,
				transactionType,
				status: 'SUCCESSFUL',
				amount: amount.toFixed(2),
				details: notes ? { notes } : null
			});

			// Update invoice balances and status
			await db
				.update(invoiceTable)
				.set({
					amountRemaining: newRemaining.toFixed(2),
					amountPaid: newPaid.toFixed(2),
					status: newStatus,
					// Clear the paid timestamp when a transaction (e.g. a REFUND) reopens
					// an invoice — `undefined` would leave the stale value in place.
					paidAt: newStatus === 'paid' ? new Date() : null,
					updatedAt: new Date()
				})
				.where(eq(invoiceTable.id, invoiceId));

			await writeActionHistory({
				table: 'INVOICES',
				userId: user.id,
				action: transactionType === 'REFUND' ? 'PAYMENT_REVERSED' : 'PAYMENT_RECORDED',
				entityId: invoiceId,
				beforeState: {
					status: currentInvoice.status,
					amountPaid: currentInvoice.amountPaid,
					amountRemaining: currentInvoice.amountRemaining
				},
				afterState: {
					status: newStatus,
					amountPaid: newPaid.toFixed(2),
					amountRemaining: newRemaining.toFixed(2)
				},
				metadata: {
					via: 'PAPER',
					transactionType,
					transactionId,
					amount: amount.toFixed(2),
					batchNumber: batchNumber || null,
					notes: notes ?? null,
					timesheetId: currentInvoice.timesheetId ?? null
				}
			});

			// Affiliate commission tracks the invoice's settled state. A PAYMENT that
			// closes the balance accrues; a REFUND that reopens a previously-paid
			// invoice reverses. Both are idempotent and swallow their own errors, so
			// neither can fail the admin's transaction.
			if (newStatus === 'paid') {
				await accrueCommissionForPaidInvoice(invoiceId);
			} else if (currentInvoice.status === 'paid') {
				await reverseCommissionForInvoice(invoiceId, `Invoice reopened by ${transactionType}.`);
			}

			// Same both ways: a PAYMENT that settles the last invoice marks the
			// placement received, a REFUND that reopens a balance puts it back.
			await syncRequisitionPaymentStatus(currentInvoice.requisitionId, user.id);

			await notifyMiscellaneousTransaction({
				invoiceId,
				transactionType,
				amount,
				notes: notes ?? null
			});

			setFlash({ type: 'success', message: 'Transaction recorded successfully' }, event);
			return message(form, 'Transaction recorded successfully');
		} catch (err) {
			console.error('Error recording paper transaction:', err);
			setFlash({ type: 'error', message: 'Failed to record transaction' }, event);
			return { form };
		}
	},

	// Reverse an erroneously-recorded paper payment — sends the invoice back to
	// `open`/owed. Recorded as an ADJUSTMENT ledger row (no new enum value) but with
	// reversal math (opposite direction to the generic ADJUSTMENT branch above).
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
			const [currentInvoice] = await db
				.select({
					status: invoiceTable.status,
					invoiceType: invoiceTable.invoiceType,
					amountRemaining: invoiceTable.amountRemaining,
					amountPaid: invoiceTable.amountPaid,
					paidAt: invoiceTable.paidAt,
					requisitionId: invoiceTable.requisitionId
				})
				.from(invoiceTable)
				.where(eq(invoiceTable.id, invoiceId))
				.limit(1);

			if (!currentInvoice) {
				setFlash({ type: 'error', message: 'Invoice not found' }, event);
				return fail(404, { form });
			}
			if (currentInvoice.invoiceType !== 'PAPER') {
				setFlash({ type: 'error', message: 'Only paper invoices can be reversed here' }, event);
				return fail(400, { form });
			}
			if (currentInvoice.status === 'void') {
				setFlash({ type: 'error', message: 'Cannot reverse a payment on a voided invoice' }, event);
				return fail(400, { form });
			}

			const currentRemaining = parseFloat(String(currentInvoice.amountRemaining ?? 0));
			const currentPaid = parseFloat(String(currentInvoice.amountPaid ?? 0));

			if (currentPaid <= 0) {
				setFlash({ type: 'error', message: 'There is no recorded payment to reverse' }, event);
				return fail(400, { form });
			}
			if (amount > currentPaid) {
				setFlash(
					{ type: 'error', message: 'Reversal amount cannot exceed the amount paid' },
					event
				);
				return fail(400, { form });
			}

			// Reversal math: add back to what's owed, subtract from what's been paid.
			const newRemaining = currentRemaining + amount;
			const newPaid = Math.max(0, currentPaid - amount);
			const newStatus: 'open' | 'paid' = newRemaining > 0 ? 'open' : 'paid';

			await db.insert(paperInvoiceTransactionTable).values({
				id: crypto.randomUUID(),
				invoiceId,
				timesheetId: null,
				batchNumber: null,
				transactionType: 'ADJUSTMENT',
				status: 'SUCCESSFUL',
				amount: amount.toFixed(2),
				details: { notes: reason, reversal: true }
			});

			await db
				.update(invoiceTable)
				.set({
					amountRemaining: newRemaining.toFixed(2),
					amountPaid: newPaid.toFixed(2),
					status: newStatus,
					paidAt: newStatus === 'paid' ? currentInvoice.paidAt : null,
					updatedAt: new Date()
				})
				.where(eq(invoiceTable.id, invoiceId));

			await writeActionHistory({
				table: 'INVOICES',
				userId: user.id,
				action: 'PAYMENT_REVERSED',
				entityId: invoiceId,
				beforeState: {
					status: currentInvoice.status,
					amountPaid: currentInvoice.amountPaid,
					amountRemaining: currentInvoice.amountRemaining,
					paidAt: currentInvoice.paidAt
				},
				afterState: {
					status: newStatus,
					amountPaid: newPaid.toFixed(2),
					amountRemaining: newRemaining.toFixed(2),
					paidAt: newStatus === 'paid' ? currentInvoice.paidAt : null
				},
				metadata: { operation: 'REVERSE_PAYMENT', reason, amount: amount.toFixed(2) }
			});

			// Reversing a payment reopens the balance, so a placement previously marked
			// received goes back to awaiting payment.
			await syncRequisitionPaymentStatus(currentInvoice.requisitionId, user.id);

			await notifyMiscellaneousTransaction({
				invoiceId,
				transactionType: 'ADJUSTMENT',
				amount,
				notes: reason
			});

			setFlash({ type: 'success', message: 'Payment reversed successfully' }, event);
			return message(form, 'Payment reversed successfully');
		} catch (err) {
			console.error('Error reversing paper payment:', err);
			setFlash({ type: 'error', message: 'Failed to reverse payment' }, event);
			return fail(500, { form });
		}
	},

	// Void a paper invoice — marks it dead (mirrors Stripe void semantics: status
	// change only, no refund/balance change). Leaves the ledger as historical record.
	// Void an invoice — works for BOTH paper and Stripe, from anywhere.
	//  - Timesheet-linked: run the full cleanup (voidTimesheetWithInvoice) so the
	//    behavior is consistent no matter which direction the void starts from —
	//    it voids the invoice AND the timesheet and releases its workdays, so a
	//    fresh DRAFT regenerates for correction and re-invoicing.
	//  - One-off/manual: void the invoice only (Stripe via the API first, then DB).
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
			const [currentInvoice] = await db
				.select({
					status: invoiceTable.status,
					invoiceType: invoiceTable.invoiceType,
					stripeInvoiceId: invoiceTable.stripeInvoiceId,
					timesheetId: invoiceTable.timesheetId
				})
				.from(invoiceTable)
				.where(eq(invoiceTable.id, invoiceId))
				.limit(1);

			if (!currentInvoice) {
				setFlash({ type: 'error', message: 'Invoice not found' }, event);
				return fail(404, { form });
			}
			if (currentInvoice.status === 'void') {
				setFlash({ type: 'error', message: 'Invoice is already voided' }, event);
				return fail(400, { form });
			}
			if (currentInvoice.status === 'paid') {
				setFlash(
					{ type: 'error', message: 'Invoice is already paid — a refund is required, not a void' },
					event
				);
				return fail(400, { form });
			}

			// Stripe decides: never void an invoice that has collected money or has a
			// payment in flight (an ACH payment can still succeed after we void).
			if (currentInvoice.invoiceType === 'STRIPE' && currentInvoice.stripeInvoiceId) {
				const live = await tryLoadLiveInvoiceState(currentInvoice.stripeInvoiceId);
				if (!live) {
					setFlash(
						{ type: 'error', message: "Couldn't confirm this invoice with Stripe — nothing was voided. Try again shortly." },
						event
					);
					return fail(503, { form });
				}
				if (isCollectingOrCollected(live)) {
					setFlash(
						{
							type: 'error',
							message:
								'Stripe shows a payment on this invoice (paid or still processing). Refund it instead of voiding.'
						},
						event
					);
					return fail(409, { form });
				}
			}

			// A duplicate invoice (its timesheet is billed by another live invoice)
			// is voided on its own — the timesheet and the invoice that stands stay.
			const isDuplicate =
				!!currentInvoice.timesheetId &&
				(await getLiveInvoicesForTimesheet(currentInvoice.timesheetId)).length > 1;

			if (isDuplicate) {
				if (currentInvoice.invoiceType === 'STRIPE' && currentInvoice.stripeInvoiceId) {
					await voidStripeInvoice(currentInvoice.stripeInvoiceId);
				}
			} else if (currentInvoice.timesheetId) {
				// Timesheet-linked: full cleanup. Voids the invoice (Stripe via the API,
				// paper directly), voids the timesheet, and detaches its workdays so the
				// processTimesheetCreation cron regenerates a fresh DRAFT for correction.
				await voidTimesheetWithInvoice(currentInvoice.timesheetId, user.id);
			} else if (currentInvoice.invoiceType === 'STRIPE' && currentInvoice.stripeInvoiceId) {
				// Standalone Stripe invoice: void in Stripe FIRST (outside the DB write)
				// so a Stripe rejection doesn't desync our DB. Throws if paid/void.
				await voidStripeInvoice(currentInvoice.stripeInvoiceId);
			}

			// Flip the record to void and email the client — atomically and exactly
			// once, no matter which path we took above or whether the Stripe
			// invoice.voided webhook also fires. Returns false only if it was already
			// void (someone else already notified).
			await voidInvoiceAndNotify(invoiceId, reason);

			await writeActionHistory({
				table: 'INVOICES',
				userId: user.id,
				action: 'VOID',
				entityId: invoiceId,
				beforeState: { status: currentInvoice.status },
				afterState: { status: 'void' },
				metadata: {
					operation: 'VOID',
					reason,
					invoiceType: currentInvoice.invoiceType,
					timesheetVoided: !!currentInvoice.timesheetId && !isDuplicate,
					duplicate: isDuplicate
				}
			});

			setFlash({ type: 'success', message: 'Invoice voided successfully' }, event);
			return message(form, 'Invoice voided successfully');
		} catch (err) {
			console.error('Error voiding invoice:', err);
			const detail =
				err && typeof err === 'object' && 'body' in err
					? (err as { body?: { message?: string } }).body?.message
					: (err as Error)?.message;
			setFlash({ type: 'error', message: detail ? `Failed to void invoice: ${detail}` : 'Failed to void invoice' }, event);
			return fail(500, { form });
		}
	}
};
