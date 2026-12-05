/**
 * Minimal NOUR lexer for migration blocks (sub-step 5.5.2.2). It is NOT a validator of the SQLite
 * grammar: it delimits one statement, checks that it is one of the four forms NOUR accepts, and
 * rejects everything else before any SQL runs. A statement it accepts can still be refused by SQLite,
 * which is then a `sqlite-runtime-error` and rolls back the whole run.
 *
 * Pure function: no I/O, no SQLite, no driver. It analyses ONE block, already canonical (no BOM, `\n`
 * only) and already split on `--> statement-breakpoint`; it normalizes nothing (`\r` is whitespace and
 * never a line break). Splitting, normalization, hashing and the analysis of the whole bundle belong
 * to `bundle.ts`.
 *
 * ## Accepted forms
 *
 * `CREATE TABLE <name>`, `CREATE INDEX <name>`, `CREATE UNIQUE INDEX <name>`, `CREATE TRIGGER <name>`.
 * The rest of the statement (columns, constraints, `ON`, `WHEN`, the trigger body…) is left to SQLite.
 *
 * | Rejected                                                                     | Category            |
 * |------------------------------------------------------------------------------|---------------------|
 * | A known statement keyword other than `CREATE` (list below)                   | `lexer-unsupported` |
 * | `CREATE TEMP`/`TEMPORARY`/`VIEW`/`VIRTUAL`, `IF NOT EXISTS`, `schema.name`   | `lexer-unsupported` |
 * | Any other first word, or a first token that is not a word                    | `lexer-invalid`     |
 * | Any other `CREATE` form, `CREATE UNIQUE` without `INDEX`, `IF` without `NOT EXISTS` | `lexer-invalid` |
 * | A missing name (a string literal or `CASE`/`BEGIN`/`END` is not a name)      | `lexer-invalid`     |
 * | Empty or comments-only block; unterminated literal or comment                | `lexer-invalid`     |
 * | Unbalanced parentheses, `CASE` or `BEGIN` without `END`, `END` without opener | `lexer-invalid`    |
 * | `BEGIN` outside a trigger, a second `BEGIN`, a trigger without `BEGIN`       | `lexer-invalid`     |
 * | `;` inside parentheses or an open `CASE`; missing final `;`; content after it | `lexer-invalid`    |
 *
 * The list of known keywords is not a catalogue of SQLite: it only separates statements that SQLite
 * knows but NOUR refuses (`lexer-unsupported`) from words that start no statement (`lexer-invalid`).
 * A known keyword is rejected at once, even if the rest of the block holds a lexical error.
 *
 * ## Tokens
 *
 * - Whitespace: space, `\t`, `\n`, `\f`, `\r`. Comments: `-- …` up to the line end, `/* … *\/`.
 * - Literals: `'…'` (`''` inside), `"…"` (`""`), `` `…` `` (doubled backtick), `[…]`.
 * - Words: a letter, `_` or any UTF-16 unit from 0x80, then also digits and `$`, as in SQLite. Keywords
 *   are complete unquoted words, case-insensitive: `end_ayah` is an identifier, `"END"` a quoted one.
 *   `CASE`, `BEGIN` and `END` unquoted are always keywords.
 *
 * ## Structure
 *
 * Parentheses and `CASE … END` are tracked in every statement. In `TABLE` and `INDEX`, the statement
 * ends at the first `;` outside parentheses and `CASE`. A trigger needs `BEGIN`, outside parentheses
 * and `CASE`; its body's `;` are internal; `END`, with no open `CASE` and no open parenthesis, closes
 * it, and must be followed by the final `;`. After the final `;`, only whitespace and comments.
 *
 * ## Errors
 *
 * One error per block: the first met from left to right. An unclosed element is reported at its
 * opener; when several are unclosed at the end, at the leftmost. Positions are global in the canonical
 * text of the migration (see `SourcePosition`), from `input.start`. The excerpt is the exact text of
 * the block around the error, at most 120 UTF-16 units, never splitting a surrogate pair.
 */
import { MigrationError, type LexerErrorDetails, type MigrationRef, type SourcePosition } from './errors';

export type LexerBlockInput = {
  /** Text of ONE block, canonical, exactly as split on `--> statement-breakpoint`. */
  readonly sql: string;
  readonly migration: MigrationRef;
  /** Index of the block in the migration, from 0. */
  readonly block: number;
  /** Global position of `sql[0]` in the canonical text of the migration. */
  readonly start: SourcePosition;
};

