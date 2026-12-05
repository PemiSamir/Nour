/**
 * The NOUR migration runner (`src/db/migrations/runner.ts`), on real sql.js connections.
 *
 * - The reference is the Drizzle Node migrator (`migratedDatabase`), on a distinct database: only the
 *   functional schema (tables, indexes, triggers) is compared, not the internal journals.
 * - Faults are injected by an instrumented executor, which records every call and can make one throw
 *   or return another value; everything else runs on the real connection.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import migrations from '../../drizzle/migrations';
import type { MigrationOutcome, MigrationSqlExecutor, SqlValue } from '@/db/migrations/contracts';
import { MigrationError, type MigrationErrorCategory } from '@/db/migrations/errors';
import { RUNNER_SQL, runMigrations, sqliteExcerpt } from '@/db/migrations/runner';
import { createNourDatabaseSession, quarantineMotive } from '@/db/session';

import { isAutocommit, loadEngine, migratedDatabase, migrationFile, rows, scalar } from './support/database';
import { functionalSchema, nodeSha256, nourMigratedDatabase, runNour } from './support/nour-database';
import { connectionFactory, isClosed, sqlJsExecutor } from './support/sqljs-session';

let SQL: SqlJsStatic;

beforeAll(async () => {
  SQL = await loadEngine();
});

const opened: Database[] = [];
afterEach(() => {
  for (const raw of opened.splice(0)) {
    try {
      raw.close();
    } catch {
      // already closed
    }
  }
});

function newDatabase(): Database {
  const raw = new SQL.Database();
  opened.push(raw);
  return raw;
}

// ---------------------------------------------------------------------------------------------------
// Bundles

type Bundle = { journal: { entries: Record<string, unknown>[] } & Record<string, unknown>; migrations: Record<string, unknown> };
const real = migrations as unknown as Bundle;
const key = (idx: number) => `m${String(idx).padStart(4, '0')}`;

/** The real bundle with its first `count` migrations only. */
const realPrefix = (count: number): Bundle => ({
  journal: { ...real.journal, entries: real.journal.entries.slice(0, count) },
  migrations: Object.fromEntries(Object.entries(real.migrations).slice(0, count)),
});

/** The real bundle, with one more block at the end of migration `idx`. */
const realWithExtraBlock = (idx: number, block: string): Bundle => ({
  journal: real.journal,
  migrations: { ...real.migrations, [key(idx)]: `${real.migrations[key(idx)] as string}\n--> statement-breakpoint\n${block}` },
});

/** A synthetic bundle, one migration per SQL text. */
const bundleOf = (...sqls: string[]): Bundle => ({
  journal: { entries: sqls.map((_, idx) => ({ idx, when: 1000 + idx, tag: `000${idx}_t`, breakpoints: true })) },
  migrations: Object.fromEntries(sqls.map((sql, idx) => [key(idx), sql])),
});

const REAL_BLOCKS = [34, 20];
const ALREADY_EXISTS = 'CREATE TABLE "goals" (x INTEGER);';

// ---------------------------------------------------------------------------------------------------
// Instrumented executor

type Call = { readonly op: 'run' | 'all' | 'isInTransaction'; readonly sql?: string; readonly params?: readonly SqlValue[] };
type Action = { throw: unknown } | { return: unknown } | undefined;
/** Decides the fate of a call; `n` counts the previous calls with the same `op` and `sql`. */
type Hook = (call: Call, n: number) => Action;

function instrumented(inner: MigrationSqlExecutor, hook: Hook = () => undefined) {
  const calls: Call[] = [];
  /** Errors thrown by the real connection, in order. */
  const thrown: unknown[] = [];
  const counts = new Map<string, number>();
  function exec<T>(call: Call, realCall: () => T): T {
    calls.push(call);
    const id = `${call.op}:${call.sql ?? ''}`;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    const action = hook(call, n);
    if (action && 'throw' in action) throw action.throw;
    if (action && 'return' in action) return action.return as T;
    try {
      return realCall();
    } catch (error) {
      thrown.push(error);
      throw error;
    }
  }
  const executor: MigrationSqlExecutor = {
    run: (sql, params) => exec({ op: 'run', sql, ...(params ? { params } : {}) }, () => inner.run(sql, params)),
    all: (sql, params) => exec({ op: 'all', sql, ...(params ? { params } : {}) }, () => inner.all(sql, params)),
    isInTransaction: () => exec({ op: 'isInTransaction' }, () => inner.isInTransaction()),
  };
  /** The calls as short labels: runner statements by name, migration blocks as `block`. */
  const runnerNames = new Map<string, string>(Object.entries(RUNNER_SQL).map(([name, sql]) => [sql, name]));
  const trace = () =>
    calls.map((c) => (c.op === 'isInTransaction' ? 'isInTransaction' : (runnerNames.get(c.sql ?? '') ?? 'block')));
  return { executor, calls, thrown, trace };
}

