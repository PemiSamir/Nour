/**
 * Positive and negative tests of every constraint of `0000_init`, on the initial schema alone:
 * `0000_init.sql` without the triggers of 0001, which answer first for some rows. This suite checks
 * the CHECK, foreign keys and indexes of the initial migration independently of the triggers.
 * `schema-constraints-final.test.ts` runs the same cases on the complete schema.
 *
 * Each CHECK is named, so each negative case asserts the exact constraint that refused the row. A
 * coverage test reads every CHECK name from sqlite_master and requires a negative case for each.
 *
 * Currencies and surahs inserted here are test fixtures, not reference data.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import {
  META,
  PARIS,
  T0,
  count,
  inTransaction,
  insertRow,
  loadEngine,
  initialSchemaDatabase,
  rows,
  scalar,
  uuid,
  type Row,
} from './support/database';

import {
  DHIKR,
  NIGHT_7,
  NIGHT_8,
  SESSION_7,
  SEED_GOAL,
  BASE,
  ARCHIVED_GOAL,
  INTEGER_CASES,
  integerCheckName,
  CHECK_CASES,
  VALID_CASES,
  exactly,
  insertCase as insertCaseIn,
  seed,
  type IntegerCase,
} from './support/fixtures';

let SQL: SqlJsStatic;
let raw: Database;

beforeAll(async () => {
  SQL = await loadEngine();
});

beforeEach(() => {
  ({ raw } = initialSchemaDatabase(SQL));
  seed(raw);
});

afterEach(() => raw.close());

/** The fixture insertion, on the database of the current test. */
const insertCase = (table: string, patch: Row) => insertCaseIn(raw, table, patch);

describe('CHECK constraints', () => {
  it.each(CHECK_CASES)('%s refuses %s %j', (name, table, patch) => {
    const before = count(raw, table);
    expect(() => insertCase(table, patch)).toThrow(exactly(`CHECK constraint failed: ${name}`));
    expect(count(raw, table)).toBe(before);
  });

  it.each(VALID_CASES)('accepts %s (%s)', (_label, table, patch) => {
    const before = count(raw, table);
    insertCase(table, patch);
    expect(count(raw, table)).toBe(before + 1);
    expect(rows(raw, 'PRAGMA foreign_key_check')).toEqual([]);
    expect(scalar(raw, 'PRAGMA integrity_check')).toBe('ok');
  });

  it('every CHECK of the applied SQL has at least one negative case', () => {
    const applied = rows(raw, `SELECT sql FROM sqlite_master WHERE type = 'table'`)
      .flatMap((r) => [...String(r.sql).matchAll(/CONSTRAINT "(\w+)" CHECK/g)].map((m) => m[1]))
      .sort();
    const tested = [...new Set(CHECK_CASES.map(([name]) => name))].sort();
    expect(tested).toEqual(applied);
    expect(applied).toHaveLength(new Set(applied).size);
  });

  it('dates are checked with IS: NULL never slips through a date CHECK', () => {
    expect(scalar(raw, `SELECT NULL IS date(NULL)`)).toBe(1);
    expect(scalar(raw, `SELECT 'abc' IS date('abc')`)).toBe(0);
    expect(() => insertCase('nights', { night_date: '2026-1-5' })).toThrow('nights_night_date_check');
  });
});

