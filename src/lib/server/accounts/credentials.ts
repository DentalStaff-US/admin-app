/**
 * Email/password sign-in lives in Better Auth's `account` table (provider
 * `credential`), NOT in users.password, since the Better Auth cutover
 * (2026-06-14). users.password is a legacy column nothing signs in with.
 *
 * Anything that creates a user with a password must also create this row, or
 * the user can never sign in with it.
 */
import { accountTable } from '$lib/server/database/schemas/auth';
import type db from '$lib/server/database/drizzle';

type Executor = Pick<typeof db, 'insert'>;

/** The `credential` account Better Auth checks at sign-in. `accountId` is the user id, as Better Auth writes it. */
export async function createCredentialAccount(executor: Executor, userId: string, passwordHash: string): Promise<void> {
	const now = new Date();
	await executor.insert(accountTable).values({
		id: crypto.randomUUID(),
		accountId: userId,
		providerId: 'credential',
		userId,
		password: passwordHash,
		createdAt: now,
		updatedAt: now
	});
}
