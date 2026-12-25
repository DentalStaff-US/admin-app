import {
	pgTable,
	text,
	timestamp,
	boolean,
	smallint,
	date,
	time,
	pgEnum,
	decimal,
	serial,
	integer,
	primaryKey,
	json,
	index,
	uniqueIndex,
	uuid,
	jsonb
} from 'drizzle-orm/pg-core';
import {
	clientCompanyTable,
	clientProfileTable,
	companyOfficeLocationTable,
	type ClientProfileSelect,
	type ClientCompanySelect
} from './client';
import { candidateProfileTable, type CandidateProfileSelect } from './candidate';
import { disciplineTable, experienceLevelTable, skillCategoryTable, skillTable } from './skill';
import { userTable } from './auth';
import { sql } from 'drizzle-orm/sql';
import type Stripe from 'stripe';
import type { InvoiceLineItem } from '../queries/requisitions';

export type RawTimesheetHours = {
	date: string;
	/**
	 * Stable link back to the workday this entry's hours belong to. Lets removal
	 * paths strip exactly the right entry (instead of deleting the whole sheet)
	 * and lets the creation cron prune orphaned entries. Optional only for
	 * legacy rows written before this field existed — new writes always set it.
	 */
	workdayId?: string;
	recurrenceDayId?: string;
	hours: number;
	startTime: string;
	endTime: string;
	lunchStartTime?: string;
	lunchEndTime?: string;
};

export const timeCategoryEnum = pgEnum('time_category_enum', [
	'R',
	'PTO',
	'UPTO',
	'H',
	'OT',
	'EXREIM',
	'ME'
]);

export const requisitionStatusEnum = pgEnum('requisition_status_enum', [
	'PENDING',
	'OPEN',
	'CANCELED',
	'CLOSED',
	// Perm-only payment-tracking branch. When a client approves an application
	// on a permanent requisition we transition to PAYMENT_REQUIRED so admin can
	// bill the client; admin then manually flips to PAYMENT_RECEIVED.
	'PAYMENT_REQUIRED',
	'PAYMENT_RECEIVED'
]);

export const recurrenceDayStatusEnum = pgEnum('workday_status_enum', [
	'OPEN',
	'FILLED',
	'UNFULFILLED',
	'CANCELED'
]);

export const requisitionTable = pgTable('requisitions', {
	id: serial('id').notNull().primaryKey(),
	// Opaque, non-enumerable id for the public job board (/api/public/jobs/*).
	// The serial `id` must never leave the authenticated apps — it leaks volume
	// and lets anyone walk every posting. Existing rows are backfilled by the
	// column DEFAULT when the migration runs.
	publicId: uuid('public_id').notNull().defaultRandom().unique(),
	createdAt: timestamp('created_at', {
		withTimezone: true,
		mode: 'date'
	}).notNull(),
	updatedAt: timestamp('updated_at', {
		withTimezone: true,
		mode: 'date'
	}).notNull(),
	status: requisitionStatusEnum('status').default('PENDING').notNull(),
	title: text('name'),
	// RESTRICT, not cascade: requisitions, their shifts, timesheets and invoices
	// are the archive of record. A company/location (or the user owning it) with
	// requisitions can't be deleted out from under them — see
	// findUsersWithBusinessRecords.
	companyId: text('client_id')
		.notNull()
		.references(() => clientCompanyTable.id, { onDelete: 'restrict' }),
	locationId: text('location_id')
		.notNull()
		.references(() => companyOfficeLocationTable.id, { onDelete: 'restrict' }),
	disciplineId: text('discipline_id')
		.notNull()
		.references(() => disciplineTable.id),
	jobDescription: text('job_description').notNull(),
	specialInstructions: text('special_instructions'),
	experienceLevelId: text('experience_level_id').references(() => experienceLevelTable.id, {
		onDelete: 'set null'
	}),
	archived: boolean('archived').default(false),
	archivedDate: timestamp('archived_at', {
		withTimezone: true,
		mode: 'date'
	}),
	hourlyRate: smallint('hourly_rate'),
	permanentPosition: boolean('permanent_position').default(false),
	referenceTimezone: text('reference_timezone').notNull().default('America/New_York'),
	purchaseOrderNumber: text('purchase_order_number')
});

