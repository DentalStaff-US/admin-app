/* eslint-disable @typescript-eslint/no-explicit-any */
import { sql, count, eq, desc, lt, and, ne, ilike, or, sum, isNull } from 'drizzle-orm';
import { STAFF_ROLES, type StaffRole } from '$lib/authz';
import db from '../drizzle';
import { userTable, type UpdateUser, type NewUser } from '$lib/server/database/schemas/auth';
import { DEFAULT_MAX_RECORD_LIMIT, USER_ROLES } from '$lib/config/constants';
import {
	invoiceTable,
	recurrenceDayTable,
	requisitionTable,
	timeSheetTable,
	workdayTable,
	type InvoiceWithRelations
} from '$lib/server/database/schemas/requisition';
import {
	clientCompanyTable,
	clientProfileTable,
	clientStaffProfileTable,
	companyOfficeLocationTable,
	type ClientCompany,
	type ClientCompanyLocation,
	type ClientProfile
} from '$lib/server/database/schemas/client';
import { convertRecurrenceDayToEvent } from '$lib/components/calendar/utils';
import type { PgTable, PgTableWithColumns } from 'drizzle-orm/pg-core';
import type { AuditAction } from '$lib/audit/constants';
import { adminProfileCommentTable, supportTicketTable } from '$lib/server/database/schemas/admin';
import type { PaginateOptions } from '$lib/types';
import {
	candidateDisciplineExperienceTable,
	candidateProfileTable,
	type CandidateDisciplineExperience,
	type CandidateProfile
} from '$lib/server/database/schemas/candidate';
import {
	getRecurrenceDaysForTimesheet,
	getWorkdaysForTimesheet,
	type TimesheetDiscrepancy,
	validateTimesheet
} from '$lib/server/database/queries/requisitions';
import type Stripe from 'stripe';
import { error } from '@sveltejs/kit';
import { disciplineTable } from '../schemas/skill';
import { parseCompleteAddress } from '$lib/server/address';
import { updateUserRecordingEmail } from './users';
import { unbilledPlacementCondition } from '$lib/server/requisitions/unbilled';
import { getShiftPipelineSummary } from '$lib/server/dashboard/shiftPipeline';
import { emptyPipelineSummary, type PipelineRange } from '$lib/server/dashboard/shiftValueRule';
import { getComplianceSummary } from '$lib/server/compliance/queries';
import { emptyComplianceSummary } from '$lib/server/compliance/complianceRule';
import type { DisciplineSummary } from '$lib/_helpers/professional-filters';

// The ledger writer lives in $lib/server/audit; re-exported here so the
// pre-ledger call sites keep importing from this module.
export { writeActionHistory } from '$lib/server/audit/audit';
export type ActionType = AuditAction;

export type AdminUserRaw = {
	id: string;
	first_name: string;
	last_name: string;
	email: string;
	role: string;
	avatar_url: string;
};

export type AdminUserResults = AdminUserRaw[];

export async function getAdminUsers(searchTerm?: string) {
	try {
		const results = await db
			.select({
				id: userTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				email: userTable.email,
				avatarUrl: userTable.avatarUrl,
				role: userTable.role
			})
			.from(userTable)
			.where(
				and(
					inArray(userTable.role, [...STAFF_ROLES]),
					searchTerm
						? or(
								ilike(userTable.email, `%${searchTerm}%`),
								ilike(userTable.firstName, `%${searchTerm}%`),
								ilike(userTable.lastName, `%${searchTerm}%`)
							)
						: undefined
				)
			)
			.orderBy(desc(userTable.createdAt))
			.limit(DEFAULT_MAX_RECORD_LIMIT);

		return results;
	} catch (err) {
		throw error(500, 'Failed to fetch admin users');
	}
}

export async function getPaginatedAdminUsers({
	limit = 25,
	offset = 0,
	orderBy = undefined
}: PaginateOptions) {
	try {
		const orderSelector = orderBy ? `u.${orderBy.column}` : null;

		const query = sql.empty();

		query.append(sql`
			SELECT u.id, u.first_name, u.last_name, u.email, u.role, u.avatar_url
			FROM ${userTable} AS u
			WHERE u.role IN ('SUPERADMIN', 'ADMIN')
		`);

		if (orderSelector && orderBy) {
			query.append(sql`
				ORDER BY
				${
					orderBy.direction === 'asc'
						? sql`${sql.raw(orderSelector)}
						ASC`
						: sql`${sql.raw(orderSelector)}
						DESC`
				}
			`);
		} else {
			query.append(sql`
				ORDER BY u.created_at DESC
			`);
		}

		query.append(sql`
			LIMIT
			${limit}
      OFFSET
			${offset}
		`);

		const countResult = await db
			.select({ value: count() })
			.from(userTable)
			.where(inArray(userTable.role, [...STAFF_ROLES]));

		const results = await db.execute(query);

		return {
			admins: results.rows,
			count: countResult[0].value
		};
	} catch (error) {
		console.error(error);
	}
}

type GetPaginatedUsersOptions = {
	limit?: number;
	offset?: number;
	orderBy?: { column: 'createdAt' | 'firstName' | 'email' | 'role'; direction: 'asc' | 'desc' };
	search?: string;
};