/** Throws `error` on the `nth` call (from 0) with this `op` and `sql`. */
const failOn =
  (op: Call['op'], sql: string | undefined, error: unknown, nth = 0): Hook =>
  (call, n) =>
    call.op === op && call.sql === sql && n === nth ? { throw: error } : undefined;

/** Returns `value` instead of running the `nth` call with this `op` and `sql`. */
const answerOn =
  (op: Call['op'], sql: string | undefined, value: unknown, nth = 0): Hook =>
  (call, n) =>
    call.op === op && call.sql === sql && n === nth ? { return: value } : undefined;

const hooks =
  (...list: Hook[]): Hook =>
  (call, n) => {
    for (const hook of list) {
      const action = hook(call, n);
      if (action) return action;
    }
    return undefined;
  };

async function run(raw: Database, bundle: unknown = migrations, hook?: Hook) {
  const probe = instrumented(sqlJsExecutor(raw), hook);
  const outcome = await runMigrations({ bundle, executor: probe.executor, sha256: nodeSha256 });
  return { outcome, ...probe };
}

// ---------------------------------------------------------------------------------------------------
// Observations on the real connection

const foreignKeys = (raw: Database) => Number(scalar(raw, 'PRAGMA foreign_keys'));
const objectCount = (raw: Database) => Number(scalar(raw, "SELECT count(*) FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'"));
const journalRows = (raw: Database) => rows(raw, 'SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY id');
const hasJournal = (raw: Database) => Number(scalar(raw, "SELECT count(*) FROM sqlite_master WHERE name = '__drizzle_migrations'")) === 1;

type Failure = Exclude<MigrationOutcome, { status: 'ready' }>;

function failure(outcome: MigrationOutcome, status: Failure['status'], category: MigrationErrorCategory): Failure {
  if (outcome.status === 'ready') throw new Error('expected a failure, got ready');
  expect(outcome.status).toBe(status);
  expect(outcome.primary).toBeInstanceOf(MigrationError);
  expect(outcome.primary.category).toBe(category);
  return outcome;
}

/** The state a `failed` outcome promises: no transaction open, foreign_keys back to 1. */
function expectCleanConnection(raw: Database) {
  expect(isAutocommit(raw)).toBe(true);
  expect(foreignKeys(raw)).toBe(1);
}

// ---------------------------------------------------------------------------------------------------

describe('a new database', () => {
  it('is migrated: ready, with the exact sequence of the frozen plan', async () => {
    const raw = newDatabase();
    const { outcome, trace } = await run(raw);
    expect(outcome).toEqual({ status: 'ready' });
    const blocks = (count: number) => Array<string>(count).fill('block');
    expect(trace()).toEqual([
      'isInTransaction',
      'foreignKeysOff',
      'readForeignKeys',
      'begin',
      'createJournal',
      'readJournal',
      ...blocks(REAL_BLOCKS[0]),
      'insertJournal',
      ...blocks(REAL_BLOCKS[1]),
      'insertJournal',
      'foreignKeyCheck',
      'commit',
      'isInTransaction',
      'foreignKeysOn',
      'readForeignKeys',
    ]);
    expectCleanConnection(raw);
  });

  it('runs the canonical blocks of the bundle, in order, then records id = k + 1, the SHA-256 and when', async () => {
    const raw = newDatabase();
    const { calls } = await run(raw);
    const sqls = calls.filter((c) => c.op === 'run').map((c) => c.sql);
    const files = ['0000_init.sql', '0001_integrity_triggers.sql'].map((f) => migrationFile(f).split('--> statement-breakpoint'));
    const begin = sqls.indexOf(RUNNER_SQL.createJournal) + 1;
    expect(sqls.slice(begin, begin + REAL_BLOCKS[0])).toEqual(files[0]);
    expect(sqls.slice(begin + REAL_BLOCKS[0] + 1, begin + REAL_BLOCKS[0] + 1 + REAL_BLOCKS[1])).toEqual(files[1]);
    const inserts = calls.filter((c) => c.sql === RUNNER_SQL.insertJournal).map((c) => c.params);
    const journal = real.journal.entries;
    expect(inserts).toEqual([
      [1, await nodeSha256(new TextEncoder().encode(migrationFile('0000_init.sql'))), journal[0].when],
      [2, await nodeSha256(new TextEncoder().encode(migrationFile('0001_integrity_triggers.sql'))), journal[1].when],
    ]);
  });

  it('gives the functional schema of the Drizzle Node migrator, on two distinct databases', async () => {
    const reference = migratedDatabase(SQL);
    opened.push(reference.raw);
    const nour = await nourMigratedDatabase(SQL);
    opened.push(nour.raw);
    expect(nour.raw).not.toBe(reference.raw);
    const schema = functionalSchema(nour.raw);
    expect(schema.filter((r) => r.type === 'table')).toHaveLength(14);
    expect(schema.filter((r) => r.type === 'trigger')).toHaveLength(20);
    expect(schema).toEqual(functionalSchema(reference.raw));
  });

  it('keeps its own journal: id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC, with the reference hashes', async () => {
    const reference = migratedDatabase(SQL);
    opened.push(reference.raw);
    const { raw } = await nourMigratedDatabase(SQL);
    opened.push(raw);
    expect(rows(raw, 'PRAGMA table_info(__drizzle_migrations)').map(({ name, type, notnull, pk }) => ({ name, type, notnull, pk }))).toEqual([
      { name: 'id', type: 'INTEGER', notnull: 0, pk: 1 },
      { name: 'hash', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'created_at', type: 'NUMERIC', notnull: 0, pk: 0 },
    ]);
    const journal = journalRows(raw);
    expect(journal.map((r) => r.id)).toEqual([1, 2]);
    expect(journal.map(({ hash, created_at }) => ({ hash, created_at: Number(created_at) }))).toEqual(
      rows(reference.raw, 'SELECT hash, created_at FROM __drizzle_migrations ORDER BY id').map(({ hash, created_at }) => ({
        hash,
        created_at: Number(created_at),
      }))
    );
  });

  it('leaves foreign keys enforced on the connection', async () => {
    const { raw } = await nourMigratedDatabase(SQL);
    opened.push(raw);
    expect(foreignKeys(raw)).toBe(1);
    raw.exec('CREATE TABLE fk_parent (id INTEGER PRIMARY KEY); CREATE TABLE fk_child (pid INTEGER REFERENCES fk_parent (id));');
    expect(() => raw.run('INSERT INTO fk_child VALUES (1)')).toThrow(/FOREIGN KEY constraint failed/);
  });
});

