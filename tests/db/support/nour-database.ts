/**
 * NOUR test factory (plan of 13 November, §2.6): a sql.js database migrated by the NOUR runner
 * (`src/db/migrations/runner.ts`), with `node:crypto` as SHA-256 port. It is separate from the
 * reference path, `migratedDatabase` in `database.ts`, which uses the Drizzle Node migrator: the two
 * paths always run on distinct databases.
 */
import { drizzle } from 'drizzle-orm/sql-js';
import type { Database, SqlJsStatic } from 'sql.js';

import migrations from '../../../drizzle/migrations';
import type { MigrationOutcome, Sha256Hex } from '@/db/migrations/contracts';
import { runMigrations } from '@/db/migrations/runner';
import * as schema from '@/db/schema';

import type { NourDb, Row } from './database';
import { rows } from './database';
import { sqlJsExecutor } from './sqljs-session';

/** Node's crypto, without depending on Node type definitions, which the project does not install. */
type Hash = { update(data: Uint8Array): Hash; digest(encoding: 'hex'): string };
const nodeCrypto = jest.requireActual<{ createHash(algorithm: 'sha256'): Hash }>('crypto');

/** The SHA-256 port as the Node tests inject it. */
export const nodeSha256: Sha256Hex = async (bytes) => nodeCrypto.createHash('sha256').update(bytes).digest('hex');

/** Runs the NOUR runner on an existing sql.js connection. */
export const runNour = (raw: Database, bundle: unknown = migrations): Promise<MigrationOutcome> =>
  runMigrations({ bundle, executor: sqlJsExecutor(raw), sha256: nodeSha256 });

/** A new sql.js database migrated by the NOUR runner. Throws if the outcome is not `ready`. */
export async function nourMigratedDatabase(SQL: SqlJsStatic, bundle: unknown = migrations): Promise<{ raw: Database; db: NourDb }> {
  const raw = new SQL.Database();
  const outcome = await runNour(raw, bundle);
  if (outcome.status !== 'ready') {
    raw.close();
    throw new Error(`the NOUR runner did not migrate the database: ${outcome.primary.message}`);
  }
  return { raw, db: drizzle(raw, { schema }) };
}

/**
 * The functional schema: tables, indexes and triggers of `sqlite_master`, without the migration
 * journal and SQLite's internal objects. The internal journals of the two paths are not compared.
 */
export const functionalSchema = (raw: Database): Row[] =>
  rows(
    raw,
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> '__drizzle_migrations' AND name NOT LIKE 'sqlite_%' ORDER BY type, name"
  );