// Powers /admin/menu/user-management. Returns ALL users across roles with their
// company (for CLIENT / CLIENT_STAFF) and a best-effort address (candidate's
// own address, or the company's oldest office-location for client-side users).
// Search is a single OR ILIKE across name/email/role/company/address/id so one
// box covers every visible column.
export async function getPaginatedUsers({
	limit = 25,
	offset = 0,
	orderBy,
	search = ''
}: GetPaginatedUsersOptions) {
	const orderColumnMap = {
		createdAt: 'u.created_at',
		firstName: 'u.first_name',
		email: 'u.email',
		role: 'u.role'
	} as const;
	const orderColumn = orderBy ? orderColumnMap[orderBy.column] : 'u.created_at';
	const orderDir = orderBy?.direction === 'asc' ? 'ASC' : 'DESC';

	// FROM + JOINs are shared between the data query and the count query.
	const fromClause = sql`
		FROM ${userTable} AS u
		LEFT JOIN ${candidateProfileTable} AS cand ON cand.user_id = u.id
		LEFT JOIN ${clientProfileTable} AS cp ON cp.user_id = u.id
		LEFT JOIN ${clientStaffProfileTable} AS cs ON cs.user_id = u.id
		LEFT JOIN ${clientCompanyTable} AS cc ON cc.client_id = COALESCE(cp.id, cs.client_id)
		LEFT JOIN LATERAL (
			SELECT city, state, complete_address
			FROM ${companyOfficeLocationTable}
			WHERE company_id = cc.id
			ORDER BY created_at ASC
			LIMIT 1
		) loc ON true
	`;

	const trimmed = search.trim();
	const whereClause = trimmed
		? sql`
			WHERE (
				u.first_name ILIKE ${'%' + trimmed + '%'}
				OR u.last_name ILIKE ${'%' + trimmed + '%'}
				OR u.email ILIKE ${'%' + trimmed + '%'}
				OR u.role::text ILIKE ${'%' + trimmed + '%'}
				OR u.id ILIKE ${trimmed}
				OR cc.company_name ILIKE ${'%' + trimmed + '%'}
				OR cand.city ILIKE ${'%' + trimmed + '%'}
				OR cand.state ILIKE ${'%' + trimmed + '%'}
				OR cand.zipcode ILIKE ${'%' + trimmed + '%'}
				OR cand.complete_address ILIKE ${'%' + trimmed + '%'}
				OR loc.city ILIKE ${'%' + trimmed + '%'}
				OR loc.state ILIKE ${'%' + trimmed + '%'}
				OR loc.complete_address ILIKE ${'%' + trimmed + '%'}
			)
		`
		: sql``;

	const dataQuery = sql`
		SELECT
			u.id,
			u.first_name AS "firstName",
			u.last_name AS "lastName",
			u.email,
			u.role,
			u.verified,
			u.completed_onboarding AS "completedOnboarding",
			u.banned,
			u.ban_reason AS "banReason",
			u.ban_expires AS "banExpires",
			u.created_at AS "createdAt",
			cc.company_name AS "companyName",
			COALESCE(cand.city, loc.city) AS city,
			COALESCE(cand.state, loc.state) AS state,
			COALESCE(cand.complete_address, loc.complete_address) AS "fullAddress",
			-- Profile ids used to build /clients/[id] and /professionals/[id] links.
			-- For CLIENT_STAFF we use the parent client_profile id (cs.client_id),
			-- since staff don't have their own client-profile detail page.
			cand.id AS "candidateProfileId",
			COALESCE(cp.id, cs.client_id) AS "clientProfileId"
		${fromClause}
		${whereClause}
		ORDER BY ${sql.raw(orderColumn)} ${sql.raw(orderDir)}
		LIMIT ${limit} OFFSET ${offset}
	`;

	const countQuery = sql`
		SELECT COUNT(*)::int AS value
		${fromClause}
		${whereClause}
	`;

	const [dataResult, countResult] = await Promise.all([
		db.execute(dataQuery),
		db.execute(countQuery)
	]);
	return {
		users: dataResult.rows as Array<{
			id: string;
			firstName: string | null;
			lastName: string | null;
			email: string;
			role: string;
			verified: boolean;
			completedOnboarding: boolean;
			banned: boolean | null;
			banReason: string | null;
			banExpires: Date | null;
			createdAt: Date;
			companyName: string | null;
			city: string | null;
			state: string | null;
			fullAddress: string | null;
			candidateProfileId: string | null;
			clientProfileId: string | null;
		}>,
		count: Number((countResult.rows[0] as { value: number })?.value ?? 0)
	};
}

export async function getAdminUserById(id: string) {
	const [result] = await db
		.select({
			id: userTable.id,
			firstName: userTable.firstName,
			lastName: userTable.lastName,
			email: userTable.email,
			avatarUrl: userTable.avatarUrl,
			role: userTable.role
		})
		.from(userTable)
		.where(and(eq(userTable.id, id), inArray(userTable.role, [...STAFF_ROLES])));

	return result;
}

/**
 * SUPERADMIN accounts that can still act (not suspended), for the last-SUPERADMIN
 * guard in $lib/authz/guards. Identity check on purpose: it counts a role, it
 * doesn't grant anything.
 */
export async function countActiveSuperadmins(): Promise<number> {
	const [row] = await db
		.select({ value: count() })
		.from(userTable)
		.where(
			and(
				eq(userTable.role, USER_ROLES.SUPERADMIN),
				or(isNull(userTable.banned), eq(userTable.banned, false))
			)
		);
	return Number(row?.value ?? 0);
}

/** Change a staff member's role between ADMIN and SUPERADMIN. Callers run guardStaffChange first. */
export async function setStaffRole(id: string, role: StaffRole) {
	const [result] = await db
		.update(userTable)
		.set({ role, updatedAt: new Date() })
		.where(and(eq(userTable.id, id), inArray(userTable.role, [...STAFF_ROLES])))
		.returning({ id: userTable.id, role: userTable.role });
	return result;
}

export async function updateAdminUserProfile(id: string, values: UpdateUser) {
	const result = await updateUserRecordingEmail(
		id,
		{ ...values, updatedAt: new Date() },
		{ where: and(eq(userTable.id, id), inArray(userTable.role, [...STAFF_ROLES])) }
	);
	return result ?? undefined;
}

/**
 * Thrown when a user delete would take records of business with it. The schema
 * FKs on those tables are RESTRICT, so the database refuses too; this check runs
 * first so the admin gets a readable reason instead of a constraint error.
 */
