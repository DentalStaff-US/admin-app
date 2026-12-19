// Transactional notification dispatchers.
//
// One async function per business event. Each dispatcher fetches the
// recipient(s), composes per-channel payloads, and fires email + SMS in
// parallel via Promise.allSettled. Failures are logged and swallowed —
// dispatchers NEVER throw to the caller. Action handlers can `await
// notifyXxx(...)` without try/catch; the calling action's success state is
// independent of notification delivery.

import { format, parseISO } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import { and, count, eq, inArray, ne } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { BASE_URL, CANDIDATE_APP_DOMAIN } from '$lib/server/appUrls';
import db from '$lib/server/database/drizzle';
import { sms } from '$lib/server/sms/smsService';
import { EmailService } from '$lib/server/email/emailService';
import { EMAIL_TEMPLATES } from '$lib/server/email/templates';
import { escapeHtml } from '$lib/server/campaigns/render';
import {
	getRequisitionByWorkdayId,
	getRecurrenceDayByWorkdayId,
	getWorkdayById,
	getRequisitionById
} from '$lib/server/database/queries/requisitions';
import {
	getClientCompanyByClientId,
	getClientIdByCompanyId,
	getClientProfileById,
	getLocationByIdForCompany,
	getLocationContactDestinations
} from '$lib/server/database/queries/clients';
import { logger } from '$lib/server/logger';
import {
	conversationParticipantsTable,
	messageTable
} from '$lib/server/database/schemas/messages';
import {
	getCandidateUserById,
	getQualifiedProfessionalsForRequisition
} from '$lib/server/database/queries/candidates';
import { isClientActiveByCompanyId } from '$lib/server/clientStatusGuards';
import { getUnavailabilityForCandidates } from '$lib/server/availability/queries';
import { selectNotifiableCandidates } from '$lib/server/availability/availability';
import { wantsTempWork } from '$lib/server/workPreference';
import { resolveBillingRecipient } from '$lib/server/billing/recipients';
import { actionHistoryTable } from '$lib/server/database/schemas/admin';
import { userTable } from '$lib/server/database/schemas/auth';
import {
	candidateProfileTable,
	candidateDisciplineExperienceTable
} from '$lib/server/database/schemas/candidate';
import {
	recurrenceDayTable,
	requisitionApplicationTable,
	requisitionTable,
	timeSheetTable,
	workdayTable,
	type Invoice
} from '$lib/server/database/schemas/requisition';
import { disciplineTable, experienceLevelTable } from '$lib/server/database/schemas/skill';
import {
	clientCompanyTable,
	clientProfileTable,
	clientStaffProfileTable,
	companyOfficeLocationTable
} from '$lib/server/database/schemas/client';
import { APP_NAME, USER_ROLES } from '$lib/config/constants';
import { recordAction } from '$lib/server/audit/audit';
import { getClientStaffScopedLocationIds } from '$lib/server/scoping';
import { pickCommentRecipients } from '$lib/server/requisitions/commentRules';
import type { AuditEntityType } from '$lib/audit/constants';
import { STAFF_ROLES } from '$lib/authz';
import { checkIsAdmin } from '$lib/_helpers/checkIsAdmin';

const emailService = new EmailService();

// ---------- internal helpers ----------

type SendResult = { success?: boolean; error?: string; sid?: string; id?: string };

/**
 * When set, a successful send is written to the ledger as EMAIL_SENT against
 * the entity, with the provider's message id — the "we did send it, here's the
 * receipt" evidence for invoice disputes.
 */
type EmailAudit = {
	entityType: AuditEntityType;
	entityId: string;
	metadata?: Record<string, unknown>;
};

async function safeEmail(
	label: string,
	to: string | null | undefined,
	run: () => Promise<SendResult>,
	audit?: EmailAudit
): Promise<boolean> {
	if (!to) {
		console.warn(`[transactional:${label}] email skipped: no recipient address`);
		return false;
	}
	try {
		const r = await run();
		if (r && r.success === false) {
			console.error(`[transactional:${label}] email failed (to=${to}):`, r.error);
			return false;
		}
		if (audit) {
			// Actor is null on purpose: the human action that triggered the email
			// already has its own row. This row proves the handoff to the provider.
			recordAction({
				entityType: audit.entityType,
				entityId: audit.entityId,
				action: 'EMAIL_SENT',
				actor: null,
				metadata: {
					to,
					template: label,
					providerMessageId: r?.id ?? null,
					...(audit.metadata ?? {})
				}
			}).catch((err) => console.error(`[transactional:${label}] audit row failed:`, err));
		}
		return true;
	} catch (e) {
		console.error(`[transactional:${label}] email threw (to=${to}):`, e);
		return false;
	}
}

async function safeSms(
	label: string,
	to: string | null | undefined,
	run: (phone: string) => Promise<SendResult>
): Promise<boolean> {
	if (!to) {
		console.warn(`[transactional:${label}] sms skipped: no phone on recipient`);
		return false;
	}
	if (!sms.isValidUSPhone(to)) {
		console.warn(`[transactional:${label}] sms skipped: phone failed normalization (got "${to}")`);
		return false;
	}
	try {
		const r = await run(to);
		if (r && r.success === false) {
			console.error(`[transactional:${label}] sms failed (to=${to}):`, r.error);
			return false;
		}
		return true;
	} catch (e) {
		console.error(`[transactional:${label}] sms threw (to=${to}):`, e);
		return false;
	}
}

async function dispatch(label: string, sends: Promise<boolean>[]): Promise<void> {
	const results = await Promise.allSettled(sends);
	const ok = results.filter((r) => r.status === 'fulfilled' && r.value === true).length;
	console.log(`[transactional:${label}] dispatched (${ok}/${results.length} channels ok)`);
	if (ok === 0 && results.length > 0) {
		console.error(`[transactional:${label}] all channels failed`);
	}
}

function fmtTime(d: Date | string | null | undefined, tz: string): string {
	if (!d) return 'N/A';
	try {
		return formatInTimeZone(new Date(d), tz, 'h:mm a');
	} catch {
		return 'N/A';
	}
}

// Date-only strings ('2026-05-15') represent a calendar date in the requisition's
// timezone, not a UTC instant — format with plain date-fns to avoid tz drift.
function fmtDate(d: string | null | undefined, showYear: boolean = true): string {
	if (!d) return 'N/A';
	try {
		return format(parseISO(d), showYear ? 'EEEE, MMM d, yyyy' : 'EEEE, MMM d');
	} catch {
		return 'N/A';
	}
}

/**
 * Resolve the recipients for a location-scoped notification.
 *
 * Order of precedence per channel:
 *   1. Per-location contact destinations of that channel's type (fan out to all).
 *   2. The location's default email / cellPhone or companyPhone.
 *   3. None — caller silently drops the channel; we log to PostHog so missing
 *      configurations are visible in prod.
 */
async function getLocationNotificationTargets(
	locationId: string | null | undefined,
	label: string
): Promise<{ emails: string[]; phones: string[] }> {
	if (!locationId) {
		logger.event('notification.location.no_location', { label });
		return { emails: [], phones: [] };
	}

	const [locationRow, destinations] = await Promise.all([
		db
			.select({
				email: companyOfficeLocationTable.email,
				cellPhone: companyOfficeLocationTable.cellPhone,
				companyPhone: companyOfficeLocationTable.companyPhone
			})
			.from(companyOfficeLocationTable)
			.where(eq(companyOfficeLocationTable.id, locationId))
			.limit(1)
			.then((r) => r[0] ?? null),
		getLocationContactDestinations(locationId)
	]);

	let emails = destinations.filter((d) => d.type === 'EMAIL').map((d) => d.value);
	let phones = destinations.filter((d) => d.type === 'SMS').map((d) => d.value);

	if (emails.length === 0 && locationRow?.email) {
		emails = [locationRow.email];
	}
	if (phones.length === 0) {
		const fallback = locationRow?.cellPhone || locationRow?.companyPhone;
		if (fallback) phones = [fallback];
	}

	if (emails.length === 0) {
		logger.event('notification.location.no_email_destination', { label, locationId });
	}
	if (phones.length === 0) {
		logger.event('notification.location.no_sms_destination', { label, locationId });
	}

	return { emails, phones };
}

async function getDisciplineById(disciplineId: string) {
	const [d] = await db
		.select()
		.from(disciplineTable)
		.where(eq(disciplineTable.id, disciplineId))
		.limit(1);
	return d ?? null;
}

// ---------- Requisitions / Applications ----------

/**
 * Candidate has claimed a temp recurrence day — notify the client.
 * Email: recurrenceDayFilledEmail. SMS: workdayFilledNotification.
 */
export async function notifyWorkdayClaimed(workdayId: string): Promise<void> {
	const label = 'workdayClaimed';
	try {
		const workday = await getWorkdayById(workdayId);
		if (!workday) {
			console.warn(`[transactional:${label}] aborted: workday ${workdayId} not found`);
			return;
		}
		const requisition = await getRequisitionByWorkdayId(workdayId);
		if (!requisition) {
			console.warn(
				`[transactional:${label}] aborted: requisition for workday ${workdayId} not found`
			);
			return;
		}
		const recurrenceDay = await getRecurrenceDayByWorkdayId(workdayId);
		if (!recurrenceDay) {
			console.warn(
				`[transactional:${label}] aborted: recurrence day for workday ${workdayId} not found`
			);
			return;
		}

		const candidateUser = await getCandidateUserById(workday.candidateId);
		const clientId = await getClientIdByCompanyId(requisition.companyId);
		const company = await getClientCompanyByClientId(clientId);
		const client = await getClientProfileById(clientId);
		if (!client) {
			console.warn(`[transactional:${label}] aborted: client profile ${clientId} not found`);
			return;
		}
		const location = await getLocationByIdForCompany(requisition.locationId, requisition.companyId);
		const discipline = await getDisciplineById(requisition.disciplineId);
		const { emails, phones } = await getLocationNotificationTargets(requisition.locationId, label);
		const tz = requisition.referenceTimezone;

		const candidateName = `${candidateUser.firstName} ${candidateUser.lastName}`;
		const url = `${BASE_URL}/requisitions/${requisition.id}/workday/${recurrenceDay.id}`;

		await dispatch('workdayClaimed', [
			...emails.map((to) =>
				safeEmail('workdayClaimed', to, () =>
					emailService.sendRecurrenceDayClaimedEmail(
						to,
						{
							url,
							companyName: (company?.companyName as string) ?? 'your company',
							location: location?.completeAddress ?? 'Not Specified',
							date: fmtDate(recurrenceDay.date),
							workdayStart: fmtTime(recurrenceDay.dayStart, tz),
							workdayEnd: fmtTime(recurrenceDay.dayEnd, tz),
							discipline: discipline?.name ?? `Req #${requisition.id}`
						},
						{ firstName: candidateUser.firstName, lastName: candidateUser.lastName }
					)
				)
			),
			...phones.map((phone) =>
				safeSms('workdayClaimed', phone, (p) =>
					sms.sendTemplated(p, 'workdayFilledNotification', {
						assignedCandidate: candidateName,
						requisitionName: discipline?.name ?? `Req #${requisition.id}`,
						scheduledDate: recurrenceDay.date
					})
				)
			)
		]);
	} catch (e) {
		console.error('[transactional:workdayClaimed] top-level error:', e);
	}
}

