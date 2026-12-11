import { asc, eq, or, type SQL } from 'drizzle-orm';
import db from '$lib/server/database/drizzle';
import { userInviteTable, userTable } from '$lib/server/database/schemas/auth';
import type { NewUser, UpdateUser, NewUserInvite } from '$lib/server/database/schemas/auth';
import { clientCompanyTable, clientProfileTable, clientStaffProfileTable } from '../schemas/client';
import { recordAction, type AuditActor } from '$lib/server/audit/audit';

export const getUserByEmail = async (email: string) => {
	const user = await db.select().from(userTable).where(eq(userTable.email, email));
	if (user.length === 0) {
		return null;
	} else {
		return user[0];
	}
};

export const getUserByToken = async (token: string) => {
	const user = await db.select().from(userTable).where(eq(userTable.token, token));
	if (user.length === 0) {
		return null;
	} else {
		return user[0];
	}
};

/** A save changes the login email when it carries one that differs (case counts: it's what they sign in with). */
export function emailChanged(before: string | null | undefined, after: string | null | undefined): boolean {
	return after !== undefined && after !== null && after !== before;
}

/**
 * Update a user row. When the patch changes the login email, the old and new
 * address and who made the change go to action_history in the same transaction,
 * so a save can't land without its record. `where` narrows the update (the
 * admin edit only touches staff rows). `actor` defaults to the signed-in user;
 * JWT endpoints pass theirs.
 */
export async function updateUserRecordingEmail(
	id: string,
	user: UpdateUser,
	opts: { actor?: AuditActor | string | null; where?: SQL } = {}
) {
	const where = opts.where ?? eq(userTable.id, id);
	if (user.email === undefined || user.email === null) {
		const [row] = await db.update(userTable).set(user).where(where).returning();
		return row ?? null;
	}
	return db.transaction(async (tx) => {
		const [current] = await tx
			.select({ email: userTable.email })
			.from(userTable)
			.where(eq(userTable.id, id))
			.for('update');
		const [row] = await tx.update(userTable).set(user).where(where).returning();
		if (row && current && emailChanged(current.email, user.email)) {
			await recordAction({
				entityType: 'USERS',
				entityId: id,
				action: 'UPDATE',
				actor: opts.actor,
				before: { email: current.email },
				after: { email: row.email },
				metadata: { field: 'email' },
				tx
			});
		}
		return row ?? null;
	});
}

export const updateUser = async (id: string, user: UpdateUser, opts: { actor?: AuditActor | string | null } = {}) =>
	updateUserRecordingEmail(id, user, opts);

export const createUser = async (values: NewUser, tx?: any) => {
	try {
		const query = tx || db; // Use transaction if provided, otherwise use db

		const [user] = await query.insert(userTable).values(values).returning();

		return user;
	} catch (err) {
		console.log(err);
		throw new Error(`Error creating new user: ${err}`);
	}
};

export const getUserById = async (userId: string) => {
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	const { password, ...rest } = userTable;
	try {
		const user = await db
			.select({ user: { ...rest } })
			.from(userTable)
			.where(eq(userTable.id, userId))
			.limit(1);

		return user[0] || null;
	} catch (err) {
		console.log(err);
	}
};

export async function getUsersInCompany(companyId: string) {
	try {
		const users = await db
			.select({
				id: userTable.id,
				email: userTable.email,
				firstName: userTable.firstName,
				lastName: userTable.lastName,
				avatarUrl: userTable.avatarUrl
			})
			.from(userTable)
			.leftJoin(clientStaffProfileTable, eq(clientStaffProfileTable.userId, userTable.id))
			.leftJoin(clientProfileTable, eq(clientProfileTable.id, clientStaffProfileTable.clientId))
			.where(eq(clientStaffProfileTable.companyId, companyId))
			.orderBy(asc(userTable.firstName));

		return users;
	} catch (err) {
		console.log(err);
		return [];
	}
}
