/**
 * What `npm run migrate` would do to a database, worked out before it does it.
 *
 * Drizzle's migrator (drizzle-orm/pg-core/dialect.js) reads only the NEWEST row
 * of drizzle.__drizzle_migrations and runs every journal entry whose `when` is
 * later. So it silently skips a migration that is older than the newest applied
 * one (a hotfix merged after staging moved on), and it never notices a database
 * that is ahead of the checked-out branch. This module finds both, so the runner
 * can refuse instead.
 *
 * Pure apart from readMigrations(); scripts/migrate.ts and scripts/db-baseline.ts
 * do the I/O.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MIGRATIONS_DIR = 'src/lib/server/database/migrations';
export const MIGRATIONS_TABLE = 'drizzle.__drizzle_migrations';

export type Migration = {
	idx: number;
	tag: string;
	/** Journal `when`; Drizzle stores it as created_at. */
	when: number;
	/** sha256 of the whole file, exactly as Drizzle computes it. */
	hash: string;
	statements: string[];
};

export type AppliedRow = { hash: string; created_at: number | string };

/** Reads the journal and files the same way drizzle-orm's readMigrationFiles does. */
export function readMigrations(dir = MIGRATIONS_DIR): Migration[] {
	const journal = JSON.parse(readFileSync(join(dir, 'meta/_journal.json'), 'utf8')) as {
		entries: { idx: number; tag: string; when: number }[];
	};
	return journal.entries.map((e) => {
		const sql = readFileSync(join(dir, `${e.tag}.sql`)).toString();
		return { idx: e.idx, tag: e.tag, when: e.when, ...parseMigration(sql) };
	});
}

export function parseMigration(sql: string): { hash: string; statements: string[] } {
	return {
		hash: createHash('sha256').update(sql).digest('hex'),
		statements: sql
			.split('--> statement-breakpoint')
			.map((s) => s.trim())
			.filter(Boolean)
	};
}

export type Plan =
	| { kind: 'not-baselined' }
	| {
			kind: 'ready';
			/** Journal entries newer than the newest applied row: what Drizzle will run, in order. */
			pending: Migration[];
			/** Applied rows whose file now hashes differently (an applied migration was edited). */
			edited: Migration[];
	  }
	| {
			kind: 'refused';
			reasons: string[];
			pending: Migration[];
	  };

/**
 * @param applied null when drizzle.__drizzle_migrations does not exist.
 */
export function planMigrations(journal: Migration[], applied: AppliedRow[] | null): Plan {
	if (applied === null || applied.length === 0) return { kind: 'not-baselined' };

	const reasons: string[] = [];
	for (let i = 1; i < journal.length; i++) {
		if (journal[i]!.when <= journal[i - 1]!.when) {
			reasons.push(
				`Journal out of order: ${journal[i]!.tag} is not newer than ${journal[i - 1]!.tag}. ` +
					'Drizzle would skip it. Regenerate it so it sorts last.'
			);
		}
	}

	const appliedAt = new Map(applied.map((r) => [Number(r.created_at), r.hash]));
	const newest = Math.max(...appliedAt.keys());
	const byWhen = new Map(journal.map((m) => [m.when, m]));

	const unknown = [...appliedAt.keys()].filter((w) => !byWhen.has(w)).sort((a, b) => a - b);
	if (unknown.length) {
		reasons.push(
			`The database has ${unknown.length} migration(s) this branch doesn't (created_at ${unknown.join(', ')}). ` +
				'Check out the branch that has them (usually after merging staging/prod into this one).'
		);
	}

	const skipped = journal.filter((m) => m.when <= newest && !appliedAt.has(m.when));
	if (skipped.length) {
		reasons.push(
			`Drizzle would silently skip ${skipped.map((m) => m.tag).join(', ')}: ` +
				'older than the newest applied migration but never applied. Apply them by hand, or regenerate them so they sort last.'
		);
	}

	const pending = journal.filter((m) => m.when > newest);
	const edited = journal.filter((m) => appliedAt.has(m.when) && appliedAt.get(m.when) !== m.hash);

	return reasons.length
		? { kind: 'refused', reasons, pending }
		: { kind: 'ready', pending, edited };
}

/**
 * Statements worth a second look before they run on prod: anything that drops,
 * renames, retypes, tightens or rewrites existing data. Expand → switch → contract.
 */
const RISKY: [RegExp, string][] = [
	[/\bDROP\s+(TABLE|COLUMN|TYPE|SCHEMA|VIEW|INDEX|CONSTRAINT)\b/i, 'drops'],
	[/\bRENAME\b/i, 'renames'],
	[/\bALTER\s+COLUMN\b[\s\S]*\b(SET\s+DATA\s+)?TYPE\b/i, 'changes a column type'],
	[/\bSET\s+NOT\s+NULL\b/i, 'adds NOT NULL'],
	[/\bTRUNCATE\b/i, 'truncates'],
	[/^\s*(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\b/i, 'writes data'],
	[
		/\bADD\s+COLUMN\b(?=[\s\S]*\bNOT\s+NULL\b)(?![\s\S]*\bDEFAULT\b)/i,
		'adds a NOT NULL column with no default'
	]
];

export function riskyStatements(m: Migration): { statement: string; why: string }[] {
	const out: { statement: string; why: string }[] = [];
	for (const statement of m.statements) {
		const hit = RISKY.find(([re]) => re.test(statement));
		if (hit) out.push({ statement, why: hit[1] });
	}
	return out;
}

/**
 * SQL that marks every migration in `journal` as applied, for a database whose
 * schema already matches (it was kept current with `drizzle-kit push`).
 * Idempotent: rows already present (by created_at) are left alone.
 */
export function baselineSql(journal: Migration[], generatedAt: Date): string {
	const last = journal[journal.length - 1];
	if (!last) throw new Error('Empty journal');
	const values = journal
		.map((m, i) => `\t('${m.hash}', ${m.when})${i < journal.length - 1 ? ',' : ''} -- ${m.tag}`)
		.join('\n');
	return `-- Baseline for ${MIGRATIONS_TABLE}: marks ${journal.length} migrations (through ${last.tag}) as applied.
-- Generated by \`npm run db:baseline\` on ${generatedAt.toISOString().slice(0, 10)}. Do not edit; regenerate.
--
-- Run ONCE per database, and only after \`npm run db:drift\` against that database
-- reports no changes (the schema already equals the migrations). Safe to re-run.
-- It creates the table Drizzle's migrator uses and inserts rows; it changes no app data.

BEGIN;

CREATE SCHEMA IF NOT EXISTS drizzle;

CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
	id SERIAL PRIMARY KEY,
	hash text NOT NULL,
	created_at bigint
);

INSERT INTO ${MIGRATIONS_TABLE} (hash, created_at)
SELECT v.hash, v.created_at
FROM (VALUES
${values}
) AS v(hash, created_at)
WHERE NOT EXISTS (SELECT 1 FROM ${MIGRATIONS_TABLE} m WHERE m.created_at = v.created_at)
ORDER BY v.created_at;

COMMIT;

-- Expect: rows = ${journal.length}, newest = ${last.when} (${last.tag})
SELECT count(*) AS rows, max(created_at) AS newest FROM ${MIGRATIONS_TABLE};
`;
}