export class UserHasRecordsError extends Error {
	constructor(public emails: string[]) {
		super(
			`${emails.join(', ')} ${emails.length === 1 ? 'has' : 'have'} shifts, timesheets, invoices, requisitions or payouts on record and can't be deleted. Ban the account instead.`
		);
		this.name = 'UserHasRecordsError';
	}
}

/**
 * The subset of `userIds` that own records of business, through either profile:
 * as a candidate (workdays, timesheets, applications), as a client (requisitions
 * on their companies, timesheets, invoices) or as an affiliate (payouts,
 * commissions). Staff, admins and junk signups own none, so they stay deletable.
 */
export async function findUsersWithBusinessRecords(
	userIds: string[],
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	exec: any = db
): Promise<{ id: string; email: string }[]> {
	if (userIds.length === 0) return [];
	return exec
		.select({ id: userTable.id, email: userTable.email })
		.from(userTable)
		.where(
			and(
				inArray(userTable.id, userIds),
				sql`(
					exists (
						select 1 from candidate_profiles cp
						where cp.user_id = ${userTable.id} and (
							exists (select 1 from workdays w where w.candidate_id = cp.id)
							or exists (select 1 from timesheets t where t.associated_candidate_id = cp.id)
							or exists (select 1 from requisition_application ra where ra.candidate_id = cp.id)
						)
					)
					or exists (
						select 1 from client_profiles clp
						where clp.user_id = ${userTable.id} and (
							exists (select 1 from invoices i where i.client_id = clp.id)
							or exists (select 1 from timesheets t where t.associated_client_id = clp.id)
							or exists (
								select 1 from requisitions r
								join client_companies cc on cc.id = r.client_id
								where cc.client_id = clp.id
							)
						)
					)
					or exists (
						select 1 from affiliate_profiles ap
						where ap.user_id = ${userTable.id} and (
							exists (select 1 from affiliate_payouts p where p.affiliate_id = ap.id)
							or exists (select 1 from affiliate_commission_events e where e.affiliate_id = ap.id)
						)
					)
				)`
			)
		);
}

/**
 * Hard-deletes users that own no records of business. Throws UserHasRecordsError
 * (deleting nothing) if any of them do — see {@link findUsersWithBusinessRecords}.
 */
export async function deleteUsersWithoutRecords(
	where: { ids: string[] } | { emails: string[] }
): Promise<number> {
	return db.transaction(async (tx) => {
		const targets: { id: string }[] = await tx
			.select({ id: userTable.id })
			.from(userTable)
			.where('ids' in where ? inArray(userTable.id, where.ids) : inArray(userTable.email, where.emails));
		const ids = targets.map((t) => t.id);
		if (ids.length === 0) return 0;

		const blocked = await findUsersWithBusinessRecords(ids, tx);
		if (blocked.length > 0) throw new UserHasRecordsError(blocked.map((b) => b.email));

		const deleted = await tx.delete(userTable).where(inArray(userTable.id, ids)).returning({
			id: userTable.id
		});
		return deleted.length;
	});
}

export async function deleteAdminUser(id: string) {
	return deleteUsersWithoutRecords({ ids: [id] });
}

export async function getCalendarEventsForAdmin(userId: string) {
	const adminUser = await db
		.select({ id: userTable.id, role: userTable.role })
		.from(userTable)
		.where(eq(userTable.id, userId));

	if (!adminUser.length) {
		throw new Error('NO ADMIN ACCESS');
	}

	const recurrenceDays = await db
		.select({
			recurrenceDay: { ...recurrenceDayTable },
			requisition: {
				...requisitionTable,
				client: { ...clientCompanyTable },
				location: { ...companyOfficeLocationTable }
			},
			discipline: { ...disciplineTable }
		})
		.from(recurrenceDayTable)
		.innerJoin(requisitionTable, eq(requisitionTable.id, recurrenceDayTable.requisitionId))
		.innerJoin(clientCompanyTable, eq(clientCompanyTable.id, requisitionTable.companyId))
		.innerJoin(disciplineTable, eq(disciplineTable.id, requisitionTable.disciplineId))
		.leftJoin(
			companyOfficeLocationTable,
			eq(requisitionTable.locationId, companyOfficeLocationTable.id)
		)
		.where(and(eq(requisitionTable.archived, false), eq(recurrenceDayTable.archived, false)));

	const recurrenceDayEvents = recurrenceDays.map((recurrenceDay) =>
		convertRecurrenceDayToEvent(
			recurrenceDay.requisition.client,
			recurrenceDay.recurrenceDay,
			recurrenceDay.requisition,
			recurrenceDay.discipline,
			recurrenceDay.requisition.location
		)
	);

	return [...recurrenceDayEvents];
}

export async function getNewClientSignupsPreview(limit: number) {
	const result = await db
		.select({
			user: {
				id: userTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				avatarUrl: userTable.avatarUrl,
				email: userTable.email
			},
			clientProfile: { ...clientProfileTable },
			company: { ...clientCompanyTable }
		})
		.from(clientProfileTable)
		.innerJoin(userTable, eq(userTable.id, clientProfileTable.userId))
		.innerJoin(clientCompanyTable, eq(clientCompanyTable.clientId, clientProfileTable.id))
		.limit(limit)
		.orderBy(desc(clientProfileTable.createdAt));

	return result;
}

export async function getOpenSupportTicketsCount() {
	const [result] = await db
		.select({ count: count() })
		.from(supportTicketTable)
		.where(ne(supportTicketTable.status, 'CLOSED'));

	return result.count;
}

export async function getSupportTicketsPreview(limit: number) {
	const result = await db
		.select({
			supportTicket: { ...supportTicketTable },
			reportedBy: {
				id: userTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				email: userTable.email,
				avatarUrl: userTable.avatarUrl
			}
		})
		.from(supportTicketTable)
		.innerJoin(userTable, eq(supportTicketTable.reportedById, userTable.id))
		.where(ne(supportTicketTable.status, 'CLOSED'))
		.limit(limit)
		.orderBy(desc(supportTicketTable.updatedAt));

	return result;
}

