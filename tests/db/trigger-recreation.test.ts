/**
 * Procedure for a migration that recreates a table concerned by the triggers (src/db/README.md).
 *
 * drizzle-kit recreates a table as `__new_<table>`, copy, drop, rename. Without the procedure, the
 * triggers of the recreated table are silently dropped with it, and a trigger of another table that
 * reads it makes the rename fail. With the procedure, every trigger comes back identical.
 *
 * The recreation below follows drizzle-kit's steps with the current definition of the table, foreign
 * keys disabled at connection level, as the 5.5 runner will do.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import { loadEngine, migratedDatabase, migrationStatements, rows, scalar, uuid } from './support/database';
import {
  closeVersion,
  insertGoal,
  insertReading,
  insertReminder,
  insertSadaqa,
  insertVersion,
  pointGoal,
  runRaw,
  seedReferences,
} from './support/trigger-sql';
import { TABLES_WITH_TRIGGERS, TRIGGERS, triggersToRecreate } from './support/triggers';

let SQL: SqlJsStatic;

beforeAll(async () => {
  SQL = await loadEngine();
});

/** Definitions of the triggers, as written in the migration. */
const DEFINITIONS = Object.fromEntries(
  migrationStatements('0001_integrity_triggers.sql')
    .map((s) => s.replace(/^(\s*--[^\n]*\n)+/, '').trim())
    .map((s) => [/CREATE TRIGGER `(\w+)`/.exec(s)![1], s])
);

/** A migrated database with rows in every table concerned. */
function populated(): Database {
  const { raw } = migratedDatabase(SQL);
  seedReferences(raw);
  runRaw(raw, [
    insertGoal(uuid(10), uuid(11)),
    insertVersion(uuid(11), uuid(10), '2026-11-02'),
    insertReminder(uuid(20), uuid(10), 1),
  ]);
  runRaw(raw, [closeVersion(uuid(11), '2026-11-08'), pointGoal(uuid(10), uuid(12)), insertVersion(uuid(12), uuid(10), '2026-11-09')]);
  runRaw(raw, [insertSadaqa(uuid(60), 'XAF'), insertReading(uuid(50), [1, 1, 3, 10])]);
  return raw;
}

const triggers = (raw: Database) =>
  Object.fromEntries(rows(raw, `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).map((r) => [r.name, r.sql]));
const tableRows = (raw: Database, table: string) => rows(raw, `SELECT * FROM "${table}" ORDER BY 1`);

/** drizzle-kit's recreation of `table`, with its current definition and indexes. */
function recreate(raw: Database, table: string) {
  const ddl = String(scalar(raw, `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [table]));
  const indexes = rows(raw, `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = '${table}' AND sql IS NOT NULL`);
  raw.exec(ddl.replace(/^CREATE TABLE `\w+`/, `CREATE TABLE \`__new_${table}\``));
  raw.exec(`INSERT INTO \`__new_${table}\` SELECT * FROM \`${table}\``);
  raw.exec(`DROP TABLE \`${table}\``);
  raw.exec(`ALTER TABLE \`__new_${table}\` RENAME TO \`${table}\``);
  for (const index of indexes) raw.exec(String(index.sql));
}

/** Runs a migration body as the migrator does: one transaction, foreign keys off at connection level. */
function migrateWith(raw: Database, body: () => void) {
  raw.exec('PRAGMA foreign_keys = OFF');
  raw.exec('BEGIN');
  try {
    body();
    raw.exec('COMMIT');
  } catch (error) {
    raw.exec('ROLLBACK');
    throw error;
  } finally {
    raw.exec('PRAGMA foreign_keys = ON');
  }
}

describe('the documented dependencies are those of the installed SQL', () => {
  it('every table concerned is listed, and only those', () => {
    const concerned = [...new Set(TRIGGERS.flatMap((t) => [t.table, ...t.reads]))].sort();
    expect([...TABLES_WITH_TRIGGERS].sort()).toEqual(concerned);
  });

  it.each(TABLES_WITH_TRIGGERS)('%s: the triggers to recreate are exactly those that use it', (table) => {
    const raw = populated();
    try {
      const users = rows(raw, `SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger'`)
        .filter((t) => t.tbl_name === table || String(t.sql).includes(`\`${table}\``))
        .map((t) => String(t.name));
      expect([...triggersToRecreate(table)].sort()).toEqual(users.sort());
    } finally {
      raw.close();
    }
  });
});

describe.each(TABLES_WITH_TRIGGERS)('recreating %s', (table) => {
  it('without the procedure, the migration fails or loses triggers silently', () => {
    const raw = populated();
    try {
      let failure: string | null = null;
      try {
        migrateWith(raw, () => recreate(raw, table));
      } catch (error) {
        failure = (error as Error).message;
      }
      const lost = TRIGGERS.map((t) => t.name).filter((name) => !(name in triggers(raw)));
      if (failure === null) {
        // Only possible when no other trigger reads the table: its own triggers are gone.
        expect(lost).toEqual(TRIGGERS.filter((t) => t.table === table).map((t) => t.name));
        expect(lost.length).toBeGreaterThan(0);
      } else {
        expect(failure).toMatch(new RegExp(`^error in trigger \\w+: no such table: main\\.${table}$`));
        expect(lost).toEqual([]);
      }
    } finally {
      raw.close();
    }
  });

  it('with the procedure, every trigger comes back identical and the data is intact', () => {
    const raw = populated();
    try {
      const before = { triggers: triggers(raw), rows: tableRows(raw, table) };
      const toRecreate = triggersToRecreate(table);
      migrateWith(raw, () => {
        for (const name of toRecreate) raw.exec(`DROP TRIGGER IF EXISTS \`${name}\``);
        recreate(raw, table);
        for (const name of toRecreate) raw.exec(DEFINITIONS[name]);
      });
      expect(triggers(raw)).toEqual(before.triggers);
      expect(Object.keys(triggers(raw))).toHaveLength(TRIGGERS.length);
      expect(tableRows(raw, table)).toEqual(before.rows);
      expect(rows(raw, 'PRAGMA foreign_key_check')).toEqual([]);
      expect(scalar(raw, 'PRAGMA integrity_check')).toBe('ok');
      const deferred = rows(raw, `SELECT sql FROM sqlite_master WHERE name IN ('goals', 'goal_versions')`)
        .map((r) => (String(r.sql).match(/DEFERRABLE INITIALLY DEFERRED/g) ?? []).length);
      expect(deferred).toEqual([1, 1]);
    } finally {
      raw.close();
    }
  });
});
