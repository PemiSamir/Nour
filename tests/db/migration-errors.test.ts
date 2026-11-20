/**
 * The error contract of the NOUR migration runner (`src/db/migrations/errors.ts`). The `@ts-expect-error`
 * lines are checked by `tsc --noEmit`: they lock the fields required by each category.
 */
import {
  isMigrationError,
  MIGRATION_ERROR_CATEGORIES,
  MigrationError,
  type MigrationErrorDetails,
} from '@/db/migrations/errors';

const M0001 = { tag: '0001_integrity_triggers', idx: 1 };

describe('categories', () => {
  it('are exactly the six validated categories', () => {
    expect(MIGRATION_ERROR_CATEGORIES).toEqual([
      'lexer-invalid',
      'lexer-unsupported',
      'sqlite-runtime-error',
      'journal-inconsistent',
      'foreign-key-violation',
      'foreign-keys-state-uncertain',
    ]);
  });
});

describe('MigrationError', () => {
  it('is an Error with its own name, category and details', () => {
    const details: MigrationErrorDetails = {
      category: 'lexer-invalid',
      migration: M0001,
      block: 3,
      position: { line: 2, column: 5 },
      excerpt: 'CREATE TRIGGER `x`',
      reason: 'missing final semicolon',
    };
    const error = new MigrationError(details);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(MigrationError);
    expect(isMigrationError(error)).toBe(true);
    expect(isMigrationError(new Error('other'))).toBe(false);
    expect(error.name).toBe('MigrationError');
    expect(error.category).toBe('lexer-invalid');
    expect(error.details).toBe(details);
    expect(error.message).toBe('[lexer-invalid] 0001_integrity_triggers (#1), block 3, 2:5: missing final semicolon');
    expect('cause' in error).toBe(false);
  });

  it('keeps the original SQLite error as cause, by identity', () => {
    const original = new Error('no such table: main.goals');
    const error = new MigrationError({
      category: 'sqlite-runtime-error',
      migration: M0001,
      block: 7,
      excerpt: 'CREATE TRIGGER `goal_versions_append_only`',
      reason: 'SQLite refused the block',
      cause: original,
    });
    expect(error.cause).toBe(original);
    expect(error.message).toBe('[sqlite-runtime-error] 0001_integrity_triggers (#1), block 7: SQLite refused the block');
  });

  it('describes a runner statement without migration, block or position', () => {
    const error = new MigrationError({ category: 'sqlite-runtime-error', reason: 'COMMIT failed', cause: 'busy' });
    expect(error.message).toBe('[sqlite-runtime-error]: COMMIT failed');
    expect(error.cause).toBe('busy');
  });

  it('describes the other categories', () => {
    expect(
      new MigrationError({ category: 'journal-inconsistent', row: 1, migration: M0001, reason: 'hash differs' }).message
    ).toBe('[journal-inconsistent] 0001_integrity_triggers (#1), journal row 1: hash differs');
    const violation = { table: 'goals', rowid: 1, parent: 'goal_versions', fkid: 0 };
    const fk = new MigrationError({ category: 'foreign-key-violation', violations: [violation], reason: '1 violation' });
    expect(fk.message).toBe('[foreign-key-violation]: 1 violation');
    expect(fk.details).toEqual({ category: 'foreign-key-violation', violations: [violation], reason: '1 violation' });
    expect(new MigrationError({ category: 'foreign-keys-state-uncertain', reason: 'foreign_keys read 0' }).message).toBe(
      '[foreign-keys-state-uncertain]: foreign_keys read 0'
    );
  });
});

describe('required fields, checked by tsc', () => {
  it('a lexer error requires its position, a SQLite error its cause', () => {
    // @ts-expect-error a lexer error without position
    const lexer: MigrationErrorDetails = { category: 'lexer-unsupported', migration: M0001, block: 0, excerpt: '', reason: '' };
    // @ts-expect-error a SQLite error without cause
    const sqlite: MigrationErrorDetails = { category: 'sqlite-runtime-error', reason: '' };
    // @ts-expect-error an unknown category
    const unknown: MigrationErrorDetails = { category: 'quarantined', reason: '' };
    expect([lexer, sqlite, unknown]).toHaveLength(3);
  });
});
