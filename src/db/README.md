# NOUR database

Local SQLite database, defined with Drizzle ORM 0.45.4 and generated with drizzle-kit 0.31.11.

| Path | Content |
|---|---|
| `src/db/schema/` | Drizzle schema, one file per domain, `index.ts` exports the 14 tables |
| `drizzle.config.ts` | drizzle-kit configuration: SQLite dialect, `expo` driver, output in `drizzle/` |
| `drizzle/0000_init.sql` | Generated migration: the 14 tables, their constraints and indexes, with the deferred key patch |
| `drizzle/0001_integrity_triggers.sql` | Custom migration: the 20 integrity triggers |
| `drizzle/` | Also the journal, the snapshots and `migrations.js` |
| `tests/db/` | Structure, constraint, trigger and migration tests, on sql.js with the Drizzle migrator |

Generate a migration with `npm run db:generate`. Never apply migrations with drizzle-kit: the app
runner (sub-step 5.5) applies them.

## Tables

The schema has exactly 14 tables: 12 business tables and 2 reference tables.

| Kind | Tables |
|---|---|
| Business | `app_settings`, `dhikrs`, `dhikr_sessions`, `nights`, `night_prayer_sessions`, `night_prayer_units`, `quran_readings`, `fasts`, `sadaqas`, `goals`, `goal_versions`, `goal_reminders` |
| Reference | `currencies`, `quran_surahs` |

The NOUR runner (`src/db/migrations/runner.ts`) keeps its own journal table, `__drizzle_migrations`.
It is not part of the model:

```sql
CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC)
```

Row k (from 0) records migration k of the bundle: `id = k + 1`, given explicitly, `hash` the SHA-256 of
its canonical text (BOM removed, line endings turned into `\n`, UTF-8), `created_at` its journal
`when`. The Drizzle Node migrator, kept as the test reference, writes its own journal of the same name.

## Conventions

- Identifiers are 36-character UUID strings, except `app_settings.key`, `currencies.code` and `quran_surahs.number`.
- Instants are integer milliseconds UTC, bounded from 2000-01-01 to 2100-01-01.
- A local date is a frozen `YYYY-MM-DD` string, checked with `x IS date(x)`. Never `=`, which lets NULL through.
- Activities store their IANA time zone and `utc_offset_min`, from -720 to 840 in steps of 15. The value is `-Date.prototype.getTimezoneOffset()`.
- Amounts are integers in the minor unit of their currency, whose precision is in `currencies.minor_unit`.
- Every CHECK has a name, which is the one SQLite reports in its error message.
- Every INTEGER column holds a real integer, never a REAL such as `2.5`. See below.

### INTEGER columns hold integers only

The tables are not `STRICT`, so SQLite keeps a non-integral REAL such as `2.5` in an INTEGER column,
and some range CHECKs accept it: `60.5 % 15 = 0` is true because `%` truncates. Every INTEGER
column therefore has its own CHECK, named `<table>_<column>_integer`:

| Column | CHECK |
|---|---|
| NOT NULL | `typeof(x) = 'integer'` |
| Optional | `x IS NULL OR typeof(x) = 'integer'` |

- `integerChecks()` in `schema/columns.ts` adds them to every table, from the column list itself, so a new INTEGER column gets its CHECK without anything to remember. They come first in each table, so SQLite reports them before any range CHECK.
- 61 columns are covered: quantities, targets, positions, amounts in minor units, pages, surahs and ayahs, durations, minutes, flags, instants and UTC offsets.
- The INTEGER PRIMARY KEY `quran_surahs.number` has none. It is the rowid, and SQLite already refuses a non-integer with `datatype mismatch`.
- `typeof()` is read after SQLite has applied the column affinity. An integral REAL such as `2.0`, or a numeric text such as `'2'`, is stored and accepted as an integer. `'2.5'`, `'abc'` and blobs are refused.
- sql.js, used by the tests, binds JavaScript numbers beyond 32 bits, such as instants, as REAL. Affinity converts them back to integers, which the tests verify. The expo-sqlite binding is checked with the real connection, in 5.5.

### Documented exception: reference tables have no metadata

Every business table has `created_at` and `updated_at`, with `updated_at >= created_at`.
The reference tables `currencies` and `quran_surahs` deliberately have neither column.
Their rows are reference data, filled by a dedicated migration after sub-step 5.4. They are never
filled by `0000_init`.

## Manual patch: the two deferred foreign keys

### Why

