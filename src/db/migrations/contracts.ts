/**
 * Contracts of the NOUR migration runner (sub-step 5.5.2). Types only: the runner, the bundle
 * validation and the lexer implement them in the following sub-steps.
 *
 * The runner never depends on a driver. It receives:
 * - the bundle `drizzle/migrations.js` (`{ journal, migrations }`), validated in phase 0 before any SQL;
 * - a `MigrationSqlExecutor` on one connection: expo-sqlite in the app, sql.js in the tests;
 * - a `Sha256Hex`: expo-crypto in the app, `node:crypto` in the Node tests.
 *
 * This module imports no driver, so that the web path never loads expo-sqlite.
 */
import type { MigrationError } from './errors';

export type SqlValue = string | number | null;

export type SqlRow = Readonly<Record<string, SqlValue>>;

/**
 * Synchronous access to ONE SQLite connection. The runner sets `PRAGMA foreign_keys` on this
 * connection, so every call must run on it: never on another connection, such as the one of
 * expo-sqlite `withExclusiveTransactionAsync`.
 *
 * Each method throws the driver's error unchanged; the runner wraps it and keeps it as `cause`.
 */
export interface MigrationSqlExecutor {
  /** Executes exactly one statement, with optional positional parameters. */
  run(sql: string, params?: readonly SqlValue[]): void;
  /** Executes exactly one statement and returns all its rows. */
  all(sql: string, params?: readonly SqlValue[]): SqlRow[];
  /** Whether a transaction is open on the connection. Throws if the state cannot be read. */
  isInTransaction(): boolean;
}

/**
 * SHA-256 of bytes, as 64 lowercase hexadecimal characters. The runner passes the UTF-8 bytes
 * (`TextEncoder`) of the canonical text of a migration: BOM removed, `\r\n` and `\r` turned into `\n`.
 */
export type Sha256Hex = (bytes: Uint8Array) => Promise<string>;

/**
 * Every pending migration was applied in one transaction, or none was pending. The journal is a strict
 * prefix of the bundle, `foreign_keys` is back ON and was read back as 1, and no transaction is open.
 */
export type MigrationReady = { readonly status: 'ready' };

/**
 * The run failed.
 *
 * - `failed`: the state of the database is known. Either no SQL ran (phase 0, lexer), or the
 *   transaction was rolled back, no transaction is open, and `foreign_keys` was read back as 1.
 *   The database keeps the schema it had before the run.
 * - `quarantined`: the database must not be handed to the app. Either the journal is inconsistent
 *   (`journal-inconsistent`), or the transaction or `foreign_keys` state could not be confirmed.
 *
 * In both cases the database is NOT handed to the app.
 *
 * `primary` is the first error and is never replaced. Errors thrown by `ROLLBACK`, and by the
 * restoration or reading of `foreign_keys`, are kept in their own lists, in the order they occurred.
 * Any of them makes the outcome `quarantined`: a `failed` outcome has both lists empty, which the
 * types enforce.
 */
export type MigrationFailed = {
  readonly status: 'failed';
  readonly primary: MigrationError;
  readonly rollbackErrors: readonly [];
  readonly fkRestoreErrors: readonly [];
};

export type MigrationQuarantined = {
  readonly status: 'quarantined';
  readonly primary: MigrationError;
  readonly rollbackErrors: readonly unknown[];
  readonly fkRestoreErrors: readonly unknown[];
};

export type MigrationFailure = MigrationFailed | MigrationQuarantined;

export type MigrationOutcome = MigrationReady | MigrationFailure;

export type RunMigrationsInput = {
  /** The default export of `drizzle/migrations.js`. Typed `unknown`: phase 0 validates its shape. */
  readonly bundle: unknown;
  readonly executor: MigrationSqlExecutor;
  readonly sha256: Sha256Hex;
};

/**
 * Applies the pending migrations of the bundle. Never rejects: every failure, including an
 * unexpected error, is returned as a `MigrationFailure`.
 */
export type RunMigrations = (input: RunMigrationsInput) => Promise<MigrationOutcome>;
