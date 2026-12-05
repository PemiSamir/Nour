/**
 * The development self-test (`src/db/dev-autotest.ts`), on sql.js databases migrated by the NOUR runner.
 */
import { drizzle } from 'drizzle-orm/sql-js';
import type { SqlJsStatic } from 'sql.js';

import type { NourDatabase } from '@/db/client.types';
import { REFERENCE_MIGRATIONS, runDatabaseAutotest } from '@/db/dev-autotest';
import * as schema from '@/db/schema';

import { loadEngine, migrationFile } from './support/database';
import { nourMigratedDatabase } from './support/nour-database';

type Hash = { update(data: string, encoding: 'utf8'): Hash; digest(encoding: 'hex'): string };
const nodeCrypto = jest.requireActual<{ createHash(algorithm: 'sha256'): Hash }>('crypto');

let SQL: SqlJsStatic;
beforeAll(async () => {
  SQL = await loadEngine();
});

it('the reference migrations are the journal entries, with the SHA-256 Node computes on the files', () => {
  const journal = JSON.parse(migrationFile('meta/_journal.json')) as { entries: { idx: number; tag: string; when: number }[] };
  expect(REFERENCE_MIGRATIONS).toEqual(
    journal.entries.map(({ idx, tag, when }) => ({
      id: idx + 1,
      tag,
      when,
      sha256: nodeCrypto.createHash('sha256').update(migrationFile(`${tag}.sql`), 'utf8').digest('hex'),
    }))
  );
});

it('on a database migrated by the runner: every check passes', async () => {
  const { raw, db } = await nourMigratedDatabase(SQL);
  try {
    const report = runDatabaseAutotest(db as unknown as NourDatabase);
    expect(report.sqliteVersion).toMatch(/^3\.\d+\.\d+$/);
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.checks).toHaveLength(9);
    expect(report.ok).toBe(true);
    expect(report.journal).toHaveLength(2);
    expect(report.checks.find((check) => check.label === '0000_init: SHA-256 = Node reference')?.ok).toBe(true);
  } finally {
    raw.close();
  }
});

it('never throws: on an empty database, the journal reading fails and the checks fail', () => {
  const raw = new SQL.Database();
  raw.run('PRAGMA journal_mode = memory');
  try {
    const report = runDatabaseAutotest(drizzle(raw, { schema }) as unknown as NourDatabase);
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.label === 'Migration journal')?.value).toMatch(/reading failed/);
    expect(report.checks.find((check) => check.label === '2 migrations recorded')).toMatchObject({ ok: false, value: '0' });
    expect(report.checks.find((check) => check.label === 'journal_mode = delete')).toMatchObject({ ok: false, value: 'memory' });
  } finally {
    raw.close();
  }
});