const getWagesDueCount = async () => {
	// Use the canonical `wages_status` column on the timesheet — same source
	// of truth the /timesheets page's "Wages Due" tab counts against. The
	// previous implementation joined invoice status, which excluded any
	// timesheet whose invoice hadn't been created yet (or was in a non-'open'
	// state) and produced an undercount.
	const [result] = await db
		.select({ count: count() })
		.from(timeSheetTable)
		.where(eq(timeSheetTable.wagesStatus, 'WAGES_DUE'));

	return result.count;
};

export async function getRequisitionsPreviewAdmin(limit: number, offset: number = 0) {
	// First: get paginated requisition IDs only
	const paginatedRequisitions = await db
		.select({
			requisition: { ...requisitionTable, disciplineName: disciplineTable.name },
			client: { ...clientProfileTable },
			company: { ...clientCompanyTable },
			user: {
				id: userTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				avatarUrl: userTable.avatarUrl,
				email: userTable.email
			},
			location: {
				locationName: companyOfficeLocationTable.name,
				completeAddress: companyOfficeLocationTable.completeAddress
			}
		})
		.from(requisitionTable)
		.innerJoin(disciplineTable, eq(requisitionTable.disciplineId, disciplineTable.id))
		.leftJoin(clientCompanyTable, eq(requisitionTable.companyId, clientCompanyTable.id))
		.leftJoin(clientProfileTable, eq(clientCompanyTable.clientId, clientProfileTable.id))
		.leftJoin(userTable, eq(clientProfileTable.userId, userTable.id))
		.leftJoin(
			companyOfficeLocationTable,
			eq(requisitionTable.locationId, companyOfficeLocationTable.id)
		)
		.orderBy(desc(requisitionTable.createdAt))
		.limit(limit)
		.offset(offset);

	if (paginatedRequisitions.length === 0) return [];

	// Second: fetch recurrence days for just these requisitions
	const requisitionIds = paginatedRequisitions.map((r) => r.requisition.id);

	const recurrenceDays = await db
		.select({
			requisitionId: recurrenceDayTable.requisitionId,
			dayStart: recurrenceDayTable.dayStart,
			dayEnd: recurrenceDayTable.dayEnd
		})
		.from(recurrenceDayTable)
		.where(inArray(recurrenceDayTable.requisitionId, requisitionIds));

	// Group recurrence days by requisition id
	const recurrenceByRequisition = new Map<number, { dayStart: Date; dayEnd: Date }[]>();
	for (const day of recurrenceDays) {
		if (!recurrenceByRequisition.has(day.requisitionId)) {
			recurrenceByRequisition.set(day.requisitionId, []);
		}
		recurrenceByRequisition.get(day.requisitionId)!.push({
			dayStart: day.dayStart,
			dayEnd: day.dayEnd
		});
	}

	// Merge
	return paginatedRequisitions.map((row) => ({
		...row,
		recurrenceDays: recurrenceByRequisition.get(row.requisition.id) ?? []
	}));
}

export async function getDiscrepanciesForAdminDashboard() {
	const timesheets = await db
		.select({
			timeSheetId: timeSheetTable.id,
			createdAt: timeSheetTable.createdAt,
			updatedAt: timeSheetTable.updatedAt,
			totalHoursWorked: timeSheetTable.totalHoursWorked,
			totalHoursBilled: timeSheetTable.totalHoursBilled,
			weekBeginDate: timeSheetTable.weekBeginDate,
			requisitionId: requisitionTable.id,
			clientCompanyName: clientCompanyTable.companyName,
			validated: timeSheetTable.validated,
			awaitingClientSignature: timeSheetTable.awaitingClientSignature,
			hourlyRate: requisitionTable.hourlyRate,
			hoursRaw: timeSheetTable.hoursRaw,
			status: timeSheetTable.status,
			candidate: {
				...candidateProfileTable,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				avatarUrl: userTable.avatarUrl,
				email: userTable.email
			}
		})
		.from(timeSheetTable)
		.innerJoin(requisitionTable, eq(timeSheetTable.requisitionId, requisitionTable.id))
		.innerJoin(clientProfileTable, eq(timeSheetTable.associatedClientId, clientProfileTable.id))
		.innerJoin(clientCompanyTable, eq(clientCompanyTable.clientId, clientProfileTable.id))
		.leftJoin(
			candidateProfileTable,
			eq(timeSheetTable.associatedCandidateId, candidateProfileTable.id)
		)
		.innerJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
		.where(eq(timeSheetTable.status, 'DISCREPANCY'))
		.limit(DEFAULT_MAX_RECORD_LIMIT);

	return timesheets;
}