/**
 * How a requisition's chosen skills in ONE category must be met:
 *   ALL — the professional holds every chosen skill in the category (exact).
 *   ANY — at least one of them.
 * A category with NO row for the requisition is "No Preference" and never filters.
 */
export const skillMatchModeEnum = pgEnum('skill_match_mode', ['ALL', 'ANY']);

export const requisitionSkillCategoryTable = pgTable(
	'requisition_skill_categories',
	{
		requisitionId: integer('requisition_id')
			.notNull()
			.references(() => requisitionTable.id, { onDelete: 'cascade' }),
		categoryId: text('category_id')
			.notNull()
			.references(() => skillCategoryTable.id, { onDelete: 'restrict' }),
		matchMode: skillMatchModeEnum('match_mode').notNull().default('ALL')
	},
	(t) => ({
		pk: primaryKey({ columns: [t.requisitionId, t.categoryId] })
	})
);

/**
 * The skills chosen for a requisition. Every row's skill must belong to a category
 * that has a requisition_skill_categories row for the same requisition — enforced
 * on write (setRequisitionSkillRequirements), not by constraint.
 */
export const requisitionSkillTable = pgTable(
	'requisition_skills',
	{
		requisitionId: integer('requisition_id')
			.notNull()
			.references(() => requisitionTable.id, { onDelete: 'cascade' }),
		skillId: text('skill_id')
			.notNull()
			.references(() => skillTable.id, { onDelete: 'restrict' })
	},
	(t) => ({
		pk: primaryKey({ columns: [t.requisitionId, t.skillId] }),
		skillIdx: index('requisition_skills_skill_idx').on(t.skillId)
	})
);

export const recurrenceDayTable = pgTable(
	'recurrence_days',
	{
		id: text('id').notNull().primaryKey(),
		createdAt: timestamp('created_at', {
			withTimezone: true,
			mode: 'date'
		}).notNull(),
		updatedAt: timestamp('updated_at', {
			withTimezone: true,
			mode: 'date'
		}).notNull(),
		status: recurrenceDayStatusEnum('status').default('OPEN').notNull(),
		date: date('date').notNull(),
		dayStart: timestamp('day_start_time', { withTimezone: true }).notNull(),
		dayEnd: timestamp('day_end_time', { withTimezone: true }).notNull(),
		lunchStart: timestamp('lunch_start_time', { withTimezone: true }),
		lunchEnd: timestamp('lunch_end_time', { withTimezone: true }),
		requisitionId: integer('requisition_id').references(() => requisitionTable.id, {
			onDelete: 'restrict',
			onUpdate: 'cascade'
		}),
		archived: boolean('archived').default(false),
		archivedDate: timestamp('archived_at', {
			mode: 'date'
		})
	},
	(table) => ({
		// Enforce one active (non-archived) recurrence day per requisition+date. The
		// reuse-on-reopen path keeps a date to a single live row; archived history is
		// excluded so canceled-then-reopened cycles don't violate it.
		reqDateActiveUidx: uniqueIndex('recurrence_days_req_date_active_uidx')
			.on(table.requisitionId, table.date)
			.where(sql`${table.archived} = false`)
	})
);

export const invoiceStatusEnum = pgEnum('invoice_status', [
	'draft', // Matching Stripe's status values
	'open', // Sent/pending payment
	'paid',
	'uncollectible',
	'void'
]);
export type InvoiceStatus = (typeof invoiceStatusEnum.enumValues)[number];

export const invoiceSourceTypeEnum = pgEnum('invoice_source_type', [
	'timesheet',
	'manual',
	'recurring',
	'other'
]);
export type InvoiceSourceType = (typeof invoiceSourceTypeEnum.enumValues)[number];

export const invoiceTypeEnum = pgEnum('invoice_type', ['STRIPE', 'PAPER']);

