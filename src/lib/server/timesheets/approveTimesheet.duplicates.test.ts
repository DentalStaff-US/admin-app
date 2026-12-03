/**
 * Duplicate-billing guards on approveAndInvoiceTimesheet (Nov 2026 incident:
 * one timesheet → three invoices → three charges). Everything external is
 * mocked; what's under test is the orchestration: lock, already-invoiced check,
 * compare-and-set flip, idempotency key, and never leaving a payable orphan.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
	const held = new Set<string>();
	return {
		held,
		sheet: {
			id: 'ts-1',
			status: 'PENDING',
			requisitionId: 20277,
			associatedClientId: 'client-1',
			associatedCandidateId: 'cand-1',
			weekBeginDate: '2026-11-16',
			totalHoursWorked: '8',
			adjustedHourlyRate: null,
			adminFeeOverride: null,
			adminFeeTypeOverride: null,
			approvedAt: new Date('2026-11-18T14:00:00Z')
		} as Record<string, unknown>,
		createStripeInvoice: vi.fn(),
		discardStripeInvoice: vi.fn(),
		createInvoiceRecord: vi.fn(),
		approveTimesheetStatus: vi.fn(),
		revertTimesheetToPending: vi.fn(),
		getLiveInvoicesForTimesheet: vi.fn(),
		findLiveStripeInvoicesForTimesheet: vi.fn(),
		notifyInvoiceCreated: vi.fn()
	};
});

vi.mock('$lib/server/database/drizzle', () => {
	const chain: Record<string, unknown> = {};
	for (const k of ['select', 'from', 'where']) chain[k] = () => chain;
	chain.limit = async () => [{ adminPaymentFee: 0, adminPaymentFeeType: 'FIXED' }];
	return { default: chain };
});
vi.mock('$lib/server/logger', () => ({
	logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), event: vi.fn() }
}));
vi.mock('$lib/server/jobs/withAdvisoryLock', () => ({
	// Exclusive per name, like pg_try_advisory_lock: a second caller gets null.
	tryWithAdvisoryLock: async (name: string, fn: () => Promise<unknown>) => {
		if (m.held.has(name)) return null;
		m.held.add(name);
		try {
			return await fn();
		} finally {
			m.held.delete(name);
		}
	}
}));
vi.mock('$lib/server/database/queries/requisitions', () => ({
	approveTimesheet: m.approveTimesheetStatus,
	computeHoursBreakdown: () => ({
		billableCents: 42318,
		regularCents: 42318,
		overtimeCents: 0,
		regularHours: 8,
		overtimeHours: 0
	}),
	createInvoiceRecord: m.createInvoiceRecord,
	createPaperInvoiceRecord: vi.fn(),
	getApprovedBilledHoursForWeek: async () => 0,
	getRequisitionById: async () => ({ id: 20277, hourlyRate: 52.9, disciplineId: 1 }),
	getTimesheetById: async () => m.sheet,
	getUnfinishedWorkdaysForTimesheet: async () => [],
	listTimesheetExpenses: async () => [],
	getLiveInvoicesForTimesheet: m.getLiveInvoicesForTimesheet,
	revertTimesheetToPending: m.revertTimesheetToPending
}));
vi.mock('$lib/server/database/queries/candidates', () => ({
	getCandidateProfileById: async () => ({ candidate: { user: { firstName: 'Andy', lastName: 'Hernandez' } } })
}));
vi.mock('$lib/server/database/queries/clients', () => ({
	getClientProfileById: async () => ({
		profile: { clientInvoiceMethod: 'STRIPE' },
		company: { companyName: 'Complete Dentistry' }
	}),
	getClientSubscription: async () => 'cus_1'
}));
vi.mock('$lib/server/database/queries/disciplines', () => ({
	getDisciplineById: async () => ({ name: 'Dental Hygienist', abbreviation: 'RDH' })
}));
vi.mock('$lib/server/database/queries/admin', () => ({ writeActionHistory: vi.fn() }));
vi.mock('$lib/server/billing/recipients', () => ({
	resolveBillingRecipient: async () => ({ email: 'billing@example.test' })
}));
vi.mock('$lib/server/notifications/transactional', () => ({
	notifyInvoiceCreated: m.notifyInvoiceCreated
}));
vi.mock('$lib/server/payments/stripeLiveState', () => ({
	findLiveStripeInvoicesForTimesheet: m.findLiveStripeInvoicesForTimesheet
}));
vi.mock('$lib/server/stripe', () => ({
	createStripeInvoice: m.createStripeInvoice,
	discardStripeInvoice: m.discardStripeInvoice,
	stripeInvoiceIdFromError: (err: unknown) =>
		(err as { stripeInvoiceId?: string } | null)?.stripeInvoiceId ?? null,
	withCardProcessingFee: async (_c: string, items: unknown[]) => items
}));

import { approveAndInvoiceTimesheet } from './approveTimesheet';

const stripeInvoice = {
	id: 'in_123',
	amount_due: 42318,
	hosted_invoice_url: 'https://pay.example/in_123'
};

beforeEach(() => {
	vi.clearAllMocks();
	m.held.clear();
	m.sheet.status = 'PENDING';
	m.getLiveInvoicesForTimesheet.mockResolvedValue([]);
	m.findLiveStripeInvoicesForTimesheet.mockResolvedValue([]);
	m.approveTimesheetStatus.mockImplementation(async () => ({ ...m.sheet, status: 'APPROVED' }));
	m.createStripeInvoice.mockResolvedValue(stripeInvoice);
	m.createInvoiceRecord.mockResolvedValue({ id: 'row-1', dueDate: new Date() });
	m.discardStripeInvoice.mockResolvedValue('voided');
	m.notifyInvoiceCreated.mockResolvedValue(undefined);
});

const approve = () => approveAndInvoiceTimesheet('ts-1', { actorUserId: 'admin-1' });

describe('approveAndInvoiceTimesheet — duplicate billing guards', () => {
	it('three simultaneous approvals bill the sheet exactly once', async () => {
		let release!: () => void;
		m.createStripeInvoice.mockImplementation(
			() => new Promise((resolve) => (release = () => resolve(stripeInvoice)))
		);
		const first = approve();
		// Let the first request reach Stripe while holding the lock.
		await vi.waitFor(() => expect(m.createStripeInvoice).toHaveBeenCalledTimes(1));
		const [second, third] = await Promise.all([approve(), approve()]);
		release();

		expect((await first).ok).toBe(true);
		expect(second).toEqual({ ok: false, reason: 'IN_PROGRESS' });
		expect(third).toEqual({ ok: false, reason: 'IN_PROGRESS' });
		expect(m.createStripeInvoice).toHaveBeenCalledTimes(1);
		expect(m.createInvoiceRecord).toHaveBeenCalledTimes(1);
	});

	it('does not touch Stripe when another request already flipped the sheet', async () => {
		m.approveTimesheetStatus.mockResolvedValue(null);
		expect(await approve()).toEqual({ ok: false, reason: 'NOT_PENDING' });
		expect(m.createStripeInvoice).not.toHaveBeenCalled();
		expect(m.revertTimesheetToPending).not.toHaveBeenCalled();
	});

	it('refuses a sheet that already has a live invoice in our DB', async () => {
		m.getLiveInvoicesForTimesheet.mockResolvedValue([{ invoiceNumber: 'INV-807895' }]);
		expect(await approve()).toEqual({
			ok: false,
			reason: 'ALREADY_INVOICED',
			existingInvoiceNumbers: ['INV-807895']
		});
		expect(m.approveTimesheetStatus).not.toHaveBeenCalled();
		expect(m.createStripeInvoice).not.toHaveBeenCalled();
	});

	it('refuses a sheet Stripe already has a live invoice for (orphan with no DB row)', async () => {
		m.findLiveStripeInvoicesForTimesheet.mockResolvedValue([{ id: 'in_orphan', number: 'A1B2-0001' }]);
		const result = await approve();
		expect(result).toMatchObject({ ok: false, reason: 'ALREADY_INVOICED' });
		expect(m.approveTimesheetStatus).not.toHaveBeenCalled();
	});

	it('passes an idempotency key tied to this approval', async () => {
		await approve();
		const opts = m.createStripeInvoice.mock.calls[0][5];
		expect(opts.idempotencyKey).toBe(`timesheet-invoice:ts-1:${(m.sheet.approvedAt as Date).getTime()}`);
	});

	it('voids the Stripe invoice before reverting when our row fails to save', async () => {
		m.createInvoiceRecord.mockRejectedValue(new Error('unique violation'));
		expect(await approve()).toEqual({ ok: false, reason: 'ERROR' });
		expect(m.discardStripeInvoice).toHaveBeenCalledWith('in_123');
		expect(m.revertTimesheetToPending).toHaveBeenCalledWith('ts-1', 'admin-1', 'PENDING');
		expect(m.discardStripeInvoice.mock.invocationCallOrder[0]).toBeLessThan(
			m.revertTimesheetToPending.mock.invocationCallOrder[0]
		);
	});

	it('discards a half-built Stripe invoice when createStripeInvoice itself fails', async () => {
		m.createStripeInvoice.mockRejectedValue(Object.assign(new Error('finalize failed'), { stripeInvoiceId: 'in_half' }));
		await approve();
		expect(m.discardStripeInvoice).toHaveBeenCalledWith('in_half');
		expect(m.revertTimesheetToPending).toHaveBeenCalled();
	});

	it('keeps the sheet APPROVED (not re-billable) when the orphan cannot be discarded', async () => {
		m.createInvoiceRecord.mockRejectedValue(new Error('db down'));
		m.discardStripeInvoice.mockRejectedValue(new Error('stripe down'));
		expect(await approve()).toEqual({ ok: false, reason: 'ERROR' });
		expect(m.revertTimesheetToPending).not.toHaveBeenCalled();
	});

	it('a failed invoice email never rolls back a billed sheet', async () => {
		m.notifyInvoiceCreated.mockRejectedValue(new Error('smtp down'));
		const result = await approve();
		expect(result.ok).toBe(true);
		expect(m.revertTimesheetToPending).not.toHaveBeenCalled();
		expect(m.discardStripeInvoice).not.toHaveBeenCalled();
	});
});
