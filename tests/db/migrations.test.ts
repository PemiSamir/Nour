/**
 * The migrations folder as the app runner reads it.
 *
 * - The Drizzle migrators apply migrations by timestamp and skip silently any migration dated before
 *   the last one applied: the journal must stay in order (src/db/README.md).
 * - The Expo runner gets the SQL through `drizzle/migrations.js`, which must import every migration.
 * - The Expo driver prepares each statement block with `prepareSync`, which compiles the first
 *   statement only: every block must hold exactly one statement. sql.js `prepare` behaves the same
 *   way, which lets this suite run the migrations exactly as Expo will.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import { loadEngine, migratedDatabase, migrationFile, migrationStatements, rows, scalar } from './support/database';
import { TRIGGERS } from './support/triggers';

type JournalEntry = { idx: number; when: number; tag: string; breakpoints: boolean };

const journal = JSON.parse(migrationFile('meta/_journal.json')) as { entries: JournalEntry[] };

let SQL: SqlJsStatic;

beforeAll(async () => {
  SQL = await loadEngine();
});

/** Applies the migrations as the Expo runner does: one prepared statement per block. */
function expoStyleDatabase(): Database {
  const raw = new SQL.Database();
  for (const entry of journal.entries) {
    for (const block of migrationStatements(`${entry.tag}.sql`)) {
      if (block.trim() === '') continue;
      const statement = raw.prepare(block);
      try {
        statement.step();
      } finally {
        statement.free();
      }
    }
  }
  return raw;
}

const schemaObjects = (raw: Database) =>
  rows(raw, `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name <> '__drizzle_migrations' ORDER BY type, name`);

describe('journal', () => {
  it('lists 0000_init then 0001_integrity_triggers, indexed in order, with breakpoints', () => {
    expect(journal.entries.map((e) => [e.idx, e.tag, e.breakpoints])).toEqual([
      [0, '0000_init', true],
      [1, '0001_integrity_triggers', true],
    ]);
  });

  it('timestamps strictly increase: no migration would be skipped', () => {
    const whens = journal.entries.map((e) => e.when);
    expect(whens.every((when, i) => i === 0 || when > whens[i - 1])).toBe(true);
  });

  it('every migration has a snapshot', () => {
    for (const entry of journal.entries) {
      const snapshot = JSON.parse(migrationFile(`meta/${entry.tag.slice(0, 4)}_snapshot.json`)) as { dialect: string };
      expect(snapshot.dialect).toBe('sqlite');
    }
  });
});

describe('migrations.js, read by the Expo runner', () => {
  const source = migrationFile('migrations.js');

  it('imports and exports every migration of the journal, under its m<idx> key', () => {
    const imports = [...source.matchAll(/^import (m\d{4}) from '\.\/([\w-]+)\.sql';$/gm)].map((m) => [m[1], m[2]]);
    expect(imports).toEqual(journal.entries.map((e) => [`m${String(e.idx).padStart(4, '0')}`, e.tag]));
    const exported = /migrations: \{([^}]*)\}/.exec(source)?.[1].split(',').map((k) => k.trim()).filter(Boolean);
    expect(exported).toEqual(imports.map(([key]) => key));
  });

  it('is normalized: no trailing whitespace, a single final newline', () => {
    expect(source).not.toMatch(/[ \t]+$/m);
    expect(source.endsWith('\n')).toBe(true);
    expect(source.endsWith('\n\n')).toBe(false);
  });
});

describe('the Expo runner executes every statement', () => {
  it('a block of two statements would lose the second one: the emulation is faithful', () => {
    const raw = new SQL.Database();
    const statement = raw.prepare('CREATE TABLE a (x); CREATE TABLE b (y);');
    statement.step();
    statement.free();
    expect(rows(raw, `SELECT name FROM sqlite_master`).map((r) => r.name)).toEqual(['a']);
    raw.close();
  });

  it('0001 holds one trigger per block, and the Expo-style run installs all 20', () => {
    const blocks = migrationStatements('0001_integrity_triggers.sql');
    expect(blocks).toHaveLength(TRIGGERS.length);
    const raw = expoStyleDatabase();
    try {
      expect(rows(raw, `SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid`).map((r) => r.name)).toEqual(
        TRIGGERS.map((t) => t.name)
      );
    } finally {
      raw.close();
    }
  });

  it('the Expo-style run builds exactly the schema of the Drizzle migrator', () => {
    const expo = expoStyleDatabase();
    const { raw } = migratedDatabase(SQL);
    try {
      expect(schemaObjects(expo)).toEqual(schemaObjects(raw));
      expect(scalar(expo, `SELECT count(*) FROM sqlite_master WHERE type = 'table'`)).toBe(14);
      expo.exec('PRAGMA foreign_keys = ON');
      expect(rows(expo, 'PRAGMA foreign_key_check')).toEqual([]);
      expect(scalar(expo, 'PRAGMA integrity_check')).toBe('ok');
    } finally {
      expo.close();
      raw.close();
    }
  });
});

describe('0000_init stays as committed', () => {
  it('keeps exactly its two deferred circular foreign keys, each after its patch comment', () => {
    const sql = migrationFile('0000_init.sql');
    expect(sql.match(/DEFERRABLE INITIALLY DEFERRED/g)).toHaveLength(2);
    expect(sql.match(/-- NOUR manual patch: deferred circular foreign key, see src\/db\/README\.md\n\tFOREIGN KEY [^\n]*DEFERRABLE INITIALLY DEFERRED,/g)).toHaveLength(2);
    expect(sql).not.toMatch(/CREATE TRIGGER/);
  });
});
