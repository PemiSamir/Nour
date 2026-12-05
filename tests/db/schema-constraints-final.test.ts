/**
 * The constraints of `0000_init` on the complete schema, with the triggers of 0001 installed.
 *
 * `schema-constraints.test.ts` checks every constraint on the initial schema alone, with unchanged
 * assertions. This suite proves that on the final schema:
 * - every valid row of the initial suite is still accepted: the triggers block no valid row;
 * - every invalid row is still refused, by its own CHECK, or by the BEFORE trigger that answers
 *   first on insert, according to an explicit rule and an exact count;
 * - each CHECK hidden on insert still acts, reached through an UPDATE with its exact name;
 * - the foreign keys and the unique index that the triggers make unreachable are documented.
 */
import type { Database, SqlJsStatic } from 'sql.js';

import { T0, count, inTransaction, loadEngine, migratedDatabase, rows, scalar, uuid, type Row } from './support/database';
import {
  BASE,
  CHECK_CASES,
  DHIKR,
  SEED_GOAL,
  SEED_VERSION,
  VALID_CASES,
  exactly,
  insertCase as insertCaseIn,
  seed,
} from './support/fixtures';
import { triggerMessage } from './support/triggers';

let SQL: SqlJsStatic;
let raw: Database;

beforeAll(async () => {
  SQL = await loadEngine();
});

beforeEach(() => {
  ({ raw } = migratedDatabase(SQL));
  seed(raw);
});

afterEach(() => raw.close());

const insertCase = (table: string, patch: Row) => insertCaseIn(raw, table, patch);

/**
 * The BEFORE INSERT trigger that answers before the CHECK, by the trigger's own condition:
 * a version inserted closed or without its open reference, a goal inserted with another status.
 */
function triggerAnsweringFirst(table: string, patch: Row): string | null {
  if (table === 'goal_versions' && ((patch.effective_to ?? null) !== null || patch.open_ref === null)) {
    return 'goal_versions_inserted_open';
  }
  if (table === 'goals' && 'status' in patch && patch.status !== 'active') return 'goals_created_active';
  return null;
}

describe('the triggers block no valid row', () => {
  it.each(VALID_CASES)('accepts %s (%s)', (_label, table, patch) => {
    const before = count(raw, table);
    insertCase(table, patch);
    expect(count(raw, table)).toBe(before + 1);
    expect(rows(raw, 'PRAGMA foreign_key_check')).toEqual([]);
    expect(scalar(raw, 'PRAGMA integrity_check')).toBe('ok');
  });
});

describe('every invalid row of the initial suite is still refused', () => {
  it.each(CHECK_CASES)('%s refuses %s %j', (name, table, patch) => {
    const trigger = triggerAnsweringFirst(table, patch);
    const before = count(raw, table);
    expect(() => insertCase(table, patch)).toThrow(
      exactly(trigger === null ? `CHECK constraint failed: ${name}` : triggerMessage(trigger))
    );
    expect(count(raw, table)).toBe(before);
  });

  it('exactly 12 cases are answered first by a trigger on insert, all reached again below by an UPDATE', () => {
    const hidden = CHECK_CASES.filter(([, table, patch]) => triggerAnsweringFirst(table, patch) !== null);
    expect(hidden).toHaveLength(12);
    expect([...new Set(hidden.map(([name]) => name))].sort()).toEqual(
      [
        'goal_versions_end_aligned_check',
        'goal_versions_open_ref_check',
        'goal_versions_to_check',
        'goals_archived_at_check',
        'goals_archived_at_integer',
        'goals_archived_check',
        'goals_current_version_check',
        'goals_status_check',
      ].sort()
    );
  });
});

