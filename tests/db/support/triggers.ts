/**
 * Reference inventory of the 20 integrity triggers of `0001_integrity_triggers.sql`.
 *
 * Written by hand, never read from the migration: a migration that loses or renames a trigger
 * fails the inventory test. `reads` lists the other tables used by the trigger body. It decides
 * which triggers a table recreation must drop and recreate (src/db/README.md).
 */
export type TriggerSpec = {
  readonly name: string;
  readonly table: string;
  readonly timing: 'BEFORE' | 'AFTER';
  readonly event: string;
  readonly reads: readonly string[];
  /** Text after the `<name>: ` prefix of RAISE, or null for the AFTER trigger, which raises nothing. */
  readonly message: string | null;
};

/** In creation order, which is the order of the migration. */
export const TRIGGERS: readonly TriggerSpec[] = [
  { name: 'currencies_minor_unit_frozen', table: 'currencies', timing: 'BEFORE', event: 'UPDATE OF minor_unit', reads: ['sadaqas', 'goals'], message: 'minor_unit is frozen once the currency is used' },
  { name: 'quran_surahs_ayah_count_frozen_when_used', table: 'quran_surahs', timing: 'BEFORE', event: 'UPDATE OF ayah_count', reads: ['quran_readings'], message: 'ayah_count is frozen once a reading uses the surah' },
  { name: 'quran_readings_valid_ayahs_insert', table: 'quran_readings', timing: 'BEFORE', event: 'INSERT', reads: ['quran_surahs'], message: 'ayah number exceeds the surah length' },
  {
    name: 'quran_readings_valid_ayahs_update',
    table: 'quran_readings',
    timing: 'BEFORE',
    event: 'UPDATE OF start_surah, start_ayah, end_surah, end_ayah',
    reads: ['quran_surahs'],
    message: 'ayah number exceeds the surah length',
  },
  { name: 'goals_created_active', table: 'goals', timing: 'BEFORE', event: 'INSERT', reads: [], message: 'a goal is always created active' },
  { name: 'goals_no_delete', table: 'goals', timing: 'BEFORE', event: 'DELETE', reads: [], message: 'goals are archived, never deleted' },
  { name: 'goals_frozen_identity', table: 'goals', timing: 'BEFORE', event: 'UPDATE', reads: [], message: 'what a goal measures cannot change' },
  { name: 'goal_versions_append_only', table: 'goal_versions', timing: 'BEFORE', event: 'INSERT', reads: [], message: 'a new version must start after every existing version' },
  { name: 'goal_versions_inserted_open', table: 'goal_versions', timing: 'BEFORE', event: 'INSERT', reads: [], message: 'a version is always created open' },
  { name: 'goal_versions_frozen_fields', table: 'goal_versions', timing: 'BEFORE', event: 'UPDATE', reads: [], message: 'only effective_to, open_ref and updated_at may change' },
  { name: 'goal_versions_close_once', table: 'goal_versions', timing: 'BEFORE', event: 'UPDATE OF effective_to', reads: [], message: 'a version can be closed only once and never reopened' },
  { name: 'goal_versions_delete_only_unstarted', table: 'goal_versions', timing: 'BEFORE', event: 'DELETE', reads: [], message: 'a started or closed version cannot be deleted' },
  { name: 'goals_archive_requires_history', table: 'goals', timing: 'BEFORE', event: 'UPDATE OF status', reads: ['goal_versions'], message: 'a goal without any version cannot be archived' },
  { name: 'goals_archive_requires_closed_versions', table: 'goals', timing: 'BEFORE', event: 'UPDATE OF status', reads: ['goal_versions'], message: 'close or remove the open version before archiving' },
  { name: 'goals_archive_disables_reminders', table: 'goals', timing: 'AFTER', event: 'UPDATE OF status', reads: ['goal_reminders'], message: null },
  { name: 'goal_reminders_insert_disabled_when_archived', table: 'goal_reminders', timing: 'BEFORE', event: 'INSERT', reads: ['goals'], message: 'reminders of an archived goal stay disabled' },
  {
    name: 'goal_reminders_enable_requires_active_goal',
    table: 'goal_reminders',
    timing: 'BEFORE',
    event: 'UPDATE OF is_enabled, goal_id',
    reads: ['goals'],
    message: 'reminders of an archived goal stay disabled',
  },
  { name: 'quran_surahs_no_delete_when_used', table: 'quran_surahs', timing: 'BEFORE', event: 'DELETE', reads: ['quran_readings'], message: 'a surah used by a reading cannot be deleted' },
  { name: 'quran_surahs_number_frozen_when_used', table: 'quran_surahs', timing: 'BEFORE', event: 'UPDATE OF number', reads: ['quran_readings'], message: 'number is frozen once a reading uses the surah' },
  { name: 'quran_surahs_ayah_count_frozen_on_insert', table: 'quran_surahs', timing: 'BEFORE', event: 'INSERT', reads: ['quran_readings'], message: 'ayah_count is frozen once a reading uses the surah' },
];

/** The exact error message of a trigger: its name, then its text. */
export const triggerMessage = (name: string) => {
  const spec = TRIGGERS.find((t) => t.name === name);
  if (!spec?.message) throw new Error(`No message for trigger ${name}`);
  return `${name}: ${spec.message}`;
};

/** Triggers to drop before and recreate after a recreation of `table`: its own, then those that read it. */
export const triggersToRecreate = (table: string) => [
  ...TRIGGERS.filter((t) => t.table === table).map((t) => t.name),
  ...TRIGGERS.filter((t) => t.table !== table && t.reads.includes(table)).map((t) => t.name),
];

/** Every table whose recreation concerns at least one trigger, as documented in the README. */
export const TABLES_WITH_TRIGGERS = [
  'goals',
  'goal_versions',
  'goal_reminders',
  'currencies',
  'sadaqas',
  'quran_readings',
  'quran_surahs',
];
