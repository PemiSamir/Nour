/**
 * The complete goal operations, each in one transaction, in the statement order of the validated
 * model, with the triggers of 0001 and the two deferred keys of 0000 working together.
 *
 * Every scenario runs twice: in a raw SQLite transaction and in a Drizzle transaction. Every forbidden
 * order is refused with the exact message of its trigger, leaves the database unchanged, leaves no
 * transaction open, and the next transaction commits.
 *
 * "Today" is pinned on Wednesday 11 November 2026: the current week runs from Monday 9 to Sunday 15.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import { loadEngine, migratedDatabase, pinToday, scalar, uuid, type NourDb } from './support/database';
import {
  archiveGoal,
  closeVersion,
  deleteVersion,
  expectAccepted,
  expectRefusedBy,
  insertGoal,
  insertReminder,
  insertVersion,
  isHealthy,
  pointGoal,
  reactivateGoal,
  runDrizzle,
  runRaw,
  seedReferences,
  setReminderEnabled,
  snapshotAll,
} from './support/trigger-sql';

let SQL: SqlJsStatic;
let raw: Database;
let db: NourDb;

beforeAll(async () => {
  SQL = await loadEngine();
});

beforeEach(() => {
  ({ raw, db } = migratedDatabase(SQL));
  seedReferences(raw);
  pinToday(raw, '2026-11-11');
});

afterEach(() => {
  raw.close();
  jest.restoreAllMocks();
});

const G = uuid(10);
const V1 = uuid(11);
const V2 = uuid(12);
const V3 = uuid(13);
const R1 = uuid(20);
const R2 = uuid(21);

const isEnabled = (id: string) => scalar(raw, `SELECT is_enabled FROM goal_reminders WHERE id = '${id}'`);
const versions = () =>
  scalar(raw, `SELECT group_concat(id || ':' || effective_from || '..' || ifnull(effective_to, 'open'), ' ') FROM (SELECT * FROM goal_versions ORDER BY effective_from)`);

/** The operations of the model, as statements in their mandatory order. */
const CREATE = [insertGoal(G, V1), insertVersion(V1, G, '2026-11-09'), insertReminder(R1, G, 1)];
const MODIFY = [closeVersion(V1, '2026-11-15'), pointGoal(G, V2), insertVersion(V2, G, '2026-11-16')];
const CANCEL_SCHEDULED = [pointGoal(G, V3), deleteVersion(V2), insertVersion(V3, G, '2026-11-16')];
const ARCHIVE_BY_CLOSING = [closeVersion(V1, '2026-11-15'), archiveGoal(G)];
const ARCHIVE_BY_REMOVING = [deleteVersion(V2), archiveGoal(G)];
const REACTIVATE = [reactivateGoal(G, V3), insertVersion(V3, G, '2026-11-16')];