An active goal has exactly one open version, and an archived goal has none. Two circular composite
foreign keys enforce this invariant when the transaction commits:

| Constraint in the schema | Foreign key |
|---|---|
| `goals_current_version_fk` | `goals(current_version_id, id)` references `goal_versions(open_ref, goal_id)` |
| `goal_versions_open_fk` | `goal_versions(goal_id, open_ref)` references `goals(id, current_version_id)` |

Creating, modifying, archiving and reactivating a goal each take several statements, and the
invariant is false between them. Both keys must therefore be `DEFERRABLE INITIALLY DEFERRED`.

### Drizzle limit

| Capability | Status |
|---|---|
| TypeScript schema | Expresses both circular composite keys. Has no option for deferrability: `foreignKey()` only offers `onUpdate` and `onDelete` |
| drizzle-kit generator | Never emits `DEFERRABLE`, and its snapshot has no field for it |
| SQLite engine | Applies both deferred keys correctly once the clause is in the SQL |

### The patch

After generation, and before any application or commit, exactly two lines of the migration receive
the clause. Each is preceded by the comment `-- NOUR manual patch: deferred circular foreign key`.

```sql
-- NOUR manual patch: deferred circular foreign key, see src/db/README.md
FOREIGN KEY (`goal_id`,`open_ref`) REFERENCES `goals`(`id`,`current_version_id`) ON UPDATE no action ON DELETE no action DEFERRABLE INITIALLY DEFERRED,
-- NOUR manual patch: deferred circular foreign key, see src/db/README.md
FOREIGN KEY (`current_version_id`,`id`) REFERENCES `goal_versions`(`open_ref`,`goal_id`) ON UPDATE no action ON DELETE no action DEFERRABLE INITIALLY DEFERRED,
```

drizzle-kit does not see the patch, since it compares snapshots and not SQL. Running
`npm run db:generate` again on an unchanged schema reports no change.

### Guard tests

`tests/db/goal-deferred-keys.test.ts` fails as soon as a migration loses the clause:

1. The SQL really applied, read from `sqlite_master`, holds exactly the two clauses, on the right keys.
2. A goal and its first version are created in one transaction.
3. An inconsistent state is refused at COMMIT.
4. The refused transaction is fully rolled back.
5. The connection remains usable after the rollback.

### Risk: any migration that recreates `goals` or `goal_versions`

Some schema changes make drizzle-kit recreate a table: `CREATE TABLE __new_goals`, copy, drop and
rename. The recreated table **has no deferred clause**, so the invariant is lost silently. This was
demonstrated with drizzle-kit 0.31.11.

Procedure for every new migration:

1. Search the generated SQL for `__new_goals` and `__new_goal_versions`.
2. If either is present, add ` DEFERRABLE INITIALLY DEFERRED` to the circular foreign key of each recreated table, with the same comment. Do this before applying or committing anything.
3. Apply the trigger procedure below: both tables carry triggers, and other triggers read them.
4. Run `npm test`. The guard tests fail until the clause is back.

## Normalization of `drizzle/migrations.js`

drizzle-kit 0.31.11 rewrites `drizzle/migrations.js` at every generation that creates a migration,
with form defects only, which are corrected by hand:

- the last line is made of two spaces, with no final newline, which `git diff --check` reports: it is removed and the file ends with a single newline;
- the key of the new migration in `migrations` is written without indentation: it is indented like the others;
- with `--custom`, the first comment line, `// This file is required for Expo/React Native SQLite migrations`, is dropped: it is restored.

Nothing else changes: same imports, same keys, same order. `tests/db/migrations.test.ts` checks the
imports, the keys and the whitespace.

## Integrity triggers: `0001_integrity_triggers`

The 20 triggers protect the business rules that a CHECK, a foreign key or an index cannot express.
They live in a custom migration: drizzle-kit does not know them, its snapshots do not contain them,
and a generated migration never recreates them.

### Inventory

In creation order, which is the order of the migration.

