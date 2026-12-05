/**
 * The minimal NOUR lexer (`src/db/migrations/lexer.ts`): one block at a time, before any SQL.
 *
 * Synthetic blocks cover the rules of the frozen plan; the 54 real blocks of `drizzle/` must all be
 * accepted, and sql.js confirms that each of them holds exactly one statement. Unless stated
 * otherwise, a synthetic block starts at 1:1, so a position is its offset on the line, plus one.
 */
import type { SqlJsStatic } from 'sql.js';

import { MigrationError, type MigrationErrorCategory, type SourcePosition } from '@/db/migrations/errors';
import { lexMigrationBlock, type LexerBlockInput, type LexerError, type StatementKind } from '@/db/migrations/lexer';

import { loadEngine, migrationFile } from './support/database';

const M = { tag: '0002_synthetic', idx: 2 };
const START: SourcePosition = { line: 1, column: 1 };
const BREAKPOINT = '--> statement-breakpoint';

const lex = (sql: string, start: SourcePosition = START, block = 0) => lexMigrationBlock({ sql, migration: M, block, start });

function kindOf(sql: string): StatementKind {
  const result = lex(sql);
  if (!result.ok) throw new Error(`rejected: ${result.error.message}\n${sql}`);
  return result.kind;
}

function rejectionOf(sql: string, start: SourcePosition = START): LexerError {
  const result = lex(sql, start);
  if (result.ok) throw new Error(`accepted as ${result.kind}:\n${sql}`);
  return result.error;
}

