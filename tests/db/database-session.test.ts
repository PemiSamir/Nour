/**
 * The NOUR session coordinator (`src/db/session.ts`) on real sql.js connections. The runner is a stub
 * here (the real one comes in a later sub-step): it runs one statement on the connection it receives,
 * then returns the scripted outcome, and records how many runs overlap.
 */
import type { SqlJsStatic } from 'sql.js';

import type { NourDatabaseOpenResult, NourDatabaseReady } from '@/db/client.types';
import type { MigrationOutcome, MigrationSqlExecutor } from '@/db/migrations/contracts';
import { MigrationError, type MigrationErrorDetails } from '@/db/migrations/errors';
import { createNourDatabaseSession, NourSessionUsageError, quarantineMotive, type NourDatabaseSession } from '@/db/session';

import { loadEngine } from './support/database';
import { connectionFactory, isClosed, sqlJsExecutor } from './support/sqljs-session';

let SQL: SqlJsStatic;

beforeAll(async () => {
  SQL = await loadEngine();
});

const M0001 = { tag: '0001_integrity_triggers', idx: 1 };
const error = (details: MigrationErrorDetails) => new MigrationError(details);
const lexerError = () =>
  error({ category: 'lexer-invalid', migration: M0001, block: 0, position: { line: 1, column: 1 }, excerpt: '', reason: 'empty block' });

const READY: MigrationOutcome = { status: 'ready' };
const FAILED = (): MigrationOutcome => ({ status: 'failed', primary: lexerError(), rollbackErrors: [], fkRestoreErrors: [] });
const journalError = () => error({ category: 'journal-inconsistent', row: 1, reason: 'hash differs' });
const JOURNAL = (): MigrationOutcome => ({
  status: 'quarantined',
  primary: journalError(),
  rollbackErrors: [],
  fkRestoreErrors: [],
});

type Script = MigrationOutcome | Error | (() => Promise<MigrationOutcome>);

/** A runner stub: one statement on the given connection, then the next scripted outcome. */
function stubRunner() {
  const script: Script[] = [];
  const stats = { calls: 0, running: 0, maxRunning: 0 };
  const executors: MigrationSqlExecutor[] = [];
  const migrate = async (executor: MigrationSqlExecutor): Promise<MigrationOutcome> => {
    stats.calls += 1;
    stats.running += 1;
    stats.maxRunning = Math.max(stats.maxRunning, stats.running);
    executors.push(executor);
    try {
      executor.run('CREATE TABLE IF NOT EXISTS probe (x)');
      await Promise.resolve();
      const next = script.length > 0 ? (script.shift() as Script) : READY;
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? await next() : next;
    } finally {
      stats.running -= 1;
    }
  };
  return { script, stats, executors, migrate };
}

/** A Promise to hold an attempt pending until `release` is called. */
function gate() {
  let release!: (outcome: MigrationOutcome) => void;
  const held = new Promise<MigrationOutcome>((resolve) => {
    release = resolve;
  });
  return { held: () => held, release };
}

function setup(maxRetries = 2) {
  const connections = connectionFactory(SQL);
  const runner = stubRunner();
  const session: NourDatabaseSession = createNourDatabaseSession({ connect: connections.connect, migrate: runner.migrate, maxRetries });
  return { connections, runner, session };
}

function expectJustifiedIfQuarantined(result: NourDatabaseOpenResult) {
  if (result.status === 'quarantined') expect(quarantineMotive(result)).not.toBeNull();
}

const asReady = (result: NourDatabaseOpenResult): NourDatabaseReady => {
  if (result.status !== 'ready') throw new Error(`expected ready, got ${result.status}`);
  return result;
};