describe('each CHECK hidden on insert still acts on the final schema, through an UPDATE', () => {
  const refusedBy = (name: string, ...statements: string[]) => {
    const before = rows(raw, 'SELECT * FROM goals ORDER BY id').concat(rows(raw, 'SELECT * FROM goal_versions ORDER BY id'));
    expect(() => inTransaction(raw, () => statements.forEach((s) => raw.run(s)))).toThrow(exactly(`CHECK constraint failed: ${name}`));
    expect(rows(raw, 'SELECT * FROM goals ORDER BY id').concat(rows(raw, 'SELECT * FROM goal_versions ORDER BY id'))).toEqual(before);
  };
  const updateVersion = (set: string) => `UPDATE goal_versions SET ${set} WHERE id = '${SEED_VERSION}'`;
  const closeSeed = updateVersion(`effective_to = '2026-11-08', open_ref = NULL`);
  const updateGoal = (set: string) => `UPDATE goals SET ${set} WHERE id = '${SEED_GOAL}'`;

  it('goal_versions_end_aligned_check: a weekly version closed on a Wednesday', () =>
    refusedBy('goal_versions_end_aligned_check', updateVersion(`effective_to = '2026-11-04', open_ref = NULL`)));
  it('goal_versions_open_ref_check: closed but still referenced as open', () =>
    refusedBy('goal_versions_open_ref_check', updateVersion(`effective_to = '2026-11-08'`)));
  it('goal_versions_open_ref_check: open but without its reference', () =>
    refusedBy('goal_versions_open_ref_check', updateVersion(`open_ref = NULL`)));
  it('goal_versions_to_check: closed before it starts', () =>
    refusedBy('goal_versions_to_check', updateVersion(`effective_to = '2026-11-01', open_ref = NULL`)));
  it('goal_versions_to_check: closed on an invalid date', () =>
    refusedBy('goal_versions_to_check', updateVersion(`effective_to = '2026-11-31', open_ref = NULL`)));
  it('goals_archived_at_check: archived before its creation', () =>
    refusedBy('goals_archived_at_check', closeSeed, updateGoal(`status = 'archived', archived_at = ${T0 - 1}, current_version_id = NULL`)));
  it('goals_archived_at_integer: archived at a non-integral instant', () =>
    refusedBy('goals_archived_at_integer', closeSeed, updateGoal(`status = 'archived', archived_at = ${T0 + 0.5}, current_version_id = NULL`)));
  it('goals_archived_check: archived without archived_at', () =>
    refusedBy('goals_archived_check', closeSeed, updateGoal(`status = 'archived', current_version_id = NULL`)));
  it('goals_current_version_check: archived but still pointing to a version', () =>
    refusedBy('goals_current_version_check', closeSeed, updateGoal(`status = 'archived', archived_at = ${T0}`)));
  it('goals_status_check: an unknown status', () => refusedBy('goals_status_check', updateGoal(`status = 'paused'`)));
});

describe('NOT NULL columns on the final schema', () => {
  it('every NOT NULL column refuses an explicit NULL, goals.status being answered first by goals_created_active', () => {
    const answers = Object.keys(BASE).flatMap((table) =>
      rows(raw, `PRAGMA table_info("${table}")`)
        .filter((c) => c.notnull && !c.pk)
        .map((c) => {
          try {
            insertCase(table, { [String(c.name)]: null });
            return `${table}.${String(c.name)}: accepted`;
          } catch (error) {
            const expected = `NOT NULL constraint failed: ${table}.${String(c.name)}`;
            const message = (error as Error).message;
            return message === expected ? null : `${table}.${String(c.name)}: ${message}`;
          }
        })
        .filter((answer) => answer !== null)
    );
    expect(answers).toEqual([`goals.status: ${triggerMessage('goals_created_active')}`]);
  });

  it('goals.status still refuses NULL through an UPDATE', () => {
    expect(() => raw.run(`UPDATE goals SET status = NULL WHERE id = '${SEED_GOAL}'`)).toThrow('NOT NULL constraint failed: goals.status');
  });
});

describe('constraints that the triggers make unreachable or answer first', () => {
  it('goal_versions_one_open stays installed, but a second open version is refused before it', () => {
    expect(scalar(raw, `SELECT count(*) FROM sqlite_master WHERE name = 'goal_versions_one_open'`)).toBe(1);
    const second = uuid(92);
    expect(() =>
      raw.run(`INSERT INTO goal_versions (id, goal_id, period, target_value, effective_from, open_ref, created_at, updated_at)
               VALUES ('${second}', '${SEED_GOAL}', 'weekly', 3, '2026-11-09', '${second}', ${T0}, ${T0})`)
    ).toThrow(exactly(triggerMessage('goal_versions_append_only')));
  });

  it('a goal is never deleted: goals_no_delete answers before the RESTRICT keys of versions and reminders', () => {
    insertCase('goal_reminders', {});
    expect(() => raw.run(`DELETE FROM goals WHERE id = ?`, [SEED_GOAL])).toThrow(exactly(triggerMessage('goals_no_delete')));
  });

  it('the RESTRICT key of goals.dhikr_id still protects the dhikr', () => {
    insertCase('goals', { dhikr_id: DHIKR });
    expect(() => raw.run(`DELETE FROM dhikrs WHERE id = ?`, [DHIKR])).toThrow('FOREIGN KEY constraint failed');
  });

  it('the RESTRICT key of goals.currency still protects the currency', () => {
    insertCase('goals', { activity: 'sadaqa', metric: 'amount', currency: 'CAD' });
    expect(() => raw.run(`DELETE FROM currencies WHERE code = 'CAD'`)).toThrow('FOREIGN KEY constraint failed');
  });
});
