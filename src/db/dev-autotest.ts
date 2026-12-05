/**
 * Development self-test of the NOUR database (decision D3: shown only in `__DEV__`). It reads the open
 * database and checks what only a real device can prove: the SHA-256 written by expo-crypto under
 * Hermes equals the one Node computes, the two migrations are recorded, `foreign_keys` is ON and the
 * journal mode is DELETE (decision D1).
 *
 * It imports no driver: it runs on any Drizzle synchronous database, sql.js in the tests.
 */
import { sql } from 'drizzle-orm';

import type { NourDatabase } from './client.types';

/**
 * The migrations of the bundle, as the Drizzle Node migrator records them: `when` of the journal and
 * SHA-256 of the file. `tests/db/dev-autotest.test.ts` checks them against the files.
 */
export const REFERENCE_MIGRATIONS = Object.freeze([
  Object.freeze({
    id: 1,
    tag: '0000_init',
    when: 1794178697733,
    sha256: '8857f086402de0cac4050edf8b742c17e4297200e6f81102f9d7b4232453ccc9',
  }),
  Object.freeze({
    id: 2,
    tag: '0001_integrity_triggers',
    when: 1794191276166,
    sha256: '7cb709b020ffab1a1da94b1ee54cee6977b3559e6bc88c2eb09c6b1460c10a37',
  }),
]);

export type AutotestCheck = { readonly label: string; readonly ok: boolean; readonly value: string };

export type AutotestJournalRow = {
  readonly id: unknown;
  readonly hash: unknown;
  readonly created_at: unknown;
};

export type AutotestReport = {
  readonly ok: boolean;
  readonly sqliteVersion: string;
  readonly journal: readonly AutotestJournalRow[];
  readonly checks: readonly AutotestCheck[];
};

const shown = (value: unknown) => (typeof value === 'string' ? value : `${String(value)} (${typeof value})`);

/** Runs the checks. Never throws: a failed reading is a failed check. */
export function runDatabaseAutotest(database: NourDatabase): AutotestReport {
  const checks: AutotestCheck[] = [];
  const read = <T>(label: string, query: string): T[] | null => {
    try {
      return database.all<T>(sql.raw(query));
    } catch (error) {
      checks.push({ label, ok: false, value: `reading failed: ${String(error)}` });
      return null;
    }
  };

  const version = read<{ version: unknown }>('SQLite version', 'SELECT sqlite_version() AS version');
  const sqliteVersion = version?.[0] ? String(version[0].version) : 'unknown';

  const foreignKeys = read<{ foreign_keys: unknown }>('foreign_keys', 'PRAGMA foreign_keys');
  if (foreignKeys) {
    const value = foreignKeys[0]?.foreign_keys;
    checks.push({ label: 'foreign_keys = 1', ok: value === 1, value: shown(value) });
  }

  const journalMode = read<{ journal_mode: unknown }>('journal_mode', 'PRAGMA journal_mode');
  if (journalMode) {
    const value = journalMode[0]?.journal_mode;
    checks.push({ label: 'journal_mode = delete', ok: typeof value === 'string' && value.toLowerCase() === 'delete', value: shown(value) });
  }

  const journal =
    read<AutotestJournalRow>('Migration journal', 'SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY id') ?? [];
  checks.push({
    label: `${REFERENCE_MIGRATIONS.length} migrations recorded`,
    ok: journal.length === REFERENCE_MIGRATIONS.length,
    value: String(journal.length),
  });
  for (const reference of REFERENCE_MIGRATIONS) {
    const row = journal[reference.id - 1];
    checks.push({
      label: `${reference.tag}: id ${reference.id}`,
      ok: row?.id === reference.id,
      value: shown(row?.id),
    });
    checks.push({
      label: `${reference.tag}: created_at = when (a number)`,
      ok: row?.created_at === reference.when,
      value: shown(row?.created_at),
    });
    checks.push({
      label: `${reference.tag}: SHA-256 = Node reference`,
      ok: row?.hash === reference.sha256,
      value: shown(row?.hash),
    });
  }

  return Object.freeze({
    ok: checks.every((check) => check.ok),
    sqliteVersion,
    journal: Object.freeze([...journal]),
    checks: Object.freeze(checks),
  });
}