describe('an existing database', () => {
  it('a second run applies nothing: ready, no block executed, the journal unchanged', async () => {
    const raw = newDatabase();
    await runNour(raw);
    const before = journalRows(raw);
    const { outcome, trace } = await run(raw);
    expect(outcome).toEqual({ status: 'ready' });
    expect(trace()).not.toContain('block');
    expect(trace()).not.toContain('insertJournal');
    expect(trace()).toContain('foreignKeyCheck');
    expect(trace()).toContain('commit');
    expect(journalRows(raw)).toEqual(before);
    expectCleanConnection(raw);
  });

  it('a database at the prefix m = 1 applies only the second migration', async () => {
    const raw = newDatabase();
    expect(await runNour(raw, realPrefix(1))).toEqual({ status: 'ready' });
    expect(journalRows(raw).map((r) => r.id)).toEqual([1]);
    const { outcome, trace, calls } = await run(raw);
    expect(outcome).toEqual({ status: 'ready' });
    expect(trace().filter((t) => t === 'block')).toHaveLength(REAL_BLOCKS[1]);
    expect(calls.filter((c) => c.sql === RUNNER_SQL.insertJournal).map((c) => c.params?.[0])).toEqual([2]);
    expect(journalRows(raw).map((r) => r.id)).toEqual([1, 2]);
    const reference = migratedDatabase(SQL);
    opened.push(reference.raw);
    expect(functionalSchema(raw)).toEqual(functionalSchema(reference.raw));
  });
});

describe('the journal, a strict prefix of the bundle', () => {
  const tampered: [string, string, RegExp, number, { tag: string; idx: number } | undefined][] = [
    ['a gap: the first row missing', 'DELETE FROM __drizzle_migrations WHERE id = 1', /row 0 has id 2, expected 1/, 0, { tag: '0000_init', idx: 0 }],
    ['an unexpected id', 'UPDATE __drizzle_migrations SET id = 5 WHERE id = 2', /row 1 has id 5, expected 2/, 1, { tag: '0001_integrity_triggers', idx: 1 }],
    ['an extra row', "INSERT INTO __drizzle_migrations VALUES (3, 'x', 3)", /3 rows, but the bundle only 2/, 2, undefined],
    ['a divergent timestamp', 'UPDATE __drizzle_migrations SET created_at = created_at + 1 WHERE id = 2', /row 1 has created_at \d+, expected \d+/, 1, { tag: '0001_integrity_triggers', idx: 1 }],
    ['a timestamp stored as text', "UPDATE __drizzle_migrations SET created_at = 'soon' WHERE id = 1", /row 0 has created_at "soon"/, 0, { tag: '0000_init', idx: 0 }],
    ['a divergent hash', "UPDATE __drizzle_migrations SET hash = upper(hash) WHERE id = 1", /row 0 has hash "[0-9A-F]{64}", expected [0-9a-f]{64}/, 0, { tag: '0000_init', idx: 0 }],
  ];

  it.each(tampered)('%s: journal-inconsistent, quarantined, everything rolled back', async (_, change, reason, row, migration) => {
    const raw = newDatabase();
    await runNour(raw);
    raw.run(change);
    const schemaBefore = functionalSchema(raw);
    const journalBefore = journalRows(raw);
    const { outcome, trace } = await run(raw);
    const result = failure(outcome, 'quarantined', 'journal-inconsistent');
    expect(result.primary.details).toEqual({ category: 'journal-inconsistent', row, ...(migration ? { migration } : {}), reason: expect.stringMatching(reason) });
    expect(result.rollbackErrors).toEqual([]);
    expect(result.fkRestoreErrors).toEqual([]);
    expect(trace()).not.toContain('block');
    expect(trace()).toContain('rollback');
    expect(functionalSchema(raw)).toEqual(schemaBefore);
    expect(journalRows(raw)).toEqual(journalBefore);
    expectCleanConnection(raw);
  });

  it('a journal longer than a shorter bundle: the row beyond the bundle is reported', async () => {
    const raw = newDatabase();
    await runNour(raw);
    const result = failure((await run(raw, realPrefix(1))).outcome, 'quarantined', 'journal-inconsistent');
    expect(result.primary.details).toMatchObject({ row: 1, reason: expect.stringMatching(/2 rows, but the bundle only 1/) });
    expect(result.primary.details).not.toHaveProperty('migration');
  });
});