export const invoiceTable = pgTable(
	'invoices',
	{
		// Core fields
		id: uuid('id').notNull().defaultRandom().primaryKey(),
		createdAt: timestamp('created_at', {
			withTimezone: true,
			mode: 'date'
		})
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', {
			withTimezone: true,
			mode: 'date'
		})
			.notNull()
			.defaultNow(),

		// Stripe-related fields
		stripeInvoiceId: text('stripe_invoice_id').unique(), // Maps to Stripe's 'id'
		stripeCustomerId: text('stripe_customer_id'), // Maps to Stripe's 'customer'
		stripeStatus: text('stripe_status'), // Original Stripe status for reference
		stripePdfUrl: text('stripe_pdf_url'), // Maps to 'invoice_pdf'
		stripeHostedUrl: text('stripe_hosted_url'), // Maps to 'hosted_invoice_url'
		// When we last copied this row from a live Stripe read. Older reads never
		// overwrite newer ones (webhooks can arrive out of order).
		stripeSyncedAt: timestamp('stripe_synced_at', { withTimezone: true, mode: 'date' }),

		// Invoice details
		invoiceNumber: text('invoice_number').notNull().unique(),
		status: invoiceStatusEnum('status').notNull().default('draft'),
		sourceType: invoiceSourceTypeEnum('source_type').notNull().default('manual'),

		// Financial data from Stripe
		currency: text('currency').notNull().default('usd'),
		amountDue: decimal('amount_due', { precision: 10, scale: 2 }).notNull().default('0'),
		amountPaid: decimal('amount_paid', { precision: 10, scale: 2 }).notNull().default('0'),
		amountRemaining: decimal('amount_remaining', { precision: 10, scale: 2 })
			.notNull()
			.default('0'),
		subtotal: decimal('subtotal', { precision: 10, scale: 2 }).notNull().default('0'),
		total: decimal('total', { precision: 10, scale: 2 }).notNull().default('0'),
		taxAmount: decimal('tax_amount', { precision: 10, scale: 2 }).default('0'),

		// Important dates
		dueDate: timestamp('due_date', { withTimezone: true, mode: 'date' }),
		periodStart: timestamp('period_start', { withTimezone: true, mode: 'date' }),
		periodEnd: timestamp('period_end', { withTimezone: true, mode: 'date' }),
		paidAt: timestamp('paid_at', { withTimezone: true, mode: 'date' }),
		voidedAt: timestamp('voided_at', { withTimezone: true, mode: 'date' }),
		// Why the invoice was voided — the admin's typed reason (invoice-page void)
		// or an auto-generated string (timesheet-side / Stripe-dashboard void). Set
		// atomically alongside status by voidInvoiceAndNotify; surfaced in the UI.
		voidReason: text('void_reason'),

		// Customer information. RESTRICT: an invoice is a financial record, so a
		// client (or its user) with invoices can't be deleted — ban them instead.
		clientId: text('client_id')
			.references(() => clientProfileTable.id, { onDelete: 'restrict' })
			.notNull(),
		customerEmail: text('customer_email'),
		customerName: text('customer_name'),

		// Loosely coupled relationships (nullable for flexibility)
		candidateId: text('candidate_id').references(() => candidateProfileTable.id, {
			onDelete: 'set null'
		}),
		requisitionId: integer('requisition_id').references(() => requisitionTable.id, {
			onDelete: 'set null'
		}),
		timesheetId: text('timesheet_id').references(() => timeSheetTable.id, { onDelete: 'set null' }),

		// Additional Stripe fields
		billingReason: text('billing_reason'), // manual, subscription, etc.
		collectionMethod: text('collection_method').default('send_invoice'), // send_invoice, charge_automatically
		description: text('description'),
		footer: text('footer'),
		attemptCount: integer('attempt_count').default(0),
		attempted: boolean('attempted').default(false),
		livemode: boolean('livemode').default(false),

		// Flexible data storage for line items and metadata
		lineItems: jsonb('line_items').default('[]'),
		metadata: jsonb('metadata').default('{}'),
		customFields: jsonb('custom_fields'),
		discounts: jsonb('discounts').default('[]'),

		// Payment settings
		paymentMethodTypes: jsonb('payment_method_types'),
		defaultPaymentMethod: text('default_payment_method'),

		invoiceType: invoiceTypeEnum('invoice_type').notNull().default('STRIPE'),

		// Paper invoice fields (if needed in the future)
		paperInvoiceUrl: text('paper_invoice_url'),
		paperInvoiceKey: text('paper_invoice_key')
	},
	(table) => ({
		// Core indexes
		statusIdx: index('invoice_status_idx').on(table.status),
		sourceTypeIdx: index('invoice_source_type_idx').on(table.sourceType),
		clientIdx: index('invoice_client_idx').on(table.clientId),
		dueDateIdx: index('invoice_due_date_idx').on(table.dueDate),

		// Stripe-related indexes
		stripeInvoiceIdx: index('invoice_stripe_invoice_idx').on(table.stripeInvoiceId),
		stripeCustomerIdx: index('invoice_stripe_customer_idx').on(table.stripeCustomerId),

		// Optional relationship indexes (sparse indexes if your DB supports them)
		candidateIdx: index('invoice_candidate_idx')
			.on(table.candidateId)
			.where(sql`candidate_id IS NOT NULL`),
		requisitionIdx: index('invoice_requisition_idx')
			.on(table.requisitionId)
			.where(sql`requisition_id IS NOT NULL`),
		timesheetIdx: index('invoice_timesheet_idx')
			.on(table.timesheetId)
			.where(sql`timesheet_id IS NOT NULL`),
		// A timesheet is billed by at most ONE live invoice. The last line of
		// defence behind the approval lock and compare-and-set flip: a second
		// insert for the same sheet fails, and approveAndInvoiceTimesheet then
		// discards the Stripe invoice it just made. (Nov 2026: one timesheet, three
		// invoices, three charges.) Voided invoices are exempt.
		oneLiveInvoicePerTimesheet: uniqueIndex('invoice_one_live_per_timesheet_idx')
			.on(table.timesheetId)
			.where(sql`timesheet_id IS NOT NULL AND status <> 'void'`),

		// Compound indexes for common queries
		clientStatusIdx: index('invoice_client_status_idx').on(table.clientId, table.status),
		statusDueDateIdx: index('invoice_status_due_date_idx').on(table.status, table.dueDate),
		sourceTypeStatusIdx: index('invoice_source_type_status_idx').on(table.sourceType, table.status)
	})
);