export async function getNewCandidateSignupsPreview(limit: number) {
	const results = await db
		.select({
			user: {
				id: userTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				avatarUrl: userTable.avatarUrl
			},
			// Explicit column list — the previous `{ ...candidateProfileTable }` spread
			// serialized ssnLast4, birthday, geom, lat/lon, puid and workersCompCode to
			// the browser. Same fix as the professionals index (see candidates.ts). The
			// dashboard widget only needs the link target and the status badge.
			profile: {
				id: candidateProfileTable.id,
				status: candidateProfileTable.status,
				createdAt: candidateProfileTable.createdAt
			},
			// Same rollup as getAllCandidateProfiles, so the dashboard pills match the
			// professionals table exactly and we avoid a query per candidate.
			disciplines: sql<DisciplineSummary[]>`
				coalesce(
					jsonb_agg(distinct jsonb_build_object(
						'id', ${disciplineTable.id},
						'name', ${disciplineTable.name},
						'abbreviation', ${disciplineTable.abbreviation}
					)) filter (where ${disciplineTable.id} is not null),
					'[]'::jsonb
				)`.as('disciplines')
		})
		.from(candidateProfileTable)
		.innerJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
		.leftJoin(
			candidateDisciplineExperienceTable,
			eq(candidateDisciplineExperienceTable.candidateId, candidateProfileTable.id)
		)
		.leftJoin(
			disciplineTable,
			eq(candidateDisciplineExperienceTable.disciplineId, disciplineTable.id)
		)
		.where(eq(candidateProfileTable.status, 'PENDING'))
		// Both are primary keys, so every other selected column is functionally
		// dependent and needs no explicit grouping. GROUP BY also collapses the
		// discipline join fan-out before LIMIT, so `limit` counts professionals
		// rather than candidate×discipline rows.
		.groupBy(candidateProfileTable.id, userTable.id)
		// `id` breaks createdAt ties so the preview is stable across reloads.
		.orderBy(desc(candidateProfileTable.createdAt), desc(candidateProfileTable.id))
		.limit(limit);

	return results.map((row) => ({
		user: row.user,
		profile: row.profile,
		// jsonb_agg(distinct ...) orders by jsonb comparison (id first), so sort for
		// display here. This can't move into SQL: Postgres requires an aggregate's
		// ORDER BY to match the DISTINCT argument.
		disciplines: (row.disciplines ?? [])
			.slice()
			.sort((a, b) =>
				(a.name ?? '').localeCompare(b.name ?? '', undefined, { sensitivity: 'base' })
			)
	}));
}

export type NewCandidateSignupPreview = Awaited<
	ReturnType<typeof getNewCandidateSignupsPreview>
>[number];

export async function getTimesheetsDueCount() {
	// "Timesheets Due" = anything not yet finalized that needs attention.
	// DISCREPANCY has its own dashboard widget (see getDiscrepanciesForAdminDashboard);
	// APPROVED/REJECTED/VOID are terminal. That leaves DRAFT (candidate hasn't
	// submitted yet) and PENDING (submitted, awaiting admin review).
	const [result] = await db
		.select({ count: count() })
		.from(timeSheetTable)
		.where(inArray(timeSheetTable.status, ['DRAFT', 'PENDING']));

	return result.count;
}

export async function getInvoicesDueCount() {
	const [result] = await db
		.select({ count: count() })
		.from(invoiceTable)
		.where(and(lt(invoiceTable.dueDate, new Date()), eq(invoiceTable.status, 'open')));

	return result.count;
}

// Dollar total of invoices "due" — mirrors getInvoicesDueCount's filter exactly
// (overdue + open) so the count and the amount always describe the same set.
// Sums amountRemaining (what's still owed), not total.
export async function getInvoicesDueTotal(): Promise<number> {
	const [result] = await db
		.select({ total: sql<string>`COALESCE(SUM(${invoiceTable.amountRemaining}), 0)` })
		.from(invoiceTable)
		.where(and(lt(invoiceTable.dueDate, new Date()), eq(invoiceTable.status, 'open')));

	return Number(result?.total ?? 0);
}

// Permanent placements that have been filled but never billed. The predicate
// lives in `unbilledPlacementCondition` so this count and the
// `/requisitions?filter=unbilled` list it links to can't drift apart. Invoices
// raised from the client page without a requisition target are invisible here,
// which is why that form offers a requisition to bill against.
export async function getUnbilledPermanentPlacementsCount(): Promise<number> {
	const [result] = await db
		.select({ count: count() })
		.from(requisitionTable)
		.where(unbilledPlacementCondition());

	return result?.count ?? 0;
}

// Overtime-accurate wage total (dollars) for the given wages_status, using the
// same source of truth as getWagesDueCount. Replicates computeHoursBreakdown in
// SQL: hours up to 40 bill at the effective rate, hours beyond 40 at 1.5×. The
// effective rate is the per-timesheet adjusted rate when set, else the
// requisition's hourly rate. (The per-week overtime split across parallel
// timesheets — priorWeekHours — is not modelled; a negligible edge case for a
// dashboard total.)
async function getWagesTotalByStatus(status: 'WAGES_DUE' | 'WAGES_PAID'): Promise<number> {
	const [result] = await db
		.select({
			total: sql<string>`COALESCE(SUM(
				COALESCE(${timeSheetTable.adjustedHourlyRate}, ${requisitionTable.hourlyRate}, 0) * (
					LEAST(ROUND(COALESCE(${timeSheetTable.totalHoursWorked}, '0')::numeric, 2), 40)
					+ 1.5 * GREATEST(0, ROUND(COALESCE(${timeSheetTable.totalHoursWorked}, '0')::numeric, 2) - 40)
				)
			), 0)`
		})
		.from(timeSheetTable)
		.leftJoin(requisitionTable, eq(timeSheetTable.requisitionId, requisitionTable.id))
		.where(eq(timeSheetTable.wagesStatus, status));

	return Number(result?.total ?? 0);
}

export async function getWagesDueTotal(): Promise<number> {
	return getWagesTotalByStatus('WAGES_DUE');
}

// Count of timesheets whose wages have been paid — companion to getWagesDueCount
// for the new "Wages Paid" dashboard card.
export async function getWagesPaidCount(): Promise<number> {
	const [result] = await db
		.select({ count: count() })
		.from(timeSheetTable)
		.where(eq(timeSheetTable.wagesStatus, 'WAGES_PAID'));

	return result.count;
}

export async function getWagesPaidTotal(): Promise<number> {
	return getWagesTotalByStatus('WAGES_PAID');
}

