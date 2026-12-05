/**
 * Phase 0 of the NOUR migration runner (sub-step 5.5.2.3): preparation of the bundle
 * `drizzle/migrations.js`, before any connection and any SQL.
 *
 * 1. The journal of the bundle, validated entirely before any migration is prepared: at least one
 *    entry; `idx` equal to 0, 1, …, n-1 in order; a non-empty `tag` (after trim); `when` a safe
 *    integer from 0, strictly increasing; `breakpoints: true`; one SQL string per entry under its
 *    `m<idx>` key (the `idx` on four digits, as Drizzle reads it), and no other key. `version` and
 *    `dialect` are not checked.
 * 2. Canonical text of each migration: an initial U+FEFF removed, then `\r\n` and lone `\r` turned
 *    into `\n`. Nothing else.
 * 3. SHA-256 of the UTF-8 bytes (`TextEncoder`) of the whole canonical migration, by the injected
 *    port. Its result must be 64 lowercase hexadecimal characters.
 * 4. Split on `--> statement-breakpoint`.
 * 5. The lexer on each block, with the global position of the block in the canonical text.
 *
 * The preparation stops at the first rejection; it is `ok` only once every migration of the bundle
 * passed, including the ones a database may already have applied. A malformed bundle or a failure of
 * the port is a `bundle-preparation-failed` error; a block rejected by the lexer keeps its lexer
 * error. In every case no SQL has run, so the outcome of the run will be `failed`.
 *
 * Pure module: no driver, no file access, no SQL. The result is frozen. The blocks it returns are the
 * canonical ones, exactly as hashed and analysed by the lexer: they are the ones to execute.
 */
import type { Sha256Hex } from './contracts';
import { MigrationError, type BundlePreparationFailedDetails, type MigrationRef, type SourcePosition } from './errors';
import { lexMigrationBlock } from './lexer';

/** The separator of the blocks of a migration, as Drizzle splits them. */
export const STATEMENT_BREAKPOINT = '--> statement-breakpoint';

/** A migration of the bundle, validated by phase 0. */
export type PreparedMigration = {
  readonly migration: MigrationRef;
  /** The journal `when`: the `created_at` of its row in `__drizzle_migrations`. */
  readonly when: number;
  /** SHA-256 of the UTF-8 bytes of the canonical migration, 64 lowercase hexadecimal characters. */
  readonly sha256: string;
  /** The canonical blocks, in order, each accepted by the lexer. */
  readonly blocks: readonly string[];
};

export type BundlePreparationResult =
  | { readonly ok: true; readonly migrations: readonly PreparedMigration[] }
  | { readonly ok: false; readonly error: MigrationError };

type JournalEntry = { readonly migration: MigrationRef; readonly when: number; readonly key: string };

/** The validated journal and the SQL of each entry, or the first structural error. */
type Structure = { readonly entries: readonly JournalEntry[]; readonly sql: readonly string[] } | MigrationError;