describe('a block refused by SQLite', () => {
  it('sqlite-runtime-error located in its migration and block, with the driver error as cause; all rolled back; failed', async () => {
    const raw = newDatabase();
    const { outcome, thrown } = await run(raw, realWithExtraBlock(1, ALREADY_EXISTS));
    const result = failure(outcome, 'failed', 'sqlite-runtime-error');
    expect(thrown).toHaveLength(1);
    expect(result.primary.details).toEqual({
      category: 'sqlite-runtime-error',
      migration: { tag: '0001_integrity_triggers', idx: 1 },
      block: REAL_BLOCKS[1],
      excerpt: `\n${ALREADY_EXISTS}`,
      reason: 'SQLite refused the block',
      cause: thrown[0],
    });
    expect(result.primary.cause).toBe(thrown[0]);
    expect(result.primary.details).not.toHaveProperty('position');
    expect(result).toMatchObject({ rollbackErrors: [], fkRestoreErrors: [] });
    // Rolled back entirely, the journal and the tables of the first migration included.
    expect(objectCount(raw)).toBe(0);
    expect(hasJournal(raw)).toBe(false);
    expectCleanConnection(raw);
  });

  it('on an existing database, the pending migration is rolled back and the applied one kept', async () => {
    const raw = newDatabase();
    await runNour(raw, realPrefix(1));
    const schemaBefore = functionalSchema(raw);
    const { outcome } = await run(raw, realWithExtraBlock(1, ALREADY_EXISTS));
    failure(outcome, 'failed', 'sqlite-runtime-error');
    expect(functionalSchema(raw)).toEqual(schemaBefore);
    expect(journalRows(raw).map((r) => r.id)).toEqual([1]);
    expectCleanConnection(raw);
  });

  it('the excerpt is the first 120 UTF-16 units of the block, never splitting a surrogate pair', () => {
    const long = 'x'.repeat(200);
    expect(sqliteExcerpt('CREATE TABLE a (x);')).toBe('CREATE TABLE a (x);');
    expect(sqliteExcerpt(long)).toBe('x'.repeat(120));
    expect(sqliteExcerpt(`${'x'.repeat(119)}😀tail`)).toBe('x'.repeat(119));
    expect(sqliteExcerpt(`${'x'.repeat(118)}😀tail`)).toBe(`${'x'.repeat(118)}😀`);
    expect(sqliteExcerpt(`${'x'.repeat(119)}\uD800x`)).toHaveLength(120);
  });
});

describe('a runner statement refused by SQLite: sqlite-runtime-error without migration or block', () => {
  const boom = new Error('injected');
  // Every row has four elements: with fewer, Jest would pass its `done` callback as the last argument.
  const cases: [string, string, string, number][] = [
    ['BEGIN IMMEDIATE', RUNNER_SQL.begin, 'BEGIN IMMEDIATE failed', 0],
    ['the journal creation', RUNNER_SQL.createJournal, 'creating the journal failed', 0],
    ['the journal insertion', RUNNER_SQL.insertJournal, 'recording 0001_integrity_triggers (#1) in the journal failed', 1],
    ['COMMIT', RUNNER_SQL.commit, 'COMMIT failed', 0],
  ];

  it.each(cases)('%s: failed, rolled back, foreign_keys restored', async (_, sql, reason, nth) => {
    const raw = newDatabase();
    const { outcome, trace } = await run(raw, migrations, failOn('run', sql, boom, nth));
    const result = failure(outcome, 'failed', 'sqlite-runtime-error');
    expect(result.primary.details).toEqual({ category: 'sqlite-runtime-error', reason, cause: boom });
    expect(objectCount(raw)).toBe(0);
    expectCleanConnection(raw);
    expect(trace().includes('rollback')).toBe(sql !== RUNNER_SQL.begin);
    expect(trace().slice(-3)).toEqual(['isInTransaction', 'foreignKeysOn', 'readForeignKeys']);
  });

  it.each([
    ['reading the journal', RUNNER_SQL.readJournal, 'reading the journal failed'],
    ['PRAGMA foreign_key_check', RUNNER_SQL.foreignKeyCheck, 'PRAGMA foreign_key_check failed'],
  ])('%s: failed, rolled back', async (_, sql, reason) => {
    const raw = newDatabase();
    const result = failure((await run(raw, migrations, failOn('all', sql, boom))).outcome, 'failed', 'sqlite-runtime-error');
    expect(result.primary.details).toEqual({ category: 'sqlite-runtime-error', reason, cause: boom });
    expect(objectCount(raw)).toBe(0);
    expectCleanConnection(raw);
  });
});