export const paperInvoiceTransactionStatusEnum = pgEnum('paper_invoice_transaction_status', [
	'SUCCESSFUL',
	'PENDING',
	'FAILED',
	'CANCELLED'
]);

export const paperInvoiceTransactionTypeEnum = pgEnum('paper_invoice_transaction_type', [
	'PAYMENT',
	'REFUND',
	'ADJUSTMENT'
]);

export const paperInvoiceTransactionTable = pgTable(
	'paper_invoice_transactions',
	{
		id: uuid('id').notNull().defaultRandom().primaryKey(),
		createdAt: timestamp('created_at', {
			withTimezone: true,
			mode: 'date'
		})
			.notNull()
			.defaultNow(),
		updatedAt: timestamp('updated_at', {
			withTimezone: true,
			mode: 'date'
		})
			.notNull()
			.defaultNow(),
		invoiceId: uuid('invoice_id')
			.references(() => invoiceTable.id, { onDelete: 'restrict' })
			.notNull(),
		timesheetId: text('timesheet_id').references(() => timeSheetTable.id, { onDelete: 'set null' }),

		batchNumber: text('batch_number'),
		transactionType: paperInvoiceTransactionTypeEnum('transaction_type')
			.notNull()
			.default('PAYMENT'), // e.g., 'payment', 'refund', 'adjustment'
		status: paperInvoiceTransactionStatusEnum('status').notNull().default('PENDING'), // e.g., 'pending', 'completed', 'failed'
		details: jsonb('details'), // Flexible field for any additional info about the transaction
		amount: decimal('amount', { precision: 10, scale: 2 }).notNull().default('0')
	},
	(table) => ({
		// Indexes for efficient querying
		// Index on invoiceId for fetching transactions related to a specific invoice
		invoiceIdx: index('paper_invoice_transaction_invoice_idx').on(table.invoiceId),
		// Index on timesheetId for fetching transactions related to a specific timesheet
		timesheetIdx: index('paper_invoice_transaction_timesheet_idx').on(table.timesheetId),
		// Compound index on status and transactionType for reporting and filtering
		statusTypeIdx: index('paper_invoice_transaction_status_type_idx').on(
			table.status,
			table.transactionType
		)
	})
);

