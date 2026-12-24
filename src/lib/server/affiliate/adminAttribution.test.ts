import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/database/drizzle', () => ({ default: {} }));
vi.mock('$lib/server/audit/audit', () => ({ recordAction: vi.fn() }));

import { affiliateLabel, decideAdminAttribution, referralResultMessage, type AdminAttributionInput } from './adminAttribution';

const base: AdminAttributionInput = {
	referredUserId: 'u1',
	referredRole: 'CANDIDATE',
	current: null,
	target: { affiliateId: 'a1', affiliateUserId: 'aff-user-1' }
};

describe('decideAdminAttribution', () => {
	it('links an unreferred user', () => {
		expect(decideAdminAttribution(base)).toEqual({ kind: 'INSERT', outcome: 'LINKED' });
	});

	it('moves a live referral to another affiliate', () => {
		expect(decideAdminAttribution({ ...base, current: { affiliateId: 'a2', status: 'QUALIFIED' } })).toEqual({ kind: 'UPDATE', outcome: 'MOVED' });
		expect(decideAdminAttribution({ ...base, current: { affiliateId: 'a2', status: 'PENDING' } })).toEqual({ kind: 'UPDATE', outcome: 'MOVED' });
	});

	it('treats a rejected referral as unlinked when linking elsewhere', () => {
		expect(decideAdminAttribution({ ...base, current: { affiliateId: 'a2', status: 'REJECTED' } })).toEqual({ kind: 'UPDATE', outcome: 'LINKED' });
	});

	it('confirms a flagged or removed link to the same affiliate, leaves a live one alone', () => {
		expect(decideAdminAttribution({ ...base, current: { affiliateId: 'a1', status: 'PENDING' } })).toEqual({ kind: 'UPDATE', outcome: 'LINKED' });
		expect(decideAdminAttribution({ ...base, current: { affiliateId: 'a1', status: 'REJECTED' } })).toEqual({ kind: 'UPDATE', outcome: 'LINKED' });
		expect(decideAdminAttribution({ ...base, current: { affiliateId: 'a1', status: 'QUALIFIED' } })).toEqual({ kind: 'NOOP', reason: 'ALREADY_LINKED' });
	});

	it('unlinks only a live referral', () => {
		expect(decideAdminAttribution({ ...base, target: null, current: { affiliateId: 'a1', status: 'QUALIFIED' } })).toEqual({ kind: 'UNLINK', outcome: 'UNLINKED' });
		expect(decideAdminAttribution({ ...base, target: null, current: { affiliateId: 'a1', status: 'REJECTED' } })).toEqual({ kind: 'NOOP', reason: 'NOT_LINKED' });
		expect(decideAdminAttribution({ ...base, target: null })).toEqual({ kind: 'NOOP', reason: 'NOT_LINKED' });
	});

	it('refuses staff, admins and affiliates referring themselves', () => {
		expect(decideAdminAttribution({ ...base, referredRole: 'CLIENT_STAFF' })).toEqual({ kind: 'REFUSE', reason: 'NOT_REFERRABLE' });
		expect(decideAdminAttribution({ ...base, referredRole: 'SUPERADMIN' })).toEqual({ kind: 'REFUSE', reason: 'NOT_REFERRABLE' });
		expect(decideAdminAttribution({ ...base, target: { affiliateId: 'a1', affiliateUserId: 'u1' } })).toEqual({ kind: 'REFUSE', reason: 'SELF_REFERRAL' });
	});

	it('accepts practices', () => {
		expect(decideAdminAttribution({ ...base, referredRole: 'CLIENT' })).toEqual({ kind: 'INSERT', outcome: 'LINKED' });
	});
});

describe('messages', () => {
	it('labels affiliates', () => {
		expect(affiliateLabel({ pid: 12, name: 'Jane Doe' })).toBe('#12 Jane Doe');
		expect(affiliateLabel(null)).toBe('no affiliate');
	});

	it('spells out a move and asks to confirm one', () => {
		const from = { affiliateId: 'a2', pid: 3, name: 'Old Aff' };
		const to = { affiliateId: 'a1', pid: 12, name: 'Jane Doe' };
		expect(referralResultMessage({ ok: true, outcome: 'MOVED', from, to }, 'Sam').message).toBe(
			'Sam moved from #3 Old Aff to #12 Jane Doe. Invoices paid from now on earn for the new affiliate.'
		);
		expect(referralResultMessage({ ok: false, reason: 'CONFIRM_MOVE', from }, 'Sam').message).toMatch(/referred by #3 Old Aff\. Confirm/);
	});
});
