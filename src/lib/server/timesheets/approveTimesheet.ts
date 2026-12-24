import db from '$lib/server/database/drizzle';
import { adminConfigTable } from '$lib/server/database/schemas/config';
import type { InvoiceLineCategory } from '$lib/server/invoices/lineCategory';
import type { PaperInvoiceLineItem } from '$lib/server/database/queries/requisitions';
import type {
	TimesheetExpenseSelect,
	TimeSheetSelect
} from '$lib/server/database/schemas/requisition';
import {
	approveTimesheet as approveTimesheetStatus,
	computeHoursBreakdown,
	getApprovedBilledHoursForWeek,
	getRequisitionById,
	getTimesheetById,
	getUnfinishedWorkdaysForTimesheet,
	listTimesheetExpenses,
	getLiveInvoicesForTimesheet
} from '$lib/server/database/queries/requisitions';
import { getCandidateProfileById } from '$lib/server/database/queries/candidates';
import { getClientProfileById, getClientSubscription } from '$lib/server/database/queries/clients';
import { getDisciplineById } from '$lib/server/database/queries/disciplines';
import { tryWithAdvisoryLock } from '$lib/server/jobs/withAdvisoryLock';
import { resolveBillingRecipient } from '$lib/server/billing/recipients';
import { nudgeInvoiceRequest, queueInvoiceRequest, type InvoiceDraft, type NudgeOutcome } from '$lib/server/payments/invoiceRequests';
import { writeActionHistory } from '$lib/server/database/queries/admin';
import { logger } from '$lib/server/logger';
import { computeAdminFee } from './adminFee';

const ADMIN_FEE_LINE_DESCRIPTION = 'Administration Fees';
const OVERTIME_LINE_DESCRIPTION = 'Overtime hours (1.5×)';

// Payment window for invoices generated from an approved timesheet. Both
// billing methods MUST use this: the Stripe path used to rely on Stripe's
// `days_until_due: 1` while the paper path fell back to "due upon receipt"
// (dueDate = now), so a paper client's invoice was overdue the instant the
// timesheet was approved — before they'd even been emailed it.
export const TIMESHEET_INVOICE_DUE_HOURS = 24;

export function timesheetInvoiceDueDate(from: Date = new Date()): Date {
	return new Date(from.getTime() + TIMESHEET_INVOICE_DUE_HOURS * 60 * 60 * 1000);
}

/**
 * A robust, human-readable description for timesheet-generated invoices (used on
 * both paper PDFs and Stripe invoices). It identifies the work (professional,
 * client, requisition, timesheet) AND explains the charges (regular vs overtime
 * hours, admin fee, card processing fee) so a client can audit the invoice at a
 * glance — the line-item amounts still live in the itemized table.
 */
export function buildTimesheetInvoiceDescription(params: {
	candidateName: string;
	companyName: string | null;
	requisitionId: number | null;
	timesheetId: string;
	regularHours: number;
	overtimeHours: number;
	hasAdminFee: boolean;
	hasProcessingFee: boolean;
	// Discipline the work was billed under, e.g. "Dental Hygienist" / "RDH".
	// Optional so a missing discipline drops the line instead of blocking billing.
	disciplineName?: string | null;
	disciplineAbbreviation?: string | null;
}): string {
	const fmtHrs = (h: number) => (Number.isInteger(h) ? String(h) : Number(h.toFixed(2)).toString());

	// "Dental Hygienist (RDH)" when both are known; whichever one exists otherwise.
	const disciplineLabel = params.disciplineName
		? params.disciplineAbbreviation
			? `${params.disciplineName} (${params.disciplineAbbreviation})`
			: params.disciplineName
		: (params.disciplineAbbreviation ?? null);

	// One field per line so the invoice memo is legible on the Stripe hosted page,
	// the paper PDF, and our in-app view (all preserve newlines). Sections are
	// separated by a blank line; charges are bulleted.
	const idLines = [
		`Professional: ${params.candidateName}`,
		disciplineLabel ? `Discipline: ${disciplineLabel}` : null,
		params.companyName ? `Client: ${params.companyName}` : null,
		params.requisitionId != null ? `Requisition #${params.requisitionId}` : null,
		`Timesheet #${params.timesheetId}`
	].filter(Boolean);

	const chargeLines = [
		params.regularHours > 0 ? `${fmtHrs(params.regularHours)} regular hrs (first 40)` : null,
		params.overtimeHours > 0 ? `${fmtHrs(params.overtimeHours)} overtime hrs at 1.5×` : null,
		params.hasAdminFee ? 'Administration fee on regular hours' : null,
		params.hasProcessingFee ? 'Card processing fee (3%)' : null
	].filter(Boolean);

	const sections = ['Dental Temp Staffing Solutions — Timesheet Invoice', idLines.join('\n')];
	if (chargeLines.length) {
		sections.push('Charges:\n' + chargeLines.map((c) => `\u2022 ${c}`).join('\n'));
	}
	return sections.join('\n\n');
}

