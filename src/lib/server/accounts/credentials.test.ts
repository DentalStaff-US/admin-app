// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { APIError } from 'better-auth/api';
import { accountTable } from '$lib/server/database/schemas/auth';
import { createCredentialAccount } from './credentials';
import { changePassword } from './changePassword';

describe('createCredentialAccount', () => {
	it('writes the credential row Better Auth signs in with', async () => {
		const values = vi.fn(async () => {});
		const insert = vi.fn(() => ({ values }));
		await createCredentialAccount({ insert } as never, 'user-1', '$argon2id$hash');
		expect(insert).toHaveBeenCalledWith(accountTable);
		expect(values).toHaveBeenCalledWith(
			expect.objectContaining({ userId: 'user-1', accountId: 'user-1', providerId: 'credential', password: '$argon2id$hash' })
		);
	});
});

describe('changePassword (through Better Auth, not users.password)', () => {
	const headers = new Headers({ cookie: 'x' });

	it('passes the session headers and keeps other sessions signed in', async () => {
		const api = { changePassword: vi.fn(async () => ({})) };
		expect(await changePassword(api, headers, 'old-pass-1', 'new-pass-1')).toEqual({ ok: true });
		expect(api.changePassword).toHaveBeenCalledWith({
			headers,
			body: { currentPassword: 'old-pass-1', newPassword: 'new-pass-1', revokeOtherSessions: false }
		});
	});

	it.each([
		['INVALID_PASSWORD', 'invalid-current'],
		['PASSWORD_TOO_SHORT', 'length'],
		['PASSWORD_TOO_LONG', 'length'],
		['SOMETHING_ELSE', 'failed']
	] as const)('maps Better Auth %s to %s', async (code, reason) => {
		const api = { changePassword: vi.fn(async () => Promise.reject(new APIError('BAD_REQUEST', { code, message: code }))) };
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await changePassword(api, headers, 'a', 'b')).toEqual({ ok: false, reason });
		spy.mockRestore();
	});

	it('an unexpected error is a failure, not a success', async () => {
		const api = { changePassword: vi.fn(async () => Promise.reject(new Error('db down'))) };
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await changePassword(api, headers, 'a', 'b')).toEqual({ ok: false, reason: 'failed' });
		spy.mockRestore();
	});
});