describe('sql.js executor', () => {
  it('runs one statement, reads rows and reports the transaction state of its connection', () => {
    const raw = new SQL.Database();
    const executor = sqlJsExecutor(raw);
    executor.run('CREATE TABLE t (x)');
    executor.run('INSERT INTO t (x) VALUES (?)', [7]);
    expect(executor.all('SELECT x FROM t')).toEqual([{ x: 7 }]);
    expect(executor.isInTransaction()).toBe(false);
    executor.run('BEGIN');
    expect(executor.isInTransaction()).toBe(true);
    executor.run('ROLLBACK');
    expect(executor.isInTransaction()).toBe(false);
    raw.close();
  });
});

describe('opening', () => {
  it('concurrent calls share one Promise, one connection and one migration run', async () => {
    const { connections, runner, session } = setup();
    const calls = [session.open(), session.open(), session.open()];
    expect(calls[1]).toBe(calls[0]);
    expect(calls[2]).toBe(calls[0]);
    const [a, b] = await Promise.all(calls);
    expect(a).toBe(b);
    const ready = asReady(a);
    expect(connections.opened).toHaveLength(1);
    expect(runner.stats.calls).toBe(1);
    expect(runner.executors[0]).toBe(connections.opened[0].executor);
    expect(ready.database).toBe(connections.opened[0].database);
  });

  it('a ready connection is reused: later calls return the same Promise, without a new connection', async () => {
    const { connections, runner, session } = setup();
    const first = session.open();
    const ready = await first;
    expect(session.open()).toBe(first);
    expect(await session.open()).toBe(ready);
    expect(session.retry()).toBe(first);
    expect(connections.opened).toHaveLength(1);
    expect(runner.stats.calls).toBe(1);
  });

  it('the state is pending before the connection is opened', async () => {
    const { connections, session } = setup();
    const promise = session.open();
    expect(connections.opened).toHaveLength(0);
    expect(session.open()).toBe(promise);
    await promise;
    expect(connections.opened).toHaveLength(1);
  });

  it('an opening that throws is failed, with the original cause and no migration or block; the runner never runs', async () => {
    const { connections, runner, session } = setup();
    const cause = new Error('unable to open database file');
    connections.connectFailures.push(cause);
    const result = await session.open();
    expect(result).toMatchObject({ status: 'failed', rollbackErrors: [], fkRestoreErrors: [], closeErrors: [] });
    if (result.status !== 'failed') throw new Error('unreachable');
    expect(result.primary.details).toEqual({ category: 'sqlite-runtime-error', reason: 'opening the database failed', cause });
    expect(result.primary.cause).toBe(cause);
    expect(runner.stats.calls).toBe(0);
  });
});