// When a week is split across timesheets, explain on the invoice why these hours
// are overtime (the week's 40h regular allotment was already used on a prior
// timesheet).
function overtimeLineDescription(priorWeekHours: number): string {
	return priorWeekHours > 0
		? `${OVERTIME_LINE_DESCRIPTION} — week already at ${priorWeekHours.toFixed(2)} hrs on a prior timesheet`
		: OVERTIME_LINE_DESCRIPTION;
}

// Admin fee is charged on REGULAR hours only — overtime is exempt. The maths now
// lives in the pure, unit-tested adminFee module alongside override resolution;
// re-exported here so existing importers of this path keep working.
export { calculateAdminFeeCents } from './adminFee';

export type StripeLineItem = {
	amountInCents: number;
	description: string;
	/** Structural category — travels to Stripe as metadata.category. */
	category?: InvoiceLineCategory;
	// When set, the item bills as `quantity × unitAmountInCents` (hours × rate)
	// instead of a single lump `amount`. Hours can be fractional — see the
	// `quantity_decimal` handling in createStripeInvoice.
	quantity?: number;
	unitAmountInCents?: number;
};

export function buildStripeLineItems({
	regularHours,
	regularCents,
	overtimeCents,
	overtimeHours,
	effectiveRateDollars,
	adminFeeCents,
	hoursDescription,
	expenses,
	priorWeekHours = 0
}: {
	regularHours: number;
	regularCents: number;
	overtimeCents: number;
	overtimeHours: number;
	effectiveRateDollars: number;
	adminFeeCents: number;
	hoursDescription: string;
	expenses: TimesheetExpenseSelect[];
	priorWeekHours?: number;
}) {
	// Mirror the paper invoice: hours are the quantity, the hourly rate is the
	// unit price (overtime at 1.5×). Rate is integer dollars, so rateCents is an
	// exact multiple of 100 and `unit_amount × quantity_decimal` reproduces the
	// same total computeHoursBreakdown already rounded to.
	const rateCents = Math.round(effectiveRateDollars * 100);
	const overtimeRateCents = Math.round(effectiveRateDollars * 1.5 * 100);

	const lineItems: StripeLineItem[] = [];
	// Skip the regular line entirely when this timesheet is all overtime (the
	// week's 40h was already used on a prior sheet) — no $0 "Regular hours" line.
	if (regularHours > 0) {
		lineItems.push({
			amountInCents: regularCents,
			description: hoursDescription,
			category: 'LABOR_REGULAR',
			quantity: regularHours,
			unitAmountInCents: rateCents
		});
	}
	if (overtimeHours > 0 && overtimeCents > 0) {
		lineItems.push({
			amountInCents: overtimeCents,
			description: overtimeLineDescription(priorWeekHours),
			category: 'LABOR_OVERTIME',
			quantity: overtimeHours,
			unitAmountInCents: overtimeRateCents
		});
	}
	// Expenses and the admin fee are single-unit charges — no quantity/rate split.
	for (const expense of expenses) {
		lineItems.push({
			amountInCents: expense.amountCents,
			description: `Expense: ${expense.description}`,
			category: 'EXPENSE'
		});
	}
	if (adminFeeCents > 0) {
		lineItems.push({
			amountInCents: adminFeeCents,
			description: ADMIN_FEE_LINE_DESCRIPTION,
			category: 'ADMIN_FEE'
		});
	}
	// The card-processing surcharge is appended later by withCardProcessingFee
	// (only for card-paying clients), so it isn't part of the base line items.
	return lineItems;
}