| # | Trigger | Table, event | Rule |
|---|---|---|---|
| 1 | `currencies_minor_unit_frozen` | currencies, BEFORE UPDATE OF minor_unit | The precision of a currency used by a sadaqa or a goal is frozen |
| 2 | `quran_surahs_ayah_count_frozen_when_used` | quran_surahs, BEFORE UPDATE OF ayah_count | The ayah count of a surah covered by a reading is frozen |
| 3 | `quran_readings_valid_ayahs_insert` | quran_readings, BEFORE INSERT | An ayah never exceeds the length of its surah |
| 4 | `quran_readings_valid_ayahs_update` | quran_readings, BEFORE UPDATE OF the four range columns | Same rule |
| 5 | `goals_created_active` | goals, BEFORE INSERT | A goal is always created active |
| 6 | `goals_no_delete` | goals, BEFORE DELETE | A goal is archived, never deleted |
| 7 | `goals_frozen_identity` | goals, BEFORE UPDATE | What a goal measures never changes: activity, metric, filters, currency, `id`, `created_at` |
| 8 | `goal_versions_append_only` | goal_versions, BEFORE INSERT | A new version starts after every existing version of its goal |
| 9 | `goal_versions_inserted_open` | goal_versions, BEFORE INSERT | A version is always created open |
| 10 | `goal_versions_frozen_fields` | goal_versions, BEFORE UPDATE | Only `effective_to`, `open_ref` and `updated_at` may change |
| 11 | `goal_versions_close_once` | goal_versions, BEFORE UPDATE OF effective_to | A version is closed once and never reopened |
| 12 | `goal_versions_delete_only_unstarted` | goal_versions, BEFORE DELETE | Only an open version that has not started can be deleted |
| 13 | `goals_archive_requires_history` | goals, BEFORE UPDATE OF status | A goal without any version cannot be archived |
| 14 | `goals_archive_requires_closed_versions` | goals, BEFORE UPDATE OF status | No archive while a version is open |
| 15 | `goals_archive_disables_reminders` | goals, AFTER UPDATE OF status | Archiving disables the enabled reminders of the goal |
| 16 | `goal_reminders_insert_disabled_when_archived` | goal_reminders, BEFORE INSERT | No enabled reminder on an archived goal |
| 17 | `goal_reminders_enable_requires_active_goal` | goal_reminders, BEFORE UPDATE OF is_enabled, goal_id | An enabled reminder always belongs to an existing active goal, whether it is enabled or moved |
| 18 | `quran_surahs_no_delete_when_used` | quran_surahs, BEFORE DELETE | A surah covered by a reading cannot be deleted |
| 19 | `quran_surahs_number_frozen_when_used` | quran_surahs, BEFORE UPDATE OF number | The number of a surah covered by a reading is frozen |
| 20 | `quran_surahs_ayah_count_frozen_on_insert` | quran_surahs, BEFORE INSERT | An insert onto a covered surah cannot change its ayah count, whatever its conflict clause (`OR REPLACE` included) |

Every message starts with the name of its trigger, then `: `, as the CHECK names do. For example
`goals_no_delete: goals are archived, never deleted`. Repositories match on that prefix.

### Rules

- **Mandatory statement orders.** The triggers run at each statement, not at COMMIT, so three orders are imposed. They are those of the validated operations:
  1. Close or delete the old version before inserting the new one. The unique index `goal_versions_one_open` imposes it too.
  2. Close the open version, or delete it if it has not started, before archiving the goal.
  3. Reactivate the goal before inserting or enabling one of its reminders.
- **The deferred keys stay the safety net.** No trigger reads `current_version_id` or `open_ref` across rows: the pointers may stay inconsistent until COMMIT, where the two deferred keys check them. `goals_archive_requires_closed_versions` duplicates the deferred key for the final state, but answers at once with a clear message, and it makes `goals_archive_requires_history` sound: once archived, a goal has no deletable version left.
- **Today.** `goal_versions_delete_only_unstarted` compares with `date('now', 'localtime')`, the device's local date. A version is started from its first day. The tests pin this date with `pinToday` and never depend on the real date.
- **Surahs covered by a reading.** A reading covers its start surah, its end surah and every intermediate surah of its range: `start_surah <= number AND end_surah >= number`. A reading by pages only covers no surah. For NOUR V1, a covered surah can be neither deleted (18), nor renumbered (19), and its ayah count is frozen (2 for UPDATE and upsert, 20 for any INSERT). The foreign keys of `quran_readings` reference the start and end surahs only: triggers 18 and 19 protect the intermediate ones too. Once every reading that covers a surah is deleted, it may change again. No history of the counts is kept.
- **Enabled reminders.** Trigger 17 checks the final row of every update of `is_enabled` or `goal_id`: an enabled reminder can be neither enabled on, nor moved to, a goal that is archived or does not exist. A disabled reminder may move to an archived goal: it stays disabled. Reactivating a goal never enables its reminders.
- **Kept out of the triggers.** The calendar rules stay in `src/lib/calendar` and the repositories: closing at the end of the current period, the first version starting with the current period, the reactivation date `max(start of the current period, first period start after the last version)`. A trigger could not enforce them without breaking the restore by replay, which inserts past dates.
- **Order between triggers.** SQLite does not specify the order of the triggers of one event: in practice the last created runs first. Nothing may depend on it. Every test breaks one rule only.
- **BEFORE triggers answer before the CHECK.** Some invalid inserts now report a trigger instead of a CHECK, for example a version inserted closed. The CHECK stay in place and act on UPDATE. `tests/db/schema-constraints.test.ts` checks the CHECK of `0000_init` alone; `tests/db/schema-constraints-final.test.ts` checks them on the complete schema.

