/**
 * Permission overrides: authorization rules that live in data (owner's
 * decision, 2026-12-03).
 *
 * The permission catalogue and each role's DEFAULT grants stay in code
 * (platform-api `platform/authz`), because routes enforce permissions by name.
 * These tables hold the changes people make on top:
 *
 * - role_permission_overrides: a GRANT or REVOKE for every user with a role.
 *   client_id NULL = platform-wide, set by SUPERADMINs (for ADMIN, and the
 *   default for every practice's staff roles). client_id set = one practice's
 *   own rule for its staff roles, set by that practice.
 * - user_permission_overrides: a GRANT or REVOKE for one user, optionally
 *   until a date (e.g. an ADMIN allowed to read messages for an investigation).
 *
 * Effective permissions = role defaults → platform role overrides → practice
 * role overrides → user overrides, capped by what the editor may grant
 * (SUPERADMIN is never reduced; role management is never grantable to ADMIN;
 * a practice can only grant practice permissions). Resolved and enforced by
 * platform-api; this app does not read these tables yet.
 *
 * `permission` and `role_key` are text, not enums: the catalogue is code, and
 * a name the code no longer knows is ignored rather than breaking a migration.
 */
import { sql } from 'drizzle-orm';
import { pgTable, pgEnum, text, timestamp, uuid, uniqueIndex } from 'drizzle-orm/pg-core';
import { userTable } from './auth';
import { clientProfileTable } from './client';

export const permissionEffectEnum = pgEnum('permission_effect', ['GRANT', 'REVOKE']);

export const rolePermissionOverrideTable = pgTable(
	'role_permission_overrides',
	{
		id: uuid('id').notNull().defaultRandom().primaryKey(),
		/** NULL = platform-wide; otherwise the practice (client_profiles.id) this rule belongs to. */
		clientId: text('client_id').references(() => clientProfileTable.id, { onDelete: 'cascade' }),
		/** The grant key: ADMIN, CLIENT_ADMIN, CLIENT_MANAGER, CLIENT_EMPLOYEE (never SUPERADMIN). */
		roleKey: text('role_key').notNull(),
		permission: text('permission').notNull(),
		effect: permissionEffectEnum('effect').notNull(),
		reason: text('reason'),
		updatedBy: text('updated_by').references(() => userTable.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow()
	},
	(t) => [
		// One rule per (role, permission) platform-wide, and per practice.
		uniqueIndex('role_permission_overrides_platform_idx')
			.on(t.roleKey, t.permission)
			.where(sql`${t.clientId} is null`),
		uniqueIndex('role_permission_overrides_practice_idx')
			.on(t.clientId, t.roleKey, t.permission)
			.where(sql`${t.clientId} is not null`)
	]
);

export const userPermissionOverrideTable = pgTable(
	'user_permission_overrides',
	{
		id: uuid('id').notNull().defaultRandom().primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => userTable.id, { onDelete: 'cascade' }),
		permission: text('permission').notNull(),
		effect: permissionEffectEnum('effect').notNull(),
		reason: text('reason'),
		/** NULL = until removed. An expired row is ignored (and may be pruned). */
		expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
		grantedBy: text('granted_by').references(() => userTable.id, { onDelete: 'set null' }),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow()
	},
	(t) => [
		// Also serves "every override for this user" (user_id is its leading column).
		uniqueIndex('user_permission_overrides_user_permission_idx').on(t.userId, t.permission)
	]
);

export type RolePermissionOverrideRow = typeof rolePermissionOverrideTable.$inferSelect;
export type UserPermissionOverrideRow = typeof userPermissionOverrideTable.$inferSelect;