/** Line and column of an offset in a text starting at 1:1, counted independently of the lexer. */
function positionAt(text: string, offset: number): SourcePosition {
  const lines = text.slice(0, offset).split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

/**
 * Expects a rejection of the given category, at `at`: an offset, or the first occurrence of a
 * substring (searched from `from`). The reason is checked when given.
 */
function expectRejected(
  sql: string,
  category: MigrationErrorCategory,
  at: number | string,
  reason?: RegExp,
  from = 0
) {
  const offset = typeof at === 'number' ? at : sql.indexOf(at, from);
  if (offset < 0) throw new Error(`marker ${String(at)} not found`);
  const error = rejectionOf(sql);
  expect(error.category).toBe(category);
  expect(error.details.position).toEqual(positionAt(sql, offset));
  if (reason) expect(error.details.reason).toMatch(reason);
  return error;
}

const invalid = (sql: string, at: number | string, reason?: RegExp, from?: number) =>
  expectRejected(sql, 'lexer-invalid', at, reason, from);
const unsupported = (sql: string, at: number | string, reason?: RegExp) => expectRejected(sql, 'lexer-unsupported', at, reason);

describe('the four accepted CREATE forms', () => {
  it.each<[string, StatementKind]>([
    ['CREATE TABLE t (a INTEGER);', 'create-table'],
    ['create table t (a integer);', 'create-table'],
    ['CREATE INDEX i ON t (a);', 'create-index'],
    ['create index i on t (a);', 'create-index'],
    ['CREATE UNIQUE INDEX i ON t (a);', 'create-unique-index'],
    ['Create Unique Index i On t (a);', 'create-unique-index'],
    ['CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END;', 'create-trigger'],
    ['create trigger tr after insert on t begin select 1; end;', 'create-trigger'],
  ])('%s', (sql, kind) => {
    expect(kindOf(sql)).toBe(kind);
  });

  it('whitespace and comments around and between every token', () => {
    expect(kindOf('\n\t /*a*/CREATE/*b*/ -- c\n UNIQUE\fINDEX /*d*/ `i`\r\n/*e*/ ON t (a) /*f*/ ; -- tail\n\n')).toBe(
      'create-unique-index'
    );
    expect(kindOf('CREATE TABLE t (a); -- a trailing comment without a newline')).toBe('create-table');
    expect(kindOf('CREATE TABLE t (a); --> not a breakpoint, a comment')).toBe('create-table');
  });

  it.each(['"t"', '`t`', '[t]', 't$1', '_t', 'café', '表', '"a b"', '[END]', '"BEGIN"', '`case`'])(
    'object name %s',
    (name) => {
      expect(kindOf(`CREATE TABLE ${name} (a);`)).toBe('create-table');
      expect(kindOf(`CREATE TRIGGER ${name} AFTER INSERT ON t BEGIN SELECT 1; END;`)).toBe('create-trigger');
    }
  );
});

describe('strings and quoted identifiers', () => {
  it.each([
    "CREATE TABLE t (a TEXT DEFAULT ';');",
    "CREATE TABLE t (a TEXT DEFAULT 'it''s; (still) a string');",
    'CREATE TABLE "a""b;(" (x);',
    'CREATE TABLE `a``b;(` (x);',
    'CREATE TABLE [a;b(] (x);',
    "CREATE TABLE t (code TEXT CHECK (code GLOB '[A-Z][A-Z][A-Z]'));",
    "CREATE TABLE t (a TEXT DEFAULT 'CASE END BEGIN');",
    "CREATE TABLE t (a TEXT DEFAULT 'é ü 😀 表');",
    "CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT RAISE(ABORT, 'a; b; END; BEGIN'); END;",
  ])('accepted: %s', (sql) => {
    expect(() => kindOf(sql)).not.toThrow();
  });

  it.each<[string, string, RegExp]>([
    ["CREATE TABLE t (a TEXT DEFAULT 'x);", "'", /unterminated string literal/],
    ["CREATE TABLE t (a TEXT DEFAULT 'it''s);", "'", /unterminated string literal/],
    ['CREATE TABLE "t (a);', '"', /unterminated double-quoted identifier/],
    ['CREATE TABLE "a""b (a);', '"', /unterminated double-quoted identifier/],
    ['CREATE TABLE `t (a);', '`', /unterminated backtick-quoted identifier/],
    ['CREATE TABLE [t (a);', '[', /unterminated bracket-quoted identifier/],
  ])('unterminated, reported at the opener: %s', (sql, opener, reason) => {
    invalid(sql, opener, reason);
  });
});

describe('comments', () => {
  it.each([
    '/* ; ( ) CASE END BEGIN */ CREATE TABLE t (a);',
    'CREATE TABLE t (\n\ta, -- ; ) END BEGIN CASE\n\tb\n);',
    'CREATE TABLE t (a); /* after */ -- after',
    '-- leading comment\n-- second line, with the word table\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END;',
    'CREATE TRIGGER tr AFTER INSERT ON t BEGIN /* ; */ SELECT 1; -- ;\nEND;',
  ])('accepted: %j', (sql) => {
    expect(() => kindOf(sql)).not.toThrow();
  });

  it('an unterminated block comment is invalid, at its opener', () => {
    invalid('CREATE TABLE t (a); /* open', '/*', /unterminated block comment/);
    invalid('/* open CREATE TABLE t (a);', 0, /unterminated block comment/);
    invalid('CREATE TABLE t (a /* open);', '/*', /unterminated block comment/);
  });

  it.each(['', '\n', ' \t\n\r\f', '-- only a comment', '-- line\n/* block */\n'])(
    'an empty or comments-only block is invalid, at the start of the block: %j',
    (sql) => {
      const error = invalid(sql, 0, /empty block/);
      expect(error.details.excerpt).toBe(sql);
    }
  );
});

describe('parentheses', () => {
  it('nested parentheses, up to four levels and more', () => {
    expect(kindOf('CREATE TABLE t (a INTEGER CHECK (((a + (1)) > (2 * (3)))));')).toBe('create-table');
  });

  it('an extra closing parenthesis is invalid, at that parenthesis', () => {
    const sql = 'CREATE TABLE t (a));';
    invalid(sql, sql.indexOf('))') + 1, /unbalanced closing parenthesis/);
  });

  it('a semicolon inside parentheses is invalid, at that semicolon', () => {
    invalid('CREATE TABLE t (a, CHECK (a > 1);', ';', /semicolon inside parentheses/);
    invalid('CREATE INDEX i ON t (a;', ';', /semicolon inside parentheses/);
  });

  it('an unclosed parenthesis at the end of the block is reported at the leftmost opener', () => {
    invalid('CREATE TABLE t (a', '(', /unclosed parenthesis/);
    invalid('CREATE TABLE t (a, b CHECK (b', '(', /unclosed parenthesis/);
  });
});

describe('CASE … END', () => {
  it.each([
    'CREATE TABLE t (a, b CHECK (b IS (CASE WHEN a IS NULL THEN 1 END)));',
    'CREATE TABLE t (a CHECK (CASE WHEN a > 0 THEN CASE WHEN a > 9 THEN 2 ELSE 1 END ELSE 0 END = 1));',
    'CREATE INDEX i ON t (a) WHERE CASE a WHEN 1 THEN 1 END = 1;',
    'create table t (a check (case when a then 1 End = 1));',
  ])('accepted: %s', (sql) => {
    expect(() => kindOf(sql)).not.toThrow();
  });

  it('a CASE still open at the final semicolon is invalid, at the CASE', () => {
    invalid('CREATE TABLE t (a CHECK (CASE WHEN a THEN 1 = 1));', 'CASE', /CASE without END/);
    invalid('CREATE INDEX i ON t (a) WHERE CASE WHEN a THEN 1;', 'CASE', /CASE without END/);
  });

  it('an END without CASE in a table or an index is invalid, at that END', () => {
    invalid('CREATE TABLE t (a) END;', 'END', /END without CASE/);
    const sql = 'CREATE TABLE t (a CHECK (CASE WHEN a THEN 1 END END));';
    invalid(sql, sql.lastIndexOf('END'), /END without CASE/);
  });
});

describe('trigger bodies', () => {
  it.each([
    'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE u SET a = 1; DELETE FROM v; INSERT INTO w VALUES (1); END;',
    "CREATE TRIGGER tr BEFORE UPDATE ON t WHEN CASE WHEN NEW.a THEN 1 END = 1 BEGIN SELECT CASE WHEN NEW.a > 0 THEN RAISE(ABORT, 'x;') END; END;",
    'CREATE TRIGGER tr BEFORE UPDATE ON t WHEN (NEW.a > (SELECT max(b) FROM u)) BEGIN SELECT 1; END;',
    'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END/*x*/;',
    'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END -- x\n;',
    'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END\n;',
  ])('accepted: %j', (sql) => {
    expect(kindOf(sql)).toBe('create-trigger');
  });

  it('a trigger without BEGIN is invalid', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t SELECT 1;', ';', /semicolon before BEGIN/);
    const noSemicolon = 'CREATE TRIGGER tr AFTER INSERT ON t';
    invalid(noSemicolon, noSemicolon.length, /trigger requires BEGIN/);
  });

  it('BEGIN without END is invalid, at the BEGIN', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1;', 'BEGIN', /BEGIN without END/);
  });

  it('a second BEGIN is invalid, at the second BEGIN', () => {
    const sql = 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; BEGIN SELECT 2; END;';
    invalid(sql, sql.lastIndexOf('BEGIN'), /second BEGIN/);
  });

  it('BEGIN in a table or an index is invalid', () => {
    invalid('CREATE TABLE t (a) BEGIN;', 'BEGIN', /only allowed in a trigger/);
    invalid('CREATE INDEX i ON t (a) BEGIN;', 'BEGIN', /only allowed in a trigger/);
  });

  it('BEGIN inside parentheses or CASE is invalid', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t WHEN (BEGIN SELECT 1; END;', 'BEGIN', /inside parentheses or CASE/);
    invalid('CREATE TRIGGER tr AFTER INSERT ON t WHEN CASE BEGIN SELECT 1; END;', 'BEGIN', /inside parentheses or CASE/);
  });

  it('a parenthesis still open at the END of the trigger is invalid, at the parenthesis', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT (1 END;', '(', /unclosed parenthesis/);
  });

  it('a CASE still open at a semicolon of the body is invalid, at the CASE', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT CASE WHEN 1 THEN 2; END;', 'CASE', /CASE without END/);
  });

  it('an END before BEGIN is invalid', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t END;', 'END', /END before BEGIN/);
  });

  it('after the END of the trigger, only the final semicolon', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END x;', 'x;', /final semicolon is expected after END/);
    const sql = 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END';
    invalid(sql, sql.length, /final semicolon is missing/);
  });

  it('the body is not validated (R5): an empty body is accepted by the lexer and refused by SQLite', async () => {
    const sql = 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN END;';
    expect(kindOf(sql)).toBe('create-trigger');
    const SQL = await loadEngine();
    const raw = new SQL.Database();
    try {
      raw.run('CREATE TABLE t (a)');
      expect(() => raw.run(sql)).toThrow();
    } finally {
      raw.close();
    }
  });
});

