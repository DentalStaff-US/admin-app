import { describe, expect, it } from 'vitest';
import { recordHref } from './recordHref';

const admin = { isAdmin: true };
const practice = { isAdmin: false };

describe('recordHref', () => {
	it('links practices and professionals for admins only (both pages are admin-only)', () => {
		expect(recordHref.practice(admin, 'cp-1')).toBe('/clients/cp-1');
		expect(recordHref.practice(practice, 'cp-1')).toBeNull();
		expect(recordHref.professional(admin, 'cand-1')).toBe('/professionals/cand-1');
		expect(recordHref.professional(practice, 'cand-1')).toBeNull();
	});

	it("sends admins to the practice's location page and practices to their own", () => {
		expect(recordHref.location(admin, { clientId: 'cp-1', locationId: 'loc-1' })).toBe('/clients/cp-1/locations/loc-1');
		expect(recordHref.location(admin, { locationId: 'loc-1' })).toBeNull();
		expect(recordHref.location(practice, { locationId: 'loc-1' })).toBe('/locations/loc-1');
	});

	it('needs every id, and respects canOpen for invoices', () => {
		expect(recordHref.requisition(65)).toBe('/requisitions/65');
		expect(recordHref.requisition(null)).toBeNull();
		expect(recordHref.workday(65, undefined)).toBeNull();
		expect(recordHref.workday(65, 'rd-1')).toBe('/requisitions/65/workday/rd-1');
		expect(recordHref.invoice('inv-1', false)).toBeNull();
		expect(recordHref.invoice('inv-1')).toBe('/invoices/inv-1');
	});

	it('maps audit entities whose id is the page id', () => {
		expect(recordHref.entity(admin, 'INVOICES', 'inv-1')).toBe('/invoices/inv-1');
		expect(recordHref.entity(admin, 'USERS', 'u-1')).toBe('/admin/menu/users/u-1');
		expect(recordHref.entity(practice, 'USERS', 'u-1')).toBeNull();
		expect(recordHref.entity(admin, 'RECURRENCE_DAYS', 'rd-1')).toBeNull();
	});
});
