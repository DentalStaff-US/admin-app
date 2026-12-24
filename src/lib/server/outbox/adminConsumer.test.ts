import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/database/drizzle', () => ({ default: {} }));
vi.mock('$lib/server/notifications/transactional', () => ({}));
vi.mock('$lib/server/affiliate/accrual', () => ({}));
vi.mock('$lib/server/requisitions/paymentStatus', () => ({}));
vi.mock('$lib/server/logger', () => ({ logger: { event: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { ADMIN_OUTBOX_HANDLERS, backoffMs } from './adminConsumer';

describe('admin outbox consumer', () => {
	it("handles exactly platform-api's app.admin.* topics (features/payments/effects.ts ADMIN_TOPICS)", () => {
		expect(Object.keys(ADMIN_OUTBOX_HANDLERS).sort()).toEqual(
			[
				'app.admin.payments.invoice-voided-email',
				'app.admin.payments.payment-succeeded-email',
				'app.admin.payments.payment-processing-email',
				'app.admin.payments.invoice-created-email',
				'app.admin.payments.misc-transaction-email',
				'app.admin.affiliate.commission-accrue',
				'app.admin.affiliate.commission-reverse',
				'app.admin.requisitions.payment-status-sync',
				'app.admin.analytics.event'
			].sort()
		);
	});

	it('backs off like the API drain: 30 s doubling, capped at 6 h', () => {
		expect(backoffMs(1)).toBe(30_000);
		expect(backoffMs(2)).toBe(60_000);
		expect(backoffMs(20)).toBe(6 * 3600_000);
	});
});
