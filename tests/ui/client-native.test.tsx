/**
 * The native client (`src/db/client.native.ts`), under the jest-expo preset.
 *
 * expo-sqlite, its Drizzle driver and expo-crypto are native modules: they are replaced here.
 * - expo-sqlite: a fake `SQLiteDatabase` over a real sql.js connection, so that the real runner and
 *   session run on real SQL through the client's own executor.
 * - expo-crypto: `digest` computed by `node:crypto`.
 * The real device check is the development self-test (`src/app/dev-sqlite.tsx`).
 */
import type { Database, SqlJsStatic } from 'sql.js';

import { REFERENCE_MIGRATIONS } from '@/db/dev-autotest';

import { isAutocommit, loadEngine } from '../db/support/database';

type Hash = { update(data: Uint8Array): Hash; digest(): Uint8Array };
const nodeCrypto = jest.requireActual<{ createHash(algorithm: 'sha256'): Hash }>('crypto');

/** A fake expo-sqlite connection over sql.js: the synchronous methods the client uses. */
function fakeExpoDatabase(raw: Database) {
  const run = (sql: string, params: unknown[]) => {
    const statement = raw.prepare(sql);
    try {
      statement.bind(params as never);
      const rows: Record<string, unknown>[] = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally {
      statement.free();
    }
  };
  return {
    raw,
    runSync: jest.fn((sql: string, params: unknown[]) => {
      run(sql, params);
      return { changes: 0, lastInsertRowId: 0 };
    }),
    getAllSync: jest.fn((sql: string, params: unknown[]) => run(sql, params)),
    isInTransactionSync: jest.fn(() => !isAutocommit(raw)),
    closeSync: jest.fn(() => raw.close()),
  };
}
type FakeExpoDatabase = ReturnType<typeof fakeExpoDatabase>;

const mockOpenDatabaseSync = jest.fn<FakeExpoDatabase, [string, unknown]>();
jest.mock('expo-sqlite', () => ({ openDatabaseSync: (name: string, options: unknown) => mockOpenDatabaseSync(name, options) }));
jest.mock('drizzle-orm/expo-sqlite', () => ({ drizzle: (client: unknown) => ({ drizzleOver: client }) }));

const mockDigest = jest.fn(async (_algorithm: string, data: Uint8Array) => {
  const bytes = nodeCrypto.createHash('sha256').update(data).digest();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
});
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digest: (algorithm: string, data: Uint8Array) => mockDigest(algorithm, data),
}));

type Client = typeof import('@/db/client.native');

/** A fresh client module: its session is a module singleton. */
function freshClient(): Client {
  let client: Client | undefined;
  jest.isolateModules(() => {
    client = jest.requireActual<Client>('@/db/client.native');
  });
  return client as Client;
}

let SQL: SqlJsStatic;
beforeAll(async () => {
  SQL = await loadEngine();
});
beforeEach(() => {
  mockOpenDatabaseSync.mockReset();
  mockDigest.mockClear();
});

describe('the executor', () => {
  const fake = () => ({ runSync: jest.fn(), getAllSync: jest.fn(() => [{ a: 1 }]), isInTransactionSync: jest.fn(() => false) });

  it('maps run, all and isInTransaction to runSync, getAllSync and isInTransactionSync, params as an array', () => {
    const { expoExecutor } = freshClient();
    const db = fake();
    const executor = expoExecutor(db as never);
    executor.run('INSERT INTO t VALUES (?, ?)', [1, 'x']);
    executor.run('BEGIN IMMEDIATE');
    expect(db.runSync.mock.calls).toEqual([
      ['INSERT INTO t VALUES (?, ?)', [1, 'x']],
      ['BEGIN IMMEDIATE', []],
    ]);
    expect(executor.all('SELECT a FROM t', [null])).toEqual([{ a: 1 }]);
    expect(db.getAllSync).toHaveBeenCalledWith('SELECT a FROM t', [null]);
    expect(executor.isInTransaction()).toBe(false);
  });

  it('throws the driver error unchanged', () => {
    const { expoExecutor } = freshClient();
    const error = new Error('SQLITE_ERROR');
    const db = { ...fake(), runSync: jest.fn(() => { throw error; }) };
    expect(() => expoExecutor(db as never).run('X')).toThrow(error);
  });
});

