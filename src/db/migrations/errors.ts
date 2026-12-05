/**
 * Errors of the NOUR migration runner (sub-step 5.5.2).
 *
 * A runner failure is reported by exactly one primary `MigrationError`. Its category says where the
 * failure was detected:
 *
 * | Category                       | Detected                                                      | Executed SQL |
 * |--------------------------------|---------------------------------------------------------------|--------------|
 * | `lexer-invalid`                | Phase 0: a block is structurally invalid for the NOUR grammar | none         |
 * | `lexer-unsupported`            | Phase 0: a recognized statement outside the NOUR subset       | none         |
 * | `sqlite-runtime-error`         | Phase 1: SQLite refused a statement accepted by the lexer     | rolled back  |
 * | `journal-inconsistent`         | Phase 1: the journal is not a strict prefix of the bundle     | rolled back  |
 * | `foreign-key-violation`        | Phase 1: `PRAGMA foreign_key_check` returned rows             | rolled back  |
 * | `foreign-keys-state-uncertain` | Phase 1: the transaction or `foreign_keys` state is unknown   | uncertain    |
 * | `bundle-preparation-failed`    | Phase 0: the bundle is malformed, or the SHA-256 port failed  | none         |
 *
 * The lexer is not a validator of the SQLite grammar: a statement it accepts can still be refused by
 * SQLite, which is then a `sqlite-runtime-error`.
 *
 * Quarantine is not a category: it is a state of the database (see `MigrationOutcome` in
 * `contracts.ts`). Errors raised while rolling back or restoring `foreign_keys` never replace the
 * primary error: the outcome keeps them in separate lists.
 */

/** The seven categories, in the order of the table above. */
export const MIGRATION_ERROR_CATEGORIES = [
  'lexer-invalid',
  'lexer-unsupported',
  'sqlite-runtime-error',
  'journal-inconsistent',
  'foreign-key-violation',
  'foreign-keys-state-uncertain',
  'bundle-preparation-failed',
] as const;

export type MigrationErrorCategory = (typeof MIGRATION_ERROR_CATEGORIES)[number];

/** A migration of the bundle: its journal `tag` and `idx`. */
export type MigrationRef = { readonly tag: string; readonly idx: number };

/**
 * A global position in the canonical text of the whole migration (BOM removed, line endings
 * normalized to `\n`), not in its block. Line and column both from 1; the column counts UTF-16 code
 * units, and a tab counts as one.
 */
export type SourcePosition = { readonly line: number; readonly column: number };

/** A block rejected by the lexer. The position is always known. No SQL has been executed. */
export type LexerErrorDetails = {
  readonly category: 'lexer-invalid' | 'lexer-unsupported';
  readonly migration: MigrationRef;
  /** Index of the block in the migration, from 0, as split on `--> statement-breakpoint`. */
  readonly block: number;
  readonly position: SourcePosition;
  /** Exact text of the block around the error, at most 120 UTF-16 code units, centered on it when possible. */
  readonly excerpt: string;
  /** The precise reason of the rejection. */
  readonly reason: string;
};

/**
 * A statement refused by SQLite. `cause` is always the original error thrown by the driver.
 *
 * `migration`, `block` and `excerpt` are present when the statement is a migration block, and absent
 * for the runner's own statements (`BEGIN IMMEDIATE`, journal creation, reading or insertion,
 * `COMMIT`). `position` is present only if SQLite really reports one: expo-sqlite documents none.
 */
export type SqliteRuntimeErrorDetails = {
  readonly category: 'sqlite-runtime-error';
  readonly migration?: MigrationRef;
  readonly block?: number;
  readonly excerpt?: string;
  readonly position?: SourcePosition;
  readonly reason: string;
  readonly cause: unknown;
};

/**
 * The journal `__drizzle_migrations` is not a strict prefix of the bundle: a gap, an extra row, an
 * unexpected id, or a divergent timestamp or SHA-256. `row` is the index, from 0, of the first row in
 * `ORDER BY id` that does not match; `migration` the bundle entry expected at that row, if any.
 */
export type JournalInconsistentDetails = {
  readonly category: 'journal-inconsistent';
  readonly row?: number;
  readonly migration?: MigrationRef;
  readonly reason: string;
};

/** One row of `PRAGMA foreign_key_check`. */
export type ForeignKeyViolation = {
  readonly table: string;
  readonly rowid: number | null;
  readonly parent: string;
  readonly fkid: number;
};

/** `PRAGMA foreign_key_check` returned rows before `COMMIT`: the transaction is rolled back. */
export type ForeignKeyViolationDetails = {
  readonly category: 'foreign-key-violation';
  readonly violations: readonly ForeignKeyViolation[];
  readonly reason: string;
};

/**
 * The transaction state or the `foreign_keys` setting could not be confirmed: a transaction open
 * before the runner started or still open after `COMMIT`/`ROLLBACK`, `foreign_keys` not read back as
 * expected, or a read that threw (then kept in `cause`). Always leads to quarantine.
 */
export type ForeignKeysStateUncertainDetails = {
  readonly category: 'foreign-keys-state-uncertain';
  readonly reason: string;
  readonly cause?: unknown;
};

/**
 * The bundle `drizzle/migrations.js` could not be prepared in phase 0: its structure breaks a rule
 * of the journal (shape, `idx`, `m<idx>` keys, `when`, `tag`, `breakpoints`, SQL strings), or the
 * SHA-256 port rejected or returned something other than 64 hexadecimal characters. No SQL has been
 * executed, and the outcome is `failed`, never `quarantined`.
 *
 * `migration` is the journal entry concerned, when its `tag` and `idx` are themselves valid. `cause`
 * is the error rejected by the SHA-256 port, kept by identity, and absent otherwise.
 */
export type BundlePreparationFailedDetails = {
  readonly category: 'bundle-preparation-failed';
  readonly migration?: MigrationRef;
  readonly reason: string;
  readonly cause?: unknown;
};

export type MigrationErrorDetails =
  | LexerErrorDetails
  | SqliteRuntimeErrorDetails
  | JournalInconsistentDetails
  | ForeignKeyViolationDetails
  | ForeignKeysStateUncertainDetails
  | BundlePreparationFailedDetails;

function describe(details: MigrationErrorDetails): string {
  const where: string[] = [];
  if ('migration' in details && details.migration) where.push(`${details.migration.tag} (#${details.migration.idx})`);
  if ('block' in details && details.block !== undefined) where.push(`block ${details.block}`);
  if ('position' in details && details.position) where.push(`${details.position.line}:${details.position.column}`);
  if ('row' in details && details.row !== undefined) where.push(`journal row ${details.row}`);
  return `[${details.category}]${where.length > 0 ? ` ${where.join(', ')}` : ''}: ${details.reason}`;
}

/**
 * The error of a migration run. `details` holds the typed fields of its category; `cause`, when the
 * details carry one, is the original error, kept by identity.
 */
export class MigrationError extends Error {
  readonly details: MigrationErrorDetails;

  constructor(details: MigrationErrorDetails) {
    super(describe(details));
    this.name = 'MigrationError';
    this.details = details;
    if ('cause' in details) this.cause = details.cause;
  }

  get category(): MigrationErrorCategory {
    return this.details.category;
  }
}

export const isMigrationError = (value: unknown): value is MigrationError => value instanceof MigrationError;