describe('close()', () => {
  it('is really idempotent: one closing of the driver, the same result object on every call', async () => {
    const { connections, session } = setup();
    const ready = asReady(await session.open());
    const first = ready.close();
    expect(first).toEqual({ status: 'closed' });
    expect(ready.close()).toBe(first);
    expect(ready.close()).toBe(first);
    expect(connections.opened[0].closeCalls).toBe(1);
    expect(isClosed(connections.opened[0].raw)).toBe(true);
    expect(connections.openCount).toBe(0);
  });

  it('after a confirmed closure, a new open() creates a new session, whose concurrent calls share one Promise', async () => {
    const { connections, runner, session } = setup();
    const firstPromise = session.open();
    const first = asReady(await firstPromise);
    first.close();
    const calls = [session.open(), session.open()];
    expect(calls[0]).not.toBe(firstPromise);
    expect(calls[1]).toBe(calls[0]);
    const second = asReady(await calls[0]);
    expect(second).not.toBe(first);
    expect(connections.opened).toHaveLength(2);
    expect(runner.stats.calls).toBe(2);
    expect(isClosed(connections.opened[0].raw)).toBe(true);
    expect(isClosed(connections.opened[1].raw)).toBe(false);
    expect(connections.maxOpen).toBe(1);
  });

  it('called again during the initialization of the next session: memoized, and the new session is untouched', async () => {
    const { connections, runner, session } = setup();
    const first = asReady(await session.open());
    const closed = first.close();
    const hold = gate();
    runner.script.push(hold.held);
    const next = session.open();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connections.opened).toHaveLength(2);
    expect(first.close()).toBe(closed);
    expect(connections.opened[0].closeCalls).toBe(1);
    expect(connections.opened[1].closeCalls).toBe(0);
    expect(session.open()).toBe(next);
    hold.release(READY);
    const second = asReady(await next);
    expect(second.database).toBe(connections.opened[1].database);
    expect(isClosed(connections.opened[1].raw)).toBe(false);
  });

  it('a failed closure is memoized without a second attempt, and quarantines the process', async () => {
    const { connections, runner, session } = setup();
    const ready = asReady(await session.open());
    const busy = new Error('unable to close due to unfinalized statements');
    connections.closeFailures.push(busy);
    const result = ready.close();
    expect(result).toEqual({ status: 'quarantined', closeErrors: [busy] });
    expect(ready.close()).toBe(result);
    expect(connections.opened[0].closeCalls).toBe(1);

    const afterOpen = session.open();
    expect(session.open()).toBe(afterOpen);
    expect(session.retry()).toBe(afterOpen);
    const quarantined = await afterOpen;
    expect(quarantined).toMatchObject({ status: 'quarantined', rollbackErrors: [], fkRestoreErrors: [], closeErrors: [busy] });
    if (quarantined.status !== 'quarantined') throw new Error('unreachable');
    expect(quarantined.primary.details).toMatchObject({ category: 'sqlite-runtime-error', cause: busy });
    expect(quarantineMotive(quarantined)).toBe('secondary-errors');
    expect(connections.opened).toHaveLength(1);
    expect(runner.stats.calls).toBe(1);
  });
});

describe('failed and retryNourDatabase()', () => {
  it('failed: the connection is confirmed closed, and open() keeps returning that result', async () => {
    const { connections, runner, session } = setup();
    runner.script.push(FAILED());
    const promise = session.open();
    const result = await promise;
    expect(result).toMatchObject({ status: 'failed', rollbackErrors: [], fkRestoreErrors: [], closeErrors: [] });
    expect(connections.opened[0].closeCalls).toBe(1);
    expect(isClosed(connections.opened[0].raw)).toBe(true);
    expect(session.open()).toBe(promise);
    expect(connections.opened).toHaveLength(1);
  });

  it('retry after failed opens a new connection, after the previous one is closed; concurrent retries share it', async () => {
    const { connections, runner, session } = setup();
    runner.script.push(FAILED());
    const failed = await session.open();
    expect(failed.status).toBe('failed');
    expect(connections.openCount).toBe(0);
    const retries = [session.retry(), session.retry(), session.open()];
    expect(retries[1]).toBe(retries[0]);
    expect(retries[2]).toBe(retries[0]);
    const ready = asReady(await retries[0]);
    expect(connections.opened).toHaveLength(2);
    expect(ready.database).toBe(connections.opened[1].database);
    expect(ready.database).not.toBe(connections.opened[0].database);
    expect(runner.executors[1]).toBe(connections.opened[1].executor);
    expect(connections.maxOpen).toBe(1);
    expect(runner.stats.maxRunning).toBe(1);
  });

  it('retry is limited per session: once exhausted, the last failed result, without a new attempt', async () => {
    const { connections, runner, session } = setup(1);
    runner.script.push(FAILED(), FAILED());
    await session.open();
    const retried = session.retry();
    expect((await retried).status).toBe('failed');
    expect(session.retry()).toBe(retried);
    expect(session.open()).toBe(retried);
    expect(connections.opened).toHaveLength(2);
    expect(runner.stats.calls).toBe(2);
  });

  it('there is no automatic retry', async () => {
    const { connections, runner, session } = setup(5);
    runner.script.push(FAILED());
    await session.open();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(connections.opened).toHaveLength(1);
    expect(runner.stats.calls).toBe(1);
  });

  it('retry is forbidden after quarantined: the same result, no connection, no migration', async () => {
    const { connections, runner, session } = setup();
    runner.script.push(JOURNAL());
    const promise = session.open();
    const result = await promise;
    expect(result.status).toBe('quarantined');
    expectJustifiedIfQuarantined(result);
    expect(session.retry()).toBe(promise);
    expect(session.open()).toBe(promise);
    expect(connections.opened).toHaveLength(1);
    expect(connections.opened[0].closeCalls).toBe(1);
    expect(runner.stats.calls).toBe(1);
  });

  it('a secondary error during a retry quarantines it', async () => {
    const { connections, runner, session } = setup();
    runner.script.push(FAILED(), { status: 'quarantined', primary: lexerError(), rollbackErrors: ['rollback'], fkRestoreErrors: [] });
    await session.open();
    const result = await session.retry();
    expect(result).toMatchObject({ status: 'quarantined', rollbackErrors: ['rollback'], closeErrors: [] });
    expectJustifiedIfQuarantined(result);
    expect(session.retry()).toBe(session.open());
    expect(connections.opened).toHaveLength(2);
  });

  it('retry while no session exists rejects with a usage error, and opens nothing', async () => {
    const { connections, session } = setup();
    await expect(session.retry()).rejects.toBeInstanceOf(NourSessionUsageError);
    const ready = asReady(await session.open());
    ready.close();
    await expect(session.retry()).rejects.toBeInstanceOf(NourSessionUsageError);
    expect(connections.opened).toHaveLength(1);
  });

  it('retry while an operation is pending returns that operation', async () => {
    const { connections, runner, session } = setup();
    const hold = gate();
    runner.script.push(hold.held);
    const open = session.open();
    expect(session.retry()).toBe(open);
    hold.release(READY);
    await open;
    expect(connections.opened).toHaveLength(1);
  });
});

