/**
 * The 20 integrity triggers of `0001_integrity_triggers.sql`, on the schema applied by the Drizzle
 * migrator. For each trigger: the refused cases, with the exact prefixed message, the database
 * unchanged afterwards and no transaction left open; and the accepted cases at the boundary.
 *
 * Every case breaks one rule only: SQLite does not specify the order of the triggers of one event.
 * "Today" is pinned on Wednesday 11 November 2026, whose week runs from Monday 9 to Sunday 15.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import { T0, loadEngine, migratedDatabase, migrationStatements, pinToday, rows, scalar, uuid } from './support/database';
import {
  DHIKR_ID,
  archiveGoal,
  closeVersion,
  deleteVersion,
  expectAccepted,
  expectRefusedBy,
  insertGoal,
  insertReading,
  insertReminder,
  insertSadaqa,
  insertVersion,
  isHealthy,
  pointGoal,
  reactivateGoal,
  runRaw,
  seedReferences,
  setReminderEnabled,
} from './support/trigger-sql';
import { TRIGGERS, triggerMessage } from './support/triggers';

let SQL: SqlJsStatic;
let raw: Database;

beforeAll(async () => {
  SQL = await loadEngine();
});

beforeEach(() => {
  ({ raw } = migratedDatabase(SQL));
  seedReferences(raw);
  pinToday(raw, '2026-11-11');
});

afterEach(() => {
  raw.close();
  jest.restoreAllMocks();
});

const G = uuid(10);
const G2 = uuid(15);
const V1 = uuid(11);
const V2 = uuid(12);
const V3 = uuid(13);
const R1 = uuid(20);
const R2 = uuid(21);
const R3 = uuid(22);

const run = (...statements: string[]) => () => runRaw(raw, statements);
/** Refused in one transaction: every table unchanged, no transaction left open, the database healthy. */
const refused = (trigger: string, ...statements: string[]) => {
  expectRefusedBy(raw, trigger, run(...statements));
  expect(isHealthy(raw)).toBe(true);
};
/** Refused both in one transaction and as a single statement in autocommit mode. */
const refusedEverywhere = (trigger: string, statement: string) => {
  refused(trigger, statement);
  expectRefusedBy(raw, trigger, () => raw.run(statement));
  expect(isHealthy(raw)).toBe(true);
};
const accepted = (...statements: string[]) => expectAccepted(raw, run(...statements));

/** An active goal whose open weekly version V1 started on Monday 9 November. */
const createActiveGoal = (goal = G, version = V1, from = '2026-11-09') => accepted(insertGoal(goal, version), insertVersion(version, goal, from));
/** An archived goal: V1 ran from Monday 2 to Sunday 8 November, then the goal was archived. */
const createArchivedGoal = () => {
  accepted(insertGoal(G, V1), insertVersion(V1, G, '2026-11-02'));
  accepted(closeVersion(V1, '2026-11-08'), archiveGoal(G));
};
const one = (query: string) => scalar(raw, query);