export const workdayTable = pgTable('workdays', {
	id: text('id').notNull().primaryKey(),
	createdAt: timestamp('created_at', {
		withTimezone: true,
		mode: 'date'
	}).notNull(),
	updatedAt: timestamp('updated_at', {
		withTimezone: true,
		mode: 'date'
	}).notNull(),
	candidateId: text('candidate_id')
		.notNull()
		.references(() => candidateProfileTable.id, { onDelete: 'restrict', onUpdate: 'cascade' }),
	requisitionId: integer('requisition_id')
		.notNull()
		.references(() => requisitionTable.id, {
			onDelete: 'restrict',
			onUpdate: 'cascade'
		}),
	recurrenceDayId: text('recurrence_day_id').references(() => recurrenceDayTable.id, {
		onDelete: 'restrict',
		onUpdate: 'cascade'
	}),
	timesheetId: text('timesheet_id').references(() => timeSheetTable.id, { onDelete: 'set null' }),
	// Non-null when an admin/client cancelled this workday. Candidate cancellations
	// delete the workday row instead (their recurrence day goes back to OPEN); this
	// column flags admin-side cancellations so the candidate calendar can still
	// surface "your shift was cancelled" days, and so timesheet reads can exclude
	// cancelled rows from hour totals.
	cancelledAt: timestamp('cancelled_at', { withTimezone: true, mode: 'date' })
});

// Audit log for every cancellation of a recurrence-day-level shift, regardless
// of who cancelled it. Lets us answer "how many times has this candidate
// cancelled in the last 30 days?" and "how close to shift start was it?" for
// future penalty rules.
export const recurrenceDayCancellationByRoleEnum = pgEnum('recurrence_day_cancellation_by_role', [
	'SUPERADMIN',
	'CLIENT',
	'CLIENT_STAFF',
	'CANDIDATE'
]);

export const recurrenceDayCancellationTable = pgTable(
	'recurrence_day_cancellations',
	{
		id: text('id').notNull().primaryKey(),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
		recurrenceDayId: text('recurrence_day_id')
			.notNull()
			.references(() => recurrenceDayTable.id, { onDelete: 'restrict' }),
		requisitionId: integer('requisition_id')
			.notNull()
			.references(() => requisitionTable.id, { onDelete: 'restrict' }),
		// Who pressed the cancel button.
		cancelledByUserId: text('cancelled_by_user_id').notNull(),
		cancelledByRole: recurrenceDayCancellationByRoleEnum('cancelled_by_role').notNull(),
		// The candidate who lost (or gave up) the shift. Same as cancelledByUserId
		// for candidate-initiated cancels; the assigned candidate for admin/client-
		// initiated cancels; null when the shift was never claimed.
		candidateId: text('candidate_id').references(() => candidateProfileTable.id, {
			onDelete: 'set null'
		}),
		// Snapshots so penalty rules can read these without re-deriving from a
		// recurrence-day row that may have been edited or cleared after the fact.
		shiftStart: timestamp('shift_start', { withTimezone: true, mode: 'date' }).notNull(),
		hoursBeforeShift: decimal('hours_before_shift'),
		reason: text('reason')
	},
	(table) => [
		index('rdc_candidate_idx').on(table.candidateId, table.createdAt),
		index('rdc_recurrence_day_idx').on(table.recurrenceDayId)
	]
);

export type RecurrenceDayCancellation = typeof recurrenceDayCancellationTable.$inferInsert;
export type RecurrenceDayCancellationSelect = typeof recurrenceDayCancellationTable.$inferSelect;