describe('word boundaries: keywords are complete unquoted words', () => {
  it('identifiers that start like a keyword are identifiers', () => {
    expect(
      kindOf('CREATE TABLE t (end_ayah INTEGER, ended_at INTEGER, begin_at INTEGER, casey TEXT, END$ TEXT, end2 TEXT, endé TEXT);')
    ).toBe('create-table');
    expect(
      kindOf('CREATE TRIGGER tr BEFORE INSERT ON t WHEN NEW.end_ayah > NEW.begin_at BEGIN SELECT NEW.ended_at, NEW.casey; END;')
    ).toBe('create-trigger');
  });

  it('quoted keywords and keywords in strings or comments are not keywords', () => {
    expect(kindOf("CREATE TABLE t (\"END\" TEXT, `end` TEXT, [End] TEXT, \"BEGIN\" TEXT, x TEXT DEFAULT 'END' /* END */);")).toBe(
      'create-table'
    );
  });

  it('a body ending with END_x has no END: BEGIN without END', () => {
    invalid('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END_x;', 'BEGIN', /BEGIN without END/);
  });

  it('unquoted CASE, BEGIN and END are always keywords (R4)', () => {
    invalid('CREATE TABLE t (end INTEGER);', 'end', /END without CASE/);
    invalid('CREATE TABLE t (begin INTEGER);', 'begin', /only allowed in a trigger/);
    invalid('CREATE TABLE t (case INTEGER);', 'case', /CASE without END/);
    invalid('CREATE TABLE end (a);', 'end', /object name is expected/);
    invalid('CREATE TRIGGER begin AFTER INSERT ON t BEGIN SELECT 1; END;', 'begin', /object name is expected/);
  });
});

