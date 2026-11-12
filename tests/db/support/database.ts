/**
 * Test databases, in memory with sql.js, from the same `drizzle/` folder as the app:
 * - `migratedDatabase`: every migration, applied by the Drizzle migrator. This is the app's schema.
 * - `initialSchemaDatabase`: `0000_init.sql` alone, without the triggers of 0001. It checks the
 *   CHECK, foreign keys and indexes of the initial migration independently of the triggers.
 * Foreign keys are enabled after the migration, as the 5.5 runner will.
 *
 * Jest runs from the project root, so the migrations folder is resolved from there.
 */
import { drizzle, type SQLJsDatabase } from 'drizzle-orm/sql-js';
import { migrate } from 'drizzle-orm/sql-js/migrator';
import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';

import * as schema from '@/db/schema';

export const MIGRATIONS_FOLDER = 'drizzle';

export type Row = Record<string, SqlValue>;
export type NourDb = SQLJsDatabase<typeof schema>;

let engine: Promise<SqlJsStatic> | undefined;

export const loadEngine = () => (engine ??= initSqlJs());

export function migratedDatabase(SQL: SqlJsStatic): { raw: Database; db: NourDb } {
  const raw = new SQL.Database();
  const db = drizzle(raw, { schema });
  migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  raw.exec('PRAGMA foreign_keys = ON');
  return { raw, db };
}

/** Node file reading, without depending on Node type definitions, which the project does not install. */
const nodeFs = jest.requireActual<{ readFileSync(file: string, encoding: 'utf8'): string }>('fs');

/** Text of a file of the migrations folder. */
export const migrationFile = (file: string) => nodeFs.readFileSync(`${MIGRATIONS_FOLDER}/${file}`, 'utf8');

/** Statements of a migration file, split as the Drizzle migrators split them. */
export const migrationStatements = (file: string) => migrationFile(file).split('--> statement-breakpoint');

/** The schema of `0000_init.sql` alone: no trigger, no later migration, no migrations journal. */
export function initialSchemaDatabase(SQL: SqlJsStatic): { raw: Database; db: NourDb } {
  const raw = new SQL.Database();
  for (const statement of migrationStatements('0000_init.sql')) raw.run(statement);
  raw.exec('PRAGMA foreign_keys = ON');
  return { raw, db: drizzle(raw, { schema }) };
}

/**
 * Pins SQLite's `date('now', 'localtime')` on `day`, independently of the real date. sql.js reads
 * the clock through `Date.now`, pinned here at 12:00 UTC. Fails if the machine's time zone moves
 * that instant to another local day. Undo with `jest.restoreAllMocks()`.
 */
export function pinToday(raw: Database, day: string) {
  const [year, month, date] = day.split('-').map(Number);
  jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(year, month - 1, date, 12, 0));
  const seen = scalar(raw, `SELECT date('now', 'localtime')`);
  if (seen !== day) throw new Error(`SQLite sees ${String(seen)} instead of the pinned day ${day}`);
}

export const scalar = (raw: Database, sql: string, params: SqlValue[] = []): SqlValue => {
  const statement = raw.prepare(sql);
  try {
    statement.bind(params);
    return statement.step() ? statement.get()[0] : null;
  } finally {
    statement.free();
  }
};

export const rows = (raw: Database, sql: string): Row[] => {
  const [result] = raw.exec(sql);
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(result.columns.map((c, i) => [c, values[i]])));
};

export const count = (raw: Database, table: string) => Number(scalar(raw, `SELECT count(*) FROM "${table}"`));

export function insertRow(raw: Database, table: string, row: Row) {
  const columns = Object.keys(row);
  raw.run(
    `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(row)
  );
}

/** Runs statements in one transaction and rolls back whatever is left open when one fails. */
export function inTransaction(raw: Database, body: () => void) {
  raw.exec('BEGIN');
  try {
    body();
    raw.exec('COMMIT');
  } catch (error) {
    try {
      raw.exec('ROLLBACK');
    } catch {
      // SQLite already ended the transaction.
    }
    throw error;
  }
}

/** True when no transaction is open on the connection. */
export function isAutocommit(raw: Database) {
  try {
    raw.exec('BEGIN; ROLLBACK;');
    return true;
  } catch {
    return false;
  }
}

/** Deterministic UUID-shaped identifiers. */
export const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Sunday 8 November 2026, 12:00 UTC, 13:00 in Paris. */
export const T0 = Date.UTC(2026, 10, 8, 12, 0);
export const META = { created_at: T0, updated_at: T0 };
export const PARIS = { time_zone: 'Europe/Paris', utc_offset_min: 60 };

/** Message of the error, or of its SQLite cause when Drizzle wrapped it. */
export function sqliteMessage(error: unknown): string {
  const cause = (error as { cause?: unknown }).cause;
  const source = cause instanceof Error ? cause : error;
  return source instanceof Error ? source.message : String(source);
}