describe.each([
  ['raw SQLite transaction', (statements: readonly string[]) => runRaw(raw, statements)],
  ['Drizzle transaction', (statements: readonly string[]) => runDrizzle(db, statements)],
])('%s', (_runner, execute) => {
  const accepted = (statements: readonly string[]) => expectAccepted(raw, () => execute(statements));
  const refused = (trigger: string, statements: readonly string[]) => {
    expectRefusedBy(raw, trigger, () => execute(statements));
    // The connection is reusable: a harmless transaction commits right after the refusal.
    execute([`UPDATE dhikrs SET updated_at = updated_at`]);
  };

  it('T1 create: the goal points to V1, then V1 is inserted open', () => {
    refused('goals_created_active', [insertGoal(G, V1, { status: 'archived', archived_at: 1_794_139_200_000, current_version_id: null })]);
    accepted(CREATE);
    expect(versions()).toBe(`${V1}:2026-11-09..open`);
  });

  it('T2 modify: close V1 at the end of the week, point to V2, insert V2 next Monday', () => {
    accepted(CREATE);
    refused('goal_versions_append_only', [pointGoal(G, V2), insertVersion(V2, G, '2026-11-16'), closeVersion(V1, '2026-11-15')]);
    refused('goal_versions_frozen_fields', [`UPDATE goal_versions SET target_value = 5 WHERE id = '${V1}'`]);
    accepted(MODIFY);
    refused('goal_versions_close_once', [`UPDATE goal_versions SET effective_to = '2026-11-22' WHERE id = '${V1}'`]);
    expect(versions()).toBe(`${V1}:2026-11-09..2026-11-15 ${V2}:2026-11-16..open`);
  });

  it('T3 cancel a scheduled modification: point to V3, delete V2, insert V3', () => {
    accepted(CREATE);
    accepted(MODIFY);
    refused('goal_versions_append_only', [pointGoal(G, V3), insertVersion(V3, G, '2026-11-16'), deleteVersion(V2)]);
    refused('goal_versions_delete_only_unstarted', [pointGoal(G, V3), deleteVersion(V1)]);
    accepted(CANCEL_SCHEDULED);
    expect(versions()).toBe(`${V1}:2026-11-09..2026-11-15 ${V3}:2026-11-16..open`);
  });

  it('T4 archive by closing: close V1, then archive; the reminders are disabled', () => {
    accepted(CREATE);
    refused('goals_archive_requires_closed_versions', [archiveGoal(G), closeVersion(V1, '2026-11-15')]);
    accepted(ARCHIVE_BY_CLOSING);
    expect(isEnabled(R1)).toBe(0);
  });

  it('T5 archive by removing the unstarted version: delete V2, then archive', () => {
    accepted(CREATE);
    accepted(MODIFY);
    refused('goals_archive_requires_closed_versions', [archiveGoal(G), deleteVersion(V2)]);
    accepted(ARCHIVE_BY_REMOVING);
    expect(versions()).toBe(`${V1}:2026-11-09..2026-11-15`);
    expect(isEnabled(R1)).toBe(0);
  });

  it('T5 a goal whose only version has not started cannot be archived by removing it', () => {
    accepted([insertGoal(G, V1), insertVersion(V1, G, '2026-11-16')]);
    refused('goals_archive_requires_history', [deleteVersion(V1), archiveGoal(G)]);
  });

  it('T6 reactivate: status and pointer, then the new version; reminders stay disabled until enabled', () => {
    accepted(CREATE);
    accepted(ARCHIVE_BY_CLOSING);
    refused('goal_reminders_insert_disabled_when_archived', [insertReminder(R2, G, 1), ...REACTIVATE]);
    refused('goal_reminders_enable_requires_active_goal', [setReminderEnabled(R1, 1), ...REACTIVATE]);
    refused('goal_versions_close_once', [reactivateGoal(G, V1), `UPDATE goal_versions SET effective_to = NULL, open_ref = id WHERE id = '${V1}'`]);
    refused('goal_versions_append_only', [reactivateGoal(G, V3), insertVersion(V3, G, '2026-11-09')]);
    accepted(REACTIVATE);
    expect(isEnabled(R1)).toBe(0);
    accepted([setReminderEnabled(R1, 1)]);
    expect(isEnabled(R1)).toBe(1);
  });

  it('T6 reactivation also commits with the version inserted before the status update', () => {
    accepted(CREATE);
    accepted(ARCHIVE_BY_CLOSING);
    accepted([insertVersion(V3, G, '2026-11-16'), reactivateGoal(G, V3)]);
  });

  it('T7 restore by replay: creation, each modification, then the archive, in one transaction', () => {
    accepted([
      insertGoal(G, V1),
      insertVersion(V1, G, '2026-01-05'),
      insertReminder(R1, G, 1),
      closeVersion(V1, '2026-03-01'),
      pointGoal(G, V2),
      insertVersion(V2, G, '2026-04-01', 'monthly'),
      closeVersion(V2, '2026-06-30'),
      archiveGoal(G),
    ]);
    expect(versions()).toBe(`${V1}:2026-01-05..2026-03-01 ${V2}:2026-04-01..2026-06-30`);
    expect(isEnabled(R1)).toBe(0);
  });

  it('T8 deletions: a goal never, a started version never, an unstarted one until its first day', () => {
    accepted(CREATE);
    refused('goals_no_delete', [`DELETE FROM goals WHERE id = '${G}'`]);
    refused('goal_versions_delete_only_unstarted', [pointGoal(G, V2), deleteVersion(V1), insertVersion(V2, G, '2026-11-16')]);
    accepted(MODIFY);
    pinToday(raw, '2026-11-15');
    accepted(CANCEL_SCHEDULED);
    pinToday(raw, '2026-11-16');
    refused('goal_versions_delete_only_unstarted', [pointGoal(G, V2), deleteVersion(V3), insertVersion(V2, G, '2026-11-23')]);
  });

  it('T9 a refused transaction of several statements is fully rolled back, then the next one commits', () => {
    accepted(CREATE);
    const before = snapshotAll(raw);
    // The first two statements succeed; the third is refused: nothing of the three remains.
    refused('goals_archive_requires_closed_versions', [`UPDATE goals SET title = 'Renamed' WHERE id = '${G}'`, insertReminder(R2, G, 1), archiveGoal(G)]);
    expect(snapshotAll(raw)).toEqual(before);
    accepted(MODIFY);
    expect(isHealthy(raw)).toBe(true);
  });
});