describe('INTEGER columns hold integers only', () => {
  const KEY: Record<string, string> = { app_settings: 'key', currencies: 'code', quran_surahs: 'number' };

  /** Inserts the case with `value` and returns the primary key of the inserted row. */
  const insertInteger = (c: IntegerCase, value: number) => {
    const patch = { ...c.context, [c.column]: value };
    if (c.direct) insertRow(raw, c.table, { ...BASE[c.table], ...patch });
    else insertCase(c.table, patch);
    return { ...BASE[c.table], ...patch }[KEY[c.table] ?? 'id'];
  };

  it.each(INTEGER_CASES.map((c) => [integerCheckName(c), c.decimal, c] as const))('%s refuses %d', (name, _decimal, c) => {
    const before = count(raw, c.table);
    expect(() => insertInteger(c, c.decimal)).toThrow(exactly(`CHECK constraint failed: ${name}`));
    expect(count(raw, c.table)).toBe(before);
  });

  it.each(INTEGER_CASES.map((c) => [`${c.table}.${c.column}`, c.integer, c] as const))(
    '%s accepts the integer %d and stores it as an integer',
    (_label, integer, c) => {
      const key = insertInteger(c, integer);
      const keyColumn = KEY[c.table] ?? 'id';
      const stored = rows(
        raw,
        `SELECT typeof("${c.column}") AS type, "${c.column}" AS value FROM "${c.table}" WHERE "${keyColumn}" = '${key}'`
      );
      expect(stored).toEqual([{ type: 'integer', value: integer }]);
      expect(rows(raw, 'PRAGMA foreign_key_check')).toEqual([]);
      expect(scalar(raw, 'PRAGMA integrity_check')).toBe('ok');
    }
  );

  it('without the typeof CHECK, 60.5 passes the offset range CHECK and 2.5 a positive range', () => {
    expect(scalar(raw, `SELECT 60.5 BETWEEN -720 AND 840 AND 60.5 % 15 = 0`)).toBe(1);
    expect(scalar(raw, `SELECT 2.5 > 0`)).toBe(1);
  });

  it('optional INTEGER columns still accept NULL', () => {
    insertCase('dhikrs', { default_target: null, archived_at: null });
    insertCase('sadaqas', { kind: 'in_kind', amount_minor: null, currency: null });
    insertCase('quran_readings', { start_surah: null, start_ayah: null, end_surah: null, end_ayah: null, duration_min: null });
    insertCase('goal_reminders', { weekdays_mask: null, lead_minutes: null });
    expect(count(raw, 'dhikrs')).toBe(2);
    expect(count(raw, 'sadaqas')).toBe(1);
    expect(count(raw, 'quran_readings')).toBe(1);
    expect(count(raw, 'goal_reminders')).toBe(1);
  });

  it('the column affinity runs before the CHECK: an integral REAL and numeric text become integers', () => {
    // Literals in the SQL text: a bound JavaScript number cannot tell REAL 2.0 from 2.
    raw.run(`INSERT INTO currencies (code, minor_unit) VALUES ('JPY', 2.0), ('USD', '2')`);
    expect(
      rows(raw, `SELECT code, typeof(minor_unit) AS type FROM currencies WHERE code IN ('JPY', 'USD') ORDER BY code`)
    ).toEqual([
      { code: 'JPY', type: 'integer' },
      { code: 'USD', type: 'integer' },
    ]);
  });

  it('refuses text, numeric text with decimals, REAL and blobs in an INTEGER column', () => {
    const refuse = (sqlValue: string) =>
      expect(() => raw.run(`INSERT INTO currencies (code, minor_unit) VALUES ('GBP', ${sqlValue})`)).toThrow(
        exactly('CHECK constraint failed: currencies_minor_unit_integer')
      );
    refuse(`'abc'`);
    refuse(`'2.5'`);
    refuse(`2.5`);
    refuse(`x'02'`);
    expect(count(raw, 'currencies')).toBe(2);
  });

  it('updates are checked as well as inserts', () => {
    expect(() => raw.run(`UPDATE dhikrs SET sort_order = 1.5 WHERE id = ?`, [DHIKR])).toThrow(
      exactly('CHECK constraint failed: dhikrs_sort_order_integer')
    );
    raw.run(`UPDATE dhikrs SET sort_order = 2 WHERE id = ?`, [DHIKR]);
    expect(scalar(raw, `SELECT sort_order FROM dhikrs WHERE id = ?`, [DHIKR])).toBe(2);
  });

  it('instants bound from JavaScript, beyond 32 bits, are stored as integers', () => {
    insertCase('dhikr_sessions', {});
    expect(rows(raw, `SELECT typeof(started_at) AS a, typeof(created_at) AS b, started_at FROM dhikr_sessions`)).toEqual([
      { a: 'integer', b: 'integer', started_at: T0 },
    ]);
  });

  it('the rowid primary key of quran_surahs refuses a decimal without a dedicated CHECK', () => {
    expect(() => insertCase('quran_surahs', { number: 112.5 })).toThrow('datatype mismatch');
    expect(count(raw, 'quran_surahs')).toBe(3);
  });
});