### Rule: never `INSERT OR REPLACE` on reference data

Seeds and maintenance of `quran_surahs`, and of `currencies` alike, never use `INSERT OR REPLACE`
(Drizzle has no builder for it, so it could only come from raw SQL). Use explicit operations:
`INSERT … ON CONFLICT (number) DO NOTHING`, or `DO UPDATE` when a change is intended, which the
UPDATE triggers then check.

Why: `REPLACE` deletes the existing row, then inserts the new one. With `recursive_triggers` off, the
SQLite default kept by NOUR, that deletion fires **no** DELETE trigger, and no UPDATE trigger runs.
Only a BEFORE INSERT trigger sees it: hence trigger 20, demonstrated on the test engine. Its effects:

- An insert that would change the ayah count of a covered surah is refused whatever its conflict
  clause, `OR IGNORE` and `ON CONFLICT DO NOTHING` included: a BEFORE INSERT trigger runs before
  conflict resolution and cannot see the clause. A seed whose counts differ from the stored ones on
  a covered surah fails loudly instead of being ignored.
- An identical row is accepted by every clause, except `INSERT OR REPLACE` on a start or end surah,
  which the RESTRICT foreign keys of `quran_readings` refuse because REPLACE deletes the row first.

### Procedure: a migration that recreates a table concerned by the triggers

drizzle-kit recreates a table as `__new_<table>`, copy, drop, rename. Then:

- the triggers **of** the recreated table are dropped with it, silently;
- a trigger of **another** table that reads the recreated table makes the rename fail: `error in trigger <name>: no such table: main.<table>`.

Both were demonstrated with drizzle-kit's steps. `PRAGMA legacy_alter_table` is not used: it would hide the failure.

| Recreated table | Triggers to drop before and recreate after |
|---|---|
| `goals` | 5, 6, 7, 13, 14, 15, then 1, 16 and 17, which read `goals` |
| `goal_versions` | 8 to 12, then 13 and 14, which read `goal_versions` |
| `goal_reminders` | 16 and 17, then 15, which updates `goal_reminders` |
| `currencies` | 1 |
| `sadaqas` | 1, which reads `sadaqas` |
| `quran_readings` | 3 and 4, then 2, 18, 19 and 20, which read `quran_readings` |
| `quran_surahs` | 2, 18, 19 and 20, then 3 and 4, which read `quran_surahs` |

For every new migration:

1. Search the generated SQL for `__new_<table>`, for each table of the list above.
   Remove the `PRAGMA foreign_keys=OFF` and `PRAGMA foreign_keys=ON` that drizzle-kit generates around a recreation: the runner controls `foreign_keys` itself, and its lexer refuses `PRAGMA`. It also refuses `INSERT`, `DROP` and `ALTER` (`lexer-unsupported`): their support, needed by a recreation, is a dedicated step.
2. At the top of the migration, add one `DROP TRIGGER IF EXISTS` per trigger of the matching row, each in its own statement block.
3. After the recreation, add the same triggers with `CREATE TRIGGER`, copied unchanged from their current definition, one per block.
4. If `goals` or `goal_versions` is recreated, also apply the deferred key patch above.
5. Run `npm test`. `tests/db/triggers.test.ts` checks the 20 triggers and their SQL, `tests/db/trigger-recreation.test.ts` the procedure on the 7 tables.

### Tests

| File | Checks |
|---|---|
| `tests/db/triggers.test.ts` | Inventory: names, tables, events, messages, tables read, SQL identical to the migration. Refused and accepted cases of every trigger |
| `tests/db/trigger-scenarios.test.ts` | Creation, modification, cancellation, both archives, reactivation, restore by replay, deletions, rollback: in raw SQLite and in Drizzle transactions |
| `tests/db/trigger-recreation.test.ts` | The recreation procedure, with and without it, on the 7 tables |
| `tests/db/migrations.test.ts` | Journal order, `migrations.js`, one statement per block run as the Expo driver does |
| `tests/db/schema-constraints-final.test.ts` | The CHECK, foreign keys and NOT NULL of `0000_init` on the complete schema |