export async function getInvoicesDuePreview(limit: number): Promise<InvoiceWithRelations[]> {
	const result = await db
		.select({
			invoice: invoiceTable,
			candidateProfile: candidateProfileTable,
			candidateUser: {
				id: sql<string>`candidate_user
				.
				id`,
				firstName: sql<string>`candidate_user
				.
				first_name`,
				lastName: sql<string>`candidate_user
				.
				last_name`,
				avatarUrl: sql<string>`candidate_user
				.
				avatar_url`
			},
			timesheet: timeSheetTable,
			requisition: requisitionTable,
			client: clientProfileTable,
			clientCompany: clientCompanyTable,
			clientUser: {
				id: sql<string>`client_user
				.
				id`,
				firstName: sql<string>`client_user
				.
				first_name`,
				lastName: sql<string>`client_user
				.
				last_name`,
				avatarUrl: sql<string>`client_user
				.
				avatar_url`
			}
		})
		.from(invoiceTable)
		.leftJoin(candidateProfileTable, eq(invoiceTable.candidateId, candidateProfileTable.id))
		.leftJoin(
			sql`${userTable}
			as candidate_user`,
			sql`${candidateProfileTable.userId}
			= candidate_user.id`
		)
		.leftJoin(timeSheetTable, eq(invoiceTable.timesheetId, timeSheetTable.id))
		.leftJoin(requisitionTable, eq(invoiceTable.requisitionId, requisitionTable.id))
		.innerJoin(clientProfileTable, eq(invoiceTable.clientId, clientProfileTable.id))
		.innerJoin(clientCompanyTable, eq(clientCompanyTable.clientId, clientProfileTable.id))
		.innerJoin(
			sql`${userTable}
			as client_user`,
			sql`${clientProfileTable.userId}
			= client_user.id`
		)
		.orderBy(desc(invoiceTable.createdAt))
		.where(and(lt(invoiceTable.dueDate, new Date()), eq(invoiceTable.status, 'open')))
		.limit(limit);

	return result.map((row) => ({
		invoice: row.invoice,
		candidate:
			row.candidateProfile && row.candidateUser
				? {
						profile: row.candidateProfile,
						user: row.candidateUser
					}
				: null,
		timesheet: row.timesheet,
		requisition: row.requisition,
		lineItems: (row.invoice.lineItems as Stripe.InvoiceLineItem[]) || [],
		client: row.client,
		clientUser: row.clientUser,
		company: row.clientCompany
	}));
}
export async function getAdminDashboardData(
	options: { pipelineRange?: PipelineRange } = {}
) {
	const pipelineRange = options.pipelineRange ?? 'month';
	const [
		timesheetsDueCount,
		supportTickets,
		openSupportTicketsCount,
		discrepancies,
		newCandidateProfilesPreview,
		newClientSignups,
		invoicesDueCount,
		invoicesDue,
		requisitions,
		wagesDueCount,
		invoicesDueTotal,
		wagesDueTotal,
		wagesPaidCount,
		wagesPaidTotal,
		unbilledPermanentPlacementsCount,
		shiftPipeline,
		compliance
	] = await Promise.all([
		getTimesheetsDueCount().catch((e) => {
			console.error('❌ getTimesheetsDueCount failed:', e.message);
			return 0;
		}),
		getSupportTicketsPreview(10).catch((e) => {
			console.error('❌ getSupportTicketsPreview failed:', e.message);
			return [];
		}),
		getOpenSupportTicketsCount().catch((e) => {
			console.error('❌ getOpenSupportTicketsCount failed:', e.message);
			return 0;
		}),
		getDiscrepanciesForAdminDashboard().catch((e) => {
			console.error('❌ getDiscrepanciesForAdminDashboard failed:', e.message);
			return [];
		}),
		getNewCandidateSignupsPreview(10).catch((e) => {
			console.error('❌ getNewCandidateSignupsPreview failed:', e.message);
			return [];
		}),
		getNewClientSignupsPreview(10).catch((e) => {
			console.error('❌ getNewClientSignupsPreview failed:', e.message);
			return [];
		}),
		getInvoicesDueCount().catch((e) => {
			console.error('❌ getInvoicesDueCount failed:', e.message);
			return 0;
		}),
		getInvoicesDuePreview(10).catch((e) => {
			console.error('❌ getInvoicesDuePreview failed:', e.message);
			return [];
		}),
		getRequisitionsPreviewAdmin(10).catch((e) => {
			console.error('❌ getRequisitionsPreviewAdmin failed:', e.message);
			return [];
		}),
		getWagesDueCount().catch((e) => {
			console.error('❌ getWagesDueCount failed:', e.message);
			return 0;
		}),
		getInvoicesDueTotal().catch((e) => {
			console.error('❌ getInvoicesDueTotal failed:', e.message);
			return 0;
		}),
		getWagesDueTotal().catch((e) => {
			console.error('❌ getWagesDueTotal failed:', e.message);
			return 0;
		}),
		getWagesPaidCount().catch((e) => {
			console.error('❌ getWagesPaidCount failed:', e.message);
			return 0;
		}),
		getWagesPaidTotal().catch((e) => {
			console.error('❌ getWagesPaidTotal failed:', e.message);
			return 0;
		}),
		getUnbilledPermanentPlacementsCount().catch((e) => {
			console.error('❌ getUnbilledPermanentPlacementsCount failed:', e.message);
			return 0;
		}),
		getShiftPipelineSummary(pipelineRange).catch((e) => {
			console.error('❌ getShiftPipelineSummary failed:', e.message);
			return emptyPipelineSummary();
		}),
		getComplianceSummary().catch((e) => {
			console.error('❌ getComplianceSummary failed:', e.message);
			return emptyComplianceSummary();
		})
	]);

	return {
		timesheetsDueCount,
		supportTickets,
		openSupportTicketsCount,
		discrepancies,
		newCandidateProfiles: newCandidateProfilesPreview,
		newClientSignups,
		invoicesDueCount,
		invoicesDue,
		requisitions,
		wagesDueCount,
		invoicesDueTotal,
		wagesDueTotal,
		wagesPaidCount,
		wagesPaidTotal,
		unbilledPermanentPlacementsCount,
		shiftPipeline,
		pipelineRange,
		compliance
	};
}

