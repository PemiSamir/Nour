/**
 * sql.js ports for the NOUR session coordinator (`src/db/session.ts`), so that its rules are tested on
 * real connections, independently of Expo.
 *
 * - `sqlJsExecutor`: the runner's `MigrationSqlExecutor` over one sql.js connection.
 * - `connectionFactory`: a `connect` port that opens a new sql.js database on every call, wrapped by
 *   Drizzle, and records every opening and closing, so that tests can check that no two connections
 *   are ever open at once. A closing can be made to fail.
 */
import { drizzle } from 'drizzle-orm/sql-js';
import type { Database, SqlJsStatic } from 'sql.js';

import type { MigrationSqlExecutor, SqlRow } from '@/db/migrations/contracts';
import * as schema from '@/db/schema';
import type { NourConnection } from '@/db/session';

import { isAutocommit } from './database';

export function sqlJsExecutor(raw: Database): MigrationSqlExecutor {
  return {
    run(sql, params = []) {
      const statement = raw.prepare(sql);
      try {
        statement.bind([...params]);
        statement.step();
      } finally {
        statement.free();
      }
    },
    all(sql, params = []) {
      const statement = raw.prepare(sql);
      try {
        statement.bind([...params]);
        const rows: SqlRow[] = [];
        while (statement.step()) rows.push(statement.getAsObject() as SqlRow);
        return rows;
      } finally {
        statement.free();
      }
    },
    isInTransaction: () => !isAutocommit(raw),
  };
}

export type TrackedConnection = NourConnection & { readonly raw: Database; readonly id: number; closeCalls: number };

export function connectionFactory(SQL: SqlJsStatic) {
  const opened: TrackedConnection[] = [];
  let open = 0;
  let maxOpen = 0;
  /** Errors thrown by the next closings, in order; an empty queue lets closings succeed. */
  const closeFailures: unknown[] = [];
  /** Errors thrown by the next openings, in order. */
  const connectFailures: unknown[] = [];

  function connect(): TrackedConnection {
    const failure = connectFailures.shift();
    if (failure !== undefined) throw failure;
    const raw = new SQL.Database();
    open += 1;
    maxOpen = Math.max(maxOpen, open);
    const connection: TrackedConnection = {
      raw,
      id: opened.length + 1,
      closeCalls: 0,
      executor: sqlJsExecutor(raw),
      database: drizzle(raw, { schema }),
      close() {
        connection.closeCalls += 1;
        const error = closeFailures.shift();
        if (error !== undefined) throw error;
        raw.close();
        open -= 1;
      },
    };
    opened.push(connection);
    return connection;
  }

  return {
    connect,
    opened,
    closeFailures,
    connectFailures,
    get openCount() {
      return open;
    },
    get maxOpen() {
      return maxOpen;
    },
  };
}

/** Whether a sql.js connection is closed: any statement then throws. */
export function isClosed(raw: Database): boolean {
  try {
    raw.exec('SELECT 1');
    return false;
  } catch {
    return true;
  }
}
