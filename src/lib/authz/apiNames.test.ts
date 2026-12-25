import { describe, expect, it } from 'vitest';
import { API_NAMES, fromApiPermissions } from './apiNames';
import { ALL_PERMISSIONS, can, GRANTS, permissionsFor } from './matrix';

// The API's ADMIN defaults (platform-api src/platform/authz/matrix.ts, ADMIN_OPERATIONS).
const API_ADMIN_DEFAULTS = [
	'me.read', 'postings.read', 'postings.manage', 'postings.recommend', 'postings.comment', 'shifts.read',
	'shifts.manage', 'timesheets.read', 'timesheets.adjust', 'professionals.read', 'professionals.review',
	'professionals.documents.read', 'organizations.read', 'organizations.manage', 'compliance.read',
	'compliance.snooze', 'inbox.read', 'inbox.send', 'support.read', 'support.manage', 'dashboards.read',
	'reports.read', 'blacklist.add', 'invoices.read', 'reference.manage', 'audit.read.area', 'users.read',
	'affiliates.read'
];

describe('API permission names', () => {
	it('maps every permission this app checks, each to a distinct API name', () => {
		expect(Object.keys(API_NAMES).sort()).toEqual([...ALL_PERMISSIONS].sort());
		const targets = Object.values(API_NAMES);
		expect(new Set(targets).size).toBe(targets.length);
	});

	it('the API’s ADMIN defaults read back as this app’s ADMIN defaults', () => {
		expect(fromApiPermissions(API_ADMIN_DEFAULTS).sort()).toEqual([...GRANTS.ADMIN].sort());
	});

	it('ignores API names this app has no check for', () => {
		expect(fromApiPermissions(['me.read', 'shifts.read', 'invoices.void'])).toEqual(['invoices.void']);
	});
});

describe('can() with effective permissions from the API', () => {
	const admin = (permissions: string[] | null) => ({ role: 'ADMIN', permissions });

	it('uses them instead of the defaults, both ways', () => {
		const user = admin(['invoices.void']); // granted void, lost everything else
		expect(can(user, 'invoices.void')).toBe(true);
		expect(can(user, 'requisitions.manage')).toBe(false);
		expect(permissionsFor(user)).toEqual(['invoices.void']);
	});

	it('falls back to the defaults when there are none (API unreachable)', () => {
		expect(can(admin(null), 'requisitions.manage')).toBe(true);
		expect(can({ role: 'ADMIN' }, 'invoices.void')).toBe(false);
	});

	it('never gives an ADMIN roles.manage or admins.manage, whatever the list says', () => {
		const user = admin(['roles.manage', 'admins.manage']);
		expect(can(user, 'roles.manage')).toBe(false);
		expect(can(user, 'admins.manage')).toBe(false);
	});

	it('a SUPERADMIN holds everything regardless; other roles nothing', () => {
		expect(can({ role: 'SUPERADMIN', permissions: [] }, 'settings.manage')).toBe(true);
		expect(can({ role: 'CLIENT', permissions: ['invoices.void'] }, 'invoices.void')).toBe(false);
	});
});