export async function getClientProfileByIdAdmin(clientId: string) {
	const [result] = await db
		.select()
		.from(clientProfileTable)
		.where(eq(clientProfileTable.id, clientId));

	return result || null;
}

import { inArray } from 'drizzle-orm';
import { Argon2id } from 'oslo/password';

interface ImportUser {
	firstName: string;
	lastName: string;
	email: string;
	companyName?: string;
	companyLogo?: string;
	baseLocation?: string;
	address?: string;
	discipline?: string;
}

export async function bulkCreateSuperadmins(tx: any, users: ImportUser[]) {
	const hashedPassword = await new Argon2id().hash('dtssadminuser');

	const userRecords: NewUser[] = users.map((user) => ({
		id: crypto.randomUUID(),
		createdAt: new Date(),
		updatedAt: new Date(),
		firstName: user.firstName,
		lastName: user.lastName,
		email: user.email,
		role: 'SUPERADMIN' as const,
		completedOnboarding: true,
		verified: true,
		receiveEmail: true,
		provider: '',
		providerId: '',
		avatarUrl: null,
		onboardingStep: null,
		blacklisted: false,
		stripeCustomerId: null,
		timezone: null,
		token: crypto.randomUUID(),
		password: hashedPassword
	}));

	// Insert all at once
	await tx.insert(userTable).values(userRecords);
}

export interface BulkCreateResult {
	userIds: string[];
	locationIds: string[];
	locationJobData: Array<{
		locationId: string;
		address: string;
		email: string;
		type: 'location';
	}>;
	candidateJobData?: Array<{
		candidateId: string;
		address: string;
		email: string;
		type: 'candidate';
	}>;
}

export async function bulkCreateClients(tx: any, users: ImportUser[]): Promise<BulkCreateResult> {
	const hashedPassword = await new Argon2id().hash('dtssclientuser');

	const userRecords: NewUser[] = [];
	const profileRecords: ClientProfile[] = [];
	const companyRecords: ClientCompany[] = [];
	const locationRecords: ClientCompanyLocation[] = [];
	const locationJobData: Array<{
		locationId: string;
		address: string;
		email: string;
		type: 'location';
	}> = [];

	for (const user of users) {
		const userId = crypto.randomUUID();
		const profileId = crypto.randomUUID();
		const companyId = crypto.randomUUID();
		const locationId = crypto.randomUUID();

		userRecords.push({
			id: userId,
			createdAt: new Date(),
			updatedAt: new Date(),
			firstName: user.firstName,
			lastName: user.lastName,
			email: user.email,
			role: 'CLIENT' as const,
			completedOnboarding: true,
			verified: true,
			receiveEmail: true,
			provider: '',
			providerId: '',
			avatarUrl: null,
			onboardingStep: null,
			blacklisted: false,
			stripeCustomerId: null,
			timezone: null, // Will be updated by geocoding job
			token: crypto.randomUUID(),
			password: hashedPassword
		});

		profileRecords.push({
			id: profileId,
			createdAt: new Date(),
			updatedAt: new Date(),
			userId: userId
		});

		companyRecords.push({
			id: companyId,
			createdAt: new Date(),
			updatedAt: new Date(),
			clientId: profileId,
			companyName: user.companyName || `${user.firstName} ${user.lastName} Company`,
			companyLogo: user.companyLogo || null,
			baseLocation: user.baseLocation || null
		});

		if (user.address) {
			// Derive city/state/zipcode so imported clients are filterable on the
			// clients index immediately. Rows that don't parse still queue for
			// geocoding below, and the queue fills the components in.
			const importedComponents = parseCompleteAddress(user.address);

			locationRecords.push({
				id: locationId,
				createdAt: new Date(),
				updatedAt: new Date(),
				email: user.email,
				streetOne: importedComponents?.street ?? user.address ?? null,
				streetTwo: null,
				city: importedComponents?.city ?? null,
				state: importedComponents?.state ?? null,
				zipcode: importedComponents?.zipcode ?? null,
				companyPhone: null,
				cellPhone: null,
				companyId: companyId,
				name: `${user.companyName || user.firstName} - Main Location`,
				timezone: 'America/New_York', // Default, will be updated
				lat: null, // Will be updated by geocoding job
				lon: null, // Will be updated by geocoding job
				completeAddress: user.address || null
				// operatingHours intentionally omitted so the column DEFAULT
				// (full 7-day schedule) applies — passing null hides the
				// Operating Hours card on the location page.
			});

			// Store job data for background geocoding
			locationJobData.push({
				locationId,
				address: user.address,
				email: user.email,
				type: 'location' as const
			});
		}
	}

	// Bulk insert in order (respecting foreign keys)
	await tx.insert(userTable).values(userRecords);
	await tx.insert(clientProfileTable).values(profileRecords);
	await tx.insert(clientCompanyTable).values(companyRecords);
	if (locationRecords.length > 0) {
		await tx.insert(companyOfficeLocationTable).values(locationRecords);
	}

	return {
		userIds: userRecords.map((u) => u.id),
		locationIds: locationRecords.map((l) => l.id),
		locationJobData
	};
}

