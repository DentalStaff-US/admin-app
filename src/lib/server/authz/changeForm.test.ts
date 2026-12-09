// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { endOfDay, parseChangeForm } from './changeForm';

const form = (fields: Record<string, string>) => {
	const f = new FormData();
	for (const [k, v] of Object.entries(fields)) f.set(k, v);
	return f;
};
const now = new Date('2026-12-04T12:00:00Z');

describe('parseChangeForm', () => {
	it('reads a rule change', () => {
		expect(parseChangeForm(form({ permission: 'invoices.void', effect: 'GRANT', reason: '  Month-end cover ' }))).toEqual({
			ok: true,
			change: { permission: 'invoices.void', effect: 'GRANT', reason: 'Month-end cover', expiresAt: null }
		});
	});

	it('refuses a bad permission or effect', () => {
		expect(parseChangeForm(form({ permission: 'DROP TABLE', effect: 'GRANT' })).ok).toBe(false);
		expect(parseChangeForm(form({ permission: 'invoices.void', effect: 'MAYBE' })).ok).toBe(false);
	});

	it('turns an end date into the end of that day, only for personal overrides', () => {
		const withExpiry = parseChangeForm(form({ permission: 'inbox.monitor', effect: 'GRANT', expiresOn: '2026-12-31' }), { withExpiry: true, now });
		expect(withExpiry).toMatchObject({ ok: true, change: { expiresAt: endOfDay('2026-12-31') } });
		expect(endOfDay('2026-12-31')).toBe('2027-01-01T04:59:59.999Z');
		const rule = parseChangeForm(form({ permission: 'inbox.monitor', effect: 'GRANT', expiresOn: '2026-12-31' }), { now });
		expect(rule).toMatchObject({ ok: true, change: { expiresAt: null } });
	});

	it('refuses a past end date, and ignores one when going back to the default', () => {
		expect(parseChangeForm(form({ permission: 'inbox.monitor', effect: 'GRANT', expiresOn: '2026-12-01' }), { withExpiry: true, now }).ok).toBe(false);
		expect(parseChangeForm(form({ permission: 'inbox.monitor', effect: 'DEFAULT', expiresOn: '2026-12-01' }), { withExpiry: true, now })).toMatchObject({ ok: true, change: { expiresAt: null } });
	});
});