describe('PRAGMA foreign_key_check', () => {
  it('rows before COMMIT: foreign-key-violation with each row, rolled back, failed', async () => {
    const raw = newDatabase();
    raw.exec('PRAGMA foreign_keys = OFF; CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (pid INTEGER REFERENCES p (id)); INSERT INTO c VALUES (7);');
    const { outcome, trace } = await run(raw, bundleOf('CREATE TABLE a (x INTEGER);'));
    const result = failure(outcome, 'failed', 'foreign-key-violation');
    expect(result.primary.details).toEqual({
      category: 'foreign-key-violation',
      violations: [{ table: 'c', rowid: 1, parent: 'p', fkid: 0 }],
      reason: 'PRAGMA foreign_key_check returned 1 row(s)',
    });
    expect(trace()).not.toContain('commit');
    expect(trace()).toContain('rollback');
    expect(hasJournal(raw)).toBe(false);
    expect(Number(scalar(raw, "SELECT count(*) FROM sqlite_master WHERE name = 'a'"))).toBe(0);
    expectCleanConnection(raw);
  });
});

describe('before BEGIN', () => {
  it('a transaction already open is not the runner’s: no migration SQL, no ROLLBACK, quarantined, the transaction left open', async () => {
    const raw = newDatabase();
    raw.exec('BEGIN; CREATE TABLE outside (x);');
    const { outcome, trace } = await run(raw);
    const result = failure(outcome, 'quarantined', 'foreign-keys-state-uncertain');
    expect(result.primary.details.reason).toMatch(/already open before the run/);
    expect(trace()).toEqual(['isInTransaction', 'foreignKeysOn', 'readForeignKeys']);
    // The external transaction is untouched: still open, its table still there.
    expect(isAutocommit(raw)).toBe(false);
    expect(Number(scalar(raw, "SELECT count(*) FROM sqlite_master WHERE name = 'outside'"))).toBe(1);
    raw.exec('ROLLBACK');
  });

  it('the transaction state cannot be read: quarantined, with the error as cause, no ROLLBACK, foreign_keys restored', async () => {
    const raw = newDatabase();
    const boom = new Error('state unreadable');
    const { outcome, trace } = await run(raw, migrations, failOn('isInTransaction', undefined, boom));
    const result = failure(outcome, 'quarantined', 'foreign-keys-state-uncertain');
    expect(result.primary.cause).toBe(boom);
    expect(result.rollbackErrors).toEqual([]);
    expect(result.fkRestoreErrors).toEqual([]);
    expect(trace()).toEqual(['isInTransaction', 'foreignKeysOn', 'readForeignKeys']);
    expect(objectCount(raw)).toBe(0);
    expectCleanConnection(raw);
  });

  it('isInTransaction() returning something other than a boolean: quarantined', async () => {
    const raw = newDatabase();
    const { outcome } = await run(raw, migrations, answerOn('isInTransaction', undefined, 0));
    expect(failure(outcome, 'quarantined', 'foreign-keys-state-uncertain').primary.details.reason).toMatch(/returned 0/);
  });

  it.each([
    ['PRAGMA foreign_keys = OFF throws', failOn('run', RUNNER_SQL.foreignKeysOff, new Error('off')), /OFF failed/, true],
    ['foreign_keys cannot be read back', failOn('all', RUNNER_SQL.readForeignKeys, new Error('read')), /could not be read back after OFF/, true],
    ['foreign_keys read back as 1', answerOn('all', RUNNER_SQL.readForeignKeys, [{ foreign_keys: 1 }]), /read back as 1 after OFF, expected 0/, false],
    ['foreign_keys read back as no row', answerOn('all', RUNNER_SQL.readForeignKeys, []), /read back as undefined after OFF/, false],
  ])('%s: no migration SQL runs, quarantined, foreign_keys restored', async (_, hook, reason, withCause) => {
    const raw = newDatabase();
    const { outcome, trace } = await run(raw, migrations, hook);
    const result = failure(outcome, 'quarantined', 'foreign-keys-state-uncertain');
    expect(result.primary.details.reason).toMatch(reason);
    expect('cause' in result.primary).toBe(withCause);
    expect(trace()).not.toContain('begin');
    expect(trace()).not.toContain('block');
    expect(trace().slice(-3)).toEqual(['isInTransaction', 'foreignKeysOn', 'readForeignKeys']);
    expect(objectCount(raw)).toBe(0);
    expectCleanConnection(raw);
  });
});