export const timesheetStatusEnum = pgEnum('timesheet_status', [
	'DRAFT',
	'PENDING',
	'APPROVED',
	'DISCREPANCY',
	'REJECTED',
	'VOID'
]);

export const wagesStatusEnum = pgEnum('wages_status', ['WAGES_DUE', 'WAGES_PAID']);

export const timeSheetTable = pgTable(
	'timesheets',
	{
		id: text('id').notNull().primaryKey(),
		createdAt: timestamp('created_at', {
			withTimezone: true,
			mode: 'date'
		}).notNull(),
		updatedAt: timestamp('updated_at', {
			withTimezone: true,
			mode: 'date'
		}).notNull(),
		// RESTRICT: timesheets are never deleted (retired via VOID), and neither
		// party can be deleted out from under one.
		associatedClientId: text('associated_client_id')
			.references(() => clientProfileTable.id, { onDelete: 'restrict' })
			.notNull(),
		associatedCandidateId: text('associated_candidate_id')
			.references(() => candidateProfileTable.id, { onDelete: 'restrict' })
			.notNull(),
		validated: boolean('validated').default(false),
		totalHoursWorked: decimal('total_hours_worked'),
		totalHoursBilled: decimal('total_hours_billed'),
		awaitingClientSignature: boolean('awaiting_client_signature').default(true),
		requisitionId: integer('requisition_id').references(() => requisitionTable.id, {
			onDelete: 'set null'
		}),
		weekBeginDate: date('week_begin_date').notNull(),
		hoursRaw: json('hours_raw').$type<RawTimesheetHours[]>().default([]),
		status: timesheetStatusEnum('status').default('DRAFT').notNull(),
		submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'date' }),
		approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }),
		approvedByUserId: text('approved_by_user_id'),
		discrepancyNote: text('discrepancy_note'),
		adjustedHourlyRate: smallint('adjusted_hourly_rate'),
		wagesStatus: wagesStatusEnum('wages_status'),
		// When wages were marked paid (set with WAGES_PAID, cleared with WAGES_DUE).
		// Decides the calendar year a professional's paid wages fall in.
		wagesPaidAt: timestamp('wages_paid_at', { withTimezone: true, mode: 'date' }),

		// --- Administration Fee ------------------------------------------------
		// An optional admin-negotiated fee for THIS timesheet, mirroring the shape
		// of the platform setting on `admin_config` (an amount plus a type) so an
		// admin can agree either "35% here" or "$250 flat here" whatever the
		// platform is configured as. Resolution and bounds live in
		// src/lib/server/timesheets/adminFee.ts.
		//
		// NULL amount = no override. An explicit 0 is a real negotiated value
		// meaning the fee is WAIVED and must never fall back to the platform rate.
		// numeric(10,2) rather than (5,2) because a FIXED override holds dollars,
		// which (5,2) would cap at $999.99.
		adminFeeOverride: decimal('admin_fee_override', { precision: 10, scale: 2 }),
		adminFeeTypeOverride: text('admin_fee_type_override').$type<'PERCENTAGE' | 'FIXED'>(),

		// What the invoice was ACTUALLY built from, frozen at approval. Not
		// derivable from the override: a sheet with no override was billed at
		// whatever the platform rate was that day (it can change later), and a
		// client may approve BEFORE an admin enters the agreed rate — in which
		// case the override column is set but was not what was charged.
		// `adminFeeSource` IS NULL means "never frozen" (a legacy row, or a sheet
		// that is not approved). Cleared by revertTimesheetToPending; the OVERRIDE
		// columns above are deliberately left alone there.
		adminFeeApplied: decimal('admin_fee_applied', { precision: 10, scale: 2 }),
		adminFeeTypeApplied: text('admin_fee_type_applied').$type<'PERCENTAGE' | 'FIXED'>(),
		adminFeeSource: text('admin_fee_source').$type<'OVERRIDE' | 'PLATFORM'>()
	},
	(table) => [
		index('timesheet_candidate_idx').on(table.associatedCandidateId),
		index('timesheet_client_idx').on(table.associatedClientId),
		index('timesheet_week_begin_idx').on(table.weekBeginDate),
		index('timesheet_requisition_idx').on(table.requisitionId)
	]
);