export function buildPaperLineItems({
	regularHours,
	overtimeHours,
	regularCents,
	overtimeCents,
	effectiveRateDollars,
	adminFeeCents,
	hoursDescription,
	expenses,
	priorWeekHours = 0
}: {
	regularHours: number;
	overtimeHours: number;
	regularCents: number;
	overtimeCents: number;
	effectiveRateDollars: number;
	adminFeeCents: number;
	hoursDescription: string;
	expenses: TimesheetExpenseSelect[];
	priorWeekHours?: number;
}) {
	const rateCents = Math.round(effectiveRateDollars * 100);
	const overtimeRateCents = Math.round(effectiveRateDollars * 1.5 * 100);
	const items: PaperInvoiceLineItem[] = [];
	// Skip the regular line when this timesheet is all overtime (week's 40h
	// already used on a prior sheet).
	if (regularHours > 0) {
		items.push({
			id: crypto.randomUUID(),
			description: hoursDescription,
			quantity: regularHours,
			rate: rateCents,
			unit_amount: rateCents,
			unit_amount_excluding_tax: rateCents,
			amount: regularCents,
			currency: 'usd',
			category: 'LABOR_REGULAR' as const,
			type: 'paper'
		});
	}
	if (overtimeHours > 0 && overtimeCents > 0) {
		items.push({
			id: crypto.randomUUID(),
			description: overtimeLineDescription(priorWeekHours),
			quantity: overtimeHours,
			rate: overtimeRateCents,
			unit_amount: overtimeRateCents,
			unit_amount_excluding_tax: overtimeRateCents,
			amount: overtimeCents,
			currency: 'usd',
			category: 'LABOR_OVERTIME' as const,
			type: 'paper' as const
		});
	}
	for (const expense of expenses) {
		items.push({
			id: crypto.randomUUID(),
			description: `Expense: ${expense.description}`,
			quantity: 1,
			rate: expense.amountCents,
			unit_amount: expense.amountCents,
			unit_amount_excluding_tax: expense.amountCents,
			amount: expense.amountCents,
			currency: 'usd',
			category: 'EXPENSE' as const,
			type: 'paper' as const
		});
	}
	if (adminFeeCents > 0) {
		items.push({
			id: crypto.randomUUID(),
			description: ADMIN_FEE_LINE_DESCRIPTION,
			quantity: 1,
			rate: adminFeeCents,
			unit_amount: adminFeeCents,
			unit_amount_excluding_tax: adminFeeCents,
			amount: adminFeeCents,
			currency: 'usd',
			category: 'ADMIN_FEE' as const,
			type: 'paper' as const
		});
	}
	return items;
}

export type ApproveTimesheetResult =
	/** `invoice`: billed already, or queued in platform-api (billed within a minute or two). */
	| { ok: true; timesheet: TimeSheetSelect; invoice: NudgeOutcome }
	| {
			ok: false;
			reason:
				| 'PENDING_EXPENSES'
				| 'NOT_FOUND'
				| 'NOT_PENDING'
				| 'UNFINISHED_WORKDAYS'
				| 'ZERO_AMOUNT'
				| 'NO_STRIPE_CUSTOMER'
				| 'NO_REQUISITION'
				// Another request is approving this same sheet right now.
				| 'IN_PROGRESS'
				// A live (non-void) invoice already bills this sheet, in our DB or in Stripe.
				| 'ALREADY_INVOICED'
				| 'ERROR';
			pendingExpenseCount?: number;
			unfinishedCount?: number;
			existingInvoiceNumbers?: string[];
	  };

type ApprovableStatus = 'DRAFT' | 'PENDING' | 'DISCREPANCY' | 'REJECTED';
const NORMAL_APPROVABLE: ApprovableStatus[] = ['PENDING', 'DISCREPANCY'];
// Admin override is a correction path: it may also approve a sheet that was
// never submitted (DRAFT) or was rejected.
const OVERRIDE_APPROVABLE: ApprovableStatus[] = ['DRAFT', 'PENDING', 'DISCREPANCY', 'REJECTED'];