describe('errors in the finally never replace the primary error', () => {
  const broken = realWithExtraBlock(1, ALREADY_EXISTS);

  it('ROLLBACK fails once: kept in rollbackErrors, a second attempt closes the transaction, quarantined', async () => {
    const raw = newDatabase();
    const rollbackError = new Error('rollback');
    const { outcome, trace, thrown } = await run(raw, broken, failOn('run', RUNNER_SQL.rollback, rollbackError));
    const result = failure(outcome, 'quarantined', 'sqlite-runtime-error');
    // The primary error is exactly the initial SQLite one: the refused block, the driver error as cause.
    expect(thrown).toHaveLength(1);
    expect(result.primary.details).toEqual({
      category: 'sqlite-runtime-error',
      migration: { tag: '0001_integrity_triggers', idx: 1 },
      block: REAL_BLOCKS[1],
      excerpt: `\n${ALREADY_EXISTS}`,
      reason: 'SQLite refused the block',
      cause: thrown[0],
    });
    expect(result.primary.cause).toBe(thrown[0]);
    expect(result.rollbackErrors).toEqual([rollbackError]);
    expect(result.fkRestoreErrors).toEqual([]);
    expect(quarantineMotive(result)).toBe('secondary-errors');
    expect(trace().filter((t) => t === 'rollback')).toHaveLength(2);
    expect(objectCount(raw)).toBe(0);
    expectCleanConnection(raw);
  });

  it('ROLLBACK fails twice: the transaction stays open, foreign_keys cannot be restored, quarantined', async () => {
    const raw = newDatabase();
    const first = new Error('rollback 1');
    const second = new Error('rollback 2');
    const { outcome } = await run(raw, broken, hooks(failOn('run', RUNNER_SQL.rollback, first, 0), failOn('run', RUNNER_SQL.rollback, second, 1)));
    const result = failure(outcome, 'quarantined', 'sqlite-runtime-error');
    expect(result.primary.details).toMatchObject({ migration: { idx: 1 }, block: REAL_BLOCKS[1] });
    expect(result.rollbackErrors).toEqual([first, second]);
    // Inside the open transaction, PRAGMA foreign_keys = ON is a no-op: it reads back 0.
    expect(result.fkRestoreErrors).toHaveLength(1);
    expect(result.fkRestoreErrors[0]).toBeInstanceOf(MigrationError);
    expect((result.fkRestoreErrors[0] as MigrationError).details.reason).toMatch(/read back as 0 after ON, expected 1/);
    expect(isAutocommit(raw)).toBe(false);
    raw.exec('ROLLBACK');
  });

  it('PRAGMA foreign_keys = ON fails: fkRestoreErrors, then the read back of 0, quarantined after a successful COMMIT', async () => {
    const raw = newDatabase();
    const onError = new Error('on');
    const { outcome } = await run(raw, migrations, failOn('run', RUNNER_SQL.foreignKeysOn, onError));
    const result = failure(outcome, 'quarantined', 'foreign-keys-state-uncertain');
    expect(result.primary.details.reason).toMatch(/could not be confirmed/);
    expect(result.rollbackErrors).toEqual([]);
    expect(result.fkRestoreErrors[0]).toBe(onError);
    expect((result.fkRestoreErrors[1] as MigrationError).details.reason).toMatch(/read back as 0 after ON/);
    expect(journalRows(raw).map((r) => r.id)).toEqual([1, 2]);
  });

  it('foreign_keys cannot be read back after ON: fkRestoreErrors, the primary error kept', async () => {
    const raw = newDatabase();
    const readError = new Error('read');
    const { outcome, thrown } = await run(raw, broken, failOn('all', RUNNER_SQL.readForeignKeys, readError, 1));
    const result = failure(outcome, 'quarantined', 'sqlite-runtime-error');
    expect(result.primary.cause).toBe(thrown[0]);
    expect(result.fkRestoreErrors).toEqual([readError]);
    expect(objectCount(raw)).toBe(0);
  });

  it('the transaction state cannot be read after the run: rollbackErrors, quarantined', async () => {
    const raw = newDatabase();
    const stateError = new Error('state');
    const { outcome } = await run(raw, broken, failOn('isInTransaction', undefined, stateError, 1));
    const result = failure(outcome, 'quarantined', 'sqlite-runtime-error');
    expect(result.rollbackErrors).toEqual([stateError]);
    expect(objectCount(raw)).toBe(0);
    expectCleanConnection(raw);
  });

  it('isInTransaction() returns a non-boolean after the run: an explicit error in rollbackErrors, the primary error kept', async () => {
    const raw = newDatabase();
    const { outcome, thrown } = await run(raw, broken, answerOn('isInTransaction', undefined, 'yes', 1));
    const result = failure(outcome, 'quarantined', 'sqlite-runtime-error');
    expect(result.primary.cause).toBe(thrown[0]);
    expect(result.primary.details).toMatchObject({ migration: { idx: 1 }, block: REAL_BLOCKS[1] });
    expect(result.rollbackErrors).toHaveLength(1);
    expect(result.rollbackErrors[0]).toBeInstanceOf(MigrationError);
    expect((result.rollbackErrors[0] as MigrationError).details).toEqual({
      category: 'foreign-keys-state-uncertain',
      reason: 'isInTransaction() returned "yes" after the run',
    });
    // foreign_keys really was restored: without the explicit error, nothing would justify the quarantine.
    expect(result.fkRestoreErrors).toEqual([]);
    expect(quarantineMotive(result)).toBe('secondary-errors');
    expectCleanConnection(raw);
  });

  it('a transaction still open after a ROLLBACK that did not throw: an explicit error in rollbackErrors, the primary error kept', async () => {
    const raw = newDatabase();
    const { outcome, thrown, trace } = await run(
      raw,
      broken,
      hooks(
        answerOn('isInTransaction', undefined, true, 1),
        answerOn('run', RUNNER_SQL.rollback, undefined, 1),
        answerOn('isInTransaction', undefined, true, 2)
      )
    );
    const result = failure(outcome, 'quarantined', 'sqlite-runtime-error');
    expect(result.primary.cause).toBe(thrown[0]);
    expect(trace().filter((t) => t === 'rollback')).toHaveLength(2);
    expect(result.rollbackErrors).toHaveLength(1);
    expect((result.rollbackErrors[0] as MigrationError).details).toEqual({
      category: 'foreign-keys-state-uncertain',
      reason: 'a transaction is still open after the ROLLBACK attempt',
    });
    expect(result.fkRestoreErrors).toEqual([]);
    expect(quarantineMotive(result)).toBe('secondary-errors');
    expectCleanConnection(raw);
  });

  it('a transaction still open after COMMIT: never ready, one ROLLBACK attempt, quarantined', async () => {
    const raw = newDatabase();
    const { outcome, trace } = await run(raw, migrations, answerOn('isInTransaction', undefined, true, 1));
    const result = failure(outcome, 'quarantined', 'foreign-keys-state-uncertain');
    expect(result.primary.details.reason).toMatch(/still open after COMMIT or ROLLBACK/);
    // The real transaction was committed: the ROLLBACK attempt fails, and is kept.
    expect(trace().filter((t) => t === 'rollback')).toHaveLength(1);
    expect(result.rollbackErrors).toHaveLength(1);
    expectCleanConnection(raw);
  });
});

