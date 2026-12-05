/**
 * The NOUR migration runner (sub-step 5.5.2.4): phase 0 (`bundle.ts`), then phase 1 on ONE
 * synchronous connection, as frozen in the plan of 13 November (§2.4).
 *
 * ```
 * phase 0  prepareMigrationBundle: a rejection is `failed`, and no SQL at all is run, not even a PRAGMA
 * try
 *   1. isInTransaction() must be false; otherwise uncertain, stop. A transaction open before the run
 *      is not the runner's: it is never rolled back by the runner.
 *   2. PRAGMA foreign_keys = OFF, read back as 0; otherwise uncertain, stop. No migration SQL runs
 *      unless OFF is confirmed.
 *   3. BEGIN IMMEDIATE
 *   4. CREATE TABLE IF NOT EXISTS __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL,
 *      created_at NUMERIC), inside the transaction
 *   5. SELECT … ORDER BY id: a strict prefix of the bundle, row k ⇔ id = k + 1, created_at = when[k],
 *      hash = sha256[k]; otherwise `journal-inconsistent`
 *   6. each pending migration: its blocks one by one, then its journal row (id = k + 1)
 *   7. PRAGMA foreign_key_check: any row is a `foreign-key-violation`
 *   8. COMMIT
 *   9. any error after BEGIN: ROLLBACK (its failure goes to `rollbackErrors`, and makes the state uncertain)
 * finally, always, including when the failure happened before BEGIN
 *   a. only for the runner's own transaction (step 1 confirmed none was open before): if a
 *      transaction is still open after COMMIT or ROLLBACK, one ROLLBACK attempt, then a new reading;
 *      still open, or unreadable: uncertain
 *   b. PRAGMA foreign_keys = ON, read back as 1; otherwise `fkRestoreErrors`, uncertain
 *   c. uncertain, any secondary error, or a primary `journal-inconsistent`: quarantined
 * ```
 *
 * `primary` is set once, by the first error, and never replaced: the errors of steps 9, a and b go to
 * `rollbackErrors` (ROLLBACK, and the reading of the transaction state after the run: a reading that
 * throws or is not a boolean, or a transaction still open after the ROLLBACK attempt) and
 * `fkRestoreErrors` (restoring or reading back `foreign_keys`), in the order they occurred.
 *
 * Pure module: no driver, no file access. Its only inputs are the bundle, the executor and the SHA-256
 * port. It never rejects, and its outcome is frozen.
 */
import { prepareMigrationBundle, type PreparedMigration } from './bundle';
import type {
  MigrationOutcome,
  MigrationSqlExecutor,
  RunMigrations,
  SqlRow,
} from './contracts';
import { MigrationError, type ForeignKeyViolation, type MigrationRef } from './errors';

export const JOURNAL_TABLE = '__drizzle_migrations';

/** The runner's own statements, exactly as executed. */
export const RUNNER_SQL = Object.freeze({
  foreignKeysOff: 'PRAGMA foreign_keys = OFF',
  foreignKeysOn: 'PRAGMA foreign_keys = ON',
  readForeignKeys: 'PRAGMA foreign_keys',
  begin: 'BEGIN IMMEDIATE',
  createJournal: `CREATE TABLE IF NOT EXISTS "${JOURNAL_TABLE}" (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)`,
  readJournal: `SELECT id, hash, created_at FROM "${JOURNAL_TABLE}" ORDER BY id`,
  insertJournal: `INSERT INTO "${JOURNAL_TABLE}" (id, hash, created_at) VALUES (?, ?, ?)`,
  foreignKeyCheck: 'PRAGMA foreign_key_check',
  commit: 'COMMIT',
  rollback: 'ROLLBACK',
});

/** Length of the excerpt of a block refused by SQLite, in UTF-16 code units. */
const EXCERPT_LENGTH = 120;

/** The first 120 UTF-16 units of a block: SQLite gives no position. A surrogate pair is never split. */
export function sqliteExcerpt(block: string): string {
  if (block.length <= EXCERPT_LENGTH) return block;
  const high = block.charCodeAt(EXCERPT_LENGTH - 1);
  const low = block.charCodeAt(EXCERPT_LENGTH);
  const splitsPair = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
  return block.slice(0, splitsPair ? EXCERPT_LENGTH - 1 : EXCERPT_LENGTH);
}

/** A value as written in a reason: strings quoted, so that `"1"` is not read as the number 1. */
const shown = (value: unknown) => (typeof value === 'string' ? JSON.stringify(value) : String(value));

function sqliteError(
  reason: string,
  cause: unknown,
  where?: { readonly migration: MigrationRef; readonly block: number; readonly excerpt: string }
): MigrationError {
  return new MigrationError(Object.freeze({ category: 'sqlite-runtime-error' as const, ...where, reason, cause }));
}

