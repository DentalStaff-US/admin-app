import { describe, expect, it } from 'vitest';
import { buildWageWeeks, inWageTab, parseWeekKey, splitLines, weekKey, type WageSheet } from './wageWeeks';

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

describe('splitLines', () => {
	it('pays overtime at 1.5x past 40 hours on one sheet', () => {
		const [l] = splitLines([sheet({ hours: 45 })]);
		expect(l.regularHours).toBe(40);
		expect(l.overtimeHours).toBe(5);
		expect(l.wagesCents).toBe(40 * 5000 + 5 * 7500);
	});

	it('carries the 40 h across sheets for the same requisition and week, oldest first', () => {
		const lines = splitLines([
			sheet({ timesheetId: 'late', hours: 20, createdAt: new Date('2026-12-05T00:00:00Z') }),
			sheet({ timesheetId: 'early', hours: 30, createdAt: new Date('2026-12-02T00:00:00Z') })
		]);
		const late = lines.find((l) => l.timesheetId === 'late')!;
		const early = lines.find((l) => l.timesheetId === 'early')!;
		expect(early).toMatchObject({ regularHours: 30, overtimeHours: 0 });
		expect(late).toMatchObject({ regularHours: 10, overtimeHours: 10 });
		expect(lines[0].timesheetId).toBe('late'); // caller's order kept
	});

	it('does not carry hours across different requisitions (matches billing)', () => {
		const lines = splitLines([sheet({ timesheetId: 'a', hours: 30 }), sheet({ timesheetId: 'b', requisitionId: 11, hours: 30 })]);
		expect(lines.every((l) => l.overtimeHours === 0)).toBe(true);
	});

	it('adds approved expenses to the total and rounds hours to the hundredth', () => {
		const [l] = splitLines([sheet({ hours: 7.516666, approvedExpensesCents: 1250 })]);
		expect(l.hours).toBe(7.52);
		expect(l.totalCents).toBe(Math.round(7.52 * 5000) + 1250);
	});
});

describe('buildWageWeeks', () => {
	it('groups by professional and week, summing hours and money', () => {
		const weeks = buildWageWeeks([
			sheet({ timesheetId: 'a', hours: 30 }),
			sheet({ timesheetId: 'b', requisitionId: 11, practice: 'Bay Smiles', hours: 12, rate: 40 }),
			sheet({ timesheetId: 'c', candidateId: 'c2', professional: 'Ben Ko', hours: 8 })
		]);
		expect(weeks).toHaveLength(2);
		const ana = weeks.find((w) => w.candidateId === 'c1')!;
		expect(ana).toMatchObject({ hours: 42, regularHours: 42, overtimeHours: 0, totalCents: 30 * 5000 + 12 * 4000 });
		expect(ana.lines.map((l) => l.practice)).toEqual(['Bay Smiles', 'Coastal Dental']);
	});

	it('is due while any sheet is unpaid, and lists only unpaid sheets to mark', () => {
		const [w] = buildWageWeeks([sheet({ timesheetId: 'a', wagesPaid: true }), sheet({ timesheetId: 'b', requisitionId: 11 })]);
		expect(w.status).toBe('DUE');
		expect(w.dueTimesheetIds).toEqual(['b']);
		expect(w.paidTimesheetIds).toEqual(['a']);
		expect(inWageTab(w, 'due')).toBe(true);
		expect(inWageTab(w, 'paid')).toBe(false);
	});

	it('is paid when every sheet is paid', () => {
		const [w] = buildWageWeeks([sheet({ wagesPaid: true })]);
		expect(w.status).toBe('PAID');
	});
});

describe('week keys', () => {
	it('round-trips and rejects junk', () => {
		expect(parseWeekKey(weekKey('c1', '2026-11-30'))).toEqual({ candidateId: 'c1', weekBeginDate: '2026-11-30' });
		expect(parseWeekKey('c1|nope')).toBeNull();
		expect(parseWeekKey('c1|2026-11-30|x')).toBeNull();
	});
});