describe('NOT NULL columns', () => {
  const notNullColumns = () =>
    Object.keys(BASE).flatMap((table) =>
      rows(raw, `PRAGMA table_info("${table}")`)
        .filter((c) => c.notnull && !c.pk)
        .map((c) => [table, String(c.name)] as const)
    );

  it('every NOT NULL column refuses an explicit NULL', () => {
    const accepted = notNullColumns().filter(([table, column]) => {
      try {
        insertCase(table, { [column]: null });
        return true;
      } catch (error) {
        expect((error as Error).message).toBe(`NOT NULL constraint failed: ${table}.${column}`);
        return false;
      }
    });
    expect(accepted).toEqual([]);
  });

  it('primary keys refuse NULL', () => {
    expect(() => insertCase('dhikrs', { id: null })).toThrow('NOT NULL constraint failed: dhikrs.id');
    expect(() => insertCase('app_settings', { key: null })).toThrow('NOT NULL constraint failed: app_settings.key');
    expect(() => insertCase('currencies', { code: null })).toThrow('NOT NULL constraint failed: currencies.code');
  });

  it('defaults apply when the column is omitted', () => {
    insertRow(raw, 'dhikrs', { id: uuid(3), name: 'Defaults', ...META });
    insertRow(raw, 'dhikr_sessions', {
      id: uuid(31), dhikr_id: uuid(3), entry_mode: 'counter', status: 'in_progress', started_at: T0,
      local_date: '2026-11-08', ...PARIS, ...META,
    });
    insertRow(raw, 'quran_readings', BASE.quran_readings);
    insertRow(raw, 'goal_reminders', BASE.goal_reminders);
    expect(scalar(raw, `SELECT sort_order FROM dhikrs WHERE id = ?`, [uuid(3)])).toBe(0);
    expect(scalar(raw, `SELECT count FROM dhikr_sessions WHERE id = ?`, [uuid(31)])).toBe(0);
    expect(scalar(raw, `SELECT mushaf FROM quran_readings`)).toBe('madinah_604');
    expect(rows(raw, `SELECT only_if_incomplete, is_enabled FROM goal_reminders`)).toEqual([
      { only_if_incomplete: 1, is_enabled: 1 },
    ]);
  });
});

describe('UNIQUE constraints and unique indexes', () => {
  const expectUnique = (fn: () => void, target: string) => expect(fn).toThrow(`UNIQUE constraint failed: ${target}`);

  it('primary keys', () => {
    expectUnique(() => insertCase('dhikrs', { id: DHIKR }), 'dhikrs.id');
    expectUnique(() => insertCase('currencies', { code: 'XAF' }), 'currencies.code');
    expectUnique(() => insertCase('quran_surahs', { number: 1 }), 'quran_surahs.number');
    insertCase('app_settings', {});
    expectUnique(() => insertCase('app_settings', {}), 'app_settings.key');
  });

  it('dhikrs_active_name: active names are unique without regard to ASCII case', () => {
    expectUnique(() => insertCase('dhikrs', { name: 'TEST DHIKR' }), 'dhikrs.name');
    insertCase('dhikrs', { name: 'test dhikr', archived_at: T0 });
    raw.run(`UPDATE dhikrs SET archived_at = ? WHERE id = ?`, [T0, DHIKR]);
    insertCase('dhikrs', { id: uuid(4), name: 'Test Dhikr' });
    expect(count(raw, 'dhikrs')).toBe(3);
  });

  it('dhikr_sessions_one_in_progress: a single session in progress', () => {
    insertCase('dhikr_sessions', {});
    expectUnique(() => insertCase('dhikr_sessions', { id: uuid(32) }), 'dhikr_sessions.status');
    insertCase('dhikr_sessions', { id: uuid(33), status: 'completed', count: 1, ended_at: T0 });
    insertCase('dhikr_sessions', { id: uuid(34), status: 'completed', count: 1, ended_at: T0 });
    expect(count(raw, 'dhikr_sessions')).toBe(3);
  });

  it('nights: one row per night date', () => {
    expectUnique(() => insertCase('nights', { night_date: '2026-11-07' }), 'nights.night_date');
  });

  it('night_prayer_units: one position per session', () => {
    insertCase('night_prayer_units', {});
    expectUnique(() => insertCase('night_prayer_units', { id: uuid(41) }), 'night_prayer_units.session_id, night_prayer_units.position');
  });

  it('fasts: one fast per local date', () => {
    insertCase('fasts', {});
    expectUnique(() => insertCase('fasts', { id: uuid(61), kind: 'other' }), 'fasts.local_date');
  });

  it('goal_versions_one_open: a goal never has two open versions', () => {
    expectUnique(
      () => insertRow(raw, 'goal_versions', { ...BASE.goal_versions, id: uuid(92), goal_id: SEED_GOAL, open_ref: uuid(92), effective_from: '2026-11-09' }),
      'goal_versions.goal_id'
    );
  });
});

