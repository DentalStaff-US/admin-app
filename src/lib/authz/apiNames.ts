/**
 * This app's permission names → platform-api's. The API resolves each ADMIN's
 * effective permissions (defaults, role rules, personal overrides); this table
 * reads them back into the names this app's checks use. Several of this app's
 * names are coarser than the API's (one page gate over an area), so each maps
 * to the API permission that best stands for the whole area.
 *
 * Retires with the pages: once an area calls the API, its checks happen there.
 */
import type { Permission } from './matrix';

export const API_NAMES = {
	'dashboard.read': 'dashboards.read',
	'reports.read': 'reports.read',
	'requisitions.manage': 'postings.manage',
	'professionals.manage': 'professionals.review',
	'practices.manage': 'organizations.manage',
	'compliance.manage': 'compliance.snooze',
	'inbox.manage': 'inbox.send',
	'support.manage': 'support.manage',
	'blacklist.add': 'blacklist.add',
	'invoices.read': 'invoices.read',
	'reference.manage': 'reference.manage',
	'audit.read': 'audit.read.area',
	'users.read': 'users.read',
	'affiliates.read': 'affiliates.read',
	'timesheets.approve': 'timesheets.approve',
	'invoices.create': 'invoices.create',
	'invoices.remind': 'invoices.remind',
	'invoices.void': 'invoices.void',
	'invoices.oneOff': 'invoices.oneoff',
	'payments.record': 'invoices.paper.record',
	'wages.markPaid': 'wages.markPaid',
	'payouts.manage': 'payouts.run',
	'blacklist.remove': 'blacklist.remove',
	'users.ban': 'users.ban',
	'users.delete': 'users.delete',
	'sessions.revoke': 'sessions.revoke',
	'users.changeRole': 'users.changeRole',
	'users.impersonate': 'users.impersonate',
	'admins.manage': 'admins.manage',
	'roles.manage': 'roles.manage',
	'exports.run': 'exports.run',
	'users.import': 'users.import',
	'inbox.monitor': 'inbox.monitor',
	'comms.massSend': 'campaigns.send',
	'settings.manage': 'settings.manage'
} as const satisfies Record<Permission, string>;

/** The API's permission names for a user → this app's names they hold. */
export function fromApiPermissions(apiNames: readonly string[]): Permission[] {
	const held = new Set(apiNames);
	return (Object.keys(API_NAMES) as Permission[]).filter((p) => held.has(API_NAMES[p]));
}

/** This app's name → the API's, for screens that link the two. */
export function apiNameOf(permission: Permission): string {
	return API_NAMES[permission];
}