function uncertainError(reason: string, cause?: { readonly cause: unknown }): MigrationError {
  return new MigrationError(
    Object.freeze({ category: 'foreign-keys-state-uncertain' as const, reason, ...(cause ? { cause: cause.cause } : {}) })
  );
}

function journalError(reason: string, row: number, migration?: MigrationRef): MigrationError {
  return new MigrationError(
    Object.freeze({ category: 'journal-inconsistent' as const, row, ...(migration ? { migration } : {}), reason })
  );
}

function freezeOutcome(outcome: MigrationOutcome): MigrationOutcome {
  if (outcome.status !== 'ready') {
    Object.freeze(outcome.rollbackErrors);
    Object.freeze(outcome.fkRestoreErrors);
  }
  return Object.freeze(outcome);
}

/** Phase 1, synchronous, on the executor's single connection. */
function applyMigrations(migrations: readonly PreparedMigration[], executor: MigrationSqlExecutor): MigrationOutcome {
  let primary: MigrationError | null = null;
  const rollbackErrors: unknown[] = [];
  const fkRestoreErrors: unknown[] = [];
  let uncertain = false;
  /** Step 1 confirmed that no transaction was open: any transaction open afterwards is the runner's. */
  let owned = false;

  const fail = (error: MigrationError) => {
    if (primary === null) primary = error;
  };

  /** `PRAGMA foreign_keys`, read back: its value, or the error thrown by the reading. */
  const readForeignKeys = (): { readonly value: unknown } | { readonly error: unknown } => {
    try {
      const rows = executor.all(RUNNER_SQL.readForeignKeys);
      return { value: rows.length === 1 ? rows[0].foreign_keys : undefined };
    } catch (error) {
      return { error };
    }
  };

  const rollback = () => {
    try {
      executor.run(RUNNER_SQL.rollback);
    } catch (error) {
      rollbackErrors.push(error);
      uncertain = true;
    }
  };

  /** Steps 4 to 8, inside the transaction. False after the first error, which is then `primary`. */
  function transaction(): boolean {
    try {
      executor.run(RUNNER_SQL.createJournal);
    } catch (cause) {
      fail(sqliteError('creating the journal failed', cause));
      return false;
    }

    let rows: SqlRow[];
    try {
      rows = executor.all(RUNNER_SQL.readJournal);
    } catch (cause) {
      fail(sqliteError('reading the journal failed', cause));
      return false;
    }
    for (const [k, row] of rows.entries()) {
      const expected = migrations[k];
      if (expected === undefined) {
        fail(journalError(`the journal has ${rows.length} rows, but the bundle only ${migrations.length} migrations`, k));
        return false;
      }
      const { migration, when, sha256 } = expected;
      if (row.id !== k + 1) {
        fail(journalError(`journal row ${k} has id ${shown(row.id)}, expected ${k + 1}`, k, migration));
        return false;
      }
      if (row.created_at !== when) {
        fail(journalError(`journal row ${k} has created_at ${shown(row.created_at)}, expected ${when}`, k, migration));
        return false;
      }
      if (row.hash !== sha256) {
        fail(journalError(`journal row ${k} has hash ${shown(row.hash)}, expected ${sha256}`, k, migration));
        return false;
      }
    }

    for (let k = rows.length; k < migrations.length; k += 1) {
      const { migration, when, sha256, blocks } = migrations[k];
      for (const [block, sql] of blocks.entries()) {
        try {
          executor.run(sql);
        } catch (cause) {
          fail(sqliteError('SQLite refused the block', cause, { migration, block, excerpt: sqliteExcerpt(sql) }));
          return false;
        }
      }
      try {
        executor.run(RUNNER_SQL.insertJournal, [k + 1, sha256, when]);
      } catch (cause) {
        fail(sqliteError(`recording ${migration.tag} (#${migration.idx}) in the journal failed`, cause));
        return false;
      }
    }

    let check: SqlRow[];
    try {
      check = executor.all(RUNNER_SQL.foreignKeyCheck);
    } catch (cause) {
      fail(sqliteError('PRAGMA foreign_key_check failed', cause));
      return false;
    }
    if (check.length > 0) {
      const violations: ForeignKeyViolation[] = check.map((row) =>
        Object.freeze({
          table: String(row.table),
          rowid: typeof row.rowid === 'number' ? row.rowid : null,
          parent: String(row.parent),
          fkid: Number(row.fkid),
        })
      );
      fail(
        new MigrationError(
          Object.freeze({
            category: 'foreign-key-violation' as const,
            violations: Object.freeze(violations),
            reason: `PRAGMA foreign_key_check returned ${violations.length} row(s)`,
          })
        )
      );
      return false;
    }

    try {
      executor.run(RUNNER_SQL.commit);
    } catch (cause) {
      fail(sqliteError('COMMIT failed', cause));
      return false;
    }
    return true;
  }

  /** Steps 1 to 9. */
  function steps() {
    let open: unknown;
    try {
      open = executor.isInTransaction();
    } catch (cause) {
      uncertain = true;
      fail(uncertainError('the transaction state could not be read before the run', { cause }));
      return;
    }
    if (open !== false) {
      uncertain = true;
      fail(
        uncertainError(
          open === true
            ? 'a transaction was already open before the run: it is not the runner’s, and is left untouched'
            : `isInTransaction() returned ${shown(open)} before the run`
        )
      );
      return;
    }
    owned = true;

    try {
      executor.run(RUNNER_SQL.foreignKeysOff);
    } catch (cause) {
      uncertain = true;
      fail(uncertainError('PRAGMA foreign_keys = OFF failed', { cause }));
      return;
    }
    const off = readForeignKeys();
    if ('error' in off) {
      uncertain = true;
      fail(uncertainError('foreign_keys could not be read back after OFF', { cause: off.error }));
      return;
    }
    if (off.value !== 0) {
      uncertain = true;
      fail(uncertainError(`foreign_keys read back as ${shown(off.value)} after OFF, expected 0`));
      return;
    }

    try {
      executor.run(RUNNER_SQL.begin);
    } catch (cause) {
      fail(sqliteError('BEGIN IMMEDIATE failed', cause));
      return;
    }
    if (!transaction()) rollback();
  }

  try {
    steps();
  } catch (cause) {
    // Only a bug, or an executor that breaks its contract (such as rows that are not an array).
    uncertain = true;
    fail(uncertainError('the runner failed unexpectedly', { cause }));
  }

  // a. The runner's own transaction must be closed before foreign_keys is touched.
  if (owned) {
    // Every reason for uncertainty here is recorded in `rollbackErrors`, so that a quarantine always
    // carries a motive the session recognizes, whatever the primary error.
    const readState = (): boolean | null => {
      try {
        const value = executor.isInTransaction();
        if (typeof value === 'boolean') return value;
        rollbackErrors.push(uncertainError(`isInTransaction() returned ${shown(value)} after the run`));
        return null;
      } catch (error) {
        rollbackErrors.push(error);
        return null;
      }
    };
    let open = readState();
    if (open === true) {
      // COMMIT appeared to succeed: the outcome cannot be `ready`.
      fail(uncertainError('a transaction was still open after COMMIT or ROLLBACK'));
      const recorded = rollbackErrors.length;
      rollback();
      const rollbackThrew = rollbackErrors.length > recorded;
      open = readState();
      // A ROLLBACK that threw is already recorded; one that did not, yet left the transaction open, is not.
      if (open === true && !rollbackThrew) {
        rollbackErrors.push(uncertainError('a transaction is still open after the ROLLBACK attempt'));
      }
    }
    if (open !== false) uncertain = true;
  }

  // b. Always, including when the failure happened before BEGIN.
  try {
    executor.run(RUNNER_SQL.foreignKeysOn);
  } catch (error) {
    fkRestoreErrors.push(error);
    uncertain = true;
  }
  const on = readForeignKeys();
  if ('error' in on) {
    fkRestoreErrors.push(on.error);
    uncertain = true;
  } else if (on.value !== 1) {
    fkRestoreErrors.push(uncertainError(`foreign_keys read back as ${shown(on.value)} after ON, expected 1`));
    uncertain = true;
  }

  // c.
  if (uncertain && primary === null) fail(uncertainError('the transaction or foreign_keys state could not be confirmed'));
  const error = primary as MigrationError | null;
  if (error === null) return freezeOutcome({ status: 'ready' });
  const quarantine =
    uncertain ||
    rollbackErrors.length > 0 ||
    fkRestoreErrors.length > 0 ||
    error.category === 'journal-inconsistent' ||
    error.category === 'foreign-keys-state-uncertain';
  return freezeOutcome(
    quarantine
      ? { status: 'quarantined', primary: error, rollbackErrors, fkRestoreErrors }
      : { status: 'failed', primary: error, rollbackErrors: [], fkRestoreErrors: [] }
  );
}

/**
 * Applies the pending migrations of the bundle. Never rejects: a phase 0 rejection is `failed`
 * without any SQL; an unexpected error in phase 1 is a quarantine.
 */
export const runMigrations: RunMigrations = async ({ bundle, executor, sha256 }) => {
  const prepared = await prepareMigrationBundle(bundle, sha256).catch(
    (cause: unknown) =>
      ({
        ok: false,
        error: new MigrationError(
          Object.freeze({ category: 'bundle-preparation-failed' as const, reason: 'phase 0 failed unexpectedly', cause })
        ),
      }) as const
  );
  if (!prepared.ok) return freezeOutcome({ status: 'failed', primary: prepared.error, rollbackErrors: [], fkRestoreErrors: [] });
  try {
    return applyMigrations(prepared.migrations, executor);
  } catch (cause) {
    return freezeOutcome({
      status: 'quarantined',
      primary: uncertainError('the runner failed unexpectedly', { cause }),
      rollbackErrors: [],
      fkRestoreErrors: [],
    });
  }
};