describe('foreign keys', () => {
  const FK = 'FOREIGN KEY constraint failed';

  it('refuse unknown parents', () => {
    expect(() => insertCase('dhikr_sessions', { dhikr_id: uuid(999) })).toThrow(FK);
    expect(() => insertCase('quran_readings', { start_surah: 4, end_surah: 4 })).toThrow(FK);
    expect(() => insertCase('sadaqas', { currency: 'USD' })).toThrow(FK);
    expect(() => insertCase('goals', { dhikr_id: uuid(999) })).toThrow(FK);
    expect(() => insertCase('goals', { activity: 'sadaqa', metric: 'amount', currency: 'USD' })).toThrow(FK);
    expect(() => insertCase('goal_reminders', { goal_id: uuid(999) })).toThrow(FK);
  });

  it('a session must store the date of the night it references', () => {
    expect(() => insertCase('night_prayer_sessions', { night_id: NIGHT_7 })).toThrow(FK);
  });

  it('a prayer must reference its session and the night of that session', () => {
    expect(() => insertCase('night_prayer_units', { night_id: NIGHT_8 })).toThrow(FK);
    expect(() => insertCase('night_prayer_units', { session_id: uuid(999) })).toThrow(FK);
  });

  it('RESTRICT protects referenced rows', () => {
    insertCase('dhikr_sessions', {});
    insertCase('sadaqas', {});
    insertCase('quran_readings', { start_surah: 1, end_surah: 1 });
    expect(() => raw.run(`DELETE FROM dhikrs WHERE id = ?`, [DHIKR])).toThrow(FK);
    expect(() => raw.run(`DELETE FROM nights WHERE id = ?`, [NIGHT_7])).toThrow(FK);
    expect(() => raw.run(`DELETE FROM currencies WHERE code = 'XAF'`)).toThrow(FK);
    expect(() => raw.run(`DELETE FROM quran_surahs WHERE number = 1`)).toThrow(FK);
    insertCase('goal_reminders', {});
    expect(() => inTransaction(raw, () => raw.run(`DELETE FROM goals WHERE id = ?`, [SEED_GOAL]))).toThrow(FK);
    expect(count(raw, 'goals')).toBe(1);
  });

  it('deleting a session deletes its prayers, the only cascade of the model', () => {
    insertCase('night_prayer_units', {});
    insertCase('night_prayer_units', { id: uuid(41), position: 2, kind: 'qiyam', rakaat: 2 });
    raw.run(`DELETE FROM night_prayer_sessions WHERE id = ?`, [SESSION_7]);
    expect(count(raw, 'night_prayer_units')).toBe(0);
    raw.run(`DELETE FROM nights WHERE id = ?`, [NIGHT_7]);
    expect(count(raw, 'nights')).toBe(1);
  });

  it('a reading may name the same surah at both ends', () => {
    insertCase('quran_readings', { start_surah: 2, end_surah: 2, start_ayah: 1, end_ayah: 286 });
    expect(count(raw, 'quran_readings')).toBe(1);
  });
});