/**
 * Single source of truth for approving a timesheet and generating its invoice.
 * Used by the admin "Approve" action (actorUserId = the admin) and the 24h
 * auto-approval job (actorUserId = null, with `autoApproved` context).
 *
 * Enforces the same guards as the manual path: no PENDING expenses, the approval
 * gate (all assigned workdays for the week have ended), a > $0 invoice, and a
 * Stripe customer for STRIPE-billed clients.
 *
 * Every deterministic guard runs BEFORE the status flip. Nothing is written
 * (no status change, no action_history row) unless the sheet can actually be
 * invoiced — the hourly auto-approval job retries stuck sheets indefinitely, and
 * a flip-then-revert on each tick used to leave the sheet momentarily APPROVED
 * and pile up two audit rows per hour. Only a genuine post-flip failure (Stripe
 * API / DB error while invoicing) rolls back, restoring the pre-flip status.
 */
export async function approveAndInvoiceTimesheet(
	timesheetId: string,
	opts: ApproveOptions
): Promise<ApproveTimesheetResult> {
	// One approval per sheet at a time, across every path (timesheet page,
	// dashboard, admin override, auto-approval cron) and every web replica. A
	// second request that arrives while the first is still talking to Stripe
	// gets IN_PROGRESS instead of billing the sheet again.
	const result = await tryWithAdvisoryLock(`timesheet-invoice:${timesheetId}`, () =>
		approveAndInvoiceLocked(timesheetId, opts)
	);
	return result ?? { ok: false, reason: 'IN_PROGRESS' };
}

type ApproveOptions = {
	actorUserId: string | null;
	autoApproved?: { submittedAt: Date };
	/** Admin override: may approve DRAFT/REJECTED sheets; audited as an override. */
	override?: boolean;
};