describe('quarantine always has a motive', () => {
  it('quarantineMotive: secondary errors, journal-inconsistent, foreign-keys-state-uncertain, or none', () => {
    const base = { rollbackErrors: [], fkRestoreErrors: [], closeErrors: [] };
    expect(quarantineMotive({ ...base, primary: lexerError() })).toBeNull();
    expect(quarantineMotive({ ...base, primary: lexerError(), closeErrors: ['x'] })).toBe('secondary-errors');
    expect(quarantineMotive({ ...base, primary: lexerError(), rollbackErrors: ['x'] })).toBe('secondary-errors');
    expect(quarantineMotive({ ...base, primary: lexerError(), fkRestoreErrors: ['x'] })).toBe('secondary-errors');
    expect(quarantineMotive({ ...base, primary: journalError() })).toBe('journal-inconsistent');
    expect(quarantineMotive({ ...base, primary: error({ category: 'foreign-keys-state-uncertain', reason: 'x' }) })).toBe(
      'foreign-keys-state-uncertain'
    );
  });

  it('a failed runner outcome whose connection does not close becomes a justified quarantine', async () => {
    const { connections, runner, session } = setup();
    runner.script.push(FAILED());
    const busy = new Error('busy');
    connections.closeFailures.push(busy);
    const result = await session.open();
    expect(result).toMatchObject({ status: 'quarantined', closeErrors: [busy] });
    expectJustifiedIfQuarantined(result);
    expect(session.retry()).toBe(session.open());
    expect(connections.opened).toHaveLength(1);
  });

  it.each<[string, () => MigrationError]>([
    ['journal-inconsistent', journalError],
    ['foreign-keys-state-uncertain', () => error({ category: 'foreign-keys-state-uncertain', reason: 'foreign_keys read 0' })],
  ])('a failed runner outcome with a primary %s is a quarantine: no new connection, no retry', async (category, primaryError) => {
    const { connections, runner, session } = setup();
    const primary = primaryError();
    runner.script.push({ status: 'failed', primary, rollbackErrors: [], fkRestoreErrors: [] });
    const promise = session.open();
    const result = await promise;
    expect(result).toMatchObject({ status: 'quarantined', rollbackErrors: [], fkRestoreErrors: [], closeErrors: [] });
    if (result.status !== 'quarantined') throw new Error('unreachable');
    expect(result.primary).toBe(primary);
    expect(result.primary.details).toBe(primary.details);
    expect(quarantineMotive(result)).toBe(category);
    expect(connections.opened[0].closeCalls).toBe(1);
    expect(isClosed(connections.opened[0].raw)).toBe(true);

    expect(session.retry()).toBe(promise);
    expect(session.retry()).toBe(promise);
    expect(session.open()).toBe(promise);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connections.opened).toHaveLength(1);
    expect(runner.stats.calls).toBe(1);
  });

  it.each<[string, () => unknown]>([
    ['a quarantine without motive', () => ({ status: 'quarantined', primary: lexerError(), rollbackErrors: [], fkRestoreErrors: [] })],
    ['an unknown status', () => ({ status: 'done' })],
    ['a failure without primary error', () => ({ status: 'failed', rollbackErrors: [], fkRestoreErrors: [] })],
    ['not an object', () => null],
  ])('a runner outcome that breaks its contract (%s) is a quarantine for an uncertain state', async (_, outcome) => {
    const { connections, runner, session } = setup();
    runner.script.push(outcome() as MigrationOutcome);
    const result = await session.open();
    expect(result.status).toBe('quarantined');
    if (result.status !== 'quarantined') throw new Error('unreachable');
    expect(result.primary.category).toBe('foreign-keys-state-uncertain');
    expectJustifiedIfQuarantined(result);
    expect(connections.opened[0].closeCalls).toBe(1);
  });

  it('a failed outcome carrying a secondary error is kept as a quarantine, with its errors', async () => {
    const { runner, session } = setup();
    runner.script.push({ status: 'failed', primary: lexerError(), rollbackErrors: ['rollback'], fkRestoreErrors: [] } as unknown as MigrationOutcome);
    const result = await session.open();
    expect(result).toMatchObject({ status: 'quarantined', rollbackErrors: ['rollback'] });
    expectJustifiedIfQuarantined(result);
  });

  it('a runner that rejects is a quarantine for an uncertain state, with the cause, and the connection is closed', async () => {
    const { connections, runner, session } = setup();
    const crash = new Error('runner crashed');
    runner.script.push(crash);
    const result = await session.open();
    expect(result.status).toBe('quarantined');
    if (result.status !== 'quarantined') throw new Error('unreachable');
    expect(result.primary.details).toMatchObject({ category: 'foreign-keys-state-uncertain', cause: crash });
    expect(connections.opened[0].closeCalls).toBe(1);
  });
});

describe('no concurrent connection or migration', () => {
  it('under interleaved open(), retry() and close() calls, at most one connection and one run at a time', async () => {
    const { connections, runner, session } = setup(3);
    runner.script.push(FAILED(), FAILED(), READY);
    const results: NourDatabaseOpenResult[] = [];
    for (let round = 0; round < 4; round += 1) {
      const calls = [session.open(), session.retry().catch(() => session.open()), session.open(), session.retry().catch(() => session.open())];
      results.push(...(await Promise.all(calls)));
      const last = results[results.length - 1];
      if (last.status === 'ready' && round === 2) last.close();
    }
    for (const result of results) expectJustifiedIfQuarantined(result);
    expect(connections.maxOpen).toBe(1);
    expect(runner.stats.maxRunning).toBe(1);
    expect(runner.stats.calls).toBe(connections.opened.length);
  });

  it('the coordinator refuses an invalid retry budget', () => {
    const { connections, runner } = setup();
    for (const maxRetries of [-1, 1.5, Number.NaN]) {
      expect(() => createNourDatabaseSession({ connect: connections.connect, migrate: runner.migrate, maxRetries })).toThrow(RangeError);
    }
  });
});