describe('the SHA-256 port', () => {
  it('hexadecimal of a known vector: SHA-256("abc")', () => {
    const { toHex } = freshClient();
    const bytes = nodeCrypto.createHash('sha256').update(new TextEncoder().encode('abc')).digest();
    expect(toHex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + 32) as ArrayBuffer)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
    expect(toHex(new Uint8Array([0, 1, 15, 16, 255]).buffer)).toBe('00010f10ff');
  });

  it('asks expo-crypto for SHA-256 of the exact bytes', async () => {
    const { expoSha256 } = freshClient();
    const bytes = new TextEncoder().encode('abc');
    await expect(expoSha256(bytes)).resolves.toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(mockDigest).toHaveBeenCalledWith('SHA-256', bytes);
  });
});

describe('openNourDatabase()', () => {
  it('opens nour.db, migrates it through the real runner, and hands over the Drizzle database: ready', async () => {
    const db = fakeExpoDatabase(new SQL.Database());
    mockOpenDatabaseSync.mockReturnValue(db);
    const client = freshClient();
    const result = await client.openNourDatabase();
    // A new native connection on every opening: never expo-sqlite's cached one.
    expect(mockOpenDatabaseSync).toHaveBeenCalledWith('nour.db', { useNewConnection: true });
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(result.database).toEqual({ drizzleOver: db });
    // The journal holds the hashes Node computes: the client's port gave the reference SHA-256.
    const rows = db.getAllSync('SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY id', []);
    expect(rows).toEqual(REFERENCE_MIGRATIONS.map(({ id, sha256, when }) => ({ id, hash: sha256, created_at: when })));
    expect(db.getAllSync('PRAGMA foreign_keys', [])).toEqual([{ foreign_keys: 1 }]);
    // One connection, shared by every call.
    expect(await client.openNourDatabase()).toBe(result);
    expect(mockOpenDatabaseSync).toHaveBeenCalledTimes(1);
    expect(result.close()).toEqual({ status: 'closed' });
    expect(db.closeSync).toHaveBeenCalledTimes(1);
  });

  it('a second launch on the same file applies nothing', async () => {
    const raw = new SQL.Database();
    const first = fakeExpoDatabase(raw);
    first.closeSync.mockImplementation(() => undefined);
    mockOpenDatabaseSync.mockReturnValue(first);
    const launch1 = await freshClient().openNourDatabase();
    if (launch1.status === 'ready') launch1.close();

    const second = fakeExpoDatabase(raw);
    mockOpenDatabaseSync.mockReturnValue(second);
    expect((await freshClient().openNourDatabase()).status).toBe('ready');
    const statements = second.runSync.mock.calls.map(([sql]) => sql);
    expect(statements.some((sql) => sql.startsWith('INSERT INTO "__drizzle_migrations"'))).toBe(false);
    expect(statements.some((sql) => /CREATE TABLE `/.test(sql))).toBe(false);
  });

  it('opening fails: failed, with the original error as cause; one manual retry opens a new connection', async () => {
    const error = new Error('unable to open database file');
    mockOpenDatabaseSync.mockImplementationOnce(() => {
      throw error;
    });
    const client = freshClient();
    const failed = await client.openNourDatabase();
    expect(failed.status).toBe('failed');
    if (failed.status !== 'failed') return;
    expect(failed.primary.details).toEqual({ category: 'sqlite-runtime-error', reason: 'opening the database failed', cause: error });

    const db = fakeExpoDatabase(new SQL.Database());
    mockOpenDatabaseSync.mockReturnValue(db);
    const retried = await client.retryNourDatabase();
    expect(retried.status).toBe('ready');
    expect(mockOpenDatabaseSync).toHaveBeenCalledTimes(2);
    expect(mockOpenDatabaseSync.mock.calls.map(([, options]) => options)).toEqual([{ useNewConnection: true }, { useNewConnection: true }]);
    if (retried.status === 'ready') retried.close();
  });

  it('allows exactly one manual retry per session', async () => {
    mockOpenDatabaseSync.mockImplementation(() => {
      throw new Error('locked');
    });
    const client = freshClient();
    await client.openNourDatabase();
    const second = await client.retryNourDatabase();
    expect(await client.retryNourDatabase()).toBe(second);
    expect(mockOpenDatabaseSync).toHaveBeenCalledTimes(2);
  });
});
