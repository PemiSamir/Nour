/**
 * Phase 0 of the NOUR migration runner (`src/db/migrations/bundle.ts`): the journal, the canonical
 * text, the SHA-256 by the injected port, the split and the lexer on each block, before any SQL.
 *
 * The real bundle is imported as the app imports it, through Babel (see `migrations-import.test.ts`).
 * Synthetic bundles cover each rule. The reference SHA-256 is `node:crypto`, computed here
 * independently of `TextEncoder`, and the hash the Drizzle Node migrator writes in its journal.
 */
import type { SqlJsStatic } from 'sql.js';

import migrations from '../../drizzle/migrations';
import type { Sha256Hex } from '@/db/migrations/contracts';
import {
  canonicalizeMigration,
  prepareMigrationBundle,
  STATEMENT_BREAKPOINT,
  type BundlePreparationResult,
  type PreparedMigration,
} from '@/db/migrations/bundle';
import { MigrationError, type MigrationErrorCategory, type SourcePosition } from '@/db/migrations/errors';

import { loadEngine, migratedDatabase, migrationFile, rows } from './support/database';

/** Node's crypto, without depending on Node type definitions, which the project does not install. */
type Hash = { update(data: Uint8Array | string, encoding?: 'utf8'): Hash; digest(encoding: 'hex'): string };
const nodeCrypto = jest.requireActual<{ createHash(algorithm: 'sha256'): Hash }>('crypto');
const nodeFs = jest.requireActual<{ readFileSync(file: string, encoding: 'utf8'): string }>('fs');

/** SHA-256 of a JavaScript string, encoded in UTF-8 by Node: independent of `TextEncoder`. */
const sha256OfText = (text: string) => nodeCrypto.createHash('sha256').update(text, 'utf8').digest('hex');

/** The port as the Node tests inject it. */
const nodeSha256: Sha256Hex = async (bytes) => nodeCrypto.createHash('sha256').update(bytes).digest('hex');

/** A port that records the bytes it receives, as plain arrays. */
function recordingPort(answer: (bytes: Uint8Array) => Promise<string> = nodeSha256) {
  const calls: number[][] = [];
  const port: Sha256Hex = (bytes) => {
    calls.push(Array.from(bytes));
    return answer(bytes);
  };
  return { port, calls };
}

const key = (idx: number) => `m${String(idx).padStart(4, '0')}`;

type Journal = { entries: { idx: number; tag: string; when: number }[] };
const journal = JSON.parse(migrationFile('meta/_journal.json')) as Journal;

type SyntheticEntry = Record<string, unknown>;
type SyntheticBundle = { journal: Record<string, unknown> & { entries: SyntheticEntry[] }; migrations: Record<string, unknown> };

/** A valid bundle of synthetic migrations, one per SQL text: tags `000<idx>_t`, `when` 1000, 1001, … */
function bundleOf(...sqls: string[]): SyntheticBundle {
  return {
    journal: {
      version: '7',
      dialect: 'sqlite',
      entries: sqls.map((_, idx) => ({ idx, version: '6', when: 1000 + idx, tag: `000${idx}_t`, breakpoints: true })),
    },
    migrations: Object.fromEntries(sqls.map((sql, idx) => [key(idx), sql])),
  };
}

const TABLE_A = 'CREATE TABLE a (x INTEGER);';
const TABLE_B = 'CREATE TABLE b (y TEXT);';
const join = (...blocks: string[]) => blocks.join(`\n${STATEMENT_BREAKPOINT}\n`);

async function prepared(bundle: unknown, port: Sha256Hex = nodeSha256): Promise<readonly PreparedMigration[]> {
  const result = await prepareMigrationBundle(bundle, port);
  if (!result.ok) throw new Error(`rejected: ${result.error.message}`);
  return result.migrations;
}

