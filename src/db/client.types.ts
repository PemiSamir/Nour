/**
 * Contract shared by the NOUR database clients (sub-step 5.5.2):
 * - `client.ts`: web. NOUR has no SQLite database on the web; returns `unsupported-platform`.
 * - `client.native.ts`: Android and iOS. Opens the expo-sqlite database and runs the NOUR migration
 *   runner. Written once the runner exists.
 *
 * Module resolution:
 * - Metro picks `client.native.ts` on Android and iOS, and `client.ts` on the web.
 * - TypeScript and the Node Jest projects ("unit", "db") resolve `client.ts`.
 *
 * Both files export `openNourDatabase` and `retryNourDatabase`, typed `OpenNourDatabase` and
 * `RetryNourDatabase`, so that both are checked against this contract. No client is called at app
 * startup during 5.5.2. The session rules below are implemented once, independently of the platform,
 * by `session.ts`; the native client only adapts expo-sqlite and Drizzle to it.
 *
 * This module only has type imports, and none from expo-sqlite: it never loads the driver, directly or
 * indirectly, and does not expose it.
 *
 * ## Results
 *
 * | Result                 | Connection                                               | Handed to the app |
 * |------------------------|----------------------------------------------------------|-------------------|
 * | `ready`                | open until `close()`                                     | yes, `database`   |
 * | `failed`               | closed by the client, closure confirmed                  | no                |
 * | `quarantined`          | closure failed, journal inconsistent, or state uncertain | no                |
 * | `unsupported-platform` | never opened                                             | no                |
 *
 * A failure keeps four kinds of errors apart: `primary` (the first error, never replaced), then
 * `rollbackErrors`, `fkRestoreErrors` and `closeErrors`, each in the order they occurred. Any secondary
 * error makes the result `quarantined`: a `failed` result has the three lists empty, which the types
 * enforce. Quarantine is a state of the database, not an error category; its user interface belongs to
 * a dedicated later step.
 *
 * Native opening failure: if `openDatabaseSync()` throws, before the runner, the result is `failed`
 * with a `sqlite-runtime-error` whose `cause` is the original error, and no migration, block, excerpt
 * or position.
 *
 * ## Session rules
 *
 * 1. At most one initialization at a time: one connection, one migration run. A client never opens
 *    concurrent connections and never runs two migrations at once.
 * 2. Every call to `openNourDatabase()` returns the same Promise for the current session. Concurrent
 *    calls share the same operation; once `ready`, the same connection and `database` are reused.
 * 3. After `failed`, `openNourDatabase()` keeps returning that result. Recovery goes only through
 *    `retryNourDatabase()`:
 *    - allowed only after `failed`, which guarantees that the previous connection was closed and that
 *      the rollback and the restoration of `foreign_keys` succeeded;
 *    - opens a NEW connection and runs the runner again; the previous connection is never reused;
 *    - concurrent calls share the same Promise, and `openNourDatabase()` returns it too;
 *    - never automatic, and limited to a fixed number of attempts per session; once exhausted, it
 *      returns the last `failed` result without a new attempt;
 *    - any secondary error during the retry makes it `quarantined`;
 *    - called while an operation is pending or the database is ready, it returns that same Promise;
 *    - called while no session exists, nothing has failed: its Promise rejects with a usage error.
 * 4. After `quarantined`, the database is never reused in the process: both functions return the same
 *    quarantined result, without a new connection, retry or migration.
 * 5. `close()` (see `NourDatabaseReady`) memoizes its first result. After a confirmed closure, the
 *    session is over: a new explicit `openNourDatabase()` creates a new session, whose concurrent calls
 *    share one Promise. After a failed closure, the process is quarantined (rule 4).
 */
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core';

import type { MigrationFailed } from './migrations/contracts';
import type { MigrationError } from './migrations/errors';
import type * as schema from './schema';

/**
 * The Drizzle database over the NOUR schema, with a synchronous session. The run result type is left
 * `unknown` so that the driver's type (expo-sqlite `SQLiteRunResult`) is not exposed;
 * `tests/db/client-contract.test.ts` checks that the Expo Drizzle database is assignable to it.
 */
export type NourDatabase = BaseSQLiteDatabase<'sync', unknown, typeof schema>;

/**
 * Result of `close()`. `closed` only when the driver's close returned without error; otherwise
 * `quarantined`, with the errors in `closeErrors`. A connection is never reported closed without
 * that confirmation.
 */
export type NourDatabaseCloseResult =
  | { readonly status: 'closed' }
  | { readonly status: 'quarantined'; readonly closeErrors: readonly unknown[] };

/**
 * Migrations applied, `foreign_keys` ON.
 *
 * `close()` closes the connection on its first call; every call returns that same result, without a
 * new attempt. After `close()`, `database` must no longer be used, whatever the result.
 */
export type NourDatabaseReady = {
  readonly status: 'ready';
  readonly database: NourDatabase;
  close(): NourDatabaseCloseResult;
};

/** Closure confirmed and no secondary error: the database keeps its schema from before the run. */
export type NourDatabaseFailed = MigrationFailed & { readonly closeErrors: readonly [] };

/**
 * The database must not be used again in the process: no new connection, retry or migration
 * (session rule 4). Its motive is a secondary error, or a primary `journal-inconsistent` or
 * `foreign-keys-state-uncertain`.
 */
export type NourDatabaseQuarantined = {
  readonly status: 'quarantined';
  readonly primary: MigrationError;
  readonly rollbackErrors: readonly unknown[];
  readonly fkRestoreErrors: readonly unknown[];
  readonly closeErrors: readonly unknown[];
};

export type NourDatabaseFailure = NourDatabaseFailed | NourDatabaseQuarantined;

export type NourDatabaseUnsupported = { readonly status: 'unsupported-platform' };

/**
 * Number of explicit `retryNourDatabase()` allowed per session after `failed` (session rule 3): one
 * manual retry, never automatic. The native client passes it to the session, and the app shows its
 * retry button only while a retry remains.
 */
export const NOUR_DATABASE_MAX_RETRIES = 1;

export type NourDatabaseOpenResult = NourDatabaseReady | NourDatabaseFailure | NourDatabaseUnsupported;

/**
 * Opens the NOUR database and applies the pending migrations, following the session rules above.
 * Never rejects: every failure is a `failed` or `quarantined` result.
 */
export type OpenNourDatabase = () => Promise<NourDatabaseOpenResult>;

/**
 * Retries after a `failed` result, following rule 3 above. Rejects only when called while no session
 * exists; every failure of the retry itself is a `failed` or `quarantined` result.
 */
export type RetryNourDatabase = () => Promise<NourDatabaseOpenResult>;
