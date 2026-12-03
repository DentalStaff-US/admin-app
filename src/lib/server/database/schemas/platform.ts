/**
 * Platform plumbing for platform-api: safe retries and durable side effects.
 *
 * Declared here because this app owns the schema of the shared DB until the
 * API's sprint 8. Written and read only by platform-api (`platform/idempotency`,
 * `platform/outbox`); this app does not use them. Ship the declaration to every
 * branch that runs `drizzle-kit push`, or push will offer to drop the tables.
 */
import { pgTable, pgEnum, text, timestamp, integer, jsonb, uuid, index, uniqueIndex } from 'drizzle-orm/pg-core';

/* -------------------------------------------------------------------------- */
/* idempotency_keys — one row per (caller, Idempotency-Key)                   */
/* -------------------------------------------------------------------------- */

export const idempotencyStatusEnum = pgEnum('idempotency_status', ['IN_PROGRESS', 'COMPLETED']);

/**
 * A retried write with the same key gets the stored response instead of
 * running twice; the same key with a different request is refused (409).
 * Rows expire after 24 hours and are pruned by platform-api.
 */
export const idempotencyKeyTable = pgTable(
	'idempotency_keys',
	{
		id: uuid('id').notNull().defaultRandom().primaryKey(),
		/** users.id of the caller, or `service:<name>` for cron/internal callers. */
		principal: text('principal').notNull(),
		key: text('key').notNull(),
		/** The API operation (operationId), so one key can't be replayed on another endpoint. */
		operation: text('operation').notNull(),
		/** sha256 of method + path + body: same key, different request → 409. */
		requestHash: text('request_hash').notNull(),
		status: idempotencyStatusEnum('status').notNull().default('IN_PROGRESS'),
		responseStatus: integer('response_status'),
		responseBody: jsonb('response_body'),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
		expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull()
	},
	(t) => [
		uniqueIndex('idempotency_keys_principal_key_idx').on(t.principal, t.key),
		index('idempotency_keys_expires_idx').on(t.expiresAt)
	]
);

/* -------------------------------------------------------------------------- */
/* outbox_events — side effects that must survive a crash                     */
/* -------------------------------------------------------------------------- */

export const outboxStatusEnum = pgEnum('outbox_status', ['PENDING', 'DONE', 'DEAD']);

/**
 * Written in the SAME transaction as the change that causes it (an invoice
 * created → "send invoice email"), then delivered by platform-api's drain loop
 * under an advisory lock. PENDING includes retries (attempts, available_at);
 * DEAD means it gave up and needs a person.
 */
export const outboxEventTable = pgTable(
	'outbox_events',
	{
		id: uuid('id').notNull().defaultRandom().primaryKey(),
		topic: text('topic').notNull(),
		payload: jsonb('payload').notNull().default({}),
		status: outboxStatusEnum('status').notNull().default('PENDING'),
		attempts: integer('attempts').notNull().default(0),
		/** Not delivered before this time (backoff after a failure). */
		availableAt: timestamp('available_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		lastError: text('last_error'),
		/** Optional producer key: the same logical event is only ever queued once. */
		dedupeKey: text('dedupe_key'),
		requestId: text('request_id'),
		createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
		processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' })
	},
	(t) => [
		index('outbox_events_due_idx').on(t.status, t.availableAt),
		uniqueIndex('outbox_events_dedupe_idx').on(t.dedupeKey)
	]
);

export type IdempotencyKeyRow = typeof idempotencyKeyTable.$inferSelect;
export type OutboxEventRow = typeof outboxEventTable.$inferSelect;