export const timesheetExpenseStatusEnum = pgEnum('timesheet_expense_status', [
	'PENDING',
	'APPROVED',
	'REJECTED'
]);

export const timesheetExpenseTable = pgTable(
	'timesheet_expenses',
	{
		id: text('id').notNull().primaryKey(),
		createdAt: timestamp('created_at', {
			withTimezone: true,
			mode: 'date'
		}).notNull(),
		updatedAt: timestamp('updated_at', {
			withTimezone: true,
			mode: 'date'
		}).notNull(),
		timesheetId: text('timesheet_id')
			.references(() => timeSheetTable.id, { onDelete: 'restrict' })
			.notNull(),
		candidateId: text('candidate_id')
			.references(() => candidateProfileTable.id, { onDelete: 'restrict' })
			.notNull(),
		description: text('description').notNull(),
		amountCents: integer('amount_cents').notNull(),
		status: timesheetExpenseStatusEnum('status').default('PENDING').notNull(),
		createdByUserId: text('created_by_user_id').notNull(),
		approvedByUserId: text('approved_by_user_id'),
		approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'date' }),
		rejectionReason: text('rejection_reason')
	},
	(table) => [
		index('timesheet_expense_timesheet_idx').on(table.timesheetId),
		index('timesheet_expense_status_idx').on(table.status)
	]
);

export type TimesheetExpense = typeof timesheetExpenseTable.$inferInsert;
export type TimesheetExpenseSelect = typeof timesheetExpenseTable.$inferSelect;

export const requisitionApplicationStatusEnum = pgEnum('requisition_application_status', [
	'PENDING',
	'APPROVED',
	'DENIED'
]);

// How an application came to exist: the candidate applied themselves, or an admin
// put them forward after vetting (with the candidate's consent recorded).
export const applicationSourceEnum = pgEnum('application_source', [
	'CANDIDATE',
	'ADMIN_RECOMMENDED'
]);

export const requisitionApplicationTable = pgTable('requisition_application', {
	id: text('id').notNull().primaryKey(),
	createdAt: timestamp('created_at', {
		withTimezone: true,
		mode: 'date'
	}).notNull(),
	updatedAt: timestamp('updated_at', {
		withTimezone: true,
		mode: 'date'
	}).notNull(),
	clientId: text('client_id')
		.notNull()
		.references(() => clientProfileTable.id, { onDelete: 'cascade' }),
	requisitionId: integer('requisition_id')
		.references(() => requisitionTable.id, { onDelete: 'cascade', onUpdate: 'cascade' })
		.notNull(),
	candidateId: text('candidate_id')
		.references(() => candidateProfileTable.id, { onDelete: 'cascade', onUpdate: 'cascade' })
		.notNull(),
	status: requisitionApplicationStatusEnum('application_status').default('PENDING'),
	archived: boolean('archived').default(false),
	archivedDate: timestamp('archived_at', {
		mode: 'date'
	}),
	source: applicationSourceEnum('source').notNull().default('CANDIDATE'),
	// Set only for ADMIN_RECOMMENDED. The note is shown to the client.
	recommendedByUserId: text('recommended_by_user_id').references(() => userTable.id, {
		onDelete: 'set null'
	}),
	recommendationNote: text('recommendation_note'),
	// When the admin confirmed the candidate agreed to be put forward.
	candidateConsentAt: timestamp('candidate_consent_at', { withTimezone: true, mode: 'date' })
});