describe('phase 0: failed, without any call to the executor', () => {
  const cases: [string, unknown, MigrationErrorCategory][] = [
    ['a malformed bundle', null, 'bundle-preparation-failed'],
    ['a block refused by the lexer', bundleOf('DROP TABLE a;'), 'lexer-unsupported'],
    ['an invalid block', bundleOf('CREATE TABLE a ('), 'lexer-invalid'],
  ];

  it.each(cases)('%s', async (_, bundle, category) => {
    const raw = newDatabase();
    const { outcome, calls } = await run(raw, bundle);
    const result = failure(outcome, 'failed', category);
    expect(result).toMatchObject({ rollbackErrors: [], fkRestoreErrors: [] });
    expect(calls).toEqual([]);
  });

  it('a failure of the SHA-256 port', async () => {
    const raw = newDatabase();
    const probe = instrumented(sqlJsExecutor(raw));
    const cause = new Error('digest');
    const outcome = await runMigrations({ bundle: migrations, executor: probe.executor, sha256: () => Promise.reject(cause) });
    expect(failure(outcome, 'failed', 'bundle-preparation-failed').primary.cause).toBe(cause);
    expect(probe.calls).toEqual([]);
  });
});

describe('the contract', () => {
  it('never rejects: an executor that breaks its contract is a quarantine, and its transaction is rolled back', async () => {
    const raw = newDatabase();
    const { outcome, trace } = await run(raw, migrations, answerOn('all', RUNNER_SQL.readJournal, null));
    const result = failure(outcome, 'quarantined', 'foreign-keys-state-uncertain');
    expect(result.primary.details.reason).toMatch(/failed unexpectedly/);
    expect(result.primary.cause).toBeInstanceOf(TypeError);
    expect(trace()).toContain('rollback');
    expect(objectCount(raw)).toBe(0);
    expectCleanConnection(raw);
  });

  it('never rejects, even without a usable executor', async () => {
    const outcome = await runMigrations({ bundle: migrations, executor: {} as MigrationSqlExecutor, sha256: nodeSha256 });
    expect(outcome.status).toBe('quarantined');
  });

  it('every outcome is frozen, with its lists', async () => {
    const ready = await runNour(newDatabase());
    const failed = await runNour(newDatabase(), null);
    const quarantined = (await run(newDatabase(), migrations, failOn('run', RUNNER_SQL.foreignKeysOn, new Error('on')))).outcome;
    for (const outcome of [ready, failed, quarantined]) {
      expect(Object.isFrozen(outcome)).toBe(true);
      if (outcome.status !== 'ready') {
        expect(Object.isFrozen(outcome.rollbackErrors)).toBe(true);
        expect(Object.isFrozen(outcome.fkRestoreErrors)).toBe(true);
        expect(Object.isFrozen(outcome.primary.details)).toBe(true);
      }
    }
  });

  it('a failed outcome always has both lists empty, and the connection clean', async () => {
    const raw = newDatabase();
    const outcome = await runNour(raw, realWithExtraBlock(0, ALREADY_EXISTS));
    expect(failure(outcome, 'failed', 'sqlite-runtime-error')).toMatchObject({ rollbackErrors: [], fkRestoreErrors: [] });
    expectCleanConnection(raw);
  });
});

