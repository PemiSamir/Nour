/**
 * NOUR database client for Android and iOS (sub-step 5.5.2.5). Metro resolves this file instead of
 * `client.ts` on native platforms; TypeScript and the Node Jest projects resolve `client.ts`.
 *
 * It only adapts expo-sqlite, Drizzle and expo-crypto to the platform-independent pieces:
 * - `session.ts` owns every session rule (one connection, shared Promise, `failed`, `quarantined`,
 *   one manual retry, idempotent `close()`);
 * - `migrations/runner.ts` applies the bundle `drizzle/migrations.js` on the executor below.
 *
 * The database file is `nour.db`, in expo-sqlite's default directory. The module holds the single
 * session of the process: a quarantine is therefore a quarantine for the process.
 */
import { drizzle } from 'drizzle-orm/expo-sqlite';
import { CryptoDigestAlgorithm, digest } from 'expo-crypto';
import { openDatabaseSync, type SQLiteDatabase } from 'expo-sqlite';

import migrations from '../../drizzle/migrations';
import { NOUR_DATABASE_MAX_RETRIES, type OpenNourDatabase, type RetryNourDatabase } from './client.types';
import type { MigrationSqlExecutor, Sha256Hex, SqlRow } from './migrations/contracts';
import { runMigrations } from './migrations/runner';
import * as schema from './schema';
import { createNourDatabaseSession, type NourConnection } from './session';

export const DATABASE_NAME = 'nour.db';

/**
 * The runner's executor over ONE expo-sqlite connection. `runSync` and `getAllSync` prepare the SQL,
 * which compiles its first statement only: the lexer guarantees one statement per block. Driver
 * errors are thrown unchanged, for the runner to keep them as `cause`.
 */
export function expoExecutor(db: SQLiteDatabase): MigrationSqlExecutor {
  return {
    run(sql, params = []) {
      db.runSync(sql, [...params]);
    },
    all(sql, params = []) {
      return db.getAllSync<SqlRow>(sql, [...params]);
    },
    isInTransaction: () => db.isInTransactionSync(),
  };
}

/** 64 lowercase hexadecimal characters. */
export function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 of the bytes, by expo-crypto (`Crypto.digest`, documented for Android, iOS and web). */
export const expoSha256: Sha256Hex = async (bytes) =>
  toHex(await digest(CryptoDigestAlgorithm.SHA256, bytes as Uint8Array<ArrayBuffer>));

/**
 * expo-sqlite reuses a cached native connection for the same database name unless
 * `useNewConnection` is set: with it, every `connect()` gets its own connection, as the session
 * requires (a retry never reuses the previous connection, and `PRAGMA foreign_keys` set by the runner
 * applies to that connection only).
 */
export const OPEN_OPTIONS = Object.freeze({ useNewConnection: true });

/**
 * Opens a NEW connection on every call. If wrapping it with Drizzle fails, the connection is closed
 * before the error is thrown, as the session requires.
 */
export function connect(): NourConnection {
  const native = openDatabaseSync(DATABASE_NAME, OPEN_OPTIONS);
  try {
    return {
      executor: expoExecutor(native),
      database: drizzle(native, { schema }),
      close: () => native.closeSync(),
    };
  } catch (error) {
    try {
      native.closeSync();
    } catch {
      // The wrapping error is the one reported; Drizzle only wraps an open connection.
    }
    throw error;
  }
}

const session = createNourDatabaseSession({
  connect,
  migrate: (executor) => runMigrations({ bundle: migrations, executor, sha256: expoSha256 }),
  maxRetries: NOUR_DATABASE_MAX_RETRIES,
});

export const openNourDatabase: OpenNourDatabase = () => session.open();

export const retryNourDatabase: RetryNourDatabase = () => session.retry();
