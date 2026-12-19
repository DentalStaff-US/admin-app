/**
 * One place that knows each record's detail URL and who may open it, so a
 * related record can be a link wherever it's shown.
 *
 * Returns null when there's no page for this viewer; render plain text then
 * (RecordLink does). Route params, per the [id] loaders:
 *   /professionals/[id]                       candidate_profiles.id (admin only)
 *   /clients/[id]                             client_profiles.id    (admin only)
 *   /clients/[id]/locations/[locationId]      admin's location page
 *   /locations/[id]                           practice's location page (admins are redirected)
 *   /requisitions/[id]/workday/[workdayId]    recurrence_days.id, not workday.id
 *   /admin/menu/users/[id], /admin/menu/affiliates/[id]  admin only
 */

export type Viewer = { isAdmin: boolean };
type Id = string | number | null | undefined;

const has = (id: Id): id is string | number => id !== null && id !== undefined && id !== '';

export const recordHref = {
	practice: (v: Viewer, clientId: Id) => (v.isAdmin && has(clientId) ? `/clients/${clientId}` : null),
	location: (v: Viewer, ids: { clientId?: Id; locationId: Id }) => {
		if (!has(ids.locationId)) return null;
		if (!v.isAdmin) return `/locations/${ids.locationId}`;
		return has(ids.clientId) ? `/clients/${ids.clientId}/locations/${ids.locationId}` : null;
	},
	professional: (v: Viewer, candidateProfileId: Id) =>
		v.isAdmin && has(candidateProfileId) ? `/professionals/${candidateProfileId}` : null,
	requisition: (requisitionId: Id) => (has(requisitionId) ? `/requisitions/${requisitionId}` : null),
	workday: (requisitionId: Id, recurrenceDayId: Id) =>
		has(requisitionId) && has(recurrenceDayId) ? `/requisitions/${requisitionId}/workday/${recurrenceDayId}` : null,
	application: (requisitionId: Id, applicationId: Id) =>
		has(requisitionId) && has(applicationId) ? `/requisitions/${requisitionId}/application/${applicationId}` : null,
	timesheet: (timesheetId: Id) => (has(timesheetId) ? `/timesheets/${timesheetId}` : null),
	/** CLIENT_STAFF can't open /invoices: pass canOpen = false for them. */
	invoice: (invoiceId: Id, canOpen = true) => (canOpen && has(invoiceId) ? `/invoices/${invoiceId}` : null),
	user: (v: Viewer, userId: Id) => (v.isAdmin && has(userId) ? `/admin/menu/users/${userId}` : null),
	affiliate: (v: Viewer, affiliateId: Id) => (v.isAdmin && has(affiliateId) ? `/admin/menu/affiliates/${affiliateId}` : null),
	/** An action_history row's subject, for the entity types whose id is the page id. */
	entity: (v: Viewer, entityType: string | null | undefined, entityId: Id) => {
		switch (entityType) {
			case 'REQUISITIONS':
				return recordHref.requisition(entityId);
			case 'TIMESHEETS':
				return recordHref.timesheet(entityId);
			case 'INVOICES':
				return recordHref.invoice(entityId);
			case 'USERS':
				return recordHref.user(v, entityId);
			default:
				return null;
		}
	}
};
