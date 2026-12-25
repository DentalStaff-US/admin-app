import { describe, expect, it } from 'vitest';
import { changeOptions, groupRows, roleRows, settingLabel, summarize, userRows, type RoleState } from './permissionsView';

const state = (name: string, over: Partial<RoleState> = {}): RoleState => ({
	name,
	description: name,
	area: name.slice(0, name.indexOf('.')),
	byDefault: false,
	rule: null,
	effective: false,
	grantable: true,
	...over
});

describe('permission rows', () => {
	it('role states become rows, marking what this app checks', () => {
		const rows = roleRows([state('invoices.void', { rule: 'GRANT', effective: true }), state('shifts.read')], (n) => n === 'invoices.void');
		expect(rows[0]).toMatchObject({ setting: 'GRANT', effective: true, base: false, inUse: true });
		expect(rows[1]).toMatchObject({ setting: null, inUse: false });
	});

	it('user states carry the override’s reason and end date', () => {
		const [row] = userRows(
			[{ name: 'inbox.monitor', description: 'd', area: 'inbox', fromRole: false, effective: true, grantable: true, override: { effect: 'GRANT', reason: 'Covering support', expiresAt: '2027-01-01T00:00:00.000Z', updatedAt: '2026-12-04T00:00:00.000Z' } }],
			() => true
		);
		expect(row).toMatchObject({ base: false, setting: 'GRANT', reason: 'Covering support', expiresAt: '2027-01-01T00:00:00.000Z' });
	});

	it('groups by area in a fixed order, unknown areas last', () => {
		const groups = groupRows(roleRows([state('zzz.thing'), state('invoices.void'), state('postings.read'), state('invoices.read')], () => true));
		expect(groups.map((g) => g.label)).toEqual(['Requisitions', 'Invoices', 'zzz']);
		expect(groups[1]!.rows.map((r) => r.name)).toEqual(['invoices.void', 'invoices.read']);
	});

	it('labels the setting, and only offers Allow when it can be granted', () => {
		expect(settingLabel({ setting: null, base: true })).toBe('Default: allowed');
		expect(settingLabel({ setting: 'REVOKE', base: true })).toBe('Blocked here');
		const options = changeOptions({ base: false, grantable: false, setting: null });
		expect(options.find((o) => o.value === 'GRANT')?.disabled).toBe(true);
		expect(changeOptions({ base: false, grantable: false, setting: 'GRANT' }).find((o) => o.value === 'GRANT')?.disabled).toBe(false);
	});

	it('summarizes held and changed', () => {
		const rows = roleRows([state('a.b', { effective: true, rule: 'GRANT' }), state('c.d')], () => true);
		expect(summarize(rows)).toEqual({ held: 1, total: 2, changed: 1 });
	});
});