describe('with the session coordinator, on real connections', () => {
  function session(migrate: (executor: MigrationSqlExecutor) => Promise<MigrationOutcome>) {
    const factory = connectionFactory(SQL);
    return { factory, session: createNourDatabaseSession({ connect: factory.connect, migrate, maxRetries: 1 }) };
  }
  const nour = (bundle: unknown = migrations, hook?: Hook) => (executor: MigrationSqlExecutor) =>
    runMigrations({ bundle, executor: instrumented(executor, hook).executor, sha256: nodeSha256 });

  it('ready: the Drizzle database is migrated and usable', async () => {
    const { factory, session: s } = session(nour());
    const result = await s.open();
    expect(result.status).toBe('ready');
    const raw = factory.opened[0].raw;
    expect(functionalSchema(raw).filter((r) => r.type === 'table')).toHaveLength(14);
    expect(foreignKeys(raw)).toBe(1);
    if (result.status === 'ready') expect(result.close()).toEqual({ status: 'closed' });
  });

  it('failed, then an explicit retry on a new connection: ready', async () => {
    let attempt = 0;
    const { factory, session: s } = session((executor) => nour(attempt++ === 0 ? realWithExtraBlock(1, ALREADY_EXISTS) : migrations)(executor));
    const first = await s.open();
    expect(first.status).toBe('failed');
    expect(isClosed(factory.opened[0].raw)).toBe(true);
    const second = await s.retry();
    expect(second.status).toBe('ready');
    expect(factory.opened).toHaveLength(2);
    expect(factory.maxOpen).toBe(1);
    if (second.status === 'ready') second.close();
  });

  /** The runner bound to a hook, keeping each outcome it returns. */
  function recorded(hook: Hook) {
    const outcomes: MigrationOutcome[] = [];
    const migrate = async (executor: MigrationSqlExecutor) => {
      const outcome = await nour(realWithExtraBlock(1, ALREADY_EXISTS), hook)(executor);
      outcomes.push(outcome);
      return outcome;
    };
    return { outcomes, migrate };
  }

  it.each([
    ['a failing ROLLBACK', failOn('run', RUNNER_SQL.rollback, new Error('rollback'))],
    ['a non-boolean isInTransaction() after the run', answerOn('isInTransaction', undefined, 'yes', 1)],
  ])('quarantined after %s: the runner primary error and lists kept, the connection closed, no retry', async (_, hook) => {
    const { outcomes, migrate } = recorded(hook);
    const { factory, session: s } = session(migrate);
    const result = await s.open();
    if (result.status !== 'quarantined') throw new Error(`expected quarantined, got ${result.status}`);
    const [outcome] = outcomes;
    if (outcome.status !== 'quarantined') throw new Error('the runner did not quarantine');
    // Not replaced by a contract violation: the session keeps exactly what the runner reported.
    expect(result.primary).toBe(outcome.primary);
    expect(result.primary.category).toBe('sqlite-runtime-error');
    expect(result.rollbackErrors).toEqual(outcome.rollbackErrors);
    expect(result.rollbackErrors).toHaveLength(1);
    expect(result.fkRestoreErrors).toEqual(outcome.fkRestoreErrors);
    expect(result.closeErrors).toEqual([]);
    expect(isClosed(factory.opened[0].raw)).toBe(true);
    expect(await s.retry()).toBe(result);
    expect(factory.opened).toHaveLength(1);
  });
});

describe('purity', () => {
  const nodeFs = jest.requireActual<{ readFileSync(file: string, encoding: 'utf8'): string }>('fs');
  const source = nodeFs.readFileSync('src/db/migrations/runner.ts', 'utf8');

  it('imports only the bundle, the contracts (types) and the errors: no driver, no Expo, no Node module', () => {
    const imports = [...source.matchAll(/^\s*import\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => ({
      specifier: m[2],
      typeOnly: m[1] !== undefined,
    }));
    expect(imports).toEqual([
      { specifier: './bundle', typeOnly: false },
      { specifier: './contracts', typeOnly: true },
      { specifier: './errors', typeOnly: false },
    ]);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });

  it('reads no file: the bundle, the executor and the port are its only inputs', () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).toMatch(/export const runMigrations: RunMigrations/);
    expect(code).not.toMatch(/drizzle\/migrations|readFile|expo-sqlite|sql\.js|withExclusiveTransaction/);
  });
});

