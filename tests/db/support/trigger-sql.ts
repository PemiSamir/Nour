/**
 * SQL statements and assertions shared by the trigger suites. Statements are plain SQL strings, so
 * that the same operation runs both in a raw SQLite transaction and in a Drizzle transaction.
 *
 * Currencies and surahs inserted here are test fixtures, not reference data. Their values are the
 * real ones: XAF has no decimals, CAD and EUR two; surahs 1 to 4 have 7, 286, 200 and 176 ayahs.
 */
import { sql } from 'drizzle-orm';
import type { Database } from 'sql.js';

import { inTransaction, isAutocommit, rows, scalar, T0, uuid, type NourDb, type Row } from './database';
import { triggerMessage } from './triggers';

export const DHIKR_ID = uuid(1);

export function seedReferences(raw: Database) {
  raw.run(`INSERT INTO currencies (code, minor_unit) VALUES ('XAF', 0), ('CAD', 2), ('EUR', 2)`);
  raw.run(`INSERT INTO quran_surahs (number, ayah_count) VALUES (1, 7), (2, 286), (3, 200), (4, 176)`);
  raw.run(`INSERT INTO dhikrs (id, name, created_at, updated_at) VALUES ('${DHIKR_ID}', 'Dhikr', ${T0}, ${T0})`);
}

const q = (value: string | null) => (value === null ? 'NULL' : `'${value}'`);

export const insertGoal = (id: string, versionId: string, columns: Record<string, string | number | null> = {}) => {
  const row: Record<string, string | number | null> = {
    id, title: 'Goal', activity: 'dhikr', metric: 'sessions', status: 'active', current_version_id: versionId,
    created_at: T0, updated_at: T0, ...columns,
  };
  const values = Object.values(row).map((v) => (typeof v === 'number' ? String(v) : q(v)));
  return `INSERT INTO goals (${Object.keys(row).join(', ')}) VALUES (${values.join(', ')})`;
};

export const insertVersion = (id: string, goalId: string, from: string, period = 'weekly', target = 3) =>
  `INSERT INTO goal_versions (id, goal_id, period, target_value, effective_from, open_ref, created_at, updated_at)
   VALUES ('${id}', '${goalId}', '${period}', ${target}, '${from}', '${id}', ${T0}, ${T0})`;

export const closeVersion = (id: string, to: string) =>
  `UPDATE goal_versions SET effective_to = '${to}', open_ref = NULL, updated_at = ${T0} WHERE id = '${id}'`;

export const deleteVersion = (id: string) => `DELETE FROM goal_versions WHERE id = '${id}'`;

export const pointGoal = (goalId: string, versionId: string) =>
  `UPDATE goals SET current_version_id = '${versionId}', updated_at = ${T0} WHERE id = '${goalId}'`;

export const archiveGoal = (goalId: string, at = T0) =>
  `UPDATE goals SET status = 'archived', archived_at = ${at}, current_version_id = NULL, updated_at = ${at} WHERE id = '${goalId}'`;

export const reactivateGoal = (goalId: string, versionId: string) =>
  `UPDATE goals SET status = 'active', archived_at = NULL, current_version_id = '${versionId}', updated_at = ${T0} WHERE id = '${goalId}'`;

export const insertReminder = (id: string, goalId: string, enabled: 0 | 1 = 1) =>
  `INSERT INTO goal_reminders (id, goal_id, kind, time_of_day_min, is_enabled, created_at, updated_at)
   VALUES ('${id}', '${goalId}', 'fixed_time', 1260, ${enabled}, ${T0}, ${T0})`;

export const setReminderEnabled = (id: string, enabled: 0 | 1) =>
  `UPDATE goal_reminders SET is_enabled = ${enabled} WHERE id = '${id}'`;

type Range = [startSurah: number | null, startAyah: number | null, endSurah: number | null, endAyah: number | null];

export const insertReading = (id: string, [startSurah, startAyah, endSurah, endAyah]: Range) => {
  const n = (v: number | null) => (v === null ? 'NULL' : String(v));
  return `INSERT INTO quran_readings (id, mode, start_page, end_page, start_surah, start_ayah, end_surah, end_ayah,
            occurred_at, local_date, time_zone, utc_offset_min, created_at, updated_at)
          VALUES ('${id}', 'reading', 1, 2, ${n(startSurah)}, ${n(startAyah)}, ${n(endSurah)}, ${n(endAyah)},
            ${T0}, '2026-11-08', 'Europe/Paris', 60, ${T0}, ${T0})`;
};

export const insertSadaqa = (id: string, currency: string) =>
  `INSERT INTO sadaqas (id, kind, amount_minor, currency, occurred_at, local_date, time_zone, utc_offset_min, created_at, updated_at)
   VALUES ('${id}', 'money', 5000, '${currency}', ${T0}, '2026-11-08', 'Europe/Paris', 60, ${T0}, ${T0})`;

/** Every row of every table, to prove that a refused transaction changed nothing. */
export function snapshotAll(raw: Database): Record<string, Row[]> {
  const tables = rows(raw, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name`);
  return Object.fromEntries(tables.map(({ name }) => [String(name), rows(raw, `SELECT * FROM "${String(name)}" ORDER BY 1`)]));
}

export const isHealthy = (raw: Database) =>
  rows(raw, 'PRAGMA foreign_key_check').length === 0 && scalar(raw, 'PRAGMA integrity_check') === 'ok';

/** Runs the statements in one raw SQLite transaction, rolled back if one fails. */
export const runRaw = (raw: Database, statements: readonly string[]) =>
  inTransaction(raw, () => {
    for (const statement of statements) raw.run(statement);
  });

/** Runs the statements in one Drizzle transaction. */
export const runDrizzle = (db: NourDb, statements: readonly string[]) =>
  db.transaction((tx) => {
    for (const statement of statements) tx.run(sql.raw(statement));
  });

/** Message of the error, or of its SQLite cause when Drizzle wrapped it. */
const messageOf = (error: unknown) => {
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error ? cause.message : error instanceof Error ? error.message : String(error);
};

/**
 * Expects `run` to be refused with the exact message of `trigger`, every table unchanged afterwards
 * and no transaction left open on the connection.
 */
export function expectRefusedBy(raw: Database, trigger: string, run: () => void) {
  const before = snapshotAll(raw);
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect(messageOf(caught)).toBe(triggerMessage(trigger));
  expect(snapshotAll(raw)).toEqual(before);
  expect(isAutocommit(raw)).toBe(true);
}

/** Expects `run` to commit and the database to stay healthy. */
export function expectAccepted(raw: Database, run: () => void) {
  run();
  expect(isAutocommit(raw)).toBe(true);
  expect(isHealthy(raw)).toBe(true);
}
