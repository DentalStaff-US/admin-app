/**
 * Wages Due data (admin only; callers check permissions). Loads APPROVED
 * timesheets for the wage rules in ../wageWeeks, and marks whole weeks paid.
 *
 * Interim home: sprint 2 moves money reads behind the API (/v1/admin), and this
 * page then reads from there. The rules in wageWeeks.ts move with it.
 */
import { and, eq, inArray, ne, or, isNull, sql } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import { recordAction } from '$lib/server/audit/audit';
import { userTable } from '$lib/server/database/schemas/auth';
import { candidateProfileTable } from '$lib/server/database/schemas/candidate';
import { clientCompanyTable, companyOfficeLocationTable } from '$lib/server/database/schemas/client';
import { requisitionTable, timeSheetTable, timesheetExpenseTable } from '$lib/server/database/schemas/requisition';
import { disciplineTable } from '$lib/server/database/schemas/skill';
import type { WageSheet } from '../wageWeeks';

/** Every APPROVED timesheet, optionally for one professional and week. */
export async function loadWageSheets(filter: { candidateId?: string; weekBeginDate?: string } = {}): Promise<WageSheet[]> {
	const expenses = db
		.select({
			timesheetId: timesheetExpenseTable.timesheetId,
			cents: sql<number>`coalesce(sum(${timesheetExpenseTable.amountCents}), 0)::int`.as('cents')
		})
		.from(timesheetExpenseTable)
		.where(eq(timesheetExpenseTable.status, 'APPROVED'))
		.groupBy(timesheetExpenseTable.timesheetId)
		.as('approved_expenses');

	const rows = await db
		.select({
			timesheetId: timeSheetTable.id,
			candidateId: timeSheetTable.associatedCandidateId,
			firstName: userTable.firstName,
			lastName: userTable.lastName,
			weekBeginDate: timeSheetTable.weekBeginDate,
			requisitionId: timeSheetTable.requisitionId,
			requisitionTitle: requisitionTable.title,
			discipline: disciplineTable.name,
			companyName: clientCompanyTable.companyName,
			locationName: companyOfficeLocationTable.name,
			clientId: clientCompanyTable.clientId,
			locationId: requisitionTable.locationId,
			createdAt: timeSheetTable.createdAt,
			hours: timeSheetTable.totalHoursWorked,
			adjustedRate: timeSheetTable.adjustedHourlyRate,
			requisitionRate: requisitionTable.hourlyRate,
			expensesCents: expenses.cents,
			wagesStatus: timeSheetTable.wagesStatus,
			wagesPaidAt: timeSheetTable.wagesPaidAt
		})
		.from(timeSheetTable)
		.leftJoin(candidateProfileTable, eq(candidateProfileTable.id, timeSheetTable.associatedCandidateId))
		.leftJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
		.leftJoin(requisitionTable, eq(requisitionTable.id, timeSheetTable.requisitionId))
		.leftJoin(disciplineTable, eq(disciplineTable.id, requisitionTable.disciplineId))
		.leftJoin(clientCompanyTable, eq(clientCompanyTable.id, requisitionTable.companyId))
		.leftJoin(companyOfficeLocationTable, eq(companyOfficeLocationTable.id, requisitionTable.locationId))
		.leftJoin(expenses, eq(expenses.timesheetId, timeSheetTable.id))
		.where(
			and(
				eq(timeSheetTable.status, 'APPROVED'),
				filter.candidateId ? eq(timeSheetTable.associatedCandidateId, filter.candidateId) : undefined,
				filter.weekBeginDate ? eq(timeSheetTable.weekBeginDate, filter.weekBeginDate) : undefined
			)
		);

	return rows.map((r) => ({
		timesheetId: r.timesheetId,
		candidateId: r.candidateId,
		professional: [r.firstName, r.lastName].filter(Boolean).join(' ') || 'Unknown professional',
		weekBeginDate: String(r.weekBeginDate),
		requisitionId: r.requisitionId,
		requisitionTitle: r.requisitionTitle,
		discipline: r.discipline,
		practice: [r.companyName, r.locationName].filter(Boolean).join(' · ') || null,
		companyName: r.companyName ?? null,
		locationName: r.locationName ?? null,
		clientId: r.clientId ?? null,
		locationId: r.locationId ?? null,
		createdAt: r.createdAt,
		hours: Number(r.hours) || 0,
		rate: Number(r.adjustedRate ?? r.requisitionRate ?? 0) || 0,
		approvedExpensesCents: Number(r.expensesCents) || 0,
		wagesPaid: r.wagesStatus === 'WAGES_PAID',
		wagesPaidAt: r.wagesStatus === 'WAGES_PAID' ? r.wagesPaidAt : null
	}));
}

export type WeekRef = { candidateId: string; weekBeginDate: string };

/**
 * Set wages status on every APPROVED sheet in the given professional-weeks, in
 * one transaction with one ledger row per sheet changed. Sheets already at the
 * target status are left alone. Returns how many sheets changed.
 */
export async function setWeeksWagesStatus(weeks: WeekRef[], to: 'WAGES_PAID' | 'WAGES_DUE'): Promise<number> {
	if (weeks.length === 0) return 0;
	const inWeeks = or(
		...weeks.map((w) =>
			and(eq(timeSheetTable.associatedCandidateId, w.candidateId), eq(timeSheetTable.weekBeginDate, w.weekBeginDate))
		)
	);
	// Moving to PAID also picks up legacy NULL (shown as due).
	const notAlready = to === 'WAGES_PAID' ? or(ne(timeSheetTable.wagesStatus, to), isNull(timeSheetTable.wagesStatus)) : eq(timeSheetTable.wagesStatus, 'WAGES_PAID');

	return db.transaction(async (tx) => {
		const before = await tx
			.select()
			.from(timeSheetTable)
			.where(and(eq(timeSheetTable.status, 'APPROVED'), inWeeks, notAlready))
			.for('update');
		if (before.length === 0) return 0;

		const now = new Date();
		const after = await tx
			.update(timeSheetTable)
			.set({ wagesStatus: to, wagesPaidAt: to === 'WAGES_PAID' ? now : null, updatedAt: now })
			.where(inArray(timeSheetTable.id, before.map((t) => t.id)))
			.returning();
		const afterById = new Map(after.map((t) => [t.id, t]));

		for (const original of before) {
			await recordAction({
				tx,
				entityType: 'TIMESHEETS',
				entityId: original.id,
				action: 'STATUS_CHANGE',
				before: original as unknown as Record<string, unknown>,
				after: (afterById.get(original.id) ?? {}) as Record<string, unknown>,
				metadata: { field: 'wagesStatus', from: original.wagesStatus, to, bulk: true, via: 'wages-due' }
			});
		}
		return before.length;
	});
}