describe('statement classification', () => {
  const KNOWN = [
    'ALTER',
    'ANALYZE',
    'ATTACH',
    'BEGIN',
    'COMMIT',
    'DELETE',
    'DETACH',
    'DROP',
    'END',
    'EXPLAIN',
    'INSERT',
    'PRAGMA',
    'REINDEX',
    'RELEASE',
    'REPLACE',
    'ROLLBACK',
    'SAVEPOINT',
    'SELECT',
    'UPDATE',
    'VACUUM',
    'VALUES',
    'WITH',
  ];

  it.each(KNOWN.flatMap((keyword) => [keyword, keyword.toLowerCase()]))(
    'a known statement other than CREATE is unsupported, at its keyword: %s',
    (keyword) => {
      unsupported(`-- c\n  ${keyword} x;`, keyword, /outside the NOUR subset/);
    }
  );

  it('a known statement is unsupported at once, even if the rest holds a lexical error (R3)', () => {
    unsupported("INSERT INTO t VALUES ('not closed", 'INSERT');
    unsupported('DROP TABLE t; DROP TABLE u;', 'DROP');
  });

  it.each<[string, string]>([
    ['CREATE TEMP TABLE t (a);', 'TEMP'],
    ['CREATE TEMPORARY TABLE t (a);', 'TEMPORARY'],
    ['create temp trigger tr after insert on t begin select 1; end;', 'temp'],
    ['CREATE VIEW v AS SELECT 1;', 'VIEW'],
    ['CREATE VIRTUAL TABLE v USING fts5(a);', 'VIRTUAL'],
    ['CREATE TABLE IF NOT EXISTS t (a);', 'IF'],
    ['CREATE INDEX if not exists i ON t (a);', 'if'],
    ['CREATE UNIQUE INDEX IF NOT EXISTS i ON t (a);', 'IF'],
    ['CREATE TRIGGER IF NOT EXISTS tr AFTER INSERT ON t BEGIN SELECT 1; END;', 'IF'],
    ['CREATE TABLE main.t (a);', 'main'],
    ['CREATE TABLE "main".`t` (a);', '"main"'],
    ['CREATE TRIGGER temp.tr AFTER INSERT ON t BEGIN SELECT 1; END;', 'temp'],
    ['CREATE INDEX main . i ON t (a);', 'main'],
  ])('unsupported: %s', (sql, at) => {
    unsupported(sql, at, /outside the NOUR subset/);
  });

  it('the unsupported forms tested above are valid SQLite: they are refused by choice, not by syntax', async () => {
    const SQL = await loadEngine();
    const raw = new SQL.Database();
    try {
      raw.run('CREATE TABLE t (a)');
      for (const sql of [
        'CREATE TEMP TABLE t2 (a);',
        'CREATE VIEW v AS SELECT 1;',
        'CREATE TABLE IF NOT EXISTS t (a);',
        'CREATE INDEX IF NOT EXISTS i ON t (a);',
        'CREATE TRIGGER IF NOT EXISTS tr AFTER INSERT ON t BEGIN SELECT 1; END;',
        'CREATE TABLE main.t3 (a);',
      ]) {
        expect(() => raw.run(sql)).not.toThrow();
      }
    } finally {
      raw.close();
    }
  });

  it.each<[string, number | string, RegExp]>([
    ['CREAT TABLE t (a);', 0, /unknown statement keyword "CREAT"/],
    ['  foo;', 'foo', /unknown statement keyword "foo"/],
    ['(SELECT 1);', 0, /statement keyword is expected/],
    ["'x';", 0, /statement keyword is expected/],
    [';', 0, /statement keyword is expected/],
    ['1;', 0, /statement keyword is expected/],
    ['CREATE FOO t (a);', 'FOO', /TABLE, INDEX, UNIQUE INDEX or TRIGGER is expected/],
    ['CREATE;', ';', /TABLE, INDEX, UNIQUE INDEX or TRIGGER is expected/],
    ['CREATE', 6, /TABLE, INDEX, UNIQUE INDEX or TRIGGER is expected/],
    ['CREATE UNIQUE TABLE t (a);', 'TABLE', /INDEX is expected after CREATE UNIQUE/],
    ['CREATE UNIQUE', 13, /INDEX is expected after CREATE UNIQUE/],
    ['CREATE TABLE IF t (a);', 't (', /NOT EXISTS is expected after IF/],
    ['CREATE TABLE IF NOT t (a);', 't (', /EXISTS is expected after IF NOT/],
    ['CREATE TABLE (a);', '(', /object name is expected/],
    ['CREATE TABLE ;', ';', /object name is expected/],
    ['CREATE TABLE', 12, /object name is expected/],
    ['CREATE TABLE -- name missing', 28, /object name is expected/],
    ["CREATE TABLE 't' (a);", "'", /a string literal is not an object name/],
    ['CREATE INDEX 1i ON t (a);', '1i', /object name is expected/],
  ])('invalid: %j', (sql, at, reason) => {
    invalid(sql, at, reason);
  });
});