// Shared comment thread on a requisition, between DentalStaff admins and the
// client. `internal` rows are admin-only notes — never returned to client roles.
// Generic on purpose (any requisition), though the UI only exposes it on perm reqs.
export const requisitionCommentTable = pgTable(
	'requisition_comments',
	{
		id: text('id').notNull().primaryKey(),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		requisitionId: integer('requisition_id')
			.notNull()
			.references(() => requisitionTable.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
		authorId: text('author_id')
			.notNull()
			.references(() => userTable.id, { onDelete: 'cascade' }),
		body: text('body').notNull(),
		internal: boolean('internal').notNull().default(false)
	},
	(table) => [
		index('requisition_comments_requisition_idx').on(table.requisitionId, table.createdAt)
	]
);

export type RequisitionCommentSelect = typeof requisitionCommentTable.$inferSelect;

export const candidateRequisitionSavesTable = pgTable(
	'candidate_saved_requisitions',
	{
		candidateId: text('candidate_id')
			.notNull()
			.references(() => candidateProfileTable.id, { onDelete: 'cascade' }),
		requisitionId: integer('requisition_id')
			.notNull()
			.references(() => requisitionTable.id, { onDelete: 'cascade' }),
		savedAt: timestamp('saved_at', {
			withTimezone: true,
			mode: 'date'
		})
			.notNull()
			.defaultNow()
	},
	(table) => {
		return {
			pk: primaryKey({ columns: [table.candidateId, table.requisitionId] }),
			// The pk leads with candidate_id; "interested" counts go by requisition.
			requisitionIdx: index('candidate_requisition_saves_requisition_idx').on(table.requisitionId)
		};
	}
);

export type Requisition = typeof requisitionTable.$inferInsert;
export type UpdateRequisition = Partial<typeof requisitionTable.$inferInsert>;

export type RecurrenceDay = typeof recurrenceDayTable.$inferInsert;
export type UpdateRecurrenceDay = Partial<typeof recurrenceDayTable.$inferInsert>;

export type RequisitionApplication = typeof requisitionApplicationTable.$inferInsert;

export type Invoice = typeof invoiceTable.$inferInsert;
export type UpdateInvoice = Partial<typeof invoiceTable.$inferInsert>;

export type TimeSheet = typeof timeSheetTable.$inferInsert;
export type UpdateTimeSheet = Partial<typeof timeSheetTable.$inferInsert>;

export type Workday = typeof workdayTable.$inferInsert;
export type UpdateWorkday = Partial<typeof workdayTable.$inferInsert>;

export type CandidateRequisitionSave = typeof candidateRequisitionSavesTable.$inferInsert;
export type UpdateCandidateRequisitionSave = Partial<
	typeof candidateRequisitionSavesTable.$inferInsert
>;

// Add select types for more precise querying
export type RequisitionSelect = typeof requisitionTable.$inferSelect;
export type RecurrenceDaySelect = typeof recurrenceDayTable.$inferSelect;
export type InvoiceSelect = typeof invoiceTable.$inferSelect;
export type TimeSheetSelect = typeof timeSheetTable.$inferSelect;
export type WorkdaySelect = typeof workdayTable.$inferSelect;
export type RequisitionApplicationSelect = typeof requisitionApplicationTable.$inferSelect;
export type CandidateRequisitionSaveSelect = typeof candidateRequisitionSavesTable.$inferSelect;
export type RecurrenceDayWithWorkdaySelect = {
	recurrenceDay: RecurrenceDaySelect;
	workday: WorkdaySelect;
};

type UserSelect = {
	id: string;
	firstName: string;
	lastName: string;
	avatarUrl: string | null;
};

// Timesheet query result type
export type TimesheetWithRelations = {
	timesheet: TimeSheetSelect;
	candidate: CandidateProfileSelect;
	clientCompany?: ClientCompanySelect;
	user: Partial<UserSelect>;
	requisition: RequisitionSelect | null;
	wagesStatus?: 'WAGES_DUE' | 'WAGES_PAID' | null;
};

export type InvoiceWithRelations = {
	invoice: InvoiceSelect;
	candidate: {
		profile: CandidateProfileSelect;
		user: {
			id: string;
			firstName: string | null;
			lastName: string | null;
			avatarUrl: string | null;
		};
	} | null;
	timesheet: TimeSheetSelect | null;
	requisition: RequisitionSelect | null;
	lineItems: InvoiceLineItem[];
	client: ClientProfileSelect;
	company: ClientCompanySelect | null;
	clientUser: {
		id: string;
		firstName: string | null;
		lastName: string | null;
		avatarUrl: string | null;
	};
};