describe('foreign keys, each one alone', () => {
  const FK = 'FOREIGN KEY constraint failed';
  const ARCHIVED = uuid(85);
  const CLOSED_VERSION = uuid(86);

  /** An archived goal without any version or reminder: nothing else blocks its deletion. */
  const insertArchivedGoal = () => insertRow(raw, 'goals', { ...BASE.goals, id: ARCHIVED, ...ARCHIVED_GOAL, archived_at: T0 });
  const deleteArchivedGoal = () => raw.run(`DELETE FROM goals WHERE id = ?`, [ARCHIVED]);
  const archivedGoalCount = () => scalar(raw, `SELECT count(*) FROM goals WHERE id = ?`, [ARCHIVED]);

  it('quran_readings.start_surah alone refuses an unknown surah', () => {
    insertRow(raw, 'quran_surahs', { number: 5, ayah_count: 120 });
    expect(() => insertCase('quran_readings', { start_surah: 4, end_surah: 5 })).toThrow(FK);
    insertCase('quran_readings', { start_surah: 3, end_surah: 5 });
    expect(count(raw, 'quran_readings')).toBe(1);
  });

  it('quran_readings.end_surah alone refuses an unknown surah', () => {
    expect(() => insertCase('quran_readings', { start_surah: 1, end_surah: 4 })).toThrow(FK);
    insertCase('quran_readings', { start_surah: 1, end_surah: 3 });
    expect(count(raw, 'quran_readings')).toBe(1);
  });

  it('goals.dhikr_id: RESTRICT protects a dhikr referenced by a goal only', () => {
    insertCase('dhikrs', {});
    insertCase('goals', { dhikr_id: uuid(2) });
    expect(() => raw.run(`DELETE FROM dhikrs WHERE id = ?`, [uuid(2)])).toThrow(FK);
    expect(count(raw, 'dhikrs')).toBe(2);
    raw.run(`UPDATE goals SET dhikr_id = NULL WHERE id = ?`, [uuid(80)]);
    raw.run(`DELETE FROM dhikrs WHERE id = ?`, [uuid(2)]);
    expect(count(raw, 'dhikrs')).toBe(1);
  });

  it('goals.currency: RESTRICT protects a currency referenced by a goal only', () => {
    insertCase('currencies', {});
    insertCase('goals', { activity: 'sadaqa', metric: 'amount', currency: 'EUR' });
    expect(() => raw.run(`DELETE FROM currencies WHERE code = 'EUR'`)).toThrow(FK);
    expect(count(raw, 'currencies')).toBe(3);
    raw.run(`UPDATE goals SET currency = 'CAD' WHERE id = ?`, [uuid(80)]);
    raw.run(`DELETE FROM currencies WHERE code = 'EUR'`);
    expect(count(raw, 'currencies')).toBe(2);
  });

  it('goal_reminders.goal_id: RESTRICT protects a goal that has a reminder and no version', () => {
    insertArchivedGoal();
    insertCase('goal_reminders', { goal_id: ARCHIVED });
    expect(deleteArchivedGoal).toThrow(FK);
    expect(archivedGoalCount()).toBe(1);
    raw.run(`DELETE FROM goal_reminders WHERE goal_id = ?`, [ARCHIVED]);
    deleteArchivedGoal();
    expect(archivedGoalCount()).toBe(0);
  });

  it('goal_versions.goal_id: RESTRICT protects a goal that has a closed version and no reminder', () => {
    insertArchivedGoal();
    insertRow(raw, 'goal_versions', {
      ...BASE.goal_versions, id: CLOSED_VERSION, goal_id: ARCHIVED, effective_to: '2026-11-08', open_ref: null,
    });
    expect(deleteArchivedGoal).toThrow(FK);
    expect(archivedGoalCount()).toBe(1);
    raw.run(`DELETE FROM goal_versions WHERE id = ?`, [CLOSED_VERSION]);
    deleteArchivedGoal();
    expect(archivedGoalCount()).toBe(0);
  });

  it('RESTRICT acts at the statement, never deferred to COMMIT', () => {
    insertArchivedGoal();
    insertCase('goal_reminders', { goal_id: ARCHIVED });
    raw.exec('BEGIN');
    expect(deleteArchivedGoal).toThrow(FK);
    expect(archivedGoalCount()).toBe(1);
    raw.exec('ROLLBACK');
  });
});