describe('one statement per block, ended by a semicolon', () => {
  it('a second statement is content after the final semicolon', () => {
    const sql = 'CREATE TABLE a (x); CREATE TABLE b (y);';
    invalid(sql, 'CREATE', /content after the final semicolon/, 1);
    invalid('CREATE TABLE a (x);;', 19, /content after the final semicolon/);
    invalid('CREATE TABLE a (x); garbage', 'garbage', /content after the final semicolon/);
    invalid('CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; END; SELECT 2;', 'SELECT 2', /content after the final semicolon/);
  });

  it('a missing final semicolon is reported just after the last significant token', () => {
    invalid('CREATE TABLE a (x)', 18, /final semicolon is missing/);
    invalid('CREATE TABLE a (x) -- no semicolon', 18, /final semicolon is missing/);
    invalid('CREATE INDEX i ON t (a)\n/* end */\n', 23, /final semicolon is missing/);
  });
});

describe('diagnostics', () => {
  const at = (sql: string, start: SourcePosition, block = 7) => {
    const result = lexMigrationBlock({ sql, migration: M, block, start });
    if (result.ok) throw new Error('expected a rejection');
    return result.error;
  };

  it('an error carries every field, and the message of MigrationError', () => {
    const error = at('CREATE VIEW v AS SELECT 1;', { line: 40, column: 25 });
    expect(error).toBeInstanceOf(MigrationError);
    expect(error.details).toEqual({
      category: 'lexer-unsupported',
      migration: M,
      block: 7,
      position: { line: 40, column: 32 },
      excerpt: 'CREATE VIEW v AS SELECT 1;',
      reason: 'CREATE VIEW is outside the NOUR subset',
    });
    expect(error.message).toBe('[lexer-unsupported] 0002_synthetic (#2), block 7, 40:32: CREATE VIEW is outside the NOUR subset');
  });

  it('positions are global: the first line is shifted by the start column, the next lines are not', () => {
    expect(at('FOO;', { line: 10, column: 25 }).details.position).toEqual({ line: 10, column: 25 });
    expect(at('CREATE FOO;', { line: 10, column: 25 }).details.position).toEqual({ line: 10, column: 32 });
    expect(at('\n\tCREATE TABLE t (a));', { line: 10, column: 25 }).details.position).toEqual({ line: 11, column: 20 });
    expect(at('\n\nCREATE TABLE t (a) END;', { line: 3, column: 1 }).details.position).toEqual({ line: 5, column: 20 });
  });

  it('columns count UTF-16 code units, and a tab counts as one', () => {
    expect('😀'.length).toBe(2);
    expect(at("CREATE TABLE t (a TEXT DEFAULT '😀é') END;", START).details.position).toEqual({ line: 1, column: 39 });
    expect(at('\t\tFOO;', START).details.position).toEqual({ line: 1, column: 3 });
    expect(at('\r\nFOO;', START).details.position).toEqual({ line: 2, column: 1 });
    expect(at('\rFOO;', START).details.position).toEqual({ line: 1, column: 2 });
  });

  const columns = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => `column_${from + i} TEXT`).join(', ');

  it('the excerpt is the exact text of the block, centered on the error, 120 units at most', () => {
    const head = `CREATE TABLE t (${columns(0, 6)})`;
    const sql = `${head}), ${columns(6, 6)});`;
    const error = at(sql, START);
    expect(error.details.reason).toMatch(/unbalanced closing parenthesis/);
    expect(error.details.excerpt).toBe(sql.slice(head.length - 60, head.length + 60));
    expect(error.details.excerpt).toHaveLength(120);
    expect(error.details.excerpt[60]).toBe(')');
  });

  it('near the start or the end of the block, the excerpt keeps 120 units, from the block edge', () => {
    const long = `CREATE TABLE t (${columns(0, 12)})`;
    expect(at(`FOO ${long};`, START).details.excerpt).toBe(`FOO ${long};`.slice(0, 120));
    expect(at(long, START).details.excerpt).toBe(long.slice(long.length - 120));
    expect(at('FOO;', START).details.excerpt).toBe('FOO;');
  });

  it('the excerpt never splits a surrogate pair', () => {
    // The error is at offset 100; the window [40, 160) starts and ends inside an emoji.
    const prefix = 'CREATE TABLE t (a); /*';
    const left = `${prefix}${'a'.repeat(39 - prefix.length)}😀${'a'.repeat(100 - 41 - 3)}*/ `;
    const sql = `${left}x /*${'a'.repeat(159 - 104)}😀${'a'.repeat(10)}*/`;
    expect(sql.indexOf('x /*')).toBe(100);
    expect(sql.charCodeAt(40)).toBe(0xde00);
    expect(sql.charCodeAt(159)).toBe(0xd83d);
    const { excerpt } = at(sql, START).details;
    expect(excerpt).toBe(sql.slice(41, 159));
    expect(excerpt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

describe('the context', () => {
  const base: LexerBlockInput = { sql: 'CREATE TABLE t (a);', migration: M, block: 0, start: START };

  it.each<[string, Partial<LexerBlockInput>]>([
    ['a negative block', { block: -1 }],
    ['a fractional block', { block: 1.5 }],
    ['a line 0', { start: { line: 0, column: 1 } }],
    ['a column 0', { start: { line: 1, column: 0 } }],
    ['a fractional column', { start: { line: 1, column: 1.5 } }],
    ['a negative migration idx', { migration: { tag: 'x', idx: -1 } }],
    ['a migration without tag', { migration: { idx: 0 } as unknown as LexerBlockInput['migration'] }],
    ['a sql that is not a string', { sql: 42 as unknown as string }],
  ])('an invalid context throws a RangeError: %s', (_, change) => {
    expect(() => lexMigrationBlock({ ...base, ...change })).toThrow(RangeError);
  });

  it('a SQL content error never throws, and the same input gives the same result', () => {
    for (const sql of ['', "'", '/*', 'CREATE', 'CREATE TABLE t (', 'END;', '😀']) {
      expect(() => lex(sql)).not.toThrow();
      expect(lex(sql)).toEqual(lex(sql));
    }
  });
});

describe('the real migrations', () => {
  type Journal = { entries: { idx: number; tag: string }[] };
  const journal = JSON.parse(migrationFile('meta/_journal.json')) as Journal;

  /** Every block of the bundle with its global start position, computed from the file text. */
  const blocks = journal.entries.flatMap((entry) => {
    const text = migrationFile(`${entry.tag}.sql`);
    const parts = text.split(BREAKPOINT);
    let offset = 0;
    return parts.map((sql, block) => {
      const start = positionAt(text, offset);
      offset += sql.length + BREAKPOINT.length;
      return { entry, text, sql, block, start, startOffset: offset - sql.length - BREAKPOINT.length };
    });
  });

  const expectedKind = (sql: string): StatementKind => {
    const code = sql.replace(/^(\s|--[^\n]*\n)*/, '');
    const form = /^CREATE (UNIQUE INDEX|INDEX|TABLE|TRIGGER)\b/.exec(code)?.[1];
    return ({ 'UNIQUE INDEX': 'create-unique-index', INDEX: 'create-index', TABLE: 'create-table', TRIGGER: 'create-trigger' } as const)[
      form as 'TABLE'
    ];
  };

  it('are canonical already: no BOM, no carriage return', () => {
    for (const { text } of blocks) {
      expect(text.charCodeAt(0)).not.toBe(0xfeff);
      expect(text).not.toMatch(/\r/);
    }
  });

  it('all 54 blocks are accepted, each with its own kind', () => {
    expect(blocks).toHaveLength(54);
    const kinds = blocks.map(({ entry, sql, block, start }) => {
      const result = lexMigrationBlock({ sql, migration: { tag: entry.tag, idx: entry.idx }, block, start });
      if (!result.ok) throw new Error(`${entry.tag} block ${block} rejected: ${result.error.message}`);
      expect(result.kind).toBe(expectedKind(sql));
      return `${entry.tag}:${result.kind}`;
    });
    const count = (key: string) => kinds.filter((k) => k === key).length;
    expect(count('0000_init:create-table')).toBe(14);
    expect(count('0000_init:create-index')).toBe(10);
    expect(count('0000_init:create-unique-index')).toBe(10);
    expect(count('0001_integrity_triggers:create-trigger')).toBe(20);
  });

  it('sql.js confirms exactly one statement in each real block, applied in order', async () => {
    const SQL: SqlJsStatic = await loadEngine();
    const raw = new SQL.Database();
    try {
      for (const { entry, sql, block } of blocks) {
        let statements = 0;
        for (const statement of raw.iterateStatements(sql)) {
          statements += 1;
          statement.step();
        }
        expect({ tag: entry.tag, block, statements }).toEqual({ tag: entry.tag, block, statements: 1 });
      }
    } finally {
      raw.close();
    }
  });

  it('an error in a real block is located at its global position in the migration file', () => {
    const target = blocks.find(({ entry, block }) => entry.tag === '0000_init' && block === 13);
    if (!target) throw new Error('block 13 of 0000_init not found');
    const broken = target.sql.replace('(CASE WHEN', '(CAST WHEN');
    const result = lexMigrationBlock({ sql: broken, migration: { tag: '0000_init', idx: 0 }, block: 13, start: target.start });
    if (result.ok) throw new Error('expected a rejection');
    const localEnd = broken.indexOf(' END)') + 1;
    expect(result.error.details.reason).toMatch(/END without CASE/);
    expect(result.error.details.position).toEqual(positionAt(target.text, target.startOffset + localEnd));
    expect(result.error.message).toMatch(/^\[lexer-invalid\] 0000_init \(#0\), block 13, \d+:\d+: END without CASE$/);
  });
});

describe('purity', () => {
  it('the lexer imports nothing but ./errors: no driver, no Expo, no Node module', () => {
    const nodeFs = jest.requireActual<{ readFileSync(file: string, encoding: 'utf8'): string }>('fs');
    const source = nodeFs.readFileSync('src/db/migrations/lexer.ts', 'utf8');
    const specifiers = [...source.matchAll(/^\s*import\s+[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers).toEqual(['./errors']);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });
});
