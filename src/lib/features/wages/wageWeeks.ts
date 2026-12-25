/**
 * Wages Due (admin): what each professional is owed per week, from APPROVED
 * timesheets. Pure, so the list, the week detail and the tests agree.
 *
 * Money rule, the same as billing (computeHoursBreakdown + approval):
 * - rate = the sheet's adjusted hourly rate, else the requisition's rate
 * - overtime is per professional + requisition + week: the 40 regular hours
 *   carry over across that week's approved sheets for the same requisition,
 *   in the order they were created (the display rule of getApprovedBilledHoursForWeek)
 * - overtime pays 1.5× the rate; approved expenses are reimbursed on top
 * Hours round to the hundredth, money to the cent, as billing does.
 *
 * platform-api has the same rules in features/payments/wages/rules.ts (the
 * professional's GET /v1/pro/payments/wages). Keep them identical until this
 * page moves to /v1/admin/payments/wages in sprint 2–3.
 *
 * A week is DUE while any of its sheets is unpaid (wages_status is not
 * WAGES_PAID, legacy NULL included, matching the timesheets "Approved" tab).
 */
import { weekRangeLabel } from '$features/timesheets/timesheets';

export const REGULAR_WEEK_HOURS = 40;
export const OVERTIME_MULTIPLIER = 1.5;

/** One APPROVED timesheet, as loaded for wages. */
export type WageSheet = {
	timesheetId: string;
	candidateId: string;
	professional: string;
	weekBeginDate: string;
	requisitionId: number | null;
	requisitionTitle: string | null;
	discipline: string | null;
	practice: string | null;
	/** For the practice and location links (admin pages). */
	companyName?: string | null;
	locationName?: string | null;
	clientId?: string | null;
	locationId?: string | null;
	createdAt: Date;
	hours: number;
	/** Dollars per hour, already resolved (adjusted ?? requisition). */
	rate: number;
	approvedExpensesCents: number;
	wagesPaid: boolean;
	/** When marked paid; null if unpaid (or paid before the date was recorded and not backfilled). */
	wagesPaidAt?: Date | null;
};

/** A sheet with its share of the week's regular and overtime hours. */
export type WageLine = WageSheet & {
	regularHours: number;
	overtimeHours: number;
	wagesCents: number;
	totalCents: number;
};

export type WageWeekStatus = 'DUE' | 'PAID';

export type WageWeek = {
	/** `${candidateId}|${weekBeginDate}` */
	key: string;
	candidateId: string;
	professional: string;
	weekBeginDate: string;
	weekLabel: string;
	hours: number;
	regularHours: number;
	overtimeHours: number;
	wagesCents: number;
	expensesCents: number;
	totalCents: number;
	status: WageWeekStatus;
	/** Sheets still unpaid (what "Mark paid" changes). */
	dueTimesheetIds: string[];
	paidTimesheetIds: string[];
	lines: WageLine[];
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export const weekKey = (candidateId: string, weekBeginDate: string) => `${candidateId}|${weekBeginDate}`;

export function parseWeekKey(key: string): { candidateId: string; weekBeginDate: string } | null {
	const [candidateId, weekBeginDate, extra] = key.split('|');
	if (!candidateId || !/^\d{4}-\d{2}-\d{2}$/.test(weekBeginDate ?? '') || extra !== undefined) return null;
	return { candidateId, weekBeginDate };
}

/** Regular/overtime split per sheet, carrying the 40 h across one requisition's week. */
export function splitLines(sheets: WageSheet[]): WageLine[] {
	const used = new Map<string, number>();
	const ordered = [...sheets].sort(
		(a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.timesheetId.localeCompare(b.timesheetId)
	);
	const lines = new Map<string, WageLine>();
	for (const s of ordered) {
		const bucket = `${s.candidateId}|${s.requisitionId ?? 'none'}|${s.weekBeginDate}`;
		const prior = used.get(bucket) ?? 0;
		const hours = round2(Math.max(0, s.hours));
		const regularHours = round2(Math.min(hours, Math.max(0, REGULAR_WEEK_HOURS - prior)));
		const overtimeHours = round2(hours - regularHours);
		used.set(bucket, prior + hours);
		const wagesCents =
			Math.round(regularHours * s.rate * 100) + Math.round(overtimeHours * s.rate * OVERTIME_MULTIPLIER * 100);
		lines.set(s.timesheetId, {
			...s,
			hours,
			regularHours,
			overtimeHours,
			wagesCents,
			totalCents: wagesCents + s.approvedExpensesCents
		});
	}
	// Keep the caller's order.
	return sheets.map((s) => lines.get(s.timesheetId)!);
}

/** One row per professional per week. */
export function buildWageWeeks(sheets: WageSheet[]): WageWeek[] {
	const weeks = new Map<string, WageWeek>();
	for (const line of splitLines(sheets)) {
		const key = weekKey(line.candidateId, line.weekBeginDate);
		const w =
			weeks.get(key) ??
			({
				key,
				candidateId: line.candidateId,
				professional: line.professional,
				weekBeginDate: line.weekBeginDate,
				weekLabel: weekRangeLabel(line.weekBeginDate),
				hours: 0,
				regularHours: 0,
				overtimeHours: 0,
				wagesCents: 0,
				expensesCents: 0,
				totalCents: 0,
				status: 'PAID',
				dueTimesheetIds: [],
				paidTimesheetIds: [],
				lines: []
			} satisfies WageWeek);
		w.hours = round2(w.hours + line.hours);
		w.regularHours = round2(w.regularHours + line.regularHours);
		w.overtimeHours = round2(w.overtimeHours + line.overtimeHours);
		w.wagesCents += line.wagesCents;
		w.expensesCents += line.approvedExpensesCents;
		w.totalCents += line.totalCents;
		(line.wagesPaid ? w.paidTimesheetIds : w.dueTimesheetIds).push(line.timesheetId);
		if (!line.wagesPaid) w.status = 'DUE';
		w.lines.push(line);
		weeks.set(key, w);
	}
	for (const w of weeks.values()) {
		w.lines.sort((a, b) => (a.practice ?? '').localeCompare(b.practice ?? '') || (a.requisitionId ?? 0) - (b.requisitionId ?? 0));
	}
	return [...weeks.values()];
}

export const WAGE_TABS = [
	{ value: 'due', label: 'Wages due' },
	{ value: 'paid', label: 'Wages paid' },
	{ value: 'all', label: 'All' }
] as const;
export type WageTab = (typeof WAGE_TABS)[number]['value'];

export function readWageTab(value: string | null): WageTab {
	return WAGE_TABS.some((t) => t.value === value) ? (value as WageTab) : 'due';
}

export function inWageTab(week: Pick<WageWeek, 'status'>, tab: WageTab): boolean {
	return tab === 'all' || (tab === 'due' ? week.status === 'DUE' : week.status === 'PAID');
}

/** Newest week first, then by name. */
export function sortWageWeeks(weeks: WageWeek[]): WageWeek[] {
	return [...weeks].sort(
		(a, b) => b.weekBeginDate.localeCompare(a.weekBeginDate) || a.professional.localeCompare(b.professional)
	);
}

export function matchesSearch(week: WageWeek, search: string): boolean {
	const q = search.trim().toLowerCase();
	if (!q) return true;
	return (
		week.professional.toLowerCase().includes(q) ||
		week.lines.some((l) => (l.practice ?? '').toLowerCase().includes(q) || String(l.requisitionId ?? '').includes(q))
	);
}

export const centsText = (cents: number) =>
	(cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
