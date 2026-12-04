/**
 * `npm run db:baseline`: writes db-scripts/baseline-drizzle-migrations.sql, which
 * marks every migration on this branch as applied. For a database kept current
 * with `drizzle-kit push`, run once (by hand) after `npm run db:drift` shows no
 * changes. Touches no database itself.
 */
import { writeFileSync } from 'node:fs';
import { baselineSql, readMigrations } from '../src/lib/server/database/migrationPlan';

const OUT = 'db-scripts/baseline-drizzle-migrations.sql';
const journal = readMigrations();
writeFileSync(OUT, baselineSql(journal, new Date()));
console.log(
	`Wrote ${OUT}: ${journal.length} migrations through ${journal[journal.length - 1]!.tag}`
);