const SHA256_HEX = /^[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A value as written in a reason: strings quoted, so that `"1"` is not read as the number 1. */
const shown = (value: unknown) => (typeof value === 'string' ? JSON.stringify(value) : String(value));

const hasOwn = (record: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(record, key);

/** The bundle key of a journal entry, as Drizzle's `readMigrationFiles` builds it. */
const keyOf = (idx: number) => `m${String(idx).padStart(4, '0')}`;

function failure(reason: string, migration?: MigrationRef, cause?: { readonly cause: unknown }): MigrationError {
  const details: BundlePreparationFailedDetails = Object.freeze({
    category: 'bundle-preparation-failed' as const,
    ...(migration ? { migration } : {}),
    reason,
    ...(cause ? { cause: cause.cause } : {}),
  });
  return new MigrationError(details);
}

/** Removes an initial U+FEFF, then turns `\r\n` and lone `\r` into `\n`. Nothing else. */
export function canonicalizeMigration(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom.replace(/\r\n?/g, '\n');
}

/** Step 1: the whole journal and the SQL strings, before any migration is prepared. */
function validateStructure(bundle: unknown): Structure {
  if (!isRecord(bundle)) return failure('the bundle must be an object');
  const { journal, migrations } = bundle;
  if (!isRecord(journal)) return failure('the bundle has no journal object');
  if (!Array.isArray(journal.entries)) return failure('the journal has no entries array');
  if (!isRecord(migrations)) return failure('the bundle has no migrations object');
  const list: readonly unknown[] = journal.entries;
  if (list.length === 0) return failure('the journal has no migration');

  const entries: JournalEntry[] = [];
  const sql: string[] = [];
  let previousWhen = -1;
  for (const [position, entry] of list.entries()) {
    if (!isRecord(entry)) return failure(`journal entry ${position} is not an object`);
    const { idx, tag, when, breakpoints } = entry;
    if (idx !== position) return failure(`journal entry ${position} has idx ${shown(idx)}, expected ${position}`);
    if (typeof tag !== 'string' || tag.trim() === '') return failure(`journal entry ${position} has no tag`);
    const migration: MigrationRef = Object.freeze({ tag, idx: position });
    if (typeof when !== 'number' || !Number.isSafeInteger(when) || when < 0) {
      return failure(`the when of the entry is not a safe integer from 0: ${shown(when)}`, migration);
    }
    if (when <= previousWhen) return failure(`the when of the entry is not after the previous one: ${when}`, migration);
    if (breakpoints !== true) return failure('the entry does not have breakpoints: true', migration);
    const key = keyOf(position);
    if (!hasOwn(migrations, key)) return failure(`the bundle has no migration under ${key}`, migration);
    const text = migrations[key];
    if (typeof text !== 'string') return failure(`the migration under ${key} is not a string`, migration);
    previousWhen = when;
    entries.push({ migration, when, key });
    sql.push(text);
  }

  const expected = new Set(entries.map((entry) => entry.key));
  const extra = Object.keys(migrations).filter((key) => !expected.has(key));
  if (extra.length > 0) return failure(`the bundle has migrations outside the journal: ${extra.join(', ')}`);
  return { entries, sql };
}

/** The blocks of a canonical migration, each with the global position of its first character. */
function splitBlocks(canonical: string): { readonly sql: string; readonly start: SourcePosition }[] {
  const blocks: { sql: string; start: SourcePosition }[] = [];
  let line = 1;
  let lineStart = 0;
  let scanned = 0;
  let offset = 0;
  for (const sql of canonical.split(STATEMENT_BREAKPOINT)) {
    for (; scanned < offset; scanned += 1) {
      if (canonical.charCodeAt(scanned) === 0x0a) {
        line += 1;
        lineStart = scanned + 1;
      }
    }
    blocks.push({ sql, start: { line, column: offset - lineStart + 1 } });
    offset += sql.length + STATEMENT_BREAKPOINT.length;
  }
  return blocks;
}

/**
 * Phase 0: validates the journal, then canonicalizes, hashes, splits and lexes each migration, in
 * order, stopping at the first rejection. Never rejects: a failure of the port is returned as a
 * `bundle-preparation-failed` error, with the port's error as `cause`.
 */
export async function prepareMigrationBundle(bundle: unknown, sha256: Sha256Hex): Promise<BundlePreparationResult> {
  const reject = (error: MigrationError): BundlePreparationResult => Object.freeze({ ok: false as const, error });

  const structure = validateStructure(bundle);
  if (structure instanceof MigrationError) return reject(structure);

  const prepared: PreparedMigration[] = [];
  for (const [position, { migration, when }] of structure.entries.entries()) {
    const canonical = canonicalizeMigration(structure.sql[position]);

    let hash: unknown;
    try {
      hash = await sha256(new TextEncoder().encode(canonical));
    } catch (cause) {
      return reject(failure('the SHA-256 port failed', migration, { cause }));
    }
    if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) {
      return reject(failure('the SHA-256 port did not return 64 lowercase hexadecimal characters', migration));
    }

    const blocks: string[] = [];
    for (const [block, { sql, start }] of splitBlocks(canonical).entries()) {
      const result = lexMigrationBlock({ sql, migration, block, start });
      if (!result.ok) return reject(result.error);
      blocks.push(sql);
    }
    prepared.push(Object.freeze({ migration, when, sha256: hash, blocks: Object.freeze(blocks) }));
  }
  return Object.freeze({ ok: true as const, migrations: Object.freeze(prepared) });
}
