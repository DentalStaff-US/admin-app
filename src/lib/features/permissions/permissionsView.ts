/**
 * Roles & permissions screens: turn the API's permission states into rows the
 * grid shows, grouped by area. Framework-free so it's testable.
 *
 * Three screens share one grid:
 * - a role's rules (SUPERADMIN, platform-wide; or a practice, for its staff roles)
 * - one person's overrides (an admin, or a practice's staff member)
 */

export type Effect = 'GRANT' | 'REVOKE';
export type Change = Effect | 'DEFAULT';

export type GridRow = {
	/** The API's permission name. */
	name: string;
	description: string;
	area: string;
	/** Held before the setting on this screen: the default, or what the role gives this person. */
	base: boolean;
	/** The setting made on this screen, if any. */
	setting: Effect | null;
	reason: string | null;
	/** Personal overrides only: applies until then. */
	expiresAt: string | null;
	/** Held once the setting applies. */
	effective: boolean;
	/** Whether it may be allowed at all here (ceilings; a practice editor's own permissions). */
	grantable: boolean;
	/** False when nothing in this app checks it yet (it applies as the area moves to the API). */
	inUse: boolean;
};

export type RoleState = {
	name: string;
	description: string;
	area: string;
	byDefault: boolean;
	rule: Effect | null;
	effective: boolean;
	grantable: boolean;
};

export type UserState = {
	name: string;
	description: string;
	area: string;
	fromRole: boolean;
	override: { effect: Effect; reason: string | null; expiresAt: string | null; updatedAt: string } | null;
	effective: boolean;
	grantable: boolean;
};

export function roleRows(states: readonly RoleState[], inUse: (name: string) => boolean): GridRow[] {
	return states.map((s) => ({
		name: s.name,
		description: s.description,
		area: s.area,
		base: s.byDefault,
		setting: s.rule,
		reason: null,
		expiresAt: null,
		effective: s.effective,
		grantable: s.grantable,
		inUse: inUse(s.name)
	}));
}

export function userRows(states: readonly UserState[], inUse: (name: string) => boolean): GridRow[] {
	return states.map((s) => ({
		name: s.name,
		description: s.description,
		area: s.area,
		base: s.fromRole,
		setting: s.override?.effect ?? null,
		reason: s.override?.reason ?? null,
		expiresAt: s.override?.expiresAt ?? null,
		effective: s.effective,
		grantable: s.grantable,
		inUse: inUse(s.name)
	}));
}

/** Plain names for the API's areas, in the order the grid shows them. */
export const AREA_LABELS: Record<string, string> = {
	postings: 'Requisitions',
	shifts: 'Shifts',
	timesheets: 'Timesheets',
	professionals: 'Professionals',
	profile: 'Own profile',
	availability: 'Own availability',
	documents: 'Documents',
	compliance: 'Compliance',
	blacklist: 'Blacklist',
	organizations: 'Practices',
	staff: 'Practice staff',
	inbox: 'Messages',
	support: 'Support',
	invoices: 'Invoices',
	payments: 'Payments',
	billing: 'Billing',
	payouts: 'Payouts',
	affiliates: 'Affiliate program',
	wages: 'Wages',
	dashboards: 'Dashboards',
	reports: 'Reports',
	audit: 'Record history',
	users: 'User accounts',
	sessions: 'Sessions',
	admins: 'Admins',
	roles: 'Roles',
	exports: 'Exports',
	campaigns: 'Campaigns',
	templates: 'Templates',
	reference: 'Reference data',
	settings: 'Settings',
	me: 'Own account'
};

const AREA_ORDER = Object.keys(AREA_LABELS);

export type GridGroup = { area: string; label: string; rows: GridRow[] };

/** Rows grouped by area in AREA_LABELS order; unknown areas last, alphabetically. */
export function groupRows(rows: readonly GridRow[]): GridGroup[] {
	const byArea = new Map<string, GridRow[]>();
	for (const row of rows) byArea.set(row.area, [...(byArea.get(row.area) ?? []), row]);
	const rank = (a: string) => {
		const i = AREA_ORDER.indexOf(a);
		return i === -1 ? AREA_ORDER.length : i;
	};
	return [...byArea.keys()]
		.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
		.map((area) => ({ area, label: AREA_LABELS[area] ?? area, rows: byArea.get(area)! }));
}

/** What the grid says about a row's setting. */
export function settingLabel(row: Pick<GridRow, 'setting' | 'base'>): string {
	if (row.setting === 'GRANT') return 'Allowed here';
	if (row.setting === 'REVOKE') return 'Blocked here';
	return row.base ? 'Default: allowed' : 'Default: not allowed';
}

/** The choices the change dialog offers, with which are open for this row. */
export function changeOptions(row: Pick<GridRow, 'base' | 'grantable' | 'setting'>) {
	return [
		{ value: 'DEFAULT' as const, label: `Use the default (${row.base ? 'allowed' : 'not allowed'})`, disabled: false },
		{ value: 'GRANT' as const, label: 'Allow', disabled: !row.grantable && row.setting !== 'GRANT' },
		{ value: 'REVOKE' as const, label: 'Block', disabled: false }
	];
}

/** Counts for a role or person: how many permissions are held, and how many settings differ from the default. */
export function summarize(rows: readonly GridRow[]): { held: number; total: number; changed: number } {
	return {
		held: rows.filter((r) => r.effective).length,
		total: rows.length,
		changed: rows.filter((r) => r.setting !== null).length
	};
}