export type StatementKind = 'create-table' | 'create-index' | 'create-unique-index' | 'create-trigger';

export type LexerError = MigrationError & { readonly details: LexerErrorDetails };

export type LexerResult =
  | { readonly ok: true; readonly kind: StatementKind }
  | { readonly ok: false; readonly error: LexerError };

/** Statement keywords known to SQLite, other than `CREATE`: `lexer-unsupported`. */
const UNSUPPORTED_STATEMENTS = new Set([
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
]);

/** Objects SQLite can create but NOUR does not: `lexer-unsupported`. */
const UNSUPPORTED_CREATE = new Set(['TEMP', 'TEMPORARY', 'VIEW', 'VIRTUAL']);

/** Unquoted words that are always keywords, never a name (R4). */
const STRUCTURAL = new Set(['CASE', 'BEGIN', 'END']);

const EXCERPT_LENGTH = 120;

type Token =
  | { readonly type: 'word'; readonly offset: number; readonly end: number; readonly upper: string }
  | { readonly type: 'quoted' | 'string' | 'number'; readonly offset: number; readonly end: number }
  | { readonly type: 'punct'; readonly offset: number; readonly end: number; readonly char: string }
  | { readonly type: 'eof'; readonly offset: number; readonly end: number };

type LexicalError = { readonly type: 'error'; readonly offset: number; readonly reason: string };