/**
 * Candidate cancelled a workday they had claimed — notify the client.
 * Email: workdayRepostedNotificationEmail. SMS: workdayRepostedNotification.
 *
 * Accepts the recurrenceDayId because by the time we send, the workday row
 * has already been deleted and `existingWorkday` is the pre-delete copy.
 */
export async function notifyWorkdayReposted(args: {
	candidateId: string;
	requisitionId: number;
	recurrenceDayId: string;
}): Promise<void> {
	const label = 'workdayReposted';
	try {
		const requisition = await getRequisitionById(args.requisitionId);
		if (!requisition) {
			console.warn(`[transactional:${label}] aborted: requisition ${args.requisitionId} not found`);
			return;
		}
		const [recurrenceDay] = await db
			.select()
			.from(recurrenceDayTable)
			.where(eq(recurrenceDayTable.id, args.recurrenceDayId))
			.limit(1);
		if (!recurrenceDay) {
			console.warn(
				`[transactional:${label}] aborted: recurrence day ${args.recurrenceDayId} not found`
			);
			return;
		}

		const candidateUser = await getCandidateUserById(args.candidateId);
		const clientId = await getClientIdByCompanyId(requisition.companyId);
		const company = await getClientCompanyByClientId(clientId);
		const client = await getClientProfileById(clientId);
		if (!client) {
			console.warn(`[transactional:${label}] aborted: client profile ${clientId} not found`);
			return;
		}
		const location = await getLocationByIdForCompany(requisition.locationId, requisition.companyId);
		const discipline = await getDisciplineById(requisition.disciplineId);
		const { emails, phones } = await getLocationNotificationTargets(requisition.locationId, label);
		const tz = requisition.referenceTimezone;

		const candidateName = `${candidateUser.firstName} ${candidateUser.lastName}`;
		const clientName = `${client.user.firstName} ${client.user.lastName}`;
		const url = `${BASE_URL}/requisitions/${requisition.id}/workday/${recurrenceDay.id}`;

		await dispatch('workdayReposted', [
			...emails.map((to) =>
				safeEmail('workdayReposted', to, () => {
					const t = EMAIL_TEMPLATES.workdayRepostedNotificationEmail({
						clientName,
						companyName: (company?.companyName as string) ?? '',
						location: location?.completeAddress ?? 'Not Specified',
						date: fmtDate(recurrenceDay.date),
						workdayStart: fmtTime(recurrenceDay.dayStart, tz),
						workdayEnd: fmtTime(recurrenceDay.dayEnd, tz),
						candidateName,
						discipline: discipline?.name ?? `Req #${requisition.id}`,
						url
					});
					return emailService.sendEmail({
						to: [{ email: to }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				})
			),
			...phones.map((phone) =>
				safeSms('workdayReposted', phone, (p) =>
					sms.sendTemplated(p, 'workdayRepostedNotification', {
						assignedCandidate: candidateName,
						scheduledDate: recurrenceDay.date,
						requisitionNumber: requisition.id,
						clientName
					})
				)
			)
		]);
	} catch (e) {
		console.error('[transactional:workdayReposted] top-level error:', e);
	}
}

/**
 * Requisition was cancelled — SMS every candidate who had claimed an open
 * recurrence day on it. (No matching email template exists.)
 */
export async function notifyRequisitionCancelled(requisitionId: number): Promise<void> {
	try {
		const candidates = await db
			.selectDistinct({
				candidateId: workdayTable.candidateId,
				phone: candidateProfileTable.cellPhone,
				firstName: userTable.firstName,
				lastName: userTable.lastName
			})
			.from(workdayTable)
			.innerJoin(candidateProfileTable, eq(workdayTable.candidateId, candidateProfileTable.id))
			.innerJoin(userTable, eq(candidateProfileTable.userId, userTable.id))
			.where(eq(workdayTable.requisitionId, requisitionId));

		if (candidates.length === 0) return;

		await dispatch(
			'requisitionCancelled',
			candidates.map((c) =>
				safeSms('requisitionCancelled', c.phone, (phone) =>
					sms.sendTemplated(phone, 'requisitionCancelledNotification', {
						requisitionNumber: requisitionId,
						associatedCandidate: `${c.firstName} ${c.lastName}`
					})
				)
			)
		);
	} catch (e) {
		console.error('[transactional:requisitionCancelled] top-level error:', e);
	}
}

/**
 * Requisition fields changed materially — SMS every candidate with a workday
 * on it. (No matching email template exists.)
 */
export async function notifyRequisitionChanged(requisitionId: number): Promise<void> {
	try {
		const candidates = await db
			.selectDistinct({
				phone: candidateProfileTable.cellPhone
			})
			.from(workdayTable)
			.innerJoin(candidateProfileTable, eq(workdayTable.candidateId, candidateProfileTable.id))
			.where(eq(workdayTable.requisitionId, requisitionId));

		if (candidates.length === 0) return;

		await dispatch(
			'requisitionChanged',
			candidates.map((c) =>
				safeSms('requisitionChanged', c.phone, (phone) =>
					sms.sendTemplated(phone, 'requisitionChangeNotification', {
						requisitionNumber: requisitionId
					})
				)
			)
		);
	} catch (e) {
		console.error('[transactional:requisitionChanged] top-level error:', e);
	}
}

/**
 * New recurrence days posted on a requisition — fan out to qualified
 * candidates near the location with the matching discipline.
 * Email: qualifiedCandidateNotificationEmail. SMS: newRequisitionNotification.
 */
export async function notifyQualifiedCandidatesOfNewWorkdays(
	requisitionId: number,
	newRecurrenceDayIds: string[]
): Promise<void> {
	try {
		const requisition = await getRequisitionById(requisitionId);
		if (!requisition) return;
		// Don't notify anyone about requisitions whose owning business isn't ACTIVE.
		if (!(await isClientActiveByCompanyId(requisition.companyId))) return;
		const location = await getLocationByIdForCompany(requisition.locationId, requisition.companyId);
		if (!location) return;
		const discipline = await getDisciplineById(requisition.disciplineId);
		const tz = requisition.referenceTimezone;

		const newDays =
			newRecurrenceDayIds.length === 0
				? []
				: await db
						.select({
							date: recurrenceDayTable.date,
							dayStart: recurrenceDayTable.dayStart,
							dayEnd: recurrenceDayTable.dayEnd
						})
						.from(recurrenceDayTable)
						.where(inArray(recurrenceDayTable.id, newRecurrenceDayIds))
						.orderBy(recurrenceDayTable.dayStart);

		// Keyed by the raw calendar date so each recipient's message can be built from
		// only the days THEY can actually take (see the trimming below).
		const formattedByDate = new Map(
			newDays.map((d) => [
				d.date,
				{
					date: fmtDate(d.date),
					workdayStart: fmtTime(d.dayStart, tz),
					workdayEnd: fmtTime(d.dayEnd, tz)
				}
			])
		);

		let experience = '';
		if (requisition.experienceLevelId) {
			const [exp] = await db
				.select({ value: experienceLevelTable.value })
				.from(experienceLevelTable)
				.where(eq(experienceLevelTable.id, requisition.experienceLevelId))
				.limit(1);
			experience = exp?.value ?? '';
		}

		// Recipient selection MUST match the candidate-facing "qualified" rules:
		// discipline + reductive experience level + within radius + candidate
		// status ACTIVE. Reuse the single source of truth rather than the old
		// discipline-only query, which blasted SMS to everyone in the discipline
		// regardless of location/experience/active status.
		const qualified = await getQualifiedProfessionalsForRequisition(requisition, location);

		// Work-type preference is a HARD filter here, like availability below and for
		// the same reason: the blast is the one surface a professional cannot opt out
		// of, so texting someone about temp shifts when they told us they only want
		// permanent work is exactly the waste this setting exists to stop.
		//
		// The admin match list that feeds this query deliberately only WARNS (see
		// wantsThisWorkType in getQualifiedProfessionalsForRequisition) — a human
		// choosing may always go ahead; an automated blast may not.
		//
		// This dispatcher only ever fires for temp work: it is called with new
		// recurrence day ids, and permanent requisitions have no recurrence days.
		const candidates = qualified
			.filter((c) => wantsTempWork(c.workPreference))
			.map((c) => ({
				candidateId: c.candidateId as string,
				phone: c.phoneNumber,
				email: c.email,
				firstName: c.firstName,
				lastName: c.lastName
			}));

		if (candidates.length === 0) return;

		// Availability is a HARD filter here and nowhere else in this file.
		//
		// The blast is the one surface a professional cannot opt out of, so texting
		// someone about a Saturday they told us they do not work is the exact failure
		// this feature exists to prevent. Every surface where a HUMAN is choosing warns
		// instead — see getQualifiedProfessionalsForRequisition, whose `dates` option
		// is deliberately annotative.
		//
		// PER-CANDIDATE, NOT PER-BLAST: someone available Mon-Wed must still hear about
		// a Mon-Fri posting. Each recipient's copy is trimmed to the days they can
		// actually take, and they are dropped only when nothing is left.
		//
		// considerBooked also stops texting someone about a day they already work —
		// their board already hides it, so the message pointed at an invisible shift.
		const unavailability = newDays.length
			? await getUnavailabilityForCandidates(
					candidates.map((c) => c.candidateId),
					newDays.map((d) => d.date),
					{ considerBooked: true }
				)
			: new Map();

		const notifiable = newDays.length
			? selectNotifiableCandidates(candidates, newDays, unavailability)
			: candidates.map((candidate) => ({ candidate, days: newDays }));

		if (notifiable.length === 0) return;

		await dispatch(
			'qualifiedCandidatesNewWorkdays',
			notifiable.flatMap(({ candidate: c, days }) => {
				// Built INSIDE the loop on purpose. A single shared object here is how
				// "trim the filter but share the copy" happens, which mails someone a
				// list containing a Saturday they do not work while the subject line
				// claims the job matches their availability.
				const workdayDetails = {
					discipline: discipline?.name ?? '',
					// Broadcast to every qualified candidate, none of whom hold the shift
					// yet — so the practice is described by area only. Naming it here
					// would route around the masking on the listing itself.
					location: [location.city, location.state].filter(Boolean).join(', '),
					experience,
					days: days
						.map((d) => formattedByDate.get(d.date))
						.filter((d): d is NonNullable<typeof d> => Boolean(d))
				};

				const sends: Promise<boolean>[] = [];
				if (c.email) {
					sends.push(
						safeEmail('qualifiedCandidatesNewWorkdays', c.email, () => {
							const t = EMAIL_TEMPLATES.qualifiedCandidateNotificationEmail(
								{ firstName: c.firstName, lastName: c.lastName },
								workdayDetails
							);
							return emailService.sendEmail({
								to: [{ email: c.email }],
								subject: t.subject,
								html: t.htmlEmail,
								text: t.textEmail
							});
						})
					);
				}
				sends.push(
					safeSms('qualifiedCandidatesNewWorkdays', c.phone, (phone) =>
						sms.sendTemplated(phone, 'newRequisitionNotification')
					)
				);
				return sends;
			})
		);
	} catch (e) {
		console.error('[transactional:qualifiedCandidatesNewWorkdays] top-level error:', e);
	}
}

/**
 * Admin assigned a candidate directly to one or more workdays (via the
 * Add Shifts drawer). Sends ONE notification to the assigned candidate —
 * email + SMS — instead of blasting every qualified candidate. The day(s)
 * are already FILLED with workday rows by the caller.
 */
// The first message of a conversation: email and text the other participants now.
// Replies don't alert when sent. See inbox/alerts.ts.
export async function notifyNewInboxMessage(args: {
	conversationId: string;
	messageId: number;
	senderId: string;
}): Promise<void> {
	const label = 'newInboxMessage';
	try {
		const { conversationId, messageId, senderId } = args;
		const [{ value: messageCount }] = await db
			.select({ value: count() })
			.from(messageTable)
			.where(
				and(eq(messageTable.conversationId, conversationId), eq(messageTable.isSystemMessage, false))
			);
		if (messageCount !== 1) return;

		const recipients = await db
			.select({
				userId: userTable.id,
				email: userTable.email,
				firstName: userTable.firstName,
				role: userTable.role,
				candidatePhone: candidateProfileTable.cellPhone,
				clientPhone: clientProfileTable.cellPhone
			})
			.from(conversationParticipantsTable)
			.innerJoin(userTable, eq(userTable.id, conversationParticipantsTable.userId))
			.leftJoin(candidateProfileTable, eq(candidateProfileTable.userId, userTable.id))
			.leftJoin(clientProfileTable, eq(clientProfileTable.userId, userTable.id))
			.where(
				and(
					eq(conversationParticipantsTable.conversationId, conversationId),
					eq(conversationParticipantsTable.isActive, true),
					ne(conversationParticipantsTable.userId, senderId)
				)
			);

		// So the unread alert doesn't repeat this before they've opened it.
		await db
			.update(conversationParticipantsTable)
			.set({ lastAlertedMessageId: messageId })
			.where(
				and(
					eq(conversationParticipantsTable.conversationId, conversationId),
					ne(conversationParticipantsTable.userId, senderId)
				)
			);

		await dispatch(
			label,
			recipients.flatMap((recipient) => {
				const url = `${inboxUrl(recipient.role)}/${conversationId}`;
				const phone = recipient.candidatePhone ?? recipient.clientPhone;
				return [
					safeEmail(label, recipient.email, () => {
						const t = EMAIL_TEMPLATES.newConversationEmail({ firstName: recipient.firstName }, { url });
						return emailService.sendEmail({
							to: [{ email: recipient.email as string }],
							subject: t.subject,
							html: t.htmlEmail,
							text: t.textEmail
						});
					}),
					...(phone
						? [safeSms(label, phone, (p) => sms.sendTemplated(p, 'newConversationNotification', { url }))]
						: [])
				];
			})
		);
	} catch (e) {
		console.error('[transactional:newInboxMessage] top-level error:', e);
	}
}

// Replies still unread after the delay: one email per person, however many
// conversations it covers. Marked as alerted first, so a failed send is never repeated
// to everyone else in the run on the next tick.
export async function notifyUnreadInboxMessages(
	byRecipient: Map<string, { conversationId: string; newestMessageId: number }[]>
): Promise<void> {
	const label = 'unreadInboxMessages';
	if (!byRecipient.size) return;

	const recipients = await db
		.select({
			userId: userTable.id,
			email: userTable.email,
			firstName: userTable.firstName,
			role: userTable.role
		})
		.from(userTable)
		.where(inArray(userTable.id, [...byRecipient.keys()]));

	for (const [userId, alerts] of byRecipient) {
		for (const { conversationId, newestMessageId } of alerts) {
			await db
				.update(conversationParticipantsTable)
				.set({ lastAlertedMessageId: newestMessageId })
				.where(
					and(
						eq(conversationParticipantsTable.conversationId, conversationId),
						eq(conversationParticipantsTable.userId, userId)
					)
				);
		}
	}

	await dispatch(
		label,
		recipients.map((recipient) => {
			const alerts = byRecipient.get(recipient.userId) ?? [];
			const inbox = inboxUrl(recipient.role);
			const url = alerts.length === 1 ? `${inbox}/${alerts[0].conversationId}` : inbox;
			return safeEmail(label, recipient.email, () => {
				const t = EMAIL_TEMPLATES.unreadMessagesEmail(
					{ firstName: recipient.firstName },
					{ conversationCount: alerts.length, url }
				);
				return emailService.sendEmail({
					to: [{ email: recipient.email as string }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				});
			});
		})
	);
}

function inboxUrl(role: string | null): string {
	const base = role === USER_ROLES.CANDIDATE ? CANDIDATE_APP_DOMAIN : BASE_URL;
	return `${base.replace(/\/$/, '')}/inbox`;
}

export async function notifyCandidateAssignedToWorkdays(args: {
	candidateId: string;
	requisitionId: number;
	recurrenceDayIds: string[];
}): Promise<void> {
	const label = 'candidateAssigned';
	try {
		const requisition = await getRequisitionById(args.requisitionId);
		if (!requisition) {
			console.warn(`[transactional:${label}] aborted: requisition ${args.requisitionId} not found`);
			return;
		}

		const [candidate] = await db
			.select({
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				email: userTable.email,
				phone: candidateProfileTable.cellPhone
			})
			.from(candidateProfileTable)
			.innerJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
			.where(eq(candidateProfileTable.id, args.candidateId))
			.limit(1);
		if (!candidate) {
			console.warn(`[transactional:${label}] aborted: candidate ${args.candidateId} not found`);
			return;
		}

		const discipline = await getDisciplineById(requisition.disciplineId);
		const disciplineName = discipline?.name ?? `Req #${requisition.id}`;

		// Day language: the single date for one day, or a "from X to Y" span for
		// a range. Date-only strings are formatted with fmtDate (no tz drift).
		const days =
			args.recurrenceDayIds.length === 0
				? []
				: await db
						.select({ date: recurrenceDayTable.date })
						.from(recurrenceDayTable)
						.where(inArray(recurrenceDayTable.id, args.recurrenceDayIds))
						.orderBy(recurrenceDayTable.date);

		let daysLanguage: string;
		if (days.length === 0) {
			daysLanguage = 'your upcoming shift';
		} else if (days.length === 1) {
			daysLanguage = fmtDate(days[0].date);
		} else {
			daysLanguage = `${fmtDate(days[0].date, false)} - ${fmtDate(days[days.length - 1].date, true)}`;
		}

		const loginUrl = `${CANDIDATE_APP_DOMAIN}/auth/sign-in`;

		await dispatch(label, [
			safeEmail(label, candidate.email, () => {
				const t = EMAIL_TEMPLATES.candidateAssignedNotificationEmail(
					{ firstName: candidate.firstName },
					{ daysLanguage, disciplineName, requisitionNumber: requisition.id, loginUrl }
				);
				return emailService.sendEmail({
					to: [{ email: candidate.email as string }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				});
			}),
			safeSms(label, candidate.phone, (phone) =>
				sms.sendTemplated(phone, 'candidateAssignedNotification', {
					firstName: candidate.firstName ?? 'there',
					daysLanguage,
					disciplineName,
					requisitionNumber: requisition.id,
					loginUrl
				})
			)
		]);
	} catch (e) {
		console.error('[transactional:candidateAssigned] top-level error:', e);
	}
}

/**
 * Shared shape returned by the application-resolver below. `permanentPosition`
 * is the perm-only guard — temp claims don't go through the approve/deny flow.
 */
type ApplicationNotificationContext = {
	candidate: { firstName: string | null; email: string | null; phone: string | null };
	requisition: {
		id: number;
		disciplineName: string;
		companyName: string | null;
		permanentPosition: boolean;
	};
};

async function loadApplicationNotificationContext(
	applicationId: string
): Promise<ApplicationNotificationContext | null> {
	const [row] = await db
		.select({
			firstName: userTable.firstName,
			email: userTable.email,
			phone: candidateProfileTable.cellPhone,
			requisitionId: requisitionTable.id,
			disciplineName: disciplineTable.name,
			companyName: clientCompanyTable.companyName,
			permanentPosition: requisitionTable.permanentPosition
		})
		.from(requisitionApplicationTable)
		.innerJoin(
			candidateProfileTable,
			eq(candidateProfileTable.id, requisitionApplicationTable.candidateId)
		)
		.innerJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
		.innerJoin(requisitionTable, eq(requisitionTable.id, requisitionApplicationTable.requisitionId))
		.innerJoin(disciplineTable, eq(disciplineTable.id, requisitionTable.disciplineId))
		.innerJoin(clientCompanyTable, eq(clientCompanyTable.id, requisitionTable.companyId))
		.where(eq(requisitionApplicationTable.id, applicationId))
		.limit(1);
	if (!row) return null;
	return {
		candidate: { firstName: row.firstName, email: row.email, phone: row.phone },
		requisition: {
			id: row.requisitionId,
			disciplineName: row.disciplineName,
			companyName: row.companyName,
			permanentPosition: row.permanentPosition ?? false
		}
	};
}

/**
 * Admin approved a candidate's perm application — send the celebratory email
 * + SMS. Perm-only by guard; temp claims don't reach here. Failures are
 * swallowed per-channel via the existing safeEmail / safeSms wrappers.
 */
export async function notifyApplicationApproved(applicationId: string): Promise<void> {
	try {
		const ctx = await loadApplicationNotificationContext(applicationId);
		if (!ctx || !ctx.requisition.permanentPosition) return;

		const { candidate, requisition } = ctx;
		const company = requisition.companyName ?? 'the business';
		const dashboardUrl = CANDIDATE_APP_DOMAIN;

		await dispatch('applicationApproved', [
			safeEmail('applicationApproved', candidate.email, () => {
				const t = EMAIL_TEMPLATES.applicationApprovedNotificationEmail(
					{ firstName: candidate.firstName },
					{ discipline: requisition.disciplineName, company, dashboardUrl }
				);
				return emailService.sendEmail({
					to: [{ email: candidate.email as string }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				});
			}),
			safeSms('applicationApproved', candidate.phone, (phone) =>
				sms.sendTemplated(phone, 'applicationApprovedNotification', {
					discipline: requisition.disciplineName,
					company
				})
			)
		]);
	} catch (e) {
		console.error('[transactional:applicationApproved] top-level error:', e);
	}
}

/**
 * Admin denied a candidate's perm application, OR the candidate's app was
 * auto-denied because the admin approved a rival applicant on the same req.
 * Same notification either way: gentle copy, no emojis. Perm-only by guard.
 */
export async function notifyApplicationDenied(applicationId: string): Promise<void> {
	try {
		const ctx = await loadApplicationNotificationContext(applicationId);
		if (!ctx || !ctx.requisition.permanentPosition) return;

		const { candidate, requisition } = ctx;
		// A denied application never unlocked the practice's identity, so naming
		// it here would hand it over on the way out — the one path where the
		// candidate ends up with a name they were never shown in the app.
		const company = 'the practice';

		await dispatch('applicationDenied', [
			safeEmail('applicationDenied', candidate.email, () => {
				const t = EMAIL_TEMPLATES.applicationDeniedNotificationEmail(
					{ firstName: candidate.firstName },
					{ discipline: requisition.disciplineName, company }
				);
				return emailService.sendEmail({
					to: [{ email: candidate.email as string }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				});
			}),
			safeSms('applicationDenied', candidate.phone, (phone) =>
				sms.sendTemplated(phone, 'applicationDeniedNotification', {
					discipline: requisition.disciplineName,
					company
				})
			)
		]);
	} catch (e) {
		console.error('[transactional:applicationDenied] top-level error:', e);
	}
}

/**
 * A recurrence day's time/date was edited — SMS the candidate already
 * assigned to it. (No matching email template exists.)
 */
export async function notifyWorkdayChanged(recurrenceDayId: string): Promise<void> {
	try {
		const [row] = await db
			.select({
				requisitionId: workdayTable.requisitionId,
				phone: candidateProfileTable.cellPhone,
				date: recurrenceDayTable.date
			})
			.from(workdayTable)
			.innerJoin(candidateProfileTable, eq(workdayTable.candidateId, candidateProfileTable.id))
			.innerJoin(recurrenceDayTable, eq(workdayTable.recurrenceDayId, recurrenceDayTable.id))
			.where(eq(workdayTable.recurrenceDayId, recurrenceDayId))
			.limit(1);

		if (!row) return;

		await dispatch('workdayChanged', [
			safeSms('workdayChanged', row.phone, (phone) =>
				sms.sendTemplated(phone, 'workdayChangeNotification', {
					requisitionNumber: row.requisitionId,
					scheduledDate: row.date
				})
			)
		]);
	} catch (e) {
		console.error('[transactional:workdayChanged] top-level error:', e);
	}
}

/**
 * A recurrence day was deleted — email the candidate who was assigned to it.
 * (No matching SMS template exists.)
 *
 * Accepts a snapshot taken BEFORE the delete because the workday row may be
 * gone by the time this is invoked.
 */
export async function notifyWorkdayDeleted(args: {
	candidateId: string;
	requisitionId: number;
	recurrenceDay: {
		date: string;
		dayStart: Date | string;
		dayEnd: Date | string;
	};
}): Promise<void> {
	try {
		const requisition = await getRequisitionById(args.requisitionId);
		if (!requisition) return;
		const candidateUser = await getCandidateUserById(args.candidateId);
		const clientId = await getClientIdByCompanyId(requisition.companyId);
		const company = await getClientCompanyByClientId(clientId);
		const location = await getLocationByIdForCompany(requisition.locationId, requisition.companyId);
		// A cancellation can be for tomorrow, so text as well as email.
		const [phoneRow] = await db
			.select({ cellPhone: candidateProfileTable.cellPhone })
			.from(candidateProfileTable)
			.where(eq(candidateProfileTable.id, args.candidateId))
			.limit(1);

		const tz = requisition.referenceTimezone;
		const companyName = (company?.companyName as string) ?? '';
		const date = fmtDate(args.recurrenceDay.date);
		const workdayStart = fmtTime(args.recurrenceDay.dayStart, tz);
		const workdayEnd = fmtTime(args.recurrenceDay.dayEnd, tz);
		await dispatch('workdayDeleted', [
			safeEmail('workdayDeleted', candidateUser.email, () =>
				emailService.sendWorkdayCancelledEmail(candidateUser.email, {
					companyName,
					location: location?.completeAddress ?? 'Not Specified',
					date,
					workdayStart,
					workdayEnd
				})
			),
			safeSms('workdayDeleted', phoneRow?.cellPhone, (phone) =>
				sms.sendTemplated(phone, 'workdayCancelledNotification', {
					candidateName: candidateUser.firstName ?? 'Hi',
					company: companyName || 'the practice',
					scheduledDate: date,
					timeRange: `${workdayStart} to ${workdayEnd}`
				})
			)
		]);
	} catch (e) {
		console.error('[transactional:workdayDeleted] top-level error:', e);
	}
}

// ---------- Workdays / Shifts ----------

/**
 * 48-hour pre-shift reminder — email AND SMS the candidate.
 */
export async function notifyWorkday48HrReminder(args: {
	candidateUserEmail: string;
	candidateFirstName: string;
	candidateLastName: string;
	candidatePhone: string | null;
	companyName: string;
	location: string;
	date: string;
	dayStart: Date | string;
	dayEnd: Date | string;
	requisitionName: string;
	referenceTimezone: string;
}): Promise<void> {
	try {
		const tz = args.referenceTimezone;
		const startStr = fmtTime(args.dayStart, tz);
		const endStr = fmtTime(args.dayEnd, tz);
		const dateStr = fmtDate(args.date);

		await dispatch('workday48HrReminder', [
			safeEmail('workday48HrReminder', args.candidateUserEmail, () =>
				emailService.sendWorkdayReminderEmail(args.candidateUserEmail, {
					companyName: args.companyName,
					location: args.location,
					date: dateStr,
					workdayStart: startStr,
					workdayEnd: endStr
				})
			),
			safeSms('workday48HrReminder', args.candidatePhone, (phone) =>
				sms.sendTemplated(phone, 'workday48HrReminderNotification', {
					assignedCandidate: `${args.candidateFirstName} ${args.candidateLastName}`,
					scheduledDate: dateStr,
					requisitionName: args.requisitionName
				})
			)
		]);
	} catch (e) {
		console.error('[transactional:workday48HrReminder] top-level error:', e);
	}
}

// ---------- Timesheets ----------

/**
 * Candidate (or admin acting on their behalf) submitted a timesheet for
 * client review — email the client. (No matching SMS template.)
 */
export async function notifyTimesheetSubmitted(timesheetId: string, { comment }: { comment?: string } = {}): Promise<void> {
	try {
		const [row] = await db
			.select({
				timesheet: timeSheetTable,
				clientUser: {
					firstName: userTable.firstName,
					lastName: userTable.lastName,
					email: userTable.email
				},
				company: { companyName: clientCompanyTable.companyName },
				requisition: requisitionTable,
				candidateFirstName: userTable.firstName,
				candidateLastName: userTable.lastName
			})
			.from(timeSheetTable)
			.innerJoin(clientProfileTable, eq(timeSheetTable.associatedClientId, clientProfileTable.id))
			.innerJoin(userTable, eq(clientProfileTable.userId, userTable.id))
			.innerJoin(clientCompanyTable, eq(clientCompanyTable.clientId, clientProfileTable.id))
			.innerJoin(requisitionTable, eq(timeSheetTable.requisitionId, requisitionTable.id))
			.where(eq(timeSheetTable.id, timesheetId))
			.limit(1);

		if (!row) return;

		// Pull candidate name separately to avoid the userTable join collision above
		const [cand] = await db
			.select({ firstName: userTable.firstName, lastName: userTable.lastName })
			.from(candidateProfileTable)
			.innerJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
			.where(eq(candidateProfileTable.id, row.timesheet.associatedCandidateId))
			.limit(1);

		const discipline = await getDisciplineById(row.requisition.disciplineId);
		const location = await getLocationByIdForCompany(
			row.requisition.locationId,
			row.requisition.companyId
		);

		const timesheetUrl = `${BASE_URL}/timesheets/${timesheetId}`;

		await dispatch('timesheetSubmitted', [
			safeEmail('timesheetSubmitted', row.clientUser.email, () => {
				const t = EMAIL_TEMPLATES.timesheetVerificationNotificationEmail(
					{ firstName: cand?.firstName ?? '', lastName: cand?.lastName ?? '' },
					{
						timesheetUrl,
						clientName: `${row.clientUser.firstName} ${row.clientUser.lastName}`,
						discipline: discipline?.name ?? '',
						location: location?.completeAddress ?? '',
						date: row.timesheet.weekBeginDate,
						workdayStart: '',
						workdayEnd: '',
						requisitionNumber: String(row.requisition.id),
						comment
					}
				);
				return emailService.sendEmail({
					to: [{ email: row.clientUser.email }],
					subject: t.subject,
					html: t.htmlEmail || `<p>${escapeHtml(t.textEmail).replace(/\n/g, '<br>')}</p>`,
					text: t.textEmail
				});
			})
		]);
	} catch (e) {
		console.error('[transactional:timesheetSubmitted] top-level error:', e);
	}
}

/**
 * New comment in a timesheet's history — email the other side.
 *
 *   - DTSS-only comment → nobody.
 *   - DTSS author       → the practice owner, plus staff who already acted or
 *                         commented on this sheet and can still open it.
 *   - practice author   → admins with receiveEmail=true.
 *
 * A resubmission's comment isn't sent here: it travels in the resubmission
 * email. `commentId` is the COMMENT row in the ledger, which is the authority on
 * whether it was shared. Never throws.
 */
export async function notifyTimesheetComment(commentId: string): Promise<void> {
	const label = 'timesheetComment';
	try {
		const [comment] = await db
			.select()
			.from(actionHistoryTable)
			.where(
				and(
					eq(actionHistoryTable.id, commentId),
					eq(actionHistoryTable.entityType, 'TIMESHEETS'),
					eq(actionHistoryTable.action, 'COMMENT')
				)
			)
			.limit(1);
		if (!comment?.userId) {
			console.warn(`[transactional:${label}] aborted: comment ${commentId} not found`);
			return;
		}
		// Only an explicit share leaves the building.
		const body = comment.metadata?.comment;
		if (comment.metadata?.visibility !== 'SHARED' || typeof body !== 'string') return;

		const sheet = await loadTimesheetMailContext(comment.entityId);
		if (!sheet) {
			console.warn(`[transactional:${label}] aborted: timesheet ${comment.entityId} not found`);
			return;
		}

		const authorIsAdmin = checkIsAdmin(comment.actorRole);
		const recipients = pickCommentRecipients({
			internal: false,
			authorId: comment.userId,
			authorIsAdmin,
			owner: sheet.owner.banned ? null : sheet.owner,
			clientCommenters: authorIsAdmin
				? await getTimesheetStaffParticipants(sheet.id, sheet.clientId, sheet.locationId)
				: [],
			adminEmails: authorIsAdmin ? [] : await getAdminAlertEmails()
		});
		if (recipients.length === 0) {
			console.warn(`[transactional:${label}] no recipients for comment ${commentId}`);
			return;
		}

		await sendTimesheetNote(label, sheet, recipients, {
			// Practices see "DTSS" in the history, so the email doesn't name staff either.
			author: authorIsAdmin ? 'DTSS' : practiceAuthor(comment.actorSnapshot, sheet.companyName),
			body,
			metadata: { commentId }
		});
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

/**
 * A practice sent a submitted timesheet back with a reason — email the admins
 * (receiveEmail=true), who have to correct and resubmit it. Never throws.
 */
export async function notifyAdminsOfTimesheetSentBack(args: {
	timesheetId: string;
	reason: string;
	sentBackBy: { firstName?: string | null; lastName?: string | null };
}): Promise<void> {
	const label = 'timesheetSentBack';
	try {
		const sheet = await loadTimesheetMailContext(args.timesheetId);
		if (!sheet) {
			console.warn(`[transactional:${label}] aborted: timesheet ${args.timesheetId} not found`);
			return;
		}
		const recipients = [
			...new Set((await getAdminAlertEmails()).filter((e) => !!e).map((e) => e.toLowerCase()))
		];
		if (recipients.length === 0) {
			console.warn(`[transactional:${label}] no admin recipients with receiveEmail=true`);
			return;
		}
		await sendTimesheetNote(label, sheet, recipients, {
			author: practiceAuthor(args.sentBackBy, sheet.companyName),
			body: args.reason,
			sentBack: true
		});
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

async function loadTimesheetMailContext(timesheetId: string) {
	const candidateUser = alias(userTable, 'candidate_user');
	const [sheet] = await db
		.select({
			id: timeSheetTable.id,
			status: timeSheetTable.status,
			weekBeginDate: timeSheetTable.weekBeginDate,
			clientId: timeSheetTable.associatedClientId,
			owner: { userId: userTable.id, email: userTable.email, banned: userTable.banned },
			professional: { firstName: candidateUser.firstName, lastName: candidateUser.lastName },
			companyName: clientCompanyTable.companyName,
			locationId: requisitionTable.locationId,
			locationName: companyOfficeLocationTable.name
		})
		.from(timeSheetTable)
		.innerJoin(clientProfileTable, eq(timeSheetTable.associatedClientId, clientProfileTable.id))
		.innerJoin(userTable, eq(clientProfileTable.userId, userTable.id))
		.innerJoin(candidateProfileTable, eq(timeSheetTable.associatedCandidateId, candidateProfileTable.id))
		.innerJoin(candidateUser, eq(candidateProfileTable.userId, candidateUser.id))
		// Via the requisition, not client_id, which isn't unique on companies.
		.leftJoin(requisitionTable, eq(timeSheetTable.requisitionId, requisitionTable.id))
		.leftJoin(clientCompanyTable, eq(requisitionTable.companyId, clientCompanyTable.id))
		.leftJoin(companyOfficeLocationTable, eq(requisitionTable.locationId, companyOfficeLocationTable.id))
		.where(eq(timeSheetTable.id, timesheetId))
		.limit(1);
	return sheet ?? null;
}

type TimesheetMailContext = NonNullable<Awaited<ReturnType<typeof loadTimesheetMailContext>>>;

async function getAdminAlertEmails(): Promise<string[]> {
	const admins = await db
		.select({ email: userTable.email })
		.from(userTable)
		.where(and(inArray(userTable.role, [...STAFF_ROLES]), eq(userTable.receiveEmail, true)));
	return admins.map((a) => a.email);
}

function practiceAuthor(
	who: { firstName?: string | null; lastName?: string | null } | null,
	companyName: string | null
): string {
	const name = `${who?.firstName ?? ''} ${who?.lastName ?? ''}`.trim() || 'Someone';
	return companyName ? `${name} (${companyName})` : name;
}

async function sendTimesheetNote(
	label: string,
	sheet: TimesheetMailContext,
	recipients: string[],
	note: { author: string; body: string; sentBack?: boolean; metadata?: Record<string, unknown> }
): Promise<void> {
	const template = EMAIL_TEMPLATES.timesheetCommentEmail({
		timesheetId: sheet.id,
		professionalName:
			`${sheet.professional.firstName ?? ''} ${sheet.professional.lastName ?? ''}`.trim() || 'A professional',
		weekOf: format(parseISO(sheet.weekBeginDate), 'MMM d, yyyy'),
		place: sheet.locationName ?? sheet.companyName ?? '',
		author: note.author,
		body: note.body,
		status: sheet.status,
		sentBack: note.sentBack
	});
	await dispatch(
		label,
		recipients.map((to) =>
			safeEmail(
				label,
				to,
				() =>
					emailService.sendEmail({
						to: [{ email: to }],
						subject: template.subject,
						html: template.htmlEmail,
						text: template.textEmail
					}),
				{ entityType: 'TIMESHEETS', entityId: sheet.id, metadata: note.metadata }
			)
		)
	);
}

/**
 * Practice staff who have acted or commented on a timesheet and could still
 * open it: same practice, not suspended, and the location still in their scope.
 */
async function getTimesheetStaffParticipants(
	timesheetId: string,
	clientId: string,
	locationId: string | null
): Promise<{ userId: string; email: string | null }[]> {
	const staff = await db
		.selectDistinct({ userId: userTable.id, email: userTable.email, role: userTable.role, banned: userTable.banned })
		.from(actionHistoryTable)
		.innerJoin(userTable, eq(actionHistoryTable.userId, userTable.id))
		.innerJoin(clientStaffProfileTable, eq(clientStaffProfileTable.userId, userTable.id))
		.where(
			and(
				eq(actionHistoryTable.entityType, 'TIMESHEETS'),
				eq(actionHistoryTable.entityId, timesheetId),
				inArray(actionHistoryTable.action, ['COMMENT', 'REJECT', 'APPROVE']),
				eq(userTable.role, USER_ROLES.CLIENT_STAFF),
				eq(clientStaffProfileTable.clientId, clientId)
			)
		);
	const allowed = await Promise.all(
		staff.map(async (s) => {
			if (s.banned || !locationId) return false;
			const scope = await getClientStaffScopedLocationIds({ id: s.userId, role: s.role });
			return scope === null || scope.includes(locationId);
		})
	);
	return staff.filter((_, i) => allowed[i]);
}

/**
 * A weekly timesheet row was just created for a candidate — SMS them so
 * they know to fill it out. (No matching email template.)
 */
export async function notifyTimesheetCreated(args: {
	candidateId: string;
	requisitionId: number;
}): Promise<void> {
	try {
		const [row] = await db
			.select({
				phone: candidateProfileTable.cellPhone,
				firstName: userTable.firstName
			})
			.from(candidateProfileTable)
			.innerJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
			.where(eq(candidateProfileTable.id, args.candidateId))
			.limit(1);

		if (!row) return;

		await dispatch('timesheetCreated', [
			safeSms('timesheetCreated', row.phone, (phone) =>
				sms.sendTemplated(phone, 'timesheetGeneratedNotification', {
					assignedCandidate: row.firstName,
					requisitionNumber: args.requisitionId
				})
			)
		]);
	} catch (e) {
		console.error('[transactional:timesheetCreated] top-level error:', e);
	}
}

// ---------- Invoices / Billing ----------

/**
 * Stripe invoice was processed — email the client a receipt-style note.
 */
export async function notifyInvoicePaymentProcessed(invoiceId: string): Promise<void> {
	try {
		const invRow = await getInvoiceCoreFields(invoiceId);
		if (!invRow) return;
		const client = await resolveBillingRecipient(invRow.clientId);
		if (!client) return;

		await dispatch('invoicePaymentProcessed', [
			safeEmail(
				'invoicePaymentProcessed',
				client.email,
				() => {
					const t = EMAIL_TEMPLATES.invoicePaymentProcessedNotificationEmail({
						clientName: client.name,
						requisitionNumber: invRow.requisitionId ? String(invRow.requisitionId) : null,
						description: invRow.description ?? null,
						invoiceId: invRow.id,
						transactionAmount: `$${invRow.amount}`
					});
					return emailService.sendEmail({
						to: [{ email: client.email, name: client.name }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				},
				{ entityType: 'INVOICES', entityId: invRow.id }
			)
		]);
	} catch (e) {
		console.error('[transactional:invoicePaymentProcessed] top-level error:', e);
	}
}

/**
 * A bank (ACH) payment on an invoice has started and is processing — tell the
 * client it was received so they don't pay twice while it clears.
 */
export async function notifyInvoicePaymentProcessing(invoiceId: string, amount: number): Promise<void> {
	try {
		const invRow = await getInvoiceCoreFields(invoiceId);
		if (!invRow) return;
		const client = await resolveBillingRecipient(invRow.clientId);
		if (!client) return;

		await dispatch('invoicePaymentProcessing', [
			safeEmail(
				'invoicePaymentProcessing',
				client.email,
				() => {
					const t = EMAIL_TEMPLATES.invoicePaymentProcessingNotificationEmail({
						clientName: client.name,
						requisitionNumber: invRow.requisitionId ? String(invRow.requisitionId) : null,
						description: invRow.description ?? null,
						invoiceId: invRow.id,
						transactionAmount: `$${amount.toFixed(2)}`
					});
					return emailService.sendEmail({
						to: [{ email: client.email, name: client.name }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				},
				{ entityType: 'INVOICES', entityId: invRow.id }
			)
		]);
	} catch (e) {
		console.error('[transactional:invoicePaymentProcessing] top-level error:', e);
	}
}

/**
 * Manual paper transaction recorded against an invoice — email the client.
 */
export async function notifyMiscellaneousTransaction(args: {
	invoiceId: string;
	transactionType: 'PAYMENT' | 'REFUND' | 'ADJUSTMENT';
	amount: number;
	notes?: string | null;
}): Promise<void> {
	try {
		const invRow = await getInvoiceCoreFields(args.invoiceId);
		if (!invRow) return;
		const client = await resolveBillingRecipient(invRow.clientId);
		if (!client) return;

		await dispatch('miscellaneousTransaction', [
			safeEmail(
				'miscellaneousTransaction',
				client.email,
				() => {
					const t = EMAIL_TEMPLATES.miscelaneousTransactionNotificationEmail({
						clientName: client.name,
						transactionAmount: `$${args.amount.toFixed(2)}`,
						transactionType: args.transactionType,
						transactionReason: args.notes ?? 'No reason provided'
					});
					return emailService.sendEmail({
						to: [{ email: client.email, name: client.name }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				},
				{
					entityType: 'INVOICES',
					entityId: invRow.id,
					metadata: { transactionType: args.transactionType, amount: args.amount.toFixed(2) }
				}
			)
		]);
	} catch (e) {
		console.error('[transactional:miscellaneousTransaction] top-level error:', e);
	}
}

/**
 * Paper invoice was voided — email the client a correction notice.
 */
export async function notifyInvoiceVoided(invoiceId: string, reason: string): Promise<void> {
	try {
		const invRow = await getInvoiceCoreFields(invoiceId);
		if (!invRow) return;
		const client = await resolveBillingRecipient(invRow.clientId);
		if (!client) return;

		await dispatch('invoiceVoided', [
			safeEmail(
				'invoiceVoided',
				client.email,
				() => {
					const t = EMAIL_TEMPLATES.invoiceVoidedNotificationEmail({
						clientName: client.name,
						invoiceNumber: invRow.invoiceNumber,
						reason: reason || 'No reason provided'
					});
					return emailService.sendEmail({
						to: [{ email: client.email, name: client.name }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				},
				{ entityType: 'INVOICES', entityId: invRow.id, metadata: { reason } }
			)
		]);
	} catch (e) {
		console.error('[transactional:invoiceVoided] top-level error:', e);
	}
}

/**
 * Overdue invoice reminder — email the client. (No matching SMS template.)
 */
export async function notifyOverdueInvoice(invoice: Invoice): Promise<void> {
	try {
		// Prefer the live billing contact over `invoice.customer_email`, which is a
		// snapshot taken at creation time and is NULL for invoices raised by the
		// timesheet-approval path — those used to be skipped silently here.
		const billing = invoice.clientId ? await resolveBillingRecipient(invoice.clientId) : null;
		const recipient = billing?.email ?? invoice.customerEmail;
		if (!recipient) {
			console.warn('[transactional:overdueInvoice] no billing recipient for invoice', invoice.id);
			return;
		}
		await dispatch('overdueInvoice', [
			safeEmail(
				'overdueInvoice',
				recipient,
				() => emailService.sendOverdueInvoiceReminderEmail(recipient, invoice),
				invoice.id
					? { entityType: 'INVOICES', entityId: invoice.id, metadata: { dueDate: invoice.dueDate } }
					: undefined
			)
		]);
	} catch (e) {
		console.error('[transactional:overdueInvoice] top-level error:', e);
	}
}

/**
 * An invoice was created — email the billing contact.
 *
 * Covers BOTH invoice methods. Previously nothing was sent here at all: paper
 * invoices notified no one, and Stripe invoices were emailed by Stripe itself
 * (which bypassed our billing contact entirely). `createStripeInvoice` no longer
 * calls `stripe.invoices.sendInvoice` — this is the single delivery path for
 * both, so the client gets one consistently-branded email either way.
 *
 * `hostedUrl` is Stripe's hosted invoice page when present; paper invoices link
 * to our own invoice detail page instead.
 */
export async function notifyInvoiceCreated(args: {
	invoiceId: string;
	hostedUrl?: string | null;
	dueDate?: Date | string | null;
}): Promise<void> {
	try {
		const invRow = await getInvoiceCoreFields(args.invoiceId);
		if (!invRow) return;
		const client = await resolveBillingRecipient(invRow.clientId);
		if (!client) {
			console.warn('[transactional:invoiceCreated] no billing recipient', args.invoiceId);
			return;
		}

		if (!client.isDedicated) {
			console.info('[transactional:invoiceCreated] no billing email set, using account owner', {
				invoiceId: args.invoiceId,
				clientId: invRow.clientId
			});
		}

		const dueDate =
			args.dueDate instanceof Date
				? format(args.dueDate, 'MMMM d, yyyy')
				: typeof args.dueDate === 'string' && args.dueDate
					? format(parseISO(args.dueDate), 'MMMM d, yyyy')
					: null;

		await dispatch('invoiceCreated', [
			safeEmail(
				'invoiceCreated',
				client.email,
				() => {
					const t = EMAIL_TEMPLATES.invoiceCreatedNotificationEmail({
						clientName: client.name,
						invoiceNumber: invRow.invoiceNumber,
						description: invRow.description ?? null,
						amount: `$${invRow.amount}`,
						dueDate,
						invoiceUrl: args.hostedUrl || `${BASE_URL}/invoices/${invRow.id}`,
						isPayableOnline: Boolean(args.hostedUrl)
					});
					return emailService.sendEmail({
						to: [{ email: client.email, name: client.name }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				},
				{
					entityType: 'INVOICES',
					entityId: invRow.id,
					metadata: { invoiceNumber: invRow.invoiceNumber, hostedUrl: args.hostedUrl ?? null }
				}
			)
		]);
	} catch (e) {
		console.error('[transactional:invoiceCreated] top-level error:', e);
	}
}

// ---------- Support ----------

/**
 * New support ticket — email every DTSS admin (SUPERADMIN and ADMIN).
 */
export async function notifySupportTicketCreated(): Promise<void> {
	try {
		const admins = await db
			.select({ email: userTable.email })
			.from(userTable)
			.where(inArray(userTable.role, [...STAFF_ROLES]));

		const recipients = admins.filter((a) => !!a.email);
		if (recipients.length === 0) return;

		const t = EMAIL_TEMPLATES.supportTicketSubmissionNotificationEmail();

		await dispatch(
			'supportTicketCreated',
			recipients.map((a) =>
				safeEmail('supportTicketCreated', a.email, () =>
					emailService.sendEmail({
						to: [{ email: a.email }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					})
				)
			)
		);
	} catch (e) {
		console.error('[transactional:supportTicketCreated] top-level error:', e);
	}
}

// ---------- shared private helpers ----------

/**
 * A new support ticket was created (any path: admin /support page, external
 * candidate API, billing-help, in-app support modal). Fan out to every
 * DTSS admin (SUPERADMIN or ADMIN) with receiveEmail=true. Fire-and-forget — never throws to the
 * caller, so ticket creation isn't gated on email delivery.
 */
export async function notifyAdminsOfNewSupportTicket(ticketId: string): Promise<void> {
	const label = 'newSupportTicket';
	try {
		const { supportTicketTable } = await import('$lib/server/database/schemas/admin');

		const [row] = await db
			.select({
				ticket: supportTicketTable,
				reporter: {
					firstName: userTable.firstName,
					lastName: userTable.lastName,
					email: userTable.email,
					role: userTable.role
				}
			})
			.from(supportTicketTable)
			.innerJoin(userTable, eq(supportTicketTable.reportedById, userTable.id))
			.where(eq(supportTicketTable.id, ticketId))
			.limit(1);

		if (!row) {
			console.warn(`[transactional:${label}] aborted: ticket ${ticketId} not found`);
			return;
		}

		const admins = await db
			.select({ email: userTable.email })
			.from(userTable)
			.where(and(inArray(userTable.role, [...STAFF_ROLES]), eq(userTable.receiveEmail, true)));

		if (admins.length === 0) {
			console.warn(`[transactional:${label}] no admin recipients with receiveEmail=true`);
			return;
		}

		const details = {
			ticketId: row.ticket.id,
			title: row.ticket.title,
			body: row.ticket.additionalNotes ?? null,
			reportedByName:
				`${row.reporter.firstName ?? ''} ${row.reporter.lastName ?? ''}`.trim() || 'Unknown',
			reportedByEmail: row.reporter.email ?? 'unknown@unknown',
			reportedByRole: row.reporter.role ?? 'UNKNOWN'
		};

		await dispatch(
			label,
			admins.map((a) =>
				safeEmail(label, a.email, () =>
					emailService.sendNewSupportTicketAdminEmail(a.email, details)
				)
			)
		);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

/**
 * Admin flipped a client's status — email the client contact. Only sends for
 * the three transitions that warrant a heads-up: ACTIVE (approved), DENIED,
 * INACTIVE. PENDING is the default on signup and never user-facing.
 */
export async function notifyClientStatusChange(
	clientId: string,
	newStatus: 'PENDING' | 'ACTIVE' | 'INACTIVE' | 'DENIED'
): Promise<void> {
	const label = 'clientStatusChange';
	try {
		if (newStatus === 'PENDING') return;

		const result = await getClientProfileById(clientId);
		if (!result?.user?.email) {
			console.warn(`[transactional:${label}] aborted: no user/email for client ${clientId}`);
			return;
		}
		if (!result.user.receiveEmail) {
			console.log(`[transactional:${label}] skipped: client opted out of email`);
			return;
		}

		const details = {
			firstName: result.user.firstName ?? '',
			companyName: (result.company?.companyName as string) ?? ''
		};

		const to = result.user.email;
		const send =
			newStatus === 'ACTIVE'
				? () => emailService.sendClientApprovedEmail(to, details)
				: newStatus === 'DENIED'
					? () => emailService.sendClientDeniedEmail(to, details)
					: () => emailService.sendClientInactiveEmail(to, details);

		await dispatch(label, [safeEmail(label, to, send)]);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

/**
 * New client just finished the company-onboarding step — notify every
 * DTSS admin (filtered by `receiveEmail`) so they can review the new business.
 * Pairs with the client-status enum: this surfaces PENDING client profiles
 * for approval.
 */
export async function notifyAdminsOfNewClient(clientId: string): Promise<void> {
	const label = 'newClientSignup';
	try {
		// getClientProfileById returns { profile, user, company, subscription }
		// so we get the contact user and the company in one round-trip.
		const result = await getClientProfileById(clientId);
		if (!result?.profile) {
			console.warn(`[transactional:${label}] aborted: client profile ${clientId} not found`);
			return;
		}
		if (!result.company) {
			console.warn(`[transactional:${label}] aborted: company for client ${clientId} not found`);
			return;
		}

		const admins = await db
			.select({ email: userTable.email })
			.from(userTable)
			.where(and(inArray(userTable.role, [...STAFF_ROLES]), eq(userTable.receiveEmail, true)));

		if (admins.length === 0) {
			console.warn(`[transactional:${label}] no admin recipients with receiveEmail=true`);
			return;
		}

		const details = {
			clientId,
			companyName: (result.company.companyName as string) ?? 'New business',
			contactName:
				`${result.user.firstName ?? ''} ${result.user.lastName ?? ''}`.trim() || 'Unknown',
			contactEmail: result.user.email ?? 'unknown@unknown',
			contactPhone: result.profile.cellPhone,
			signedUpAt: result.profile.createdAt instanceof Date ? result.profile.createdAt : new Date()
		};

		await dispatch(
			label,
			admins.map((a) =>
				safeEmail(label, a.email, () =>
					emailService.sendNewClientSignupAdminEmail(a.email, details)
				)
			)
		);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

/**
 * A professional profile row was just created — notify every DTSS admin
 * (filtered by `receiveEmail`).
 *
 * Keyed to the `candidate_profiles` INSERT in `setupCandidateProfile` (the first
 * onboarding step) rather than to account signup or a step counter. That insert
 * is the one unambiguous, once-per-professional event in the funnel, and it is
 * also the moment the person becomes visible under /professionals — the admin
 * list inner-joins this table, so before it exists there is nothing to link to
 * or act on.
 *
 * Disciplines are deliberately not included: they are chosen in a later step
 * (`addCandidateDisciplines`) and would always render empty here.
 */
export async function notifyAdminsOfCandidateProfileCreated(candidateId: string): Promise<void> {
	const label = 'candidateProfileCreated';
	try {
		const [row] = await db
			.select({
				candidateId: candidateProfileTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				email: userTable.email,
				cellPhone: candidateProfileTable.cellPhone,
				city: candidateProfileTable.city,
				state: candidateProfileTable.state,
				createdAt: candidateProfileTable.createdAt
			})
			.from(candidateProfileTable)
			.innerJoin(userTable, eq(candidateProfileTable.userId, userTable.id))
			.where(eq(candidateProfileTable.id, candidateId))
			.limit(1);

		if (!row) {
			console.warn(`[transactional:${label}] aborted: candidate ${candidateId} not found`);
			return;
		}

		const admins = await db
			.select({ email: userTable.email })
			.from(userTable)
			.where(and(inArray(userTable.role, [...STAFF_ROLES]), eq(userTable.receiveEmail, true)));

		if (admins.length === 0) {
			console.warn(`[transactional:${label}] no admin recipients with receiveEmail=true`);
			return;
		}

		const details = {
			candidateId: row.candidateId,
			candidateName: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim() || 'Unknown',
			candidateEmail: row.email ?? 'unknown@unknown',
			candidatePhone: row.cellPhone,
			location: [row.city, row.state].filter(Boolean).join(', ') || null,
			createdAt: row.createdAt instanceof Date ? row.createdAt : new Date()
		};

		await dispatch(
			label,
			admins.map((a) =>
				safeEmail(label, a.email, () =>
					emailService.sendNewCandidateSignupAdminEmail(a.email, details)
				)
			)
		);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

/**
 * A professional's profile just became complete — tell admins they're reviewable.
 *
 * Distinct from `notifyAdminsOfCandidateProfileCreated`, which fires when they
 * *start*. This one fires when there is actually something to approve, so it's
 * the signal that keeps people moving rather than a heads-up. Fired once, from
 * `syncCandidateOnboardingCompletion`.
 */
export async function notifyAdminsOfCandidateReadyForApproval(candidateId: string): Promise<void> {
	const label = 'candidateReadyForApproval';
	try {
		const [row] = await db
			.select({
				candidateId: candidateProfileTable.id,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				email: userTable.email,
				city: candidateProfileTable.city,
				state: candidateProfileTable.state,
				status: candidateProfileTable.status
			})
			.from(candidateProfileTable)
			.innerJoin(userTable, eq(candidateProfileTable.userId, userTable.id))
			.where(eq(candidateProfileTable.id, candidateId))
			.limit(1);

		if (!row) {
			console.warn(`[transactional:${label}] aborted: candidate ${candidateId} not found`);
			return;
		}

		const admins = await db
			.select({ email: userTable.email })
			.from(userTable)
			.where(and(inArray(userTable.role, [...STAFF_ROLES]), eq(userTable.receiveEmail, true)));

		if (admins.length === 0) {
			console.warn(`[transactional:${label}] no admin recipients with receiveEmail=true`);
			return;
		}

		const disciplineRows = await db
			.select({ name: disciplineTable.name })
			.from(candidateDisciplineExperienceTable)
			.innerJoin(
				disciplineTable,
				eq(candidateDisciplineExperienceTable.disciplineId, disciplineTable.id)
			)
			.where(eq(candidateDisciplineExperienceTable.candidateId, candidateId));

		const details = {
			candidateId: row.candidateId,
			candidateName: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim() || 'Unknown',
			candidateEmail: row.email ?? 'unknown@unknown',
			location: [row.city, row.state].filter(Boolean).join(', ') || null,
			disciplines: disciplineRows.map((d) => d.name).filter(Boolean),
			status: row.status ?? 'PENDING'
		};

		await dispatch(
			label,
			admins.map((a) =>
				safeEmail(label, a.email, () =>
					emailService.sendCandidateReadyForApprovalAdminEmail(a.email, details)
				)
			)
		);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

async function getInvoiceCoreFields(invoiceId: string) {
	const { invoiceTable } = await import('$lib/server/database/schemas/requisition');
	const [row] = await db
		.select({
			id: invoiceTable.id,
			clientId: invoiceTable.clientId,
			requisitionId: invoiceTable.requisitionId,
			invoiceNumber: invoiceTable.invoiceNumber,
			description: invoiceTable.description,
			amount: invoiceTable.total,
			customerEmail: invoiceTable.customerEmail
		})
		.from(invoiceTable)
		.where(eq(invoiceTable.id, invoiceId))
		.limit(1);
	return row ?? null;
}

/**
 * One stage of the certification expiry series: email always (when opted in), plus SMS
 * on the final stages. `channels` is decided by the caller at audience-build time —
 * opt-out is enforced there, never here, matching every other audience query in this
 * codebase.
 *
 * Returns nothing: `dispatch` swallows per-channel outcomes by design, so the ledger
 * records the channels ATTEMPTED. That is honest about what we know, and the failures
 * are logged by safeEmail/safeSms regardless.
 */
export async function notifyCertExpiring(args: {
	email: string;
	phone: string | null;
	firstName: string | null;
	disciplineName: string;
	abbreviation: string;
	/** 'YYYY-MM-DD' */
	expiresOn: string;
	daysUntil: number;
	stage: 'D60' | 'D30' | 'D14' | 'D7' | 'D0' | 'EXPIRED';
	/** Which credential — an email naming the wrong one makes them renew the wrong thing. */
	track: 'LICENSE' | 'CERTIFICATION';
	channels: ('EMAIL' | 'SMS')[];
}): Promise<void> {
	const label = 'certExpiring';
	try {
		const firstName = args.firstName ?? 'there';
		// Uploading a current certificate is the fix for everyone, approved or not —
		// an approved professional cannot edit their Experience & Rates, so pointing
		// there would be a dead end for exactly the people this matters most to.
		// A license is fixed by uploading a document; a certification by updating the
		// date on the Experience & Rates entry. Sending someone to the wrong page at
		// the moment their work disappears is the worst possible dead end.
		const uploadUrl =
			args.track === 'LICENSE'
				? `${CANDIDATE_APP_DOMAIN}/settings/documents`
				: `${CANDIDATE_APP_DOMAIN}/settings/experience`;

		const sends: Promise<boolean>[] = [];

		if (args.channels.includes('EMAIL')) {
			sends.push(
				safeEmail(label, args.email, () => {
					const t = EMAIL_TEMPLATES.credentialExpiryReminderEmail({
						firstName,
						disciplineName: args.disciplineName,
						abbreviation: args.abbreviation,
						expiresOn: fmtDate(args.expiresOn),
						daysUntil: args.daysUntil,
						stage: args.stage,
						track: args.track,
						uploadUrl
					});
					return emailService.sendEmail({
						to: [{ email: args.email }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				})
			);
		}

		if (args.channels.includes('SMS') && args.phone) {
			sends.push(
				safeSms(label, args.phone, (phone) =>
					args.stage === 'EXPIRED'
						? sms.sendTemplated(phone, 'credentialExpiredNotification', {
								firstName,
								disciplineName: args.disciplineName,
								credential: args.track === 'LICENSE' ? 'license' : 'certification'
							})
						: sms.sendTemplated(phone, 'credentialExpiringNotification', {
								firstName,
								disciplineName: args.disciplineName,
								credential: args.track === 'LICENSE' ? 'license' : 'certification',
								expiresOn: fmtDate(args.expiresOn),
								daysUntil: args.daysUntil
							})
				)
			);
		}

		await dispatch(label, sends);
	} catch (error) {
		console.error(`[transactional:${label}] top-level error:`, error);
	}
}

/**
 * Weekly credential digest to every DTSS admin who accepts email.
 *
 * This is not a nicety: gating `getQualifiedProfessionalsForRequisition` on
 * certification also gates the new-workday notification blast, so an expired
 * credential silently shrinks the matched pool. This digest is how that becomes
 * visible to staff.
 */
export async function notifyAdminsOfCertExpiryDigest(sections: {
	bookedWithExpired: Array<{
		name: string;
		discipline: string;
		expiresOn: string;
		shiftDates: string;
		candidateId: string;
	}>;
	expired: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string }>;
	expiring: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string }>;
	missing: Array<{ discipline: string; count: number }>;
	recent: Array<{ name: string; discipline: string; expiresOn: string; candidateId: string }>;
}): Promise<void> {
	const label = 'certExpiryDigest';
	try {
		const admins = await db
			.select({ email: userTable.email })
			.from(userTable)
			.where(and(inArray(userTable.role, [...STAFF_ROLES]), eq(userTable.receiveEmail, true)));

		if (admins.length === 0) {
			console.warn(`[transactional:${label}] no admin recipients with receiveEmail=true`);
			return;
		}

		const t = EMAIL_TEMPLATES.certExpiryDigestAdminEmail(sections);

		await dispatch(
			label,
			admins.map((a) =>
				safeEmail(label, a.email, () =>
					emailService.sendEmail({
						to: [{ email: a.email }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					})
				)
			)
		);
	} catch (error) {
		console.error(`[transactional:${label}] top-level error:`, error);
	}
}

/**
 * The 30-day grace on a MISSING license has run out and that discipline's jobs are
 * now hidden.
 *
 * Email AND SMS, matching the EXPIRED stage of the expiry series and for the same
 * reason: this reports a consequence already in effect, not one approaching. It is
 * the one message in the whole feature that must land.
 */
export async function notifyLicenseGraceExpired(args: {
	email: string;
	phone: string | null;
	firstName: string | null;
	disciplineName: string;
	abbreviation: string;
	receiveSms: boolean;
}): Promise<void> {
	const label = 'licenseGraceExpired';
	try {
		const firstName = args.firstName ?? 'there';
		const uploadUrl = `${CANDIDATE_APP_DOMAIN}/settings/documents`;

		const sends: Promise<boolean>[] = [
			safeEmail(label, args.email, () => {
				const t = EMAIL_TEMPLATES.licenseGraceExpiredEmail({
					firstName,
					disciplineName: args.disciplineName,
					abbreviation: args.abbreviation,
					uploadUrl
				});
				return emailService.sendEmail({
					to: [{ email: args.email }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				});
			})
		];

		if (args.receiveSms && args.phone) {
			sends.push(
				safeSms(label, args.phone, (phone) =>
					sms.sendTemplated(phone, 'licenseGraceExpiredNotification', {
						firstName,
						disciplineName: args.disciplineName
					})
				)
			);
		}

		await dispatch(label, sends);
	} catch (error) {
		console.error(`[transactional:${label}] top-level error:`, error);
	}
}

/**
 * A required license is missing — sent on demand from the admin Compliance page.
 * Email only, like the fortnightly missing-credential nudge it mirrors; the caller
 * starts the grace clock first so `deadline` is real. Never throws.
 */
export async function notifyLicenseMissing(args: {
	email: string;
	firstName: string | null;
	disciplineName: string;
	abbreviation: string;
	/** 'YYYY-MM-DD' — when the grace period ends. */
	deadline: string;
}): Promise<void> {
	const label = 'licenseMissing';
	try {
		const uploadUrl = `${CANDIDATE_APP_DOMAIN}/settings/documents`;
		await dispatch(label, [
			safeEmail(label, args.email, () => {
				const t = EMAIL_TEMPLATES.licenseMissingEmail({
					firstName: args.firstName ?? 'there',
					disciplineName: args.disciplineName,
					abbreviation: args.abbreviation,
					deadline: fmtDate(args.deadline),
					uploadUrl
				});
				return emailService.sendEmail({
					to: [{ email: args.email }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				});
			})
		]);
	} catch (error) {
		console.error(`[transactional:${label}] top-level error:`, error);
	}
}

/**
 * New comment on a requisition's shared thread — email the other side.
 *
 *   - internal (admin-only) note → nobody; it must never reach the client.
 *   - admin author               → the client account owner, plus any client-side
 *                                  users who have already joined the thread.
 *   - client author              → admins with receiveEmail=true.
 *
 * The author is never emailed about their own comment. Never throws.
 */
export async function notifyRequisitionComment(commentId: string): Promise<void> {
	const label = 'requisitionComment';
	try {
		const { getRequisitionCommentById, getClientCommenterEmails } = await import(
			'$lib/server/database/queries/requisitionComments'
		);
		const comment = await getRequisitionCommentById(commentId);
		if (!comment) {
			console.warn(`[transactional:${label}] aborted: comment ${commentId} not found`);
			return;
		}
		if (comment.internal) return;

		const [author] = await db
			.select({
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				role: userTable.role
			})
			.from(userTable)
			.where(eq(userTable.id, comment.authorId))
			.limit(1);

		const [req] = await db
			.select({
				id: requisitionTable.id,
				title: requisitionTable.title,
				disciplineName: disciplineTable.name,
				companyName: clientCompanyTable.companyName,
				ownerUserId: userTable.id,
				ownerEmail: userTable.email
			})
			.from(requisitionTable)
			.innerJoin(clientCompanyTable, eq(requisitionTable.companyId, clientCompanyTable.id))
			.innerJoin(clientProfileTable, eq(clientCompanyTable.clientId, clientProfileTable.id))
			.innerJoin(userTable, eq(clientProfileTable.userId, userTable.id))
			.leftJoin(disciplineTable, eq(requisitionTable.disciplineId, disciplineTable.id))
			.where(eq(requisitionTable.id, comment.requisitionId))
			.limit(1);

		if (!author || !req) {
			console.warn(`[transactional:${label}] aborted: author or requisition missing`);
			return;
		}

		const authorIsAdmin = checkIsAdmin(author.role);
		const recipients = pickCommentRecipients({
			internal: comment.internal,
			authorId: comment.authorId,
			authorIsAdmin,
			owner: { userId: req.ownerUserId, email: req.ownerEmail },
			clientCommenters: authorIsAdmin ? await getClientCommenterEmails(req.id) : [],
			adminEmails: authorIsAdmin ? [] : await getAdminAlertEmails()
		});
		if (recipients.length === 0) {
			console.warn(`[transactional:${label}] no recipients for comment ${commentId}`);
			return;
		}

		const details = {
			requisitionId: req.id,
			requisitionLabel:
				[req.title || req.disciplineName, req.companyName].filter(Boolean).join(' · ') ||
				`Requisition #${req.id}`,
			authorName: `${author.firstName ?? ''} ${author.lastName ?? ''}`.trim() || 'Someone',
			authorOrg: authorIsAdmin ? APP_NAME : (req.companyName ?? 'Client'),
			body: comment.body
		};

		await dispatch(
			label,
			recipients.map((to) =>
				safeEmail(label, to, () => emailService.sendRequisitionCommentEmail(to, details), {
					entityType: 'REQUISITIONS',
					entityId: String(req.id),
					metadata: { template: 'requisitionComment', commentId }
				})
			)
		);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

async function loadRecommendationContext(applicationId: string) {
	const [row] = await db
		.select({
			applicationId: requisitionApplicationTable.id,
			source: requisitionApplicationTable.source,
			note: requisitionApplicationTable.recommendationNote,
			requisitionId: requisitionTable.id,
			permanentPosition: requisitionTable.permanentPosition,
			companyId: requisitionTable.companyId,
			disciplineName: disciplineTable.name,
			city: companyOfficeLocationTable.city,
			state: companyOfficeLocationTable.state,
			candidateFirstName: userTable.firstName,
			candidateLastName: userTable.lastName,
			candidateEmail: userTable.email
		})
		.from(requisitionApplicationTable)
		.innerJoin(requisitionTable, eq(requisitionTable.id, requisitionApplicationTable.requisitionId))
		.innerJoin(disciplineTable, eq(disciplineTable.id, requisitionTable.disciplineId))
		.innerJoin(
			companyOfficeLocationTable,
			eq(companyOfficeLocationTable.id, requisitionTable.locationId)
		)
		.innerJoin(
			candidateProfileTable,
			eq(candidateProfileTable.id, requisitionApplicationTable.candidateId)
		)
		.innerJoin(userTable, eq(userTable.id, candidateProfileTable.userId))
		.where(eq(requisitionApplicationTable.id, applicationId))
		.limit(1);
	if (!row || row.source !== 'ADMIN_RECOMMENDED' || !row.permanentPosition) return null;
	return row;
}

/**
 * Admin put a professional forward on a perm req — email the client account owner
 * with a link straight to the application. Never throws.
 */
export async function notifyClientOfRecommendation(applicationId: string): Promise<void> {
	const label = 'recommendedCandidateClient';
	try {
		const ctx = await loadRecommendationContext(applicationId);
		if (!ctx) return;

		const [owner] = await db
			.select({ email: userTable.email })
			.from(clientCompanyTable)
			.innerJoin(clientProfileTable, eq(clientProfileTable.id, clientCompanyTable.clientId))
			.innerJoin(userTable, eq(userTable.id, clientProfileTable.userId))
			.where(eq(clientCompanyTable.id, ctx.companyId))
			.limit(1);

		const details = {
			requisitionId: ctx.requisitionId,
			applicationId: ctx.applicationId,
			disciplineName: ctx.disciplineName,
			candidateName:
				`${ctx.candidateFirstName ?? ''} ${ctx.candidateLastName ?? ''}`.trim() || 'A professional',
			note: ctx.note
		};

		await dispatch(label, [
			safeEmail(
				label,
				owner?.email,
				() => {
					const t = EMAIL_TEMPLATES.recommendedCandidateClientEmail(details);
					return emailService.sendEmail({
						to: [{ email: owner!.email as string }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				},
				{
					entityType: 'REQUISITION_APPLICATIONS',
					entityId: ctx.applicationId,
					metadata: { template: label, requisitionId: ctx.requisitionId }
				}
			)
		]);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

/**
 * Tell the professional they were put forward. The practice is NOT named — it
 * stays masked until approval, same as the perm board. Never throws.
 */
export async function notifyCandidateRecommended(applicationId: string): Promise<void> {
	const label = 'recommendedCandidate';
	try {
		const ctx = await loadRecommendationContext(applicationId);
		if (!ctx) return;

		const area = [ctx.city, ctx.state].filter(Boolean).join(', ') || null;

		await dispatch(label, [
			safeEmail(
				label,
				ctx.candidateEmail,
				() => {
					const t = EMAIL_TEMPLATES.recommendedCandidateEmail({
						firstName: ctx.candidateFirstName,
						disciplineName: ctx.disciplineName,
						area,
						dashboardUrl: CANDIDATE_APP_DOMAIN
					});
					return emailService.sendEmail({
						to: [{ email: ctx.candidateEmail as string }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					});
				},
				{
					entityType: 'REQUISITION_APPLICATIONS',
					entityId: ctx.applicationId,
					metadata: { template: label, requisitionId: ctx.requisitionId }
				}
			)
		]);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}

// ---------- e-signature (Documenso) ----------
//
// Contract mail is transactional: the signing request and its nudges go out by
// email regardless of `receiveEmail` (which governs notifications, not a contract
// the client has to sign to work with us). SMS still honours `receiveSms`, which
// is also how a STOP reply is recorded.

type SignatureNotifySubject = {
	email: string;
	firstName: string | null;
	phone: string | null;
	receiveSms: boolean;
	displayName: string;
};

export async function notifySignatureRequested(args: {
	subject: SignatureNotifySubject;
	documentTitle: string;
	signingUrl: string;
	portalUrl: string;
	auditEntityId: string;
}): Promise<void> {
	const label = 'signatureRequested';
	const { subject } = args;
	const t = EMAIL_TEMPLATES.signatureRequestEmail({
		firstName: subject.firstName,
		documentTitle: args.documentTitle,
		organisationName: subject.displayName,
		signingUrl: args.signingUrl,
		portalUrl: args.portalUrl
	});
	await dispatch(label, [
		safeEmail(
			label,
			subject.email,
			() =>
				emailService.sendEmail({
					to: [{ email: subject.email }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				}),
			{ entityType: 'SIGNATURE_REQUESTS', entityId: args.auditEntityId }
		),
		...(subject.receiveSms
			? [
					safeSms(label, subject.phone, (phone) =>
						sms.sendTemplated(phone, 'signatureRequestNotification', {
							firstName: subject.firstName,
							documentTitle: args.documentTitle,
							signingUrl: args.signingUrl,
							reminder: false
						})
					)
				]
			: [])
	]);
}

export async function notifySignatureReminder(args: {
	subject: SignatureNotifySubject;
	documentTitle: string;
	signingUrl: string;
	daysOutstanding: number;
	finalNotice: boolean;
	channels: ('EMAIL' | 'SMS')[];
	auditEntityId: string;
}): Promise<void> {
	const label = 'signatureReminder';
	const { subject } = args;
	const sends: Promise<boolean>[] = [];
	if (args.channels.includes('EMAIL')) {
		const t = EMAIL_TEMPLATES.signatureReminderEmail({
			firstName: subject.firstName,
			documentTitle: args.documentTitle,
			organisationName: subject.displayName,
			signingUrl: args.signingUrl,
			daysOutstanding: args.daysOutstanding,
			finalNotice: args.finalNotice
		});
		sends.push(
			safeEmail(
				label,
				subject.email,
				() =>
					emailService.sendEmail({
						to: [{ email: subject.email }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					}),
				{
					entityType: 'SIGNATURE_REQUESTS',
					entityId: args.auditEntityId,
					metadata: { daysOutstanding: args.daysOutstanding }
				}
			)
		);
	}
	if (args.channels.includes('SMS')) {
		sends.push(
			safeSms(label, subject.phone, (phone) =>
				sms.sendTemplated(phone, 'signatureRequestNotification', {
					firstName: subject.firstName,
					documentTitle: args.documentTitle,
					signingUrl: args.signingUrl,
					reminder: true
				})
			)
		);
	}
	await dispatch(label, sends);
}

export async function notifySignatureCountersign(args: {
	countersigners: { name: string; email: string; signingUrl: string }[];
	documentTitle: string;
	organisationName: string;
	reminder: boolean;
	auditEntityId: string;
}): Promise<void> {
	const label = args.reminder ? 'signatureCountersignReminder' : 'signatureCountersign';
	await dispatch(
		label,
		args.countersigners.map((c) => {
			const t = EMAIL_TEMPLATES.signatureCountersignEmail({
				name: c.name,
				documentTitle: args.documentTitle,
				organisationName: args.organisationName,
				signingUrl: c.signingUrl,
				reminder: args.reminder
			});
			return safeEmail(
				label,
				c.email,
				() =>
					emailService.sendEmail({
						to: [{ email: c.email }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					}),
				{ entityType: 'SIGNATURE_REQUESTS', entityId: args.auditEntityId }
			);
		})
	);
}

export async function notifySignatureCompleted(args: {
	subject: Pick<SignatureNotifySubject, 'email' | 'firstName' | 'displayName'>;
	documentTitle: string;
	portalUrl: string;
	auditEntityId: string;
}): Promise<void> {
	const label = 'signatureCompleted';
	const t = EMAIL_TEMPLATES.signatureCompletedEmail({
		firstName: args.subject.firstName,
		documentTitle: args.documentTitle,
		organisationName: args.subject.displayName,
		portalUrl: args.portalUrl
	});
	await dispatch(label, [
		safeEmail(
			label,
			args.subject.email,
			() =>
				emailService.sendEmail({
					to: [{ email: args.subject.email }],
					subject: t.subject,
					html: t.htmlEmail,
					text: t.textEmail
				}),
			{ entityType: 'SIGNATURE_REQUESTS', entityId: args.auditEntityId }
		)
	]);
}

/** Internal heads-up: rejected, failed to send, or unsigned after the nudge series. */
export async function notifyAdminsSignatureAlert(args: {
	clientId: string | null;
	organisationName: string;
	documentTitle: string;
	headline: string;
	detail: string;
}): Promise<void> {
	const label = 'signatureAdminAlert';
	try {
		const admins = await db
			.select({ email: userTable.email })
			.from(userTable)
			.where(and(inArray(userTable.role, [...STAFF_ROLES]), eq(userTable.receiveEmail, true)));
		if (admins.length === 0) {
			console.warn(`[transactional:${label}] no admin recipients with receiveEmail=true`);
			return;
		}
		const t = EMAIL_TEMPLATES.signatureAdminAlertEmail({
			organisationName: args.organisationName,
			documentTitle: args.documentTitle,
			headline: args.headline,
			detail: args.detail,
			adminUrl: args.clientId ? `${BASE_URL}/clients/${args.clientId}` : `${BASE_URL}/clients`
		});
		await dispatch(
			label,
			admins.map((a) =>
				safeEmail(label, a.email, () =>
					emailService.sendEmail({
						to: [{ email: a.email }],
						subject: t.subject,
						html: t.htmlEmail,
						text: t.textEmail
					})
				)
			)
		);
	} catch (e) {
		console.error(`[transactional:${label}] top-level error:`, e);
	}
}
