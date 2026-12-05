/**
 * `drizzle/migrations.js` as the app imports it: through Babel, whose inline-import plugin replaces
 * each `.sql` import with the file content (babel.config.js). Jest uses the same Babel configuration
 * as Metro, so this suite checks what the bundle will contain.
 *
 * inline-import does not tell the transform cache about the `.sql` files: after editing one, a stale
 * cache would serve the old SQL. The equality with the files on disk below fails in that case.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import migrations from '../../drizzle/migrations';
import { loadEngine, migratedDatabase, migrationFile, rows } from './support/database';
import { TRIGGERS } from './support/triggers';

type Journal = { entries: { idx: number; tag: string }[] };

const bundle = migrations as { journal: Journal; migrations: Record<string, unknown> };
const journal = JSON.parse(migrationFile('meta/_journal.json')) as Journal;
const key = (idx: number) => `m${String(idx).padStart(4, '0')}`;

let SQL: SqlJsStatic;

beforeAll(async () => {
  SQL = await loadEngine();
});

describe('the imported migrations module', () => {
  it('exposes the journal of drizzle/meta/_journal.json', () => {
    expect(bundle.journal).toEqual(journal);
  });

  it('holds one SQL string per journal entry, under its m<idx> key, and nothing else', () => {
    expect(Object.keys(bundle.migrations)).toEqual(journal.entries.map((e) => key(e.idx)));
    for (const value of Object.values(bundle.migrations)) expect(typeof value).toBe('string');
  });

  it.each(journal.entries.map((e) => [e.tag, e.idx] as const))('%s is inlined exactly as the file on disk', (tag, idx) => {
    const inlined = bundle.migrations[key(idx)] as string;
    expect(inlined.length).toBeGreaterThan(0);
    expect(inlined).toBe(migrationFile(`${tag}.sql`));
  });

  it('keeps the content that matters: the deferred keys of 0000 and the triggers of 0001', () => {
    const [m0000, m0001] = [bundle.migrations.m0000, bundle.migrations.m0001] as string[];
    expect(m0000.match(/DEFERRABLE INITIALLY DEFERRED/g)).toHaveLength(2);
    expect(m0001.match(/CREATE TRIGGER/g)).toHaveLength(TRIGGERS.length);
  });
});

describe('the imported SQL builds the schema of the Drizzle migrator', () => {
  /** Applies the imported strings as the Expo driver does: one prepared statement per block. */
  function fromImportedSql(): Database {
    const raw = new SQL.Database();
    for (const entry of journal.entries) {
      for (const block of (bundle.migrations[key(entry.idx)] as string).split('--> statement-breakpoint')) {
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

  const schema = (raw: Database) =>
    rows(raw, `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE tbl_name <> '__drizzle_migrations' ORDER BY type, name`);

  it('same tables, indexes and triggers', () => {
    const imported = fromImportedSql();
    const { raw } = migratedDatabase(SQL);
    try {
      expect(schema(imported)).toEqual(schema(raw));
    } finally {
      imported.close();
      raw.close();
    }
  });
});