const isWhitespace = (code: number) => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
const isWordStart = (code: number) =>
  (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f || code >= 0x80;
const isDigit = (code: number) => code >= 0x30 && code <= 0x39;
const isWordPart = (code: number) => isWordStart(code) || isDigit(code) || code === 0x24;
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

const QUOTES: Readonly<Record<string, { close: string; doubled: boolean; type: 'quoted' | 'string'; what: string }>> = {
  "'": { close: "'", doubled: true, type: 'string', what: 'string literal' },
  '"': { close: '"', doubled: true, type: 'quoted', what: 'double-quoted identifier' },
  '`': { close: '`', doubled: true, type: 'quoted', what: 'backtick-quoted identifier' },
  '[': { close: ']', doubled: false, type: 'quoted', what: 'bracket-quoted identifier' },
};

function checkInput(input: LexerBlockInput) {
  const isIndex = (value: unknown, min: number) => typeof value === 'number' && Number.isInteger(value) && value >= min;
  if (typeof input.sql !== 'string') throw new RangeError('the lexer input sql must be a string');
  if (typeof input.migration?.tag !== 'string' || !isIndex(input.migration.idx, 0)) {
    throw new RangeError('the lexer input migration must have a string tag and a non-negative integer idx');
  }
  if (!isIndex(input.block, 0)) throw new RangeError('the lexer input block must be a non-negative integer');
  if (!isIndex(input.start?.line, 1) || !isIndex(input.start?.column, 1)) {
    throw new RangeError('the lexer input start must have an integer line and column from 1');
  }
}

/** Analyses one migration block. Never throws for its SQL content; throws `RangeError` on an invalid context. */
export function lexMigrationBlock(input: LexerBlockInput): LexerResult {
  checkInput(input);
  const { sql } = input;
  const length = sql.length;
  let cursor = 0;
  /** End of the last significant token, for errors at the end of the statement. */
  let lastEnd = 0;

  function position(offset: number): SourcePosition {
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < offset; i += 1) {
      if (sql.charCodeAt(i) === 0x0a) {
        line += 1;
        lineStart = i + 1;
      }
    }
    const column = offset - lineStart + 1;
    return line === 1
      ? { line: input.start.line, column: input.start.column + column - 1 }
      : { line: input.start.line + line - 1, column };
  }

  function excerpt(offset: number): string {
    let from = Math.max(0, Math.min(offset - EXCERPT_LENGTH / 2, length - EXCERPT_LENGTH));
    let to = Math.min(length, from + EXCERPT_LENGTH);
    if (from > 0 && isLowSurrogate(sql.charCodeAt(from))) from += 1;
    if (to < length && to > from && isHighSurrogate(sql.charCodeAt(to - 1))) to -= 1;
    return sql.slice(from, to);
  }

  function fail(category: LexerErrorDetails['category'], offset: number, reason: string): LexerResult {
    const details: LexerErrorDetails = {
      category,
      migration: input.migration,
      block: input.block,
      position: position(offset),
      excerpt: excerpt(offset),
      reason,
    };
    return { ok: false, error: new MigrationError(details) as LexerError };
  }

  const invalid = (offset: number, reason: string) => fail('lexer-invalid', offset, reason);
  const unsupported = (offset: number, reason: string) => fail('lexer-unsupported', offset, reason);

  /** The next significant token, after whitespace and comments, or the first lexical error. */
  function next(): Token | LexicalError {
    while (cursor < length) {
      const code = sql.charCodeAt(cursor);
      if (isWhitespace(code)) {
        cursor += 1;
      } else if (sql.startsWith('--', cursor)) {
        const lineEnd = sql.indexOf('\n', cursor);
        cursor = lineEnd < 0 ? length : lineEnd + 1;
      } else if (sql.startsWith('/*', cursor)) {
        const close = sql.indexOf('*/', cursor + 2);
        if (close < 0) return { type: 'error', offset: cursor, reason: 'unterminated block comment' };
        cursor = close + 2;
      } else {
        break;
      }
    }
    const offset = cursor;
    if (offset >= length) return { type: 'eof', offset: length, end: length };
    const char = sql[offset];
    const code = sql.charCodeAt(offset);
    const quote = QUOTES[char];
    if (quote) {
      let i = offset + 1;
      for (;;) {
        const close = sql.indexOf(quote.close, i);
        if (close < 0) return { type: 'error', offset, reason: `unterminated ${quote.what}` };
        if (quote.doubled && sql[close + 1] === quote.close) {
          i = close + 2;
          continue;
        }
        cursor = close + 1;
        break;
      }
      lastEnd = cursor;
      return { type: quote.type, offset, end: cursor };
    }
    if (isWordStart(code)) {
      let i = offset + 1;
      while (i < length && isWordPart(sql.charCodeAt(i))) i += 1;
      cursor = lastEnd = i;
      return { type: 'word', offset, end: i, upper: sql.slice(offset, i).toUpperCase() };
    }
    if (isDigit(code)) {
      let i = offset + 1;
      while (i < length && (isWordPart(sql.charCodeAt(i)) || sql[i] === '.')) i += 1;
      cursor = lastEnd = i;
      return { type: 'number', offset, end: i };
    }
    cursor = lastEnd = offset + 1;
    return { type: 'punct', offset, end: cursor, char };
  }

  const isWord = (token: Token, upper: string) => token.type === 'word' && token.upper === upper;
  const isPunct = (token: Token, char: string) => token.type === 'punct' && token.char === char;

  // 1. The statement keyword.
  const first = next();
  if (first.type === 'error') return invalid(first.offset, first.reason);
  if (first.type === 'eof') return invalid(0, 'empty block: a block must contain exactly one statement');
  if (first.type !== 'word') return invalid(first.offset, 'a statement keyword is expected');
  if (first.upper !== 'CREATE') {
    return UNSUPPORTED_STATEMENTS.has(first.upper)
      ? unsupported(first.offset, `${first.upper} statements are outside the NOUR subset`)
      : invalid(first.offset, `unknown statement keyword "${sql.slice(first.offset, first.end)}"`);
  }

  // 2. The CREATE form.
  const form = next();
  if (form.type === 'error') return invalid(form.offset, form.reason);
  let kind: StatementKind;
  if (form.type === 'word' && UNSUPPORTED_CREATE.has(form.upper)) {
    return unsupported(form.offset, `CREATE ${form.upper} is outside the NOUR subset`);
  } else if (isWord(form, 'TABLE')) {
    kind = 'create-table';
  } else if (isWord(form, 'INDEX')) {
    kind = 'create-index';
  } else if (isWord(form, 'TRIGGER')) {
    kind = 'create-trigger';
  } else if (isWord(form, 'UNIQUE')) {
    const index = next();
    if (index.type === 'error') return invalid(index.offset, index.reason);
    if (!isWord(index, 'INDEX')) return invalid(index.offset, 'INDEX is expected after CREATE UNIQUE');
    kind = 'create-unique-index';
  } else {
    return invalid(form.offset, 'TABLE, INDEX, UNIQUE INDEX or TRIGGER is expected after CREATE');
  }

  // 3. The object name.
  const name = next();
  if (name.type === 'error') return invalid(name.offset, name.reason);
  if (isWord(name, 'IF')) {
    const not = next();
    if (not.type === 'error') return invalid(not.offset, not.reason);
    if (!isWord(not, 'NOT')) return invalid(not.offset, 'NOT EXISTS is expected after IF');
    const exists = next();
    if (exists.type === 'error') return invalid(exists.offset, exists.reason);
    if (!isWord(exists, 'EXISTS')) return invalid(exists.offset, 'EXISTS is expected after IF NOT');
    return unsupported(name.offset, 'IF NOT EXISTS is outside the NOUR subset');
  }
  const isName = name.type === 'quoted' || (name.type === 'word' && !STRUCTURAL.has(name.upper));
  if (!isName) {
    return invalid(name.offset, name.type === 'string' ? 'a string literal is not an object name' : 'an object name is expected');
  }
  const nameOffset = name.offset;

  // 4. The rest of the statement: depths, trigger body, final semicolon.
  const parens: number[] = [];
  const cases: number[] = [];
  let begin: number | undefined;
  /** Leftmost unclosed opener, if any. */
  const unclosed = (): { offset: number; reason: string } | undefined => {
    const open = [
      ...parens.slice(0, 1).map((offset) => ({ offset, reason: 'unclosed parenthesis' })),
      ...cases.slice(0, 1).map((offset) => ({ offset, reason: 'CASE without END' })),
      ...(begin === undefined ? [] : [{ offset: begin, reason: 'BEGIN without END' }]),
    ];
    return open.sort((a, b) => a.offset - b.offset)[0];
  };

  let token = next();
  if (token.type !== 'error' && isPunct(token, '.')) {
    return unsupported(nameOffset, 'a schema-qualified object name is outside the NOUR subset');
  }
  for (;;) {
    if (token.type === 'error') return invalid(token.offset, token.reason);
    if (token.type === 'eof') {
      const open = unclosed();
      if (open) return invalid(open.offset, open.reason);
      if (kind === 'create-trigger') return invalid(lastEnd, 'a trigger requires BEGIN … END');
      return invalid(lastEnd, 'the final semicolon is missing');
    }
    if (isPunct(token, '(')) {
      parens.push(token.offset);
    } else if (isPunct(token, ')')) {
      if (parens.pop() === undefined) return invalid(token.offset, 'unbalanced closing parenthesis');
    } else if (isPunct(token, ';')) {
      if (parens.length > 0) return invalid(token.offset, 'semicolon inside parentheses');
      if (cases.length > 0) return invalid(cases[0], 'CASE without END');
      if (kind !== 'create-trigger') break;
      if (begin === undefined) return invalid(token.offset, 'semicolon before BEGIN: a trigger requires BEGIN … END');
      // A semicolon of the trigger body: internal.
    } else if (isWord(token, 'CASE')) {
      cases.push(token.offset);
    } else if (isWord(token, 'BEGIN')) {
      if (kind !== 'create-trigger') return invalid(token.offset, 'BEGIN is only allowed in a trigger');
      if (begin !== undefined) return invalid(token.offset, 'a second BEGIN in a trigger');
      if (parens.length > 0 || cases.length > 0) {
        return invalid(token.offset, 'BEGIN inside parentheses or CASE');
      }
      begin = token.offset;
    } else if (isWord(token, 'END')) {
      if (cases.length > 0) {
        cases.pop();
      } else if (begin !== undefined) {
        if (parens.length > 0) return invalid(parens[0], 'unclosed parenthesis');
        const semicolon = next();
        if (semicolon.type === 'error') return invalid(semicolon.offset, semicolon.reason);
        if (semicolon.type === 'eof') return invalid(lastEnd, 'the final semicolon is missing');
        if (!isPunct(semicolon, ';')) return invalid(semicolon.offset, 'the final semicolon is expected after END');
        break;
      } else {
        return invalid(token.offset, kind === 'create-trigger' ? 'END before BEGIN' : 'END without CASE');
      }
    }
    token = next();
  }

  // 5. Nothing but whitespace and comments after the final semicolon.
  const rest = next();
  if (rest.type === 'error') return invalid(rest.offset, rest.reason);
  if (rest.type !== 'eof') return invalid(rest.offset, 'content after the final semicolon: one statement per block');
  return { ok: true, kind };
}
