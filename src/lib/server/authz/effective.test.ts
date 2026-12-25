// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/api', () => ({ api: vi.fn(), unwrap: vi.fn() }));

const { CACHE_MS, forgetAdminPermissions, loadAdminPermissions } = await import('./effective');

const event = (role: string, id = 'a1') => ({ locals: { user: { id, role } } }) as never;

beforeEach(() => forgetAdminPermissions());

describe('loadAdminPermissions', () => {
	it('reads the API’s names back into this app’s, for ADMINs only', async () => {
		const fetch = vi.fn(async () => ['postings.manage', 'invoices.void', 'me.read']);
		expect(await loadAdminPermissions(event('ADMIN'), { fetch })).toEqual(['requisitions.manage', 'invoices.void']);
		expect(await loadAdminPermissions(event('SUPERADMIN'), { fetch })).toBeNull();
		expect(await loadAdminPermissions(event('CLIENT'), { fetch })).toBeNull();
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it('caches per user, then asks again', async () => {
		let now = 0;
		const fetch = vi.fn(async () => ['postings.manage']);
		await loadAdminPermissions(event('ADMIN'), { fetch, now: () => now });
		now = CACHE_MS - 1;
		await loadAdminPermissions(event('ADMIN'), { fetch, now: () => now });
		expect(fetch).toHaveBeenCalledTimes(1);
		now = CACHE_MS;
		await loadAdminPermissions(event('ADMIN'), { fetch, now: () => now });
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('forgetting a user makes the next page ask again', async () => {
		const fetch = vi.fn(async () => ['postings.manage']);
		await loadAdminPermissions(event('ADMIN'), { fetch, now: () => 0 });
		forgetAdminPermissions('a1');
		await loadAdminPermissions(event('ADMIN'), { fetch, now: () => 1 });
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('returns null when the API fails, so can() uses the defaults', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const fetch = vi.fn(async () => {
			throw new Error('ECONNREFUSED');
		});
		expect(await loadAdminPermissions(event('ADMIN'), { fetch })).toBeNull();
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});
});
