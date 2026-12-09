/**
 * The professional's own view of their wages (candidate app, via
 * /api/external/wages). Same money rules as the admin Wages due page
 * (wageWeeks.ts), split by what is still owed and what has been paid.
 *
 * - Due: approved timesheets not yet marked paid, plus their approved expenses.
 * - Paid: sheets marked paid, grouped by the calendar year they were PAID in
 *   (timesheets.wages_paid_at, New York time). A sheet with no pay date falls
 *   back to the year of the week worked.
 * A week paid in part appears under both, each with only its own sheets.
 */
import { splitLines, type WageLine, type WageSheet } from './wageWeeks';
import { weekRangeLabel } from '$features/timesheets/timesheets';

export type ProWageLine = {
	timesheetId: string;
	practice: string | null;
	requisition: string | null;
	regularHours: number;
	overtimeHours: number;
	/** Dollars per hour. */
	rate: number;
	wagesCents: number;
	expensesCents: number;
	totalCents: number;
	/** ISO timestamp when marked paid; null while due. */
	paidAt: string | null;
};

export type ProWageWeek = {
	weekBeginDate: string;
	weekLabel: string;
	hours: number;
	regularHours: number;
	overtimeHours: number;
	wagesCents: number;
	expensesCents: number;
	totalCents: number;
	lines: ProWageLine[];
};

export type ProWagesSummary = {
	due: { totalCents: number; wagesCents: number; expensesCents: number; weeks: ProWageWeek[] };
	/** Submitted hours a practice hasn't approved yet: not owed until approved. */
	awaitingApproval: { hours: number; timesheets: number };
	paid: { year: number; years: number[]; totalCents: number; weeks: ProWageWeek[] };
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const PAY_TIMEZONE = 'America/New_York';
const yearFormat = new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone: PAY_TIMEZONE });
/** Calendar year the wages count toward: the pay date's, else the week worked's. */
export const paidYear = (l: Pick<WageLine, 'wagesPaidAt' | 'weekBeginDate'>) =>
	l.wagesPaidAt ? Number(yearFormat.format(l.wagesPaidAt)) : Number(l.weekBeginDate.slice(0, 4));

function toLine(l: WageLine): ProWageLine {
	return {
		timesheetId: l.timesheetId,
		practice: l.practice,
		requisition: l.requisitionTitle || l.discipline,
		regularHours: l.regularHours,
		overtimeHours: l.overtimeHours,
		rate: l.rate,
		wagesCents: l.wagesCents,
		expensesCents: l.approvedExpensesCents,
		totalCents: l.totalCents,
		paidAt: l.wagesPaidAt ? l.wagesPaidAt.toISOString() : null
	};
}

/** Newest week first. */
function weeksOf(lines: WageLine[]): ProWageWeek[] {
	const byWeek = new Map<string, ProWageWeek>();
	for (const l of lines) {
		const w =
			byWeek.get(l.weekBeginDate) ??
			({
				weekBeginDate: l.weekBeginDate,
				weekLabel: weekRangeLabel(l.weekBeginDate),
				hours: 0,
				regularHours: 0,
				overtimeHours: 0,
				wagesCents: 0,
				expensesCents: 0,
				totalCents: 0,
				lines: []
			} satisfies ProWageWeek);
		w.hours = round2(w.hours + l.hours);
		w.regularHours = round2(w.regularHours + l.regularHours);
		w.overtimeHours = round2(w.overtimeHours + l.overtimeHours);
		w.wagesCents += l.wagesCents;
		w.expensesCents += l.approvedExpensesCents;
		w.totalCents += l.totalCents;
		w.lines.push(toLine(l));
		byWeek.set(l.weekBeginDate, w);
	}
	return [...byWeek.values()].sort((a, b) => b.weekBeginDate.localeCompare(a.weekBeginDate));
}

const sum = (weeks: ProWageWeek[], key: 'totalCents' | 'wagesCents' | 'expensesCents') =>
	weeks.reduce((s, w) => s + w[key], 0);

export function proWagesSummary(
	sheets: WageSheet[],
	awaitingApproval: { hours: number; timesheets: number },
	opts: { year?: number | null; now?: Date } = {}
): ProWagesSummary {
	// Overtime is split over ALL approved sheets (paid or not), so a week paid
	// in part keeps the same regular/overtime split on both sides.
	const lines = splitLines(sheets);
	const due = weeksOf(lines.filter((l) => !l.wagesPaid));
	const paidLines = lines.filter((l) => l.wagesPaid);

	const thisYear = Number(yearFormat.format(opts.now ?? new Date()));
	const years = [...new Set([thisYear, ...paidLines.map(paidYear)])].sort((a, b) => b - a);
	const year = opts.year && years.includes(opts.year) ? opts.year : thisYear;
	const paid = weeksOf(paidLines.filter((l) => paidYear(l) === year));

	return {
		due: { totalCents: sum(due, 'totalCents'), wagesCents: sum(due, 'wagesCents'), expensesCents: sum(due, 'expensesCents'), weeks: due },
		awaitingApproval: { hours: round2(awaitingApproval.hours), timesheets: awaitingApproval.timesheets },
		paid: { year, years, totalCents: sum(paid, 'totalCents'), weeks: paid }
	};
}
