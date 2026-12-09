/**
 * The signed-in professional's wages (candidate app: dashboard card + Wages
 * page). Owed = approved timesheets not yet marked paid, plus approved
 * expenses; paid = by the calendar year paid (?year=YYYY, default this year).
 * Same money rules as the admin Wages due page (features/wages).
 */
import { error, json, type RequestHandler } from '@sveltejs/kit';
import { and, eq, inArray, sql } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import { candidateProfileTable } from '$lib/server/database/schemas/candidate';
import { timeSheetTable } from '$lib/server/database/schemas/requisition';
import { authenticateUser } from '$lib/server/serverUtils';
import { logger } from '$lib/server/logger';
import { loadWageSheets } from '$features/wages/server/wages';
import { proWagesSummary } from '$features/wages/proWages';

export const GET: RequestHandler = async ({ request, url }) => {
	const user = await authenticateUser(request);

	const [profile] = await db
		.select({ id: candidateProfileTable.id })
		.from(candidateProfileTable)
		.where(eq(candidateProfileTable.userId, user.id))
		.limit(1);
	if (!profile) error(404, 'Candidate profile not found');

	const yearParam = Number(url.searchParams.get('year'));
	const year = Number.isInteger(yearParam) && yearParam > 2000 ? yearParam : null;

	try {
		const [sheets, [awaiting]] = await Promise.all([
			loadWageSheets({ candidateId: profile.id }),
			// Submitted and waiting on the practice (a discrepancy is still waiting).
			db
				.select({
					hours: sql<string>`coalesce(sum(${timeSheetTable.totalHoursWorked}::numeric), 0)`,
					timesheets: sql<number>`count(*)::int`
				})
				.from(timeSheetTable)
				.where(
					and(
						eq(timeSheetTable.associatedCandidateId, profile.id),
						inArray(timeSheetTable.status, ['PENDING', 'DISCREPANCY'])
					)
				)
		]);

		return json(
			proWagesSummary(sheets, { hours: Number(awaiting?.hours) || 0, timesheets: Number(awaiting?.timesheets) || 0 }, { year })
		);
	} catch (err) {
		logger.error('external.wages failed', { error: err, distinctId: user.id });
		error(500, 'Internal server error');
	}
};
