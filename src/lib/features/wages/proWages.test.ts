import { describe, expect, it } from 'vitest';
import { proWagesSummary } from './proWages';
import type { WageSheet } from './wageWeeks';

const sheet = (over: Partial<WageSheet>): WageSheet => ({
	timesheetId: 't1',
	candidateId: 'c1',
	professional: 'Ana Diaz',
	weekBeginDate: '2026-11-30',
	requisitionId: 10,
	requisitionTitle: null,
	discipline: 'Hygienist',
	practice: 'Coastal Dental',
	createdAt: new Date('2026-12-01T00:00:00Z'),
	hours: 30,
	rate: 50,
	approvedExpensesCents: 0,
	wagesPaid: false,
	...over
});
const none = { hours: 0, timesheets: 0 };
const now = new Date('2026-12-09T12:00:00Z');

describe('proWagesSummary', () => {
	it('owes unpaid approved wages plus approved expenses', () => {
		const s = proWagesSummary([sheet({ hours: 10, approvedExpensesCents: 2500 })], { hours: 6.5, timesheets: 1 }, { now });
		expect(s.due).toMatchObject({ wagesCents: 50000, expensesCents: 2500, totalCents: 52500 });
		expect(s.due.weeks[0].lines[0]).toMatchObject({ practice: 'Coastal Dental', requisition: 'Hygienist', rate: 50 });
		expect(s.awaitingApproval).toEqual({ hours: 6.5, timesheets: 1 });
		expect(s.paid.totalCents).toBe(0);
	});

	it('splits a part-paid week without changing its overtime', () => {
		const s = proWagesSummary(
			[
				sheet({ timesheetId: 'a', hours: 30, wagesPaid: true, createdAt: new Date('2026-12-01') }),
				sheet({ timesheetId: 'b', hours: 20, createdAt: new Date('2026-12-04') })
			],
			none,
			{ now }
		);
		expect(s.paid.weeks[0]).toMatchObject({ regularHours: 30, overtimeHours: 0 });
		expect(s.due.weeks[0]).toMatchObject({ regularHours: 10, overtimeHours: 10 });
	});

	it('groups paid wages by the year they were paid (New York time)', () => {
		const sheets = [
			// Worked the last week of 2025, paid on Jan 2 2026: counts toward 2026.
			sheet({ timesheetId: 'jan', weekBeginDate: '2025-12-29', wagesPaid: true, hours: 8, wagesPaidAt: new Date('2026-01-02T15:00:00Z') }),
			// 11pm Dec 31 in New York is already Jan 1 in UTC: still 2025.
			sheet({ timesheetId: 'nye', weekBeginDate: '2025-12-22', wagesPaid: true, hours: 4, wagesPaidAt: new Date('2026-01-01T04:00:00Z') })
		];
		expect(proWagesSummary(sheets, none, { now }).paid.totalCents).toBe(40000);
		expect(proWagesSummary(sheets, none, { now, year: 2025 }).paid.totalCents).toBe(20000);
	});

	it('falls back to the week worked when there is no pay date, current year by default', () => {
		const sheets = [
			sheet({ timesheetId: 'old', weekBeginDate: '2025-06-02', wagesPaid: true, hours: 8 }),
			sheet({ timesheetId: 'new', weekBeginDate: '2026-03-02', wagesPaid: true, hours: 4 })
		];
		const s = proWagesSummary(sheets, none, { now });
		expect(s.paid).toMatchObject({ year: 2026, years: [2026, 2025], totalCents: 20000 });
		expect(proWagesSummary(sheets, none, { now, year: 2025 }).paid.totalCents).toBe(40000);
		expect(proWagesSummary(sheets, none, { now, year: 1999 }).paid.year).toBe(2026);
	});
});
