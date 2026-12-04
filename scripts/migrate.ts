/**
 * `npm run migrate`: applies pending Drizzle migrations, after showing exactly
 * where and what. Replaces `drizzle-kit push`.
 *
 *   npm run migrate              # show target + pending, confirm, apply
 *   npm run migrate -- --status  # show target + pending, change nothing
 *
 * Refuses when the database isn't baselined, is ahead of this branch, or when
 * Drizzle would silently skip a migration (see migrationPlan.ts). Any database
 * that isn't on localhost needs its port typed back before anything runs.
 * All pending migrations run in one transaction (Drizzle's migrator), under an
 * advisory lock so two people can't run it at once.
 */
import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import {
	MIGRATIONS_DIR,
	MIGRATIONS_TABLE,
	planMigrations,
	readMigrations,
	riskyStatements,
	type AppliedRow
} from '../src/lib/server/database/migrationPlan';

const LOCK = 'dental-staff-app:migrate';
const statusOnly = process.argv.includes('--status');

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;

async function main(): Promise<number> {
	const url = process.env.DATABASE_URL;
	if (!url) {
		console.error(red('DATABASE_URL is not set.'));
		return 1;
	}
	const target = new URL(url);
	const local = ['localhost', '127.0.0.1', '::1'].includes(target.hostname);
	const port = target.port || '5432';
	const database = target.pathname.replace(/^\//, '');

	console.log(
		`\n${bold('Target')}  ${target.hostname}:${port}/${database}  (user ${decodeURIComponent(target.username)})\n`
	);

	const client = new pg.Client({
		connectionString: url,
		ssl: local ? undefined : { rejectUnauthorized: false }
	});
	await client.connect();
	try {
		const exists = await client.query<{ t: string | null }>(
			`select to_regclass('${MIGRATIONS_TABLE}') as t`
		);
		const applied = exists.rows[0]?.t
			? (await client.query<AppliedRow>(`select hash, created_at from ${MIGRATIONS_TABLE}`)).rows
			: null;

		const journal = readMigrations(MIGRATIONS_DIR);
		const plan = planMigrations(journal, applied);

		if (plan.kind === 'not-baselined') {
			console.log(
				red('Not baselined:') + ` ${MIGRATIONS_TABLE} is ${applied ? 'empty' : 'missing'}.`
			);
			console.log(
				'This database was managed with `drizzle-kit push`. Baseline it first (docs/SCRIPTS.md → "Migrations"):'
			);
			console.log('  1. npm run db:drift    → must report no changes (answer No to any prompt)');
			console.log('  2. run db-scripts/baseline-drizzle-migrations.sql against this database');
			return 1;
		}

		const appliedCount = applied?.length ?? 0;
		console.log(`${bold('Applied')} ${appliedCount} of ${journal.length} on this branch`);

		if (plan.kind === 'ready' && plan.edited.length) {
			console.log(
				yellow(
					`\nEdited after applying (hash changed; not re-run): ${plan.edited.map((m) => m.tag).join(', ')}`
				)
			);
		}

		console.log(`\n${bold('Pending')} ${plan.pending.length}`);
		let risky = 0;
		for (const m of plan.pending) {
			const flags = riskyStatements(m);
			risky += flags.length;
			console.log(
				`  ${m.tag}  (${m.statements.length} statement${m.statements.length === 1 ? '' : 's'})`
			);
			for (const f of flags) {
				console.log(yellow(`    ⚠ ${f.why}: `) + f.statement.split('\n')[0]!.slice(0, 140));
			}
		}

		if (plan.kind === 'refused') {
			console.log(red('\nRefusing:'));
			for (const r of plan.reasons) console.log(red(`  - ${r}`));
			return 1;
		}
		if (plan.pending.length === 0) {
			console.log(green('\nUp to date.'));
			return 0;
		}
		if (statusOnly) return 0;

		if (risky) {
			console.log(
				yellow(
					`\n${risky} statement(s) above change or remove existing structure or data. Read the SQL before going on.`
				)
			);
		}

		const rl = createInterface({ input: process.stdin, output: process.stdout });
		try {
			if (!local) {
				if (!process.stdin.isTTY) {
					console.log(red('Remote database: run this from an interactive terminal.'));
					return 1;
				}
				const typed = await rl.question(
					`\nType the port of the target (${bold(port)}) to apply ${plan.pending.length} migration(s): `
				);
				if (typed.trim() !== port) {
					console.log('Cancelled. Nothing changed.');
					return 1;
				}
			} else {
				const typed = await rl.question(
					`\nApply ${plan.pending.length} migration(s) to localhost? [y/N] `
				);
				if (typed.trim().toLowerCase() !== 'y') {
					console.log('Cancelled. Nothing changed.');
					return 1;
				}
			}
		} finally {
			rl.close();
		}

		const lock = await client.query<{ ok: boolean }>(
			'select pg_try_advisory_lock(hashtext($1)) as ok',
			[LOCK]
		);
		if (!lock.rows[0]?.ok) {
			console.log(red('Someone else is migrating this database right now. Nothing changed.'));
			return 1;
		}
		try {
			await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
		} finally {
			await client.query('select pg_advisory_unlock(hashtext($1))', [LOCK]);
		}

		const after = (
			await client.query<AppliedRow>(`select hash, created_at from ${MIGRATIONS_TABLE}`)
		).rows;
		const check = planMigrations(journal, after);
		if (check.kind !== 'ready' || check.pending.length) {
			console.log(
				red(
					'Applied, but the result does not match the journal. Check `npm run migrate -- --status`.'
				)
			);
			return 1;
		}
		console.log(
			green(
				`\nApplied ${plan.pending.length} migration(s). ${after.length} of ${journal.length} applied.`
			)
		);
		return 0;
	} finally {
		await client.end();
	}
}

main().then(
	(code) => process.exit(code),
	(err) => {
		console.error(
			red('\nFailed. If it failed while applying, the whole run was rolled back (one transaction).')
		);
		console.error(err);
		process.exit(1);
	}
);