## Generating a custom migration

A migration that holds hand-written SQL, such as triggers, is created with
`npm run db:generate -- --custom --name <name>`. The script goes through `drizzle.config.ts`, whose
`expo` driver makes drizzle-kit add the migration to `migrations.js`: without it, the Expo runner
would fail with `Missing migration`. drizzle-kit writes an empty SQL file, a snapshot identical to the
previous one, and a journal entry. Each statement goes in its own block, separated by
`--> statement-breakpoint`.

## Other Drizzle limits

- **Qualified names in CHECK.** Drizzle renders `${t.column}` as `"table"."column"`. SQLite rejects that inside `CREATE TABLE __new_<table>`, so a future recreation would fail. The schema writes every CHECK and partial index with unqualified names, through `col()` in `schema/columns.ts`.
- **No bound values in CHECK.** drizzle-kit does not inline parameters. Constants are written as literal SQL with `lit()` and `inList()`.
- **Enumerations.** `text({ enum })` only constrains TypeScript. Every enumeration has an explicit CHECK.
- **Unique constraints.** drizzle-kit emits `unique()` as a separate `CREATE UNIQUE INDEX`, which is also a valid parent key for a foreign key.
- **Constraint names.** The names of foreign keys appear only in the snapshot, not in the SQL. A violated foreign key reports only `FOREIGN KEY constraint failed`.
- **Wrapped errors.** A failure at COMMIT, or of a `sql` statement, reaches the caller as a `DrizzleError`, "Failed to run the query …", with the SQLite message in `error.cause`. A query-builder statement refused by a trigger or a constraint throws the SQLite error itself. Repositories must read the message in both forms.
- **The journal must be a strict prefix of the bundle.** The NOUR runner reads `__drizzle_migrations` by `ORDER BY id`: row k must hold `id = k + 1`, the `when` and the SHA-256 of migration k. A gap, an extra row, an unexpected id, or a divergent timestamp or hash is `journal-inconsistent`, and quarantines the database. The Drizzle migrators, used only as test reference, instead skip silently any migration dated before the last one applied. `tests/db/migrations.test.ts` checks that the journal timestamps strictly increase.
- **All pending migrations run in one `BEGIN IMMEDIATE` transaction**, the creation of the journal included. On a first install, `0000_init` and `0001_integrity_triggers` are applied together, or not at all: after a rollback, not even the journal remains.
- **One statement per block.** The Expo driver prepares each block with `prepareSync`, which compiles the first statement only: any further statement of the block would be lost without an error. A `CREATE TRIGGER` with its inner `;` is one statement.
- **`PRAGMA foreign_keys=OFF` in a generated migration has no effect.** Each migration runs inside a transaction, where SQLite ignores this pragma. The NOUR runner controls `foreign_keys` itself, on its single connection:
  1. no transaction may be open before the run; one that is open is not the runner's, is left untouched, and quarantines the database;
  2. `PRAGMA foreign_keys = OFF`, read back as 0: no migration SQL runs unless OFF is confirmed;
  3. `BEGIN IMMEDIATE`, the journal, the pending migrations;
  4. `PRAGMA foreign_key_check` before `COMMIT`: any row is a `foreign-key-violation`, and the transaction is rolled back;
  5. after `COMMIT` or `ROLLBACK`, always, even when the failure happened before `BEGIN`: the runner's transaction is checked closed, then `PRAGMA foreign_keys = ON` is read back as 1.

  The first error is kept as the primary error. Errors of `ROLLBACK` and of the restoration of `foreign_keys` are kept apart and never replace it. Any doubt about the transaction or `foreign_keys` quarantines the database.
- **`drizzle/migrations.js` imports `.sql` files.** `babel-plugin-inline-import` (`babel.config.js`) replaces each import with the file content, and `metro.config.js` adds `sql` to the source extensions. Jest uses the same Babel configuration: `tests/db/migrations-import.test.ts` checks that the imported strings equal the files. The SQL is fixed at transform time and the plugin does not invalidate the transform cache: after editing a `.sql` file, restart Metro with `npx expo start --clear` (and Jest with `--no-cache` if needed).
- **`INTEGER PRIMARY KEY`.** As in any SQLite table, inserting NULL into `quran_surahs.number` assigns the next row id. The reference data step must always give the number.
