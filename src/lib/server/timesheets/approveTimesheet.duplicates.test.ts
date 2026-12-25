/**
 * Duplicate-billing guards on approveAndInvoiceTimesheet (Nov 2026 incident:
 * one timesheet → three invoices → three charges), after billing moved to
 * platform-api (sprint 2). Everything external is mocked; what's under test is
 * the orchestration: lock, already-invoiced check, compare-and-set flip, and
 * exactly one invoice request queued in the flip's transaction.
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
		invoiceMethod: 'STRIPE' as 'STRIPE' | 'PAPER',
		approveTimesheetStatus: vi.fn(),
		getLiveInvoicesForTimesheet: vi.fn(),
		queueInvoiceRequest: vi.fn(),
		nudgeInvoiceRequest: vi.fn()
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
	getApprovedBilledHoursForWeek: async () => 0,
	getRequisitionById: async () => ({ id: 20277, hourlyRate: 52.9, disciplineId: 1 }),
	getTimesheetById: async () => m.sheet,
	getUnfinishedWorkdaysForTimesheet: async () => [],
	listTimesheetExpenses: async () => [],
	getLiveInvoicesForTimesheet: m.getLiveInvoicesForTimesheet
}));
vi.mock('$lib/server/database/queries/candidates', () => ({
	getCandidateProfileById: async () => ({ candidate: { user: { firstName: 'Andy', lastName: 'Hernandez' } } })
}));
vi.mock('$lib/server/database/queries/clients', () => ({
	getClientProfileById: async () => ({
		profile: { clientInvoiceMethod: m.invoiceMethod },
		company: { companyName: 'Complete Dentistry' }
	}),
	// An imported-account customer id: a UUID, not cus_… (that's correct in prod).
	getClientSubscription: async () => '0b8f1e9a-imported-customer'
}));
vi.mock('$lib/server/database/queries/disciplines', () => ({
	getDisciplineById: async () => ({ name: 'Dental Hygienist', abbreviation: 'RDH' })
}));
vi.mock('$lib/server/database/queries/admin', () => ({ writeActionHistory: vi.fn() }));
vi.mock('$lib/server/billing/recipients', () => ({
	resolveBillingRecipient: async () => ({ email: 'billing@example.test', name: 'Billing Desk' })
}));
vi.mock('$lib/server/payments/invoiceRequests', () => ({
	queueInvoiceRequest: m.queueInvoiceRequest,
	nudgeInvoiceRequest: m.nudgeInvoiceRequest
}));

import { approveAndInvoiceTimesheet } from './approveTimesheet';

beforeEach(() => {
	vi.clearAllMocks();
	m.held.clear();
	m.sheet.status = 'PENDING';
	m.invoiceMethod = 'STRIPE';
	m.getLiveInvoicesForTimesheet.mockResolvedValue([]);
	// The flip runs the caller's hook in its transaction, as the real one does.
	m.approveTimesheetStatus.mockImplementation(async (_id, _actor, _fee, opts) => {
		const approved = { ...m.sheet, status: 'APPROVED' };
		await opts?.onApproved?.({ tx: true }, approved);
		return approved;
	});
	m.queueInvoiceRequest.mockResolvedValue('evt-1');
	m.nudgeInvoiceRequest.mockResolvedValue({ state: 'invoiced', invoiceId: 'inv-1', invoiceNumber: 'INV-1000001' });
});

const approve = () => approveAndInvoiceTimesheet('ts-1', { actorUserId: 'admin-1' });
const draft = () => m.queueInvoiceRequest.mock.calls[0]![1];

describe('approveAndInvoiceTimesheet — duplicate billing guards', () => {
	it('three simultaneous approvals queue exactly one invoice request', async () => {
		const results = await Promise.all([approve(), approve(), approve()]);
		expect(results.filter((r) => r.ok)).toHaveLength(1);
		expect(results.filter((r) => !r.ok && r.reason === 'IN_PROGRESS')).toHaveLength(2);
		expect(m.queueInvoiceRequest).toHaveBeenCalledTimes(1);
	});

	it('queues nothing when another request already flipped the sheet', async () => {
		m.approveTimesheetStatus.mockResolvedValue(null);
		expect(await approve()).toEqual({ ok: false, reason: 'NOT_PENDING' });
		expect(m.queueInvoiceRequest).not.toHaveBeenCalled();
		expect(m.nudgeInvoiceRequest).not.toHaveBeenCalled();
	});

	it('refuses a sheet that already has a live invoice in our DB, before writing anything', async () => {
		m.getLiveInvoicesForTimesheet.mockResolvedValue([{ invoiceNumber: 'INV-1000007' }]);
		expect(await approve()).toMatchObject({ ok: false, reason: 'ALREADY_INVOICED', existingInvoiceNumbers: ['INV-1000007'] });
		expect(m.approveTimesheetStatus).not.toHaveBeenCalled();
		expect(m.queueInvoiceRequest).not.toHaveBeenCalled();
	});

	it("queues the request inside the flip's transaction, keyed by this approval", async () => {
		await approve();
		const [tx, d] = m.queueInvoiceRequest.mock.calls[0]!;
		expect(tx).toEqual({ tx: true });
		expect(d.source).toEqual({ type: 'timesheet', id: 'ts-1', decidedAt: '2026-11-18T14:00:00.000Z' });
		expect(d).toMatchObject({ method: 'STRIPE', stripeCustomerId: '0b8f1e9a-imported-customer', customerEmail: 'billing@example.test' });
		expect(d.stripeLines[0]).toMatchObject({ amountInCents: 42318, quantity: 8, category: 'LABOR_REGULAR' });
		expect(d.paperLines).toEqual([]);
		expect(m.nudgeInvoiceRequest).toHaveBeenCalledWith('evt-1');
	});

	it('bills a PAPER practice on paper, with no Stripe customer, even though one exists (02 §9)', async () => {
		m.invoiceMethod = 'PAPER';
		await approve();
		expect(draft()).toMatchObject({ method: 'PAPER', stripeCustomerId: null, stripeLines: [] });
		expect(draft().paperLines[0]).toMatchObject({ amount: 42318, type: 'paper', category: 'LABOR_REGULAR' });
	});

	it('still approves when platform-api is unreachable: the request stays queued (MN-5)', async () => {
		m.nudgeInvoiceRequest.mockResolvedValue({ state: 'queued', reason: 'unreachable' });
		expect(await approve()).toMatchObject({ ok: true, invoice: { state: 'queued' } });
	});

	it('a failure while queueing rolls the flip back with it (one transaction): nothing is approved unbilled', async () => {
		m.queueInvoiceRequest.mockRejectedValue(new Error('db down'));
		m.approveTimesheetStatus.mockImplementation(async (_id, _actor, _fee, opts) => {
			await opts?.onApproved?.({ tx: true }, { ...m.sheet, status: 'APPROVED' });
			return { ...m.sheet, status: 'APPROVED' };
		});
		expect(await approve()).toEqual({ ok: false, reason: 'ERROR' });
		expect(m.nudgeInvoiceRequest).not.toHaveBeenCalled();
	});
});
