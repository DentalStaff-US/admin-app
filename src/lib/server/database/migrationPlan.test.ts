import { describe, expect, it } from 'vitest';
import {
	baselineSql,
	parseMigration,
	planMigrations,
	readMigrations,
	riskyStatements,
	type Migration
} from './migrationPlan';

function mig(idx: number, when: number, sql = `CREATE TABLE t${idx} (id int);`): Migration {
	return { idx, tag: `000${idx}_m`, when, ...parseMigration(sql) };
}
const row = (m: Migration) => ({ hash: m.hash, created_at: String(m.when) });

describe('planMigrations', () => {
	const a = mig(0, 100);
	const b = mig(1, 200);
	const c = mig(2, 300);

	it('is not baselined without rows', () => {
		expect(planMigrations([a, b], null).kind).toBe('not-baselined');
		expect(planMigrations([a, b], []).kind).toBe('not-baselined');
	});

	it('lists what Drizzle will run: entries newer than the newest applied row', () => {
		const plan = planMigrations([a, b, c], [row(a)]);
		expect(plan.kind).toBe('ready');
		if (plan.kind === 'ready') expect(plan.pending.map((m) => m.tag)).toEqual([b.tag, c.tag]);
	});

	it('is up to date when everything is applied', () => {
		const plan = planMigrations([a, b], [row(a), row(b)]);
		expect(plan).toEqual({ kind: 'ready', pending: [], edited: [] });
	});

	it('refuses when the database is ahead of the branch (a migration this branch lacks)', () => {
		const plan = planMigrations([a, b], [row(a), row(b), row(c)]);
		expect(plan.kind).toBe('refused');
		if (plan.kind === 'refused') expect(plan.reasons[0]).toMatch(/300/);
	});

	it('refuses a migration Drizzle would silently skip (older than the newest applied)', () => {
		// The hotfix case: c reached the DB first, b was merged later with an older timestamp.
		const plan = planMigrations([a, b, c], [row(a), row(c)]);
		expect(plan.kind).toBe('refused');
		if (plan.kind === 'refused') expect(plan.reasons.join()).toContain(b.tag);
	});

	it('refuses an out-of-order journal', () => {
		const late = mig(3, 150);
		const plan = planMigrations([a, b, late], [row(a)]);
		expect(plan.kind).toBe('refused');
		if (plan.kind === 'refused') expect(plan.reasons.join()).toMatch(/out of order/);
	});

	it('reports applied migrations whose file was edited, without refusing', () => {
		const edited = { ...b, hash: 'different' };
		const plan = planMigrations([a, edited], [row(a), row(b)]);
		expect(plan.kind).toBe('ready');
		if (plan.kind === 'ready') expect(plan.edited.map((m) => m.tag)).toEqual([b.tag]);
	});
});

describe('riskyStatements', () => {
	const flags = (sql: string) => riskyStatements(mig(9, 1, sql)).map((f) => f.why);

	it('passes additive changes', () => {
		expect(flags('CREATE TABLE "x" ("id" uuid PRIMARY KEY NOT NULL, "a" text);')).toEqual([]);
		expect(flags('ALTER TABLE "x" ADD COLUMN "b" text;')).toEqual([]);
		expect(flags('ALTER TABLE "x" ADD COLUMN "c" boolean DEFAULT false NOT NULL;')).toEqual([]);
		expect(flags('CREATE INDEX "i" ON "x" USING btree ("a");')).toEqual([]);
		expect(
			flags(
				'ALTER TABLE "x" ADD CONSTRAINT "fk" FOREIGN KEY ("a") REFERENCES "y"("id") ON DELETE cascade ON UPDATE no action;'
			)
		).toEqual([]);
		expect(flags('ALTER TYPE "public"."s" ADD VALUE \'NEW\';')).toEqual([]);
	});

	it('flags destructive and data-touching statements', () => {
		expect(flags('ALTER TABLE "x" DROP COLUMN "a";')).toEqual(['drops']);
		expect(flags('DROP TABLE "x" CASCADE;')).toEqual(['drops']);
		expect(flags('ALTER TABLE "x" RENAME COLUMN "a" TO "b";')).toEqual(['renames']);
		expect(flags('ALTER TABLE "x" ALTER COLUMN "a" SET DATA TYPE integer;')).toEqual([
			'changes a column type'
		]);
		expect(flags('ALTER TABLE "x" ALTER COLUMN "a" SET NOT NULL;')).toEqual(['adds NOT NULL']);
		expect(flags('ALTER TABLE "x" ADD COLUMN "d" text NOT NULL;')).toEqual([
			'adds a NOT NULL column with no default'
		]);
		expect(flags('UPDATE "x" SET "a" = 1;')).toEqual(['writes data']);
		expect(flags('DELETE FROM "x";')).toEqual(['writes data']);
	});
});

describe('the real migrations folder', () => {
	const journal = readMigrations();

	it('is in order, so Drizzle never skips one', () => {
		const plan = planMigrations(journal, [row(journal[0]!)]);
		expect(plan.kind).toBe('ready');
	});

	it('baselines to exactly the journal', () => {
		const sql = baselineSql(journal, new Date('2026-12-03'));
		for (const m of journal) expect(sql).toContain(`('${m.hash}', ${m.when})`);
		// Every VALUES row but the last ends with a comma before its comment.
		const rows = sql.split('\n').filter((l) => l.startsWith("\t('"));
		expect(rows).toHaveLength(journal.length);
		expect(rows.slice(0, -1).every((l) => /\), -- /.test(l))).toBe(true);
		expect(rows.at(-1)).toMatch(/\) -- /);
	});
});