async function rejection(bundle: unknown, port: Sha256Hex = nodeSha256): Promise<MigrationError> {
  const result = await prepareMigrationBundle(bundle, port);
  if (result.ok) throw new Error('expected a rejection');
  expect(result.error).toBeInstanceOf(MigrationError);
  return result.error;
}

/** Line and column of an offset in a text starting at 1:1, counted independently of the bundle. */
function positionAt(text: string, offset: number): SourcePosition {
  const lines = text.slice(0, offset).split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

describe('the real bundle', () => {
  let result: readonly PreparedMigration[];

  beforeAll(async () => {
    result = await prepared(migrations);
  });

  it('is accepted: 2 migrations, of 34 and 20 blocks', () => {
    expect(result).toHaveLength(2);
    expect(result.map((m) => m.blocks.length)).toEqual([34, 20]);
  });

  it('matches the Drizzle journal: tag, idx and when of each entry, in order', () => {
    expect(result.map(({ migration, when }) => ({ ...migration, when }))).toEqual(
      journal.entries.map(({ tag, idx, when }) => ({ tag, idx, when }))
    );
  });

  it('keeps the blocks of the files, which are canonical already, split as Drizzle splits them', () => {
    for (const { migration, blocks } of result) {
      expect(blocks).toEqual(migrationFile(`${migration.tag}.sql`).split('--> statement-breakpoint'));
    }
  });

  it('hashes each whole migration as node:crypto does on the file text', () => {
    for (const { migration, sha256 } of result) {
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(sha256).toBe(sha256OfText(migrationFile(`${migration.tag}.sql`)));
    }
  });

  it('gives the hash and created_at the Drizzle Node migrator writes in its journal', async () => {
    const SQL: SqlJsStatic = await loadEngine();
    const { raw } = migratedDatabase(SQL);
    try {
      const journalRows = rows(raw, 'SELECT hash, created_at FROM __drizzle_migrations ORDER BY id');
      expect(journalRows.map((row) => ({ hash: row.hash, when: Number(row.created_at) }))).toEqual(
        result.map(({ sha256, when }) => ({ hash: sha256, when }))
      );
    } finally {
      raw.close();
    }
  });

  it('gives the same hashes and blocks from CRLF copies with a BOM', async () => {
    const copy = bundleOf();
    copy.journal = (migrations as unknown as SyntheticBundle).journal;
    for (const entry of journal.entries) {
      copy.migrations[key(entry.idx)] = `﻿${migrationFile(`${entry.tag}.sql`).replace(/\n/g, '\r\n')}`;
    }
    expect(await prepared(copy)).toEqual(result);
  });

  it('an error in a real block is located at its global position in the canonical migration', async () => {
    const text = migrationFile('0000_init.sql');
    const blockStart = text.split(STATEMENT_BREAKPOINT).slice(0, 13).join(STATEMENT_BREAKPOINT).length + STATEMENT_BREAKPOINT.length;
    const offset = text.indexOf('(CASE WHEN', blockStart) + 1;
    const broken = `${text.slice(0, offset)}CAST${text.slice(offset + 4)}`;
    const copy = { ...(migrations as unknown as SyntheticBundle) };
    copy.migrations = { ...copy.migrations, m0000: `﻿${broken.replace(/\n/g, '\r\n')}` };
    const error = await rejection(copy);
    const end = broken.indexOf(' END)', offset) + 1;
    expect(error.details).toMatchObject({
      category: 'lexer-invalid',
      migration: { tag: '0000_init', idx: 0 },
      block: 13,
      position: positionAt(broken, end),
      reason: expect.stringMatching(/END without CASE/),
    });
  });
});

describe('the journal, validated entirely before any migration is prepared', () => {
  type Case = [string, (bundle: SyntheticBundle) => unknown, RegExp, { tag: string; idx: number }?];
  const entry = (bundle: SyntheticBundle, idx: number) => bundle.journal.entries[idx];
  const second = { tag: '0001_t', idx: 1 };

  const cases: Case[] = [
    ['a bundle that is null', () => null, /the bundle must be an object/],
    ['a bundle that is an array', () => [], /the bundle must be an object/],
    ['a bundle that is a string', () => 'bundle', /the bundle must be an object/],
    ['no journal', ({ migrations: m }) => ({ migrations: m }), /no journal object/],
    ['a journal that is an array', (b) => ({ ...b, journal: [] }), /no journal object/],
    ['no entries', (b) => ({ ...b, journal: { version: '7' } }), /no entries array/],
    ['entries that are not an array', (b) => ({ ...b, journal: { entries: {} } }), /no entries array/],
    ['no migrations', ({ journal: j }) => ({ journal: j }), /no migrations object/],
    ['migrations that are an array', (b) => ({ ...b, migrations: [TABLE_A, TABLE_B] }), /no migrations object/],
    ['no entry at all', () => ({ journal: { entries: [] }, migrations: {} }), /the journal has no migration/],
    ['an entry that is not an object', (b) => ((b.journal.entries[1] = null as unknown as SyntheticEntry), b), /entry 1 is not an object/],
    ['a gap in idx', (b) => ((entry(b, 1).idx = 2), b), /entry 1 has idx 2, expected 1/],
    ['idx out of order', (b) => ((entry(b, 0).idx = 1), (entry(b, 1).idx = 0), b), /entry 0 has idx 1, expected 0/],
    ['a duplicate idx', (b) => ((entry(b, 1).idx = 0), b), /entry 1 has idx 0, expected 1/],
    ['a fractional idx', (b) => ((entry(b, 1).idx = 0.5), b), /entry 1 has idx 0.5/],
    ['an idx that is a string', (b) => ((entry(b, 1).idx = '1'), b), /entry 1 has idx "1", expected 1/],
    ['an idx from 1', (b) => ((entry(b, 0).idx = 1), (entry(b, 1).idx = 2), b), /entry 0 has idx 1, expected 0/],
    ['a missing tag', (b) => (delete entry(b, 1).tag, b), /entry 1 has no tag/],
    ['an empty tag', (b) => ((entry(b, 1).tag = ''), b), /entry 1 has no tag/],
    ['a blank tag', (b) => ((entry(b, 1).tag = ' \t\n'), b), /entry 1 has no tag/],
    ['a tag that is a number', (b) => ((entry(b, 1).tag = 1), b), /entry 1 has no tag/],
    ['a when equal to the previous one', (b) => ((entry(b, 1).when = 1000), b), /not after the previous one: 1000/, second],
    ['a decreasing when', (b) => ((entry(b, 1).when = 999), b), /not after the previous one: 999/, second],
    ['a negative when', (b) => ((entry(b, 0).when = -1), b), /not a safe integer from 0: -1/, { tag: '0000_t', idx: 0 }],
    ['a fractional when', (b) => ((entry(b, 1).when = 1000.5), b), /not a safe integer from 0/, second],
    ['a when beyond the safe integers', (b) => ((entry(b, 1).when = 2 ** 53), b), /not a safe integer from 0/, second],
    ['a NaN when', (b) => ((entry(b, 1).when = NaN), b), /not a safe integer from 0: NaN/, second],
    ['an infinite when', (b) => ((entry(b, 1).when = Infinity), b), /not a safe integer from 0: Infinity/, second],
    ['a when that is a string', (b) => ((entry(b, 1).when = '1001'), b), /not a safe integer from 0: "1001"/, second],
    ['a missing when', (b) => (delete entry(b, 1).when, b), /not a safe integer from 0: undefined/, second],
    ['breakpoints false', (b) => ((entry(b, 1).breakpoints = false), b), /breakpoints: true/, second],
    ['breakpoints missing', (b) => (delete entry(b, 1).breakpoints, b), /breakpoints: true/, second],
    ['breakpoints that is a string', (b) => ((entry(b, 1).breakpoints = 'true'), b), /breakpoints: true/, second],
    ['a missing migration key', (b) => (delete b.migrations.m0001, b), /no migration under m0001/, second],
    ['an unpadded key', (b) => (delete b.migrations.m0001, (b.migrations.m1 = TABLE_B), b), /no migration under m0001/, second],
    ['a SQL that is not a string', (b) => ((b.migrations.m0001 = 42), b), /m0001 is not a string/, second],
    ['a SQL that is null', (b) => ((b.migrations.m0001 = null), b), /m0001 is not a string/, second],
    ['a key outside the journal', (b) => ((b.migrations.m0002 = TABLE_B), b), /outside the journal: m0002/],
    ['an inherited key only', (b) => ((b.migrations = Object.create({ m0000: TABLE_A, m0001: TABLE_B })), b), /no migration under m0000/, { tag: '0000_t', idx: 0 }],
  ];

  // Every row has four elements: with three, Jest would pass its `done` callback as the fourth.
  const rows4 = cases.map(([name, change, reason, migration]) => [name, change, reason, migration ?? null] as const);

  it.each(rows4)('%s: bundle-preparation-failed, and no migration is hashed', async (_, change, reason, migration) => {
    const { port, calls } = recordingPort();
    const error = await rejection(change(bundleOf(TABLE_A, TABLE_B)), port);
    expect(error.category).toBe('bundle-preparation-failed');
    expect(error.details.reason).toMatch(reason);
    expect(error.details).toEqual({ category: 'bundle-preparation-failed', ...(migration ? { migration } : {}), reason: error.details.reason });
    expect(error.message).toMatch(/^\[bundle-preparation-failed\]/);
    expect(calls).toEqual([]);
  });

  it('an error in the last entry is found before the first migration is hashed or lexed', async () => {
    const bundle = bundleOf('NOT SQL AT ALL', TABLE_B);
    bundle.journal.entries[0].when = 2000;
    const { port, calls } = recordingPort();
    const error = await rejection(bundle, port);
    expect(error.details).toMatchObject({ category: 'bundle-preparation-failed', migration: { idx: 1 } });
    expect(calls).toEqual([]);
  });

  it('does not check version, dialect or other fields', async () => {
    const bundle = bundleOf(TABLE_A);
    delete bundle.journal.version;
    bundle.journal.dialect = 'postgresql';
    bundle.journal.entries[0].version = 42;
    bundle.journal.entries[0].extra = true;
    await expect(prepared(bundle)).resolves.toHaveLength(1);
  });

  it('accepts when 0, a tag with spaces around it kept as is, and keys beyond 9999', async () => {
    const sqls = Array.from({ length: 10001 }, () => '');
    const big = bundleOf(...sqls);
    big.journal.entries.forEach((e, idx) => (e.when = idx));
    big.migrations = Object.fromEntries(sqls.map((_, idx) => [key(idx), TABLE_A]));
    expect(Object.keys(big.migrations).at(-1)).toBe('m10000');
    big.journal.entries[0].tag = ' 0000 ';
    const result = await prepared(big, async () => '0'.repeat(64));
    expect(result).toHaveLength(10001);
    expect(result[0]).toMatchObject({ migration: { tag: ' 0000 ', idx: 0 }, when: 0 });
  });
});

describe('the canonical text', () => {
  it.each([
    ['an initial BOM', '﻿ab', 'ab'],
    ['CRLF', 'a\r\nb\r\n', 'a\nb\n'],
    ['a lone CR', 'a\rb\r', 'a\nb\n'],
    ['CR CR LF', 'a\r\r\nb', 'a\n\nb'],
    ['LF CR', 'a\n\rb', 'a\n\nb'],
    ['a BOM then CRLF', '﻿\r\na', '\na'],
    ['only the first of two BOMs', '﻿﻿a', '﻿a'],
    ['a BOM elsewhere, kept', 'a﻿b', 'a﻿b'],
    ['trailing spaces, tabs, U+2028, U+0085 and no-break spaces, kept', 'a \t \u0085 b  ', 'a \t \u0085 b  '],
    ['an empty text', '', ''],
  ])('%s', (_, text, canonical) => {
    expect(canonicalizeMigration(text)).toBe(canonical);
  });

  it('LF, CRLF, CR and BOM variants of a migration give the same blocks and the same SHA-256', async () => {
    const lf = join(`-- head\n${TABLE_A}`, TABLE_B);
    const variants = [lf, lf.replace(/\n/g, '\r\n'), lf.replace(/\n/g, '\r'), `﻿${lf}`, `﻿${lf.replace(/\n/g, '\r\n')}`];
    const results = await Promise.all(variants.map((sql) => prepared(bundleOf(sql))));
    for (const result of results) expect(result).toEqual(results[0]);
    expect(results[0][0].sha256).toBe(sha256OfText(lf));
    expect(results[0][0].blocks).toEqual(lf.split(STATEMENT_BREAKPOINT));
  });

  it('a different content gives a different SHA-256', async () => {
    const [a] = await prepared(bundleOf(TABLE_A));
    const [b] = await prepared(bundleOf(`${TABLE_A} `));
    expect(a.sha256).not.toBe(b.sha256);
  });
});

describe('the SHA-256 port', () => {
  it('receives the exact UTF-8 bytes of the canonical migration, once per migration, in order', async () => {
    const { port, calls } = recordingPort();
    await prepared(bundleOf('﻿CREATE TABLE `é😀表` (a);\r\n', TABLE_B), port);
    const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));
    expect(calls).toEqual([
      [
        ...ascii('CREATE TABLE `'),
        ...[0xc3, 0xa9], // é
        ...[0xf0, 0x9f, 0x98, 0x80], // 😀
        ...[0xe8, 0xa1, 0xa8], // 表
        ...ascii('` (a);\n'),
      ],
      ascii(TABLE_B),
    ]);
  });

  it('non-ASCII and a lone surrogate are hashed as Node encodes them in UTF-8', async () => {
    const sql = 'CREATE TABLE `café_表_😀` (a); -- \uD800 lone';
    const [m] = await prepared(bundleOf(sql));
    expect(m.sha256).toBe(sha256OfText(sql));
  });

  it('its result is kept as the SHA-256 of the migration', async () => {
    const [m] = await prepared(bundleOf(TABLE_A), async () => 'ab'.repeat(32));
    expect(m.sha256).toBe('ab'.repeat(32));
  });

  it('a rejection: bundle-preparation-failed, with the error as cause, and the next migration is not hashed', async () => {
    const original = new Error('digest unavailable');
    const { port, calls } = recordingPort(() => Promise.reject(original));
    const error = await rejection(bundleOf(TABLE_A, TABLE_B), port);
    expect(error.details).toEqual({
      category: 'bundle-preparation-failed',
      migration: { tag: '0000_t', idx: 0 },
      reason: 'the SHA-256 port failed',
      cause: original,
    });
    expect(error.cause).toBe(original);
    expect(calls).toHaveLength(1);
  });

  it('a port that throws synchronously, not inside a promise, is caught too', async () => {
    const original = new Error('sync');
    const port: Sha256Hex = () => {
      throw original;
    };
    const error = await rejection(bundleOf(TABLE_A), port);
    expect(error.category).toBe('bundle-preparation-failed');
    expect(error.cause).toBe(original);
  });

  it.each([
    ['uppercase', 'AB'.repeat(32)],
    ['63 characters', 'a'.repeat(63)],
    ['65 characters', 'a'.repeat(65)],
    ['a non-hexadecimal character', `${'a'.repeat(63)}g`],
    ['a trailing newline', `${'a'.repeat(64)}\n`],
    ['surrounding spaces', ` ${'a'.repeat(64)} `],
    ['a prefix 0x', `0x${'a'.repeat(62)}`],
    ['an empty string', ''],
    ['a number', 42],
    ['undefined', undefined],
    ['bytes', new Uint8Array(32)],
  ])('an invalid result, %s: bundle-preparation-failed, without cause', async (_, value) => {
    const { port, calls } = recordingPort(async () => value as string);
    const error = await rejection(bundleOf(TABLE_A, TABLE_B), port);
    expect(error.details).toEqual({
      category: 'bundle-preparation-failed',
      migration: { tag: '0000_t', idx: 0 },
      reason: 'the SHA-256 port did not return 64 lowercase hexadecimal characters',
    });
    expect('cause' in error).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('blocks and global positions', () => {
  async function lexerError(...sqls: string[]) {
    const error = await rejection(bundleOf(...sqls));
    expect(['lexer-invalid', 'lexer-unsupported']).toContain(error.category);
    return error.details as { category: MigrationErrorCategory; block: number; position: SourcePosition; migration: unknown };
  }

  it('an error in a later block is located in the canonical text of the whole migration', async () => {
    const canonical = `-- head\n${TABLE_A}\n${STATEMENT_BREAKPOINT}\n-- second\nCREATE TABLE b (y TEXT)\n`;
    const raw = `﻿${canonical.replace(/\n/g, '\r\n')}`;
    const details = await lexerError(raw);
    expect(details).toMatchObject({
      category: 'lexer-invalid',
      migration: { tag: '0000_t', idx: 0 },
      block: 1,
      position: positionAt(canonical, canonical.indexOf('TEXT)') + 5),
    });
  });

  it('a block starting on the line of the breakpoint: its first line is shifted by the column', async () => {
    const canonical = `${TABLE_A}\n${STATEMENT_BREAKPOINT}CREATX TABLE b (y);`;
    const details = await lexerError(canonical.replace(/\n/g, '\r'));
    expect(details.block).toBe(1);
    expect(details.position).toEqual({ line: 2, column: STATEMENT_BREAKPOINT.length + 1 });
    expect(details.position).toEqual(positionAt(canonical, canonical.indexOf('CREATX')));
  });

  it('positions count UTF-16 units, a tab as one, across blocks', async () => {
    const canonical = join('CREATE TABLE `é` (a);', '\tCREATE TABLE `😀` (a)\t;\tjunk');
    const details = await lexerError(canonical);
    expect(details.block).toBe(1);
    expect(details.position).toEqual(positionAt(canonical, canonical.indexOf('junk')));
    // Line 3: block 0, the breakpoint, then block 1. The tab counts 1 and 😀 counts 2 UTF-16 units.
    expect(details.position).toEqual({ line: 3, column: 26 });
  });

  it('an error in the second migration is located in its own text', async () => {
    const second = join(TABLE_B, TABLE_A, 'DROP TABLE a;');
    const details = await lexerError(TABLE_A, second);
    expect(details).toMatchObject({
      category: 'lexer-unsupported',
      migration: { tag: '0001_t', idx: 1 },
      block: 2,
      position: positionAt(second, second.indexOf('DROP')),
    });
  });

  it('an empty block after a final breakpoint is lexer-invalid', async () => {
    const sql = `${TABLE_A}\n${STATEMENT_BREAKPOINT}\n`;
    const details = await lexerError(sql);
    expect(details).toMatchObject({ category: 'lexer-invalid', block: 1, position: { line: 2, column: STATEMENT_BREAKPOINT.length + 1 } });
  });

  it('an empty migration is one empty block, lexer-invalid', async () => {
    expect(await lexerError('')).toMatchObject({ category: 'lexer-invalid', block: 0, position: { line: 1, column: 1 } });
  });

  it('a migration of one block without breakpoint is accepted', async () => {
    const [m] = await prepared(bundleOf(TABLE_A));
    expect(m.blocks).toEqual([TABLE_A]);
  });

  it('the blocks returned are the canonical ones, breakpoint excluded, whitespace kept', async () => {
    const [m] = await prepared(bundleOf(`﻿${TABLE_A}\r\n${STATEMENT_BREAKPOINT}\r\n${TABLE_B}\r\n`));
    expect(m.blocks).toEqual([`${TABLE_A}\n`, `\n${TABLE_B}\n`]);
  });
});

describe('the first rejection stops the preparation', () => {
  it('a lexer error in the first migration: the second is neither hashed nor lexed', async () => {
    const { port, calls } = recordingPort();
    const error = await rejection(bundleOf(join(TABLE_A, 'CREATE VIEW v AS SELECT 1;'), 'NOT SQL'), port);
    expect(error.details).toMatchObject({ category: 'lexer-unsupported', migration: { idx: 0 }, block: 1 });
    expect(calls).toHaveLength(1);
  });

  it('two errors in a migration: the first block is reported', async () => {
    const error = await rejection(bundleOf(join(TABLE_A, 'CREATE TABLE b (', 'DROP TABLE a;')));
    expect(error.details).toMatchObject({ category: 'lexer-invalid', block: 1 });
  });

  it('an error in the last migration: no result is ok, nothing is returned for the others', async () => {
    const result: BundlePreparationResult = await prepareMigrationBundle(bundleOf(TABLE_A, TABLE_B, 'INSERT INTO a VALUES (1);'), nodeSha256);
    expect(result.ok).toBe(false);
    expect(Object.keys(result)).toEqual(['ok', 'error']);
    if (!result.ok) expect(result.error.details).toMatchObject({ category: 'lexer-unsupported', migration: { idx: 2 }, block: 0 });
  });

  it('a port error in the first migration: the second is not hashed', async () => {
    const { port, calls } = recordingPort(async () => 'bad');
    await rejection(bundleOf(TABLE_A, TABLE_B), port);
    expect(calls).toHaveLength(1);
  });
});

describe('immutability', () => {
  it('an ok result is frozen at every level', async () => {
    const result = await prepareMigrationBundle(bundleOf(TABLE_A, join(TABLE_A, TABLE_B)), nodeSha256);
    if (!result.ok) throw new Error('rejected');
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.migrations)).toBe(true);
    for (const m of result.migrations) {
      expect(Object.isFrozen(m)).toBe(true);
      expect(Object.isFrozen(m.migration)).toBe(true);
      expect(Object.isFrozen(m.blocks)).toBe(true);
    }
  });

  it('a failed result is frozen, and so are the details of a bundle error', async () => {
    const structural = await prepareMigrationBundle(null, nodeSha256);
    const lexical = await prepareMigrationBundle(bundleOf('DROP TABLE a;'), nodeSha256);
    for (const result of [structural, lexical]) expect(Object.isFrozen(result)).toBe(true);
    if (structural.ok) throw new Error('accepted');
    expect(Object.isFrozen(structural.error.details)).toBe(true);
  });

  it('the input bundle is not modified, and the same input gives the same result', async () => {
    const bundle = bundleOf(`﻿${TABLE_A}\r\n`, TABLE_B);
    const before = JSON.stringify(bundle);
    const first = await prepared(bundle);
    expect(JSON.stringify(bundle)).toBe(before);
    expect(await prepared(bundle)).toEqual(first);
  });
});

describe('purity', () => {
  const source = nodeFs.readFileSync('src/db/migrations/bundle.ts', 'utf8');

  it('imports only the contracts (types), the errors and the lexer: no driver, no Expo, no Node module', () => {
    const imports = [...source.matchAll(/^\s*import\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => ({
      specifier: m[2],
      typeOnly: m[1] !== undefined,
    }));
    expect(imports).toEqual([
      { specifier: './contracts', typeOnly: true },
      { specifier: './errors', typeOnly: false },
      { specifier: './lexer', typeOnly: false },
    ]);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });

  it('reads no file and runs no SQL: the bundle and the port are its only inputs', () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).toMatch(/export async function prepareMigrationBundle/);
    expect(code).not.toMatch(/drizzle\/migrations|readFile|expo-sqlite|sql\.js|\.run\(|\.exec\(|\.all\(/);
  });
});