export async function bulkCreateCandidates(
	tx: any,
	users: ImportUser[]
): Promise<BulkCreateResult> {
	const hashedPassword = await new Argon2id().hash('dtssprofessionaluser');
	const userRecords: NewUser[] = [];
	const candidateRecords: CandidateProfile[] = [];
	const candidateExperienceRecords: CandidateDisciplineExperience[] = [];
	const candidateJobData: Array<{
		candidateId: string;
		address: string;
		email: string;
		type: 'candidate';
	}> = [];

	console.log(`Bulk creating ${users.length} candidates...`);

	for (const user of users) {
		const userId = crypto.randomUUID();
		const candidateId = crypto.randomUUID();

		// Create user record
		const newUser = {
			id: userId,
			createdAt: new Date(),
			updatedAt: new Date(),
			firstName: user.firstName,
			lastName: user.lastName,
			email: user.email,
			role: 'CANDIDATE' as const,
			completedOnboarding: true,
			verified: true,
			receiveEmail: true,
			provider: '',
			providerId: '',
			avatarUrl: null,
			onboardingStep: null,
			blacklisted: false,
			stripeCustomerId: null,
			timezone: null, // Will be updated by geocoding
			token: crypto.randomUUID(),
			password: hashedPassword
		};

		userRecords.push(newUser);

		// Break the imported address into granular fields where we can. Rows that
		// don't parse fall through to the geocoding queue below, which fills the
		// same columns.
		const importedComponents = parseCompleteAddress(user.address);

		// Create candidate profile record
		const newCandidate = {
			id: candidateId,
			createdAt: new Date(),
			updatedAt: new Date(),
			userId,
			address: importedComponents?.street ?? user.address ?? null,
			city: importedComponents?.city ?? null,
			state: importedComponents?.state ?? null,
			zipcode: importedComponents?.zipcode ?? null,
			completeAddress: user.address || null,
			lat: null, // Will be updated by geocoding
			lon: null, // Will be updated by geocoding
			candidateStatus: 'PENDING' as const,
			approved: false,
			featureMe: false,
			avgRating: 0,
			citizenship: null,
			employeeNumber: null,
			regionId: null,
			geom: null
		};

		candidateRecords.push(newCandidate);

		// Queue for geocoding if address exists
		if (user.address && user.address.trim()) {
			candidateJobData.push({
				candidateId,
				address: user.address,
				email: user.email,
				type: 'candidate' as const
			});
		}

		// Handle disciplines if provided
		if (user.discipline) {
			const disciplineData = user.discipline
				.split(',')
				.map((d) => d.trim())
				.filter((d) => d.length > 0);

			if (disciplineData.length > 0) {
				// Get discipline IDs from abbreviations
				const disciplines = await db
					.select({
						id: disciplineTable.id,
						abbr: disciplineTable.abbreviation
					})
					.from(disciplineTable)
					.where(inArray(disciplineTable.abbreviation, disciplineData));

				// Create experience records for each discipline
				for (const discipline of disciplines) {
					candidateExperienceRecords.push({
						candidateId: candidateId,
						experienceLevelId: 'a7b0660b-a3a2-4ae3-96f5-0ec42237530e', // default 4-5 years
						createdAt: new Date(),
						updatedAt: new Date(),
						disciplineId: discipline.id
					});
				}

				// Log if some disciplines weren't found
				if (disciplines.length !== disciplineData.length) {
					const foundAbbrs = disciplines.map((d) => d.abbr);
					const notFound = disciplineData.filter((abbr) => !foundAbbrs.includes(abbr));
					if (notFound.length > 0) {
						console.warn(`Disciplines not found for ${user.email}:`, notFound);
					}
				}
			}
		}
	}

	console.log(`Inserting ${userRecords.length} users...`);
	await tx.insert(userTable).values(userRecords);

	console.log(`Inserting ${candidateRecords.length} candidate profiles...`);
	await tx.insert(candidateProfileTable).values(candidateRecords);

	if (candidateExperienceRecords.length > 0) {
		console.log(`Inserting ${candidateExperienceRecords.length} discipline experience records...`);
		await tx.insert(candidateDisciplineExperienceTable).values(candidateExperienceRecords);
	}

	console.log(`Bulk create complete. ${candidateJobData.length} candidates queued for geocoding.`);

	return {
		userIds: userRecords.map((u) => u.id),
		locationIds: [],
		locationJobData: [],
		candidateJobData
	};
}

export async function getCommentsForCandidate(candidateId: string) {
	return await db
		.select({
			id: adminProfileCommentTable.id,
			body: adminProfileCommentTable.body,
			createdAt: adminProfileCommentTable.createdAt,
			authorId: adminProfileCommentTable.authorId,
			authorFirstName: userTable.firstName,
			authorLastName: userTable.lastName,
			authorAvatarUrl: userTable.avatarUrl
		})
		.from(adminProfileCommentTable)
		.innerJoin(userTable, eq(userTable.id, adminProfileCommentTable.authorId))
		.where(eq(adminProfileCommentTable.candidateId, candidateId))
		.orderBy(desc(adminProfileCommentTable.createdAt));
}

export async function getCommentsForClient(clientId: string) {
	return await db
		.select({
			id: adminProfileCommentTable.id,
			body: adminProfileCommentTable.body,
			createdAt: adminProfileCommentTable.createdAt,
			authorId: adminProfileCommentTable.authorId,
			authorFirstName: userTable.firstName,
			authorLastName: userTable.lastName,
			authorAvatarUrl: userTable.avatarUrl
		})
		.from(adminProfileCommentTable)
		.innerJoin(userTable, eq(userTable.id, adminProfileCommentTable.authorId))
		.where(eq(adminProfileCommentTable.clientId, clientId))
		.orderBy(desc(adminProfileCommentTable.createdAt));
}

export async function addComment({
	body,
	authorId,
	candidateId,
	clientId
}: {
	body: string;
	authorId: string;
	candidateId?: string;
	clientId?: string;
}) {
	const [result] = await db
		.insert(adminProfileCommentTable)
		.values({
			id: crypto.randomUUID(),
			body,
			authorId,
			candidateId: candidateId ?? null,
			clientId: clientId ?? null,
			createdAt: new Date(),
			updatedAt: new Date()
		})
		.returning();
	return result;
}

export async function deleteComment(commentId: string, authorId: string) {
	await db
		.delete(adminProfileCommentTable)
		.where(
			and(
				eq(adminProfileCommentTable.id, commentId),
				eq(adminProfileCommentTable.authorId, authorId)
			)
		);
}
