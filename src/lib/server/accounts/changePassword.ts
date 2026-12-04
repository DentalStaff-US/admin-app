/**
 * Change a signed-in user's password through Better Auth, which checks the
 * current password against the `account` table (where sign-in reads it) and
 * stores the new hash there. Never write users.password for this: sign-in
 * doesn't read it (see credentials.ts).
 */
import { APIError } from 'better-auth/api';

export type ChangePasswordApi = {
	changePassword(input: {
		headers: Headers;
		body: { currentPassword: string; newPassword: string; revokeOtherSessions?: boolean };
	}): Promise<unknown>;
};

export type ChangePasswordResult = { ok: true } | { ok: false; reason: 'invalid-current' | 'length' | 'failed' };

export async function changePassword(
	api: ChangePasswordApi,
	headers: Headers,
	currentPassword: string,
	newPassword: string
): Promise<ChangePasswordResult> {
	try {
		// Other sessions stay signed in: same behaviour as before this moved to Better Auth.
		await api.changePassword({ headers, body: { currentPassword, newPassword, revokeOtherSessions: false } });
		return { ok: true };
	} catch (e) {
		const code = e instanceof APIError ? (e.body as { code?: string } | undefined)?.code : undefined;
		if (code === 'INVALID_PASSWORD') return { ok: false, reason: 'invalid-current' };
		if (code === 'PASSWORD_TOO_SHORT' || code === 'PASSWORD_TOO_LONG') return { ok: false, reason: 'length' };
		console.error('changePassword failed', e);
		return { ok: false, reason: 'failed' };
	}
}