describe('inventory of the installed triggers', () => {
  const installed = () => rows(raw, `SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY rowid`);

  it('installs exactly the 20 triggers, in the order of the migration, on their tables', () => {
    expect(TRIGGERS).toHaveLength(20);
    expect(installed().map((t) => [t.name, t.tbl_name])).toEqual(TRIGGERS.map((t) => [t.name, t.table]));
  });

  it.each(TRIGGERS.map((t) => [t.name, t] as const))('%s: timing, event, message and tables read', (_name, spec) => {
    const trigger = installed().find((t) => t.name === spec.name)!;
    const ddl = String(trigger.sql);
    const head = /^CREATE TRIGGER `(\w+)`\s+(BEFORE|AFTER) (.+?) ON `(\w+)`/s.exec(ddl);
    expect(head?.slice(1).map((part) => part.replace(/`/g, ''))).toEqual([spec.name, spec.timing, spec.event, spec.table]);
    const raised = [...ddl.matchAll(/RAISE\(ABORT, '([^']*)'\)/g)].map((m) => m[1]);
    expect(raised).toEqual(spec.message === null ? [] : [triggerMessage(spec.name)]);
    const tableNames = rows(raw, `SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => String(r.name));
    const body = ddl.slice(ddl.indexOf(` ON \`${spec.table}\``) + spec.table.length + 6);
    const read = [...new Set([...body.matchAll(/`(\w+)`/g)].map((m) => m[1]))].filter(
      (name) => tableNames.includes(name) && name !== spec.table
    );
    expect(read.sort()).toEqual([...spec.reads].sort());
  });

  it('the installed SQL is exactly the SQL of the migration, one trigger per statement', () => {
    const statements = migrationStatements('0001_integrity_triggers.sql').map((s) => s.replace(/^(\s*--[^\n]*\n)+/, '').trim());
    expect(statements).toHaveLength(TRIGGERS.length);
    expect(statements.every((s) => s.match(/CREATE TRIGGER/g)?.length === 1)).toBe(true);
    expect(installed().map((t) => `${String(t.sql)};`)).toEqual(statements);
  });
});

describe('currencies_minor_unit_frozen', () => {
  it('refuses a precision change of a currency used by a sadaqa', () => {
    accepted(insertSadaqa(uuid(60), 'XAF'));
    refused('currencies_minor_unit_frozen', `UPDATE currencies SET minor_unit = 2 WHERE code = 'XAF'`);
  });

  it('refuses a precision change of a currency used by a goal only', () => {
    accepted(insertGoal(G, V1, { activity: 'sadaqa', metric: 'amount', currency: 'CAD' }), insertVersion(V1, G, '2026-11-09'));
    refused('currencies_minor_unit_frozen', `UPDATE currencies SET minor_unit = 3 WHERE code = 'CAD'`);
  });

  it('accepts a precision change of an unused currency, and an identical rewrite of a used one', () => {
    accepted(insertSadaqa(uuid(60), 'XAF'));
    accepted(`UPDATE currencies SET minor_unit = 3 WHERE code = 'EUR'`, `UPDATE currencies SET minor_unit = 0 WHERE code = 'XAF'`);
    expect(one(`SELECT minor_unit FROM currencies WHERE code = 'EUR'`)).toBe(3);
  });
});

describe('quran_surahs_ayah_count_frozen_when_used', () => {
  const T = 'quran_surahs_ayah_count_frozen_when_used';
  const setAyahCount = (surah: number, count: number) => `UPDATE quran_surahs SET ayah_count = ${count} WHERE number = ${surah}`;

  beforeEach(() => {
    // One reading from 1:1 to 3:10, across three surahs, and one reading by pages only.
    accepted(insertReading(uuid(50), [1, 1, 3, 10]), insertReading(uuid(51), [null, null, null, null]));
  });

  it('1. refuses a change of the start surah', () => refusedEverywhere(T, setAyahCount(1, 6)));
  it('2. refuses a change of the end surah', () => refusedEverywhere(T, setAyahCount(3, 199)));
  it('3. refuses a change of an intermediate surah of a reading across three surahs', () => refusedEverywhere(T, setAyahCount(2, 285)));
  it('4. accepts a change of a surah that no reading references', () => {
    accepted(setAyahCount(4, 175));
    expect(one('SELECT ayah_count FROM quran_surahs WHERE number = 4')).toBe(175);
  });
  it('5. accepts an identical rewrite of a used surah', () => accepted(setAyahCount(2, 286)));
  it('6. accepts updates of a reading that leave its range unchanged', () => {
    accepted(`UPDATE quran_readings SET note = 'Fajr', duration_min = 20 WHERE id = '${uuid(50)}'`);
    accepted(`UPDATE quran_readings SET end_page = 3 WHERE id = '${uuid(51)}'`);
  });

  it('a reading on a single surah protects that surah', () => {
    accepted(insertReading(uuid(52), [4, 1, 4, 5]));
    refused(T, setAyahCount(4, 175));
  });

  it('the protection ends when the last reading that covers the surah is deleted', () => {
    refused(T, setAyahCount(2, 285));
    accepted(`DELETE FROM quran_readings WHERE id = '${uuid(50)}'`, setAyahCount(2, 285));
  });

  it('watches ayah_count only: a renumbering is left to quran_surahs_number_frozen_when_used', () => {
    accepted(`UPDATE quran_surahs SET number = 5 WHERE number = 4`);
    refused('quran_surahs_number_frozen_when_used', `UPDATE quran_surahs SET number = 9 WHERE number = 2`);
  });
});

/**
 * The surahs covered by the reading 1:1 to 3:10: the start, intermediate and end surahs. The foreign
 * keys of quran_readings reference the start and end surahs only; the triggers protect all three.
 */
const COVERED = [
  [1, 'start'],
  [2, 'intermediate'],
  [3, 'end'],
] as const;

/** One reading from 1:1 to 3:10 and one reading by pages only. Surah 4 is covered by no reading. */
const seedReadings = () => accepted(insertReading(uuid(50), [1, 1, 3, 10]), insertReading(uuid(51), [null, null, null, null]));
const surahs = () => rows(raw, 'SELECT number, ayah_count FROM quran_surahs ORDER BY number');

describe('quran_surahs_no_delete_when_used', () => {
  const T = 'quran_surahs_no_delete_when_used';
  const deleteSurah = (surah: number) => `DELETE FROM quran_surahs WHERE number = ${surah}`;
  beforeEach(seedReadings);

  it.each(COVERED)('refuses to delete surah %i, the %s surah of a reading', (surah) => refusedEverywhere(T, deleteSurah(surah)));

  it('a reading on a single surah protects that surah', () => {
    accepted(insertReading(uuid(52), [4, 1, 4, 5]));
    refusedEverywhere(T, deleteSurah(4));
  });

  it('accepts to delete a surah that no reading covers', () => {
    accepted(deleteSurah(4));
    expect(surahs().map((r) => r.number)).toEqual([1, 2, 3]);
  });

  it('the protection ends when the last reading that covers the surah is deleted', () => {
    refused(T, deleteSurah(2));
    accepted(`DELETE FROM quran_readings WHERE id = '${uuid(50)}'`, deleteSurah(2));
  });
});

describe('quran_surahs_number_frozen_when_used', () => {
  const T = 'quran_surahs_number_frozen_when_used';
  const renumber = (from: number, to: number) => `UPDATE quran_surahs SET number = ${to} WHERE number = ${from}`;
  beforeEach(seedReadings);

  it.each(COVERED)('refuses to renumber surah %i, the %s surah of a reading', (surah) => refusedEverywhere(T, renumber(surah, 9)));

  it('accepts to renumber a surah that no reading covers, and an identical rewrite of a covered one', () => {
    accepted(renumber(4, 5), renumber(2, 2));
    expect(surahs().map((r) => r.number)).toEqual([1, 2, 3, 5]);
  });

  it('the protection ends when the last reading that covers the surah is deleted', () => {
    refused(T, renumber(2, 9));
    accepted(`DELETE FROM quran_readings WHERE id = '${uuid(50)}'`, renumber(2, 9));
  });
});

describe('quran_surahs_ayah_count_frozen_on_insert', () => {
  const T = 'quran_surahs_ayah_count_frozen_on_insert';
  const replace = (surah: number, count: number) => `INSERT OR REPLACE INTO quran_surahs (number, ayah_count) VALUES (${surah}, ${count})`;
  beforeEach(seedReadings);

  it.each(COVERED)('refuses an INSERT OR REPLACE that changes the ayah count of surah %i, the %s surah', (surah) =>
    refusedEverywhere(T, replace(surah, 100)));

  it.each([
    ['a plain INSERT', `INSERT INTO quran_surahs (number, ayah_count) VALUES (2, 100)`],
    ['INSERT OR IGNORE', `INSERT OR IGNORE INTO quran_surahs (number, ayah_count) VALUES (2, 100)`],
    ['ON CONFLICT DO NOTHING', `INSERT INTO quran_surahs (number, ayah_count) VALUES (2, 100) ON CONFLICT (number) DO NOTHING`],
    ['ON CONFLICT DO UPDATE', `INSERT INTO quran_surahs (number, ayah_count) VALUES (2, 100) ON CONFLICT (number) DO UPDATE SET ayah_count = excluded.ayah_count`],
  ])('refuses %s with another ayah count: the trigger runs before the conflict clause', (_label, statement) =>
    refusedEverywhere(T, statement));

  it('accepts identical rows on covered surahs, whatever the conflict clause, and leaves them unchanged', () => {
    const before = surahs();
    accepted(
      replace(2, 286),
      `INSERT OR IGNORE INTO quran_surahs (number, ayah_count) VALUES (1, 7)`,
      `INSERT INTO quran_surahs (number, ayah_count) VALUES (3, 200) ON CONFLICT (number) DO NOTHING`,
      `INSERT INTO quran_surahs (number, ayah_count) VALUES (3, 200) ON CONFLICT (number) DO UPDATE SET ayah_count = excluded.ayah_count`
    );
    expect(surahs()).toEqual(before);
  });

  it('an identical INSERT OR REPLACE of a start or end surah stays refused by its RESTRICT foreign key, as before', () => {
    // REPLACE deletes the row before inserting it again: the RESTRICT keys of quran_readings refuse it.
    expect(() => run(replace(1, 7))()).toThrow('FOREIGN KEY constraint failed');
    expect(() => run(replace(3, 200))()).toThrow('FOREIGN KEY constraint failed');
    expect(isHealthy(raw)).toBe(true);
  });

  it('accepts a new surah and an INSERT OR REPLACE of a surah that no reading covers', () => {
    accepted(replace(4, 175), `INSERT INTO quran_surahs (number, ayah_count) VALUES (5, 120)`);
    expect(surahs()).toEqual([
      { number: 1, ayah_count: 7 },
      { number: 2, ayah_count: 286 },
      { number: 3, ayah_count: 200 },
      { number: 4, ayah_count: 175 },
      { number: 5, ayah_count: 120 },
    ]);
  });

  it('is required: SQLite fires no DELETE trigger for the row that REPLACE removes', () => {
    // Recursive triggers are off, the SQLite default kept by NOUR: the REPLACE deletion runs no
    // trigger, so quran_surahs_no_delete_when_used cannot catch it and neither can the UPDATE triggers.
    expect(one('PRAGMA recursive_triggers')).toBe(0);
    raw.run(`DROP TRIGGER ${T}`);
    accepted(replace(2, 100));
    expect(one('SELECT ayah_count FROM quran_surahs WHERE number = 2')).toBe(100);
  });
});

describe('quran_readings_valid_ayahs_insert', () => {
  const T = 'quran_readings_valid_ayahs_insert';
  it('refuses an end ayah beyond its surah', () => refused(T, insertReading(uuid(50), [1, 1, 1, 8])));
  it('refuses a start ayah beyond its surah', () => refused(T, insertReading(uuid(50), [1, 8, 2, 1])));
  it('refuses an end ayah beyond another surah than the start one', () => refused(T, insertReading(uuid(50), [2, 280, 3, 201])));
  it('accepts the last ayah of each surah, ranges across surahs and pages only', () => {
    accepted(
      insertReading(uuid(50), [1, 1, 1, 7]),
      insertReading(uuid(51), [2, 280, 3, 200]),
      insertReading(uuid(52), [2, 286, 2, 286]),
      insertReading(uuid(53), [1, null, 2, null]),
      insertReading(uuid(54), [null, null, null, null])
    );
  });
});

describe('quran_readings_valid_ayahs_update', () => {
  const T = 'quran_readings_valid_ayahs_update';
  beforeEach(() => accepted(insertReading(uuid(50), [2, 280, 3, 10])));

  it('refuses an end ayah moved beyond its surah', () => refused(T, `UPDATE quran_readings SET end_ayah = 201 WHERE id = '${uuid(50)}'`));
  it('refuses a start surah changed so that the start ayah exceeds it', () =>
    refused(T, `UPDATE quran_readings SET start_surah = 1 WHERE id = '${uuid(50)}'`));
  it('accepts a range moved within the bounds', () => accepted(`UPDATE quran_readings SET start_ayah = 286, end_ayah = 200 WHERE id = '${uuid(50)}'`));
});

describe('goals_created_active', () => {
  it('refuses a goal created archived', () =>
    refused('goals_created_active', insertGoal(G, V1, { status: 'archived', archived_at: T0, current_version_id: null })));
  it('accepts a goal created active with its first version', () => createActiveGoal());
});

describe('goals_no_delete', () => {
  it('refuses to delete an active goal and an archived goal', () => {
    createActiveGoal(G2, V3);
    refused('goals_no_delete', `DELETE FROM goals WHERE id = '${G2}'`);
    createArchivedGoal();
    refused('goals_no_delete', `DELETE FROM goals WHERE id = '${G}'`);
  });

  it('refuses even a goal created in the same transaction with a version not started yet', () => {
    // Without this trigger nothing would block it: the version is deletable and no key protects the goal.
    refused('goals_no_delete', insertGoal(G, V1), insertVersion(V1, G, '2026-11-16'), deleteVersion(V1), `DELETE FROM goals WHERE id = '${G}'`);
  });
});

describe('goals_frozen_identity', () => {
  beforeEach(() => createActiveGoal());

  it.each([
    ['id', `'${uuid(99)}'`],
    ['activity', `'fasting'`],
    ['metric', `'repetitions'`],
    ['dhikr_id', `'${DHIKR_ID}'`],
    ['night_prayer_kind', `'witr'`],
    ['quran_mode', `'reading'`],
    ['currency', `'XAF'`],
    ['created_at', String(T0 - 1)],
  ])('refuses a change of %s', (column, value) =>
    refused('goals_frozen_identity', `UPDATE goals SET ${column} = ${value} WHERE id = '${G}'`));

  it('accepts a new title and a new updated_at', () => {
    accepted(`UPDATE goals SET title = 'Morning dhikr', updated_at = ${T0 + 1} WHERE id = '${G}'`);
    expect(one(`SELECT title FROM goals WHERE id = '${G}'`)).toBe('Morning dhikr');
  });
});

describe('goal_versions_append_only', () => {
  it('refuses a version while another one is still open', () => {
    createActiveGoal();
    refused('goal_versions_append_only', pointGoal(G, V2), insertVersion(V2, G, '2026-11-16'));
  });

  it('refuses a version starting on the last day of the history, and one inside it', () => {
    createArchivedGoal();
    refused('goal_versions_append_only', reactivateGoal(G, V2), insertVersion(V2, G, '2026-11-08', 'daily'));
    refused('goal_versions_append_only', reactivateGoal(G, V2), insertVersion(V2, G, '2026-11-03', 'daily'));
  });

  it('accepts a version starting the day after the history ends', () => {
    createArchivedGoal();
    accepted(reactivateGoal(G, V2), insertVersion(V2, G, '2026-11-09', 'daily'));
  });
});

describe('goal_versions_inserted_open', () => {
  const insertClosed = (openRef: string | null, to: string | null) =>
    `INSERT INTO goal_versions (id, goal_id, period, target_value, effective_from, effective_to, open_ref, created_at, updated_at)
     VALUES ('${V2}', '${G}', 'weekly', 3, '2026-11-09', ${to === null ? 'NULL' : `'${to}'`}, ${openRef === null ? 'NULL' : `'${openRef}'`}, ${T0}, ${T0})`;

  beforeEach(() => createArchivedGoal());

  it('refuses a version created closed', () => refused('goal_versions_inserted_open', reactivateGoal(G, V2), insertClosed(null, '2026-11-15')));
  it('refuses a version created without its open reference', () =>
    refused('goal_versions_inserted_open', reactivateGoal(G, V2), insertClosed(null, null)));
  it('accepts a version created open', () => accepted(reactivateGoal(G, V2), insertClosed(V2, null)));
});

describe('goal_versions_frozen_fields', () => {
  beforeEach(() => {
    createActiveGoal(G2, V3);
    createActiveGoal();
  });

  it.each([
    ['id', `'${uuid(98)}'`],
    ['goal_id', `'${G2}'`],
    ['period', `'daily'`],
    ['target_value', '4'],
    ['effective_from', `'2026-11-16'`],
    ['change_reason', `'Ramadan'`],
    ['created_at', String(T0 - 1)],
  ])('refuses a change of %s', (column, value) =>
    refused('goal_versions_frozen_fields', `UPDATE goal_versions SET ${column} = ${value} WHERE id = '${V1}'`));

  it('accepts updated_at alone, and the closing columns', () => {
    accepted(`UPDATE goal_versions SET updated_at = ${T0 + 1} WHERE id = '${V1}'`);
    accepted(closeVersion(V1, '2026-11-15'), pointGoal(G, V2), insertVersion(V2, G, '2026-11-16'));
  });
});

describe('goal_versions_close_once', () => {
  it('refuses to reopen a closed version', () => {
    createArchivedGoal();
    refused('goal_versions_close_once', reactivateGoal(G, V1), `UPDATE goal_versions SET effective_to = NULL, open_ref = id WHERE id = '${V1}'`);
  });

  it('refuses to close a version a second time', () => {
    createArchivedGoal();
    refused('goal_versions_close_once', `UPDATE goal_versions SET effective_to = '2026-11-15' WHERE id = '${V1}'`);
  });

  it('accepts the first closing and identical rewrites', () => {
    createActiveGoal();
    accepted(`UPDATE goal_versions SET effective_to = NULL WHERE id = '${V1}'`);
    accepted(closeVersion(V1, '2026-11-15'), archiveGoal(G));
    accepted(`UPDATE goal_versions SET effective_to = '2026-11-15' WHERE id = '${V1}'`);
  });
});

describe('goal_versions_delete_only_unstarted', () => {
  const T = 'goal_versions_delete_only_unstarted';
  /** V1 closes on Sunday 15 November, V2 is scheduled from Monday 16. */
  const scheduleV2 = () => {
    createActiveGoal();
    accepted(closeVersion(V1, '2026-11-15'), pointGoal(G, V2), insertVersion(V2, G, '2026-11-16'));
  };

  it('refuses to delete a closed version', () => {
    scheduleV2();
    refused(T, deleteVersion(V1));
  });

  it('refuses to delete an open version that has started', () => {
    createActiveGoal();
    refused(T, pointGoal(G, V2), deleteVersion(V1), insertVersion(V2, G, '2026-11-16'));
  });

  it('refuses to delete a version starting today: it has started', () => {
    accepted(insertGoal(G, V1), insertVersion(V1, G, '2026-11-11', 'daily'));
    refused(T, pointGoal(G, V2), deleteVersion(V1), insertVersion(V2, G, '2026-11-12', 'daily'));
  });

  it('accepts to delete a version the day before it starts, and refuses it on its first day', () => {
    scheduleV2();
    pinToday(raw, '2026-11-15');
    accepted(pointGoal(G, V3), deleteVersion(V2), insertVersion(V3, G, '2026-11-16'));
    pinToday(raw, '2026-11-16');
    refused(T, pointGoal(G, V2), deleteVersion(V3), insertVersion(V2, G, '2026-11-23'));
  });
});

describe('goals_archive_requires_history', () => {
  it('refuses to archive a goal left without any version', () => {
    createActiveGoal(G, V1, '2026-11-16');
    refused('goals_archive_requires_history', deleteVersion(V1), archiveGoal(G));
  });

  it('accepts to archive a goal with a closed version', () => {
    createActiveGoal();
    accepted(closeVersion(V1, '2026-11-15'), archiveGoal(G));
  });
});

describe('goals_archive_requires_closed_versions', () => {
  it('refuses to archive a goal whose version is still open', () => {
    createActiveGoal();
    refused('goals_archive_requires_closed_versions', archiveGoal(G));
  });

  it('refuses it even when the version is closed later in the same transaction', () => {
    createActiveGoal();
    refused('goals_archive_requires_closed_versions', archiveGoal(G), closeVersion(V1, '2026-11-15'));
  });
});

describe('goals_archive_disables_reminders', () => {
  const reminder = (id: string) => rows(raw, `SELECT is_enabled, updated_at FROM goal_reminders WHERE id = '${id}'`)[0];

  beforeEach(() => {
    createActiveGoal();
    createActiveGoal(G2, V3);
    accepted(insertReminder(R1, G, 1), insertReminder(R2, G, 0), insertReminder(R3, G2, 1));
  });

  it('disables the enabled reminders of the archived goal only, at the archive instant', () => {
    accepted(closeVersion(V1, '2026-11-15'), archiveGoal(G, T0 + 5));
    expect(reminder(R1)).toEqual({ is_enabled: 0, updated_at: T0 + 5 });
    expect(reminder(R2)).toEqual({ is_enabled: 0, updated_at: T0 });
    expect(reminder(R3)).toEqual({ is_enabled: 1, updated_at: T0 });
  });

  it('never moves updated_at backwards', () => {
    accepted(`UPDATE goal_reminders SET updated_at = ${T0 + 10} WHERE id = '${R1}'`);
    accepted(closeVersion(V1, '2026-11-15'), archiveGoal(G, T0 + 5));
    expect(reminder(R1)).toEqual({ is_enabled: 0, updated_at: T0 + 10 });
  });

  it('does nothing on other updates of the goal', () => {
    accepted(`UPDATE goals SET title = 'Renamed' WHERE id = '${G}'`);
    expect(reminder(R1)).toEqual({ is_enabled: 1, updated_at: T0 });
  });
});

describe('goal_reminders_insert_disabled_when_archived', () => {
  it('refuses an enabled reminder on an archived goal', () => {
    createArchivedGoal();
    refused('goal_reminders_insert_disabled_when_archived', insertReminder(R1, G, 1));
  });

  it('accepts a disabled reminder on an archived goal, and an enabled one on an active goal', () => {
    createArchivedGoal();
    createActiveGoal(G2, V3);
    accepted(insertReminder(R1, G, 0), insertReminder(R2, G2, 1));
  });
});

describe('goal_reminders_enable_requires_active_goal', () => {
  const T = 'goal_reminders_enable_requires_active_goal';
  /** A second active goal, target of the moves between active goals. */
  const G3 = uuid(16);
  const V4 = uuid(14);
  const reminder = (id: string) => rows(raw, `SELECT goal_id, is_enabled FROM goal_reminders WHERE id = '${id}'`)[0];
  const move = (id: string, goal: string) => `UPDATE goal_reminders SET goal_id = '${goal}' WHERE id = '${id}'`;

  /** G archived with R1 disabled; G2 and G3 active; R2 enabled and R3 disabled on G2. */
  beforeEach(() => {
    createArchivedGoal();
    accepted(insertReminder(R1, G, 0));
    createActiveGoal(G2, V3);
    createActiveGoal(G3, V4);
    accepted(insertReminder(R2, G2, 1), insertReminder(R3, G2, 0));
  });

  it('1. accepts to enable a reminder of an active goal', () => {
    accepted(setReminderEnabled(R3, 1));
    expect(reminder(R3)).toEqual({ goal_id: G2, is_enabled: 1 });
  });

  it('2. refuses to enable a reminder of an archived goal', () => refusedEverywhere(T, setReminderEnabled(R1, 1)));

  it('3. accepts to move an enabled reminder to another active goal', () => {
    accepted(move(R2, G3));
    expect(reminder(R2)).toEqual({ goal_id: G3, is_enabled: 1 });
  });

  it('4. refuses to move an enabled reminder to an archived goal', () => {
    refusedEverywhere(T, move(R2, G));
    expect(reminder(R2)).toEqual({ goal_id: G2, is_enabled: 1 });
  });

  it('5. accepts to move a disabled reminder to an archived goal, where it stays disabled', () => {
    accepted(move(R3, G));
    expect(reminder(R3)).toEqual({ goal_id: G, is_enabled: 0 });
  });

  it('checks the final row: moving and enabling in one statement onto an archived goal is refused', () =>
    refusedEverywhere(T, `UPDATE goal_reminders SET goal_id = '${G}', is_enabled = 1 WHERE id = '${R3}'`));

  it('checks the final row: an enabled reminder moved to a goal that does not exist is refused before its foreign key', () =>
    refusedEverywhere(T, move(R2, uuid(99))));

  it('accepts what leaves no enabled reminder on an archived goal', () => {
    accepted(
      `UPDATE goal_reminders SET is_enabled = 1 WHERE id = '${R2}'`,
      setReminderEnabled(R1, 0),
      `UPDATE goal_reminders SET goal_id = '${G2}', is_enabled = 0 WHERE id = '${R1}'`,
      `UPDATE goal_reminders SET goal_id = '${G}', is_enabled = 0 WHERE id = '${R2}'`
    );
    expect([reminder(R1), reminder(R2)]).toEqual([
      { goal_id: G2, is_enabled: 0 },
      { goal_id: G, is_enabled: 0 },
    ]);
  });

  it('archiving still disables the enabled reminders through this trigger', () => {
    accepted(closeVersion(V3, '2026-11-15'), archiveGoal(G2));
    expect(reminder(R2)).toEqual({ goal_id: G2, is_enabled: 0 });
  });

  it('accepts to keep it disabled, and to enable it once the goal is reactivated', () => {
    accepted(setReminderEnabled(R1, 0));
    accepted(reactivateGoal(G, V2), insertVersion(V2, G, '2026-11-09'));
    expect(one(`SELECT is_enabled FROM goal_reminders WHERE id = '${R1}'`)).toBe(0);
    accepted(setReminderEnabled(R1, 1));
    expect(one(`SELECT is_enabled FROM goal_reminders WHERE id = '${R1}'`)).toBe(1);
  });
});