async function approveAndInvoiceLocked(
	timesheetId: string,
	opts: ApproveOptions
): Promise<ApproveTimesheetResult> {
	const { actorUserId } = opts;
	const allowedFrom = opts.override ? OVERRIDE_APPROVABLE : NORMAL_APPROVABLE;
	// Set once the status flip (with its invoice request) has committed: from
	// then on nothing rolls back.
	let flipped = false;
	try {
		const [adminConfig] = await db.select().from(adminConfigTable).limit(1);

		const existingExpenses = await listTimesheetExpenses(timesheetId);
		const pendingExpenses = existingExpenses.filter((e) => e.status === 'PENDING');
		if (pendingExpenses.length > 0) {
			return { ok: false, reason: 'PENDING_EXPENSES', pendingExpenseCount: pendingExpenses.length };
		}

		// Approval gate: every shift LINKED TO THIS timesheet (non-cancelled) must
		// have ended before we bill. A shift added later lands on a new sheet
		// (APPROVED) or reopens this one to DRAFT (PENDING), so it no longer needs
		// to block approval by being counted here.
		const preApproval = await getTimesheetById(timesheetId);
		if (!preApproval) {
			return { ok: false, reason: 'NOT_FOUND' };
		}
		// Only a submitted sheet can be approved — never skip PENDING. A DRAFT must
		// be submitted first; an already-APPROVED/VOID sheet can't be re-approved.
		// (DISCREPANCY is allowed: admin can approve a flagged sheet directly.)
		if (!allowedFrom.includes(preApproval.status as ApprovableStatus)) {
			return { ok: false, reason: 'NOT_PENDING' };
		}

		// A timesheet is billed exactly once. Refuse if a live invoice already
		// exists for it — in our DB, or in Stripe itself (Stripe is the source of
		// truth: an earlier failed approval may have left a Stripe invoice with
		// no row of ours).
		const existing = await getLiveInvoicesForTimesheet(timesheetId);
		if (existing.length > 0) {
			return {
				ok: false,
				reason: 'ALREADY_INVOICED',
				existingInvoiceNumbers: existing.map((i) => i.invoiceNumber)
			};
		}
		const unfinishedWorkdays = await getUnfinishedWorkdaysForTimesheet(preApproval.id);
		if (unfinishedWorkdays.length > 0) {
			return {
				ok: false,
				reason: 'UNFINISHED_WORKDAYS',
				unfinishedCount: unfinishedWorkdays.length
			};
		}

		// ---- Pre-flight: everything below reads only; no writes until it all passes.

		const requisition = preApproval.requisitionId
			? await getRequisitionById(preApproval.requisitionId)
			: null;
		if (!requisition) {
			return { ok: false, reason: 'NO_REQUISITION' };
		}

		const approvedExpenses = existingExpenses.filter((e) => e.status === 'APPROVED');
		const expensesTotalCents = approvedExpenses.reduce((sum, e) => sum + e.amountCents, 0);

		const effectiveRate = preApproval.adjustedHourlyRate ?? requisition.hourlyRate;

		// Overtime is per-week: continue the 40h regular allotment across any
		// APPROVED sibling timesheets for this candidate+requisition+week, so a
		// backfilled day on a new timesheet bills as overtime when the week is
		// already past 40h.
		const priorWeekHours = await getApprovedBilledHoursForWeek({
			candidateId: preApproval.associatedCandidateId,
			requisitionId: requisition.id,
			weekBeginDate: preApproval.weekBeginDate,
			excludeTimesheetId: preApproval.id
		});

		const breakdown = computeHoursBreakdown(
			preApproval.totalHoursWorked || 0,
			effectiveRate,
			priorWeekHours
		);
		const amountInCents = breakdown.billableCents;

		// Admin fee applies to regular hours only — overtime is exempt. A
		// per-timesheet override set before approval wins over the platform
		// setting; `snapshot` freezes whichever won onto the row below.
		const adminFee = computeAdminFee({
			regularCents: breakdown.regularCents,
			overrideAmount: preApproval.adminFeeOverride,
			overrideType: preApproval.adminFeeTypeOverride,
			platformAmount: adminConfig.adminPaymentFee,
			platformType: adminConfig.adminPaymentFeeType
		});
		const adminFeeCents = adminFee.adminFeeCents;

		const finalAmt = Math.round(amountInCents + expensesTotalCents + adminFeeCents);
		if (finalAmt <= 0) {
			return { ok: false, reason: 'ZERO_AMOUNT' };
		}

		const clientProfile = await getClientProfileById(preApproval.associatedClientId);
		const isPaperBilling = clientProfile?.profile.clientInvoiceMethod === 'PAPER';

		// STRIPE-billed clients must already have a customer (created by the
		// billing-setup flow). This is the gate that stuck sheets most often hit,
		// so it has to run before the flip — otherwise the cron flips/reverts hourly.
		const stripeCustomerId = isPaperBilling
			? null
			: await getClientSubscription(preApproval.associatedClientId);
		if (!isPaperBilling && !stripeCustomerId) {
			return { ok: false, reason: 'NO_STRIPE_CUSTOMER' };
		}
		// The Stripe-side "already billed?" search now runs in platform-api when it
		// bills (createInvoiceForSource), next to the Stripe calls.

		// Only ever put the candidate/professional's name on the invoice.
		const { candidate } = await getCandidateProfileById(preApproval.associatedCandidateId);
		const candidateName = `${candidate.user.firstName} ${candidate.user.lastName}`;

		// Requisition rows carry only `disciplineId`; the memo shows the pair.
		const discipline = await getDisciplineById(requisition.disciplineId);

		// Billing contact for this client — used both to stamp `customerEmail` on
		// the invoice row (it was previously left NULL on this path, which made the
		// overdue-reminder cron silently skip every timesheet invoice) and to
		// address the invoice-created email.
		const billingRecipient = await resolveBillingRecipient(preApproval.associatedClientId);

		// ---- Commit: flip the status and queue the invoice request in ONE
		// transaction. Billing itself happens in platform-api, which retries from
		// the outbox if Stripe or the API is down, so nothing after this point can
		// make the approval fail or need rolling back (MN-5).
		const companyName = clientProfile?.company?.companyName ?? null;
		const hoursDescription = `Regular hours worked for ${candidateName}`;
		const lineInputs = {
			regularHours: breakdown.regularHours,
			overtimeHours: breakdown.overtimeHours,
			regularCents: breakdown.regularCents,
			overtimeCents: breakdown.overtimeCents,
			effectiveRateDollars: effectiveRate ?? 0,
			adminFeeCents,
			hoursDescription,
			expenses: approvedExpenses,
			priorWeekHours
		};
		const draftFor = (approved: TimeSheetSelect): InvoiceDraft => ({
			source: { type: 'timesheet', id: approved.id, decidedAt: (approved.approvedAt ?? new Date()).toISOString() },
			clientId: approved.associatedClientId,
			actorUserId,
			method: isPaperBilling ? 'PAPER' : 'STRIPE',
			stripeCustomerId: isPaperBilling ? null : stripeCustomerId,
			customerEmail: billingRecipient?.email ?? null,
			customerName: billingRecipient?.name ?? null,
			dueDate: timesheetInvoiceDueDate().toISOString(),
			description: {
				kind: 'timesheet',
				candidateName,
				companyName,
				requisitionId: approved.requisitionId ?? null,
				timesheetId: approved.id,
				regularHours: breakdown.regularHours,
				overtimeHours: breakdown.overtimeHours,
				hasAdminFee: adminFeeCents > 0,
				disciplineName: discipline?.name ?? null,
				disciplineAbbreviation: discipline?.abbreviation ?? null
			},
			stripeLines: isPaperBilling ? [] : buildStripeLineItems(lineInputs),
			paperLines: isPaperBilling ? buildPaperLineItems(lineInputs) : [],
			metadata: { userId: actorUserId ?? 'system', timesheetId: approved.id, clientId: approved.associatedClientId },
			timesheet: {
				id: approved.id,
				requisitionId: approved.requisitionId ?? null,
				candidateId: approved.associatedCandidateId,
				weekBeginDate: approved.weekBeginDate
			},
			requisitionId: approved.requisitionId ?? null,
			candidateId: approved.associatedCandidateId,
			sourceColumn: 'timesheet'
		});

		let requestId: string | null = null;
		const timesheet = await approveTimesheetStatus(timesheetId, actorUserId, adminFee.snapshot, {
			allowedFrom,
			override: opts.override,
			onApproved: async (tx, approved) => {
				requestId = await queueInvoiceRequest(tx, draftFor(approved));
			}
		});
		if (!timesheet) {
			// Someone else flipped it between our read and our write.
			return { ok: false, reason: 'NOT_PENDING' };
		}
		flipped = true;

		// Bill it now if platform-api answers; otherwise the outbox drain does.
		const invoice = await nudgeInvoiceRequest(requestId);

		// Explicit, unambiguous audit row for timed auto-approval (silence = consent),
		// separate from the status-flip row so the history shows *why* and that no
		// person took the action.
		if (opts.autoApproved) {
			await writeActionHistory({
				table: 'TIMESHEETS',
				userId: null,
				action: 'APPROVE',
				entityId: timesheetId,
				beforeState: preApproval,
				afterState: timesheet,
				metadata: {
					status: 'APPROVED',
					autoApproved: true,
					reason:
						'Client did not approve within the 24-hour window — auto-approved (silence = consent).',
					approvalWindowHours: 24,
					submittedAt: opts.autoApproved.submittedAt,
					autoApprovedAt: new Date(),
					// An auto-approval bills at whatever was in force when the window
					// closed; record which it was so a later rate change can't be
					// mistaken for what this client was charged.
					adminFeeAmount: adminFee.resolved.amount,
					adminFeeType: adminFee.resolved.type,
					adminFeeSource: adminFee.resolved.source
				}
			});
		}

		return { ok: true, timesheet, invoice };
	} catch (err) {
		logger.error('approveAndInvoiceTimesheet failed', { error: err, timesheetId, actorUserId, flipped });
		// After the flip the approval and its invoice request are committed
		// together; a later failure (the auto-approval audit row) must not undo
		// them. Before the flip nothing was written.
		return { ok: false, reason: 'ERROR' };
	}
}
