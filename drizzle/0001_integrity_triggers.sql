-- NOUR integrity triggers. Custom migration, not generated from the Drizzle schema: see
-- src/db/README.md before any migration that recreates a table listed there.
CREATE TRIGGER `currencies_minor_unit_frozen`
BEFORE UPDATE OF `minor_unit` ON `currencies`
WHEN NEW.`minor_unit` IS NOT OLD.`minor_unit`
  AND (EXISTS (SELECT 1 FROM `sadaqas` WHERE `currency` = OLD.`code`)
    OR EXISTS (SELECT 1 FROM `goals` WHERE `currency` = OLD.`code`))
BEGIN
  SELECT RAISE(ABORT, 'currencies_minor_unit_frozen: minor_unit is frozen once the currency is used');
END;
--> statement-breakpoint
CREATE TRIGGER `quran_surahs_ayah_count_frozen_when_used`
BEFORE UPDATE OF `ayah_count` ON `quran_surahs`
WHEN NEW.`ayah_count` IS NOT OLD.`ayah_count`
  AND EXISTS (SELECT 1 FROM `quran_readings`
              WHERE `start_surah` <= OLD.`number` AND `end_surah` >= OLD.`number`)
BEGIN
  SELECT RAISE(ABORT, 'quran_surahs_ayah_count_frozen_when_used: ayah_count is frozen once a reading uses the surah');
END;
--> statement-breakpoint
CREATE TRIGGER `quran_readings_valid_ayahs_insert`
BEFORE INSERT ON `quran_readings`
WHEN (NEW.`start_ayah` IS NOT NULL
      AND NEW.`start_ayah` > (SELECT `ayah_count` FROM `quran_surahs` WHERE `number` = NEW.`start_surah`))
  OR (NEW.`end_ayah` IS NOT NULL
      AND NEW.`end_ayah` > (SELECT `ayah_count` FROM `quran_surahs` WHERE `number` = NEW.`end_surah`))
BEGIN
  SELECT RAISE(ABORT, 'quran_readings_valid_ayahs_insert: ayah number exceeds the surah length');
END;
--> statement-breakpoint
CREATE TRIGGER `quran_readings_valid_ayahs_update`
BEFORE UPDATE OF `start_surah`, `start_ayah`, `end_surah`, `end_ayah` ON `quran_readings`
WHEN (NEW.`start_ayah` IS NOT NULL
      AND NEW.`start_ayah` > (SELECT `ayah_count` FROM `quran_surahs` WHERE `number` = NEW.`start_surah`))
  OR (NEW.`end_ayah` IS NOT NULL
      AND NEW.`end_ayah` > (SELECT `ayah_count` FROM `quran_surahs` WHERE `number` = NEW.`end_surah`))
BEGIN
  SELECT RAISE(ABORT, 'quran_readings_valid_ayahs_update: ayah number exceeds the surah length');
END;
--> statement-breakpoint
CREATE TRIGGER `goals_created_active`
BEFORE INSERT ON `goals`
WHEN NEW.`status` IS NOT 'active'
BEGIN
  SELECT RAISE(ABORT, 'goals_created_active: a goal is always created active');
END;
--> statement-breakpoint
CREATE TRIGGER `goals_no_delete`
BEFORE DELETE ON `goals`
BEGIN
  SELECT RAISE(ABORT, 'goals_no_delete: goals are archived, never deleted');
END;
--> statement-breakpoint
CREATE TRIGGER `goals_frozen_identity`
BEFORE UPDATE ON `goals`
WHEN NEW.`id` IS NOT OLD.`id`
  OR NEW.`activity` IS NOT OLD.`activity`
  OR NEW.`metric` IS NOT OLD.`metric`
  OR NEW.`dhikr_id` IS NOT OLD.`dhikr_id`
  OR NEW.`night_prayer_kind` IS NOT OLD.`night_prayer_kind`
  OR NEW.`quran_mode` IS NOT OLD.`quran_mode`
  OR NEW.`currency` IS NOT OLD.`currency`
  OR NEW.`created_at` IS NOT OLD.`created_at`
BEGIN
  SELECT RAISE(ABORT, 'goals_frozen_identity: what a goal measures cannot change');
END;
--> statement-breakpoint
CREATE TRIGGER `goal_versions_append_only`
BEFORE INSERT ON `goal_versions`
WHEN EXISTS (SELECT 1 FROM `goal_versions` AS v
             WHERE v.`goal_id` = NEW.`goal_id`
               AND (v.`effective_to` IS NULL OR v.`effective_to` >= NEW.`effective_from`))
BEGIN
  SELECT RAISE(ABORT, 'goal_versions_append_only: a new version must start after every existing version');
END;
--> statement-breakpoint
CREATE TRIGGER `goal_versions_inserted_open`
BEFORE INSERT ON `goal_versions`
WHEN NEW.`effective_to` IS NOT NULL OR NEW.`open_ref` IS NULL
BEGIN
  SELECT RAISE(ABORT, 'goal_versions_inserted_open: a version is always created open');
END;
--> statement-breakpoint
CREATE TRIGGER `goal_versions_frozen_fields`
BEFORE UPDATE ON `goal_versions`
WHEN NEW.`id` IS NOT OLD.`id`
  OR NEW.`goal_id` IS NOT OLD.`goal_id`
  OR NEW.`period` IS NOT OLD.`period`
  OR NEW.`target_value` IS NOT OLD.`target_value`
  OR NEW.`effective_from` IS NOT OLD.`effective_from`
  OR NEW.`change_reason` IS NOT OLD.`change_reason`
  OR NEW.`created_at` IS NOT OLD.`created_at`
BEGIN
  SELECT RAISE(ABORT, 'goal_versions_frozen_fields: only effective_to, open_ref and updated_at may change');
END;
--> statement-breakpoint
CREATE TRIGGER `goal_versions_close_once`
BEFORE UPDATE OF `effective_to` ON `goal_versions`
WHEN NEW.`effective_to` IS NOT OLD.`effective_to`
  AND (OLD.`effective_to` IS NOT NULL OR NEW.`effective_to` IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'goal_versions_close_once: a version can be closed only once and never reopened');
END;
--> statement-breakpoint
CREATE TRIGGER `goal_versions_delete_only_unstarted`
BEFORE DELETE ON `goal_versions`
WHEN OLD.`effective_to` IS NOT NULL
  OR OLD.`effective_from` <= date('now', 'localtime')
BEGIN
  SELECT RAISE(ABORT, 'goal_versions_delete_only_unstarted: a started or closed version cannot be deleted');
END;
--> statement-breakpoint
CREATE TRIGGER `goals_archive_requires_history`
BEFORE UPDATE OF `status` ON `goals`
WHEN NEW.`status` = 'archived' AND OLD.`status` = 'active'
  AND NOT EXISTS (SELECT 1 FROM `goal_versions` WHERE `goal_id` = NEW.`id`)
BEGIN
  SELECT RAISE(ABORT, 'goals_archive_requires_history: a goal without any version cannot be archived');
END;
--> statement-breakpoint
CREATE TRIGGER `goals_archive_requires_closed_versions`
BEFORE UPDATE OF `status` ON `goals`
WHEN NEW.`status` = 'archived' AND OLD.`status` = 'active'
  AND EXISTS (SELECT 1 FROM `goal_versions` WHERE `goal_id` = NEW.`id` AND `effective_to` IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'goals_archive_requires_closed_versions: close or remove the open version before archiving');
END;
--> statement-breakpoint
CREATE TRIGGER `goals_archive_disables_reminders`
AFTER UPDATE OF `status` ON `goals`
WHEN NEW.`status` = 'archived' AND OLD.`status` = 'active'
BEGIN
  UPDATE `goal_reminders`
     SET `is_enabled` = 0,
         `updated_at` = max(`updated_at`, NEW.`updated_at`)
   WHERE `goal_id` = NEW.`id` AND `is_enabled` = 1;
END;
--> statement-breakpoint
CREATE TRIGGER `goal_reminders_insert_disabled_when_archived`
BEFORE INSERT ON `goal_reminders`
WHEN NEW.`is_enabled` = 1
  AND (SELECT `status` FROM `goals` WHERE `id` = NEW.`goal_id`) = 'archived'
BEGIN
  SELECT RAISE(ABORT, 'goal_reminders_insert_disabled_when_archived: reminders of an archived goal stay disabled');
END;
--> statement-breakpoint
CREATE TRIGGER `goal_reminders_enable_requires_active_goal`
BEFORE UPDATE OF `is_enabled`, `goal_id` ON `goal_reminders`
WHEN NEW.`is_enabled` = 1
  AND (SELECT `status` FROM `goals` WHERE `id` = NEW.`goal_id`) IS NOT 'active'
BEGIN
  SELECT RAISE(ABORT, 'goal_reminders_enable_requires_active_goal: reminders of an archived goal stay disabled');
END;
--> statement-breakpoint
CREATE TRIGGER `quran_surahs_no_delete_when_used`
BEFORE DELETE ON `quran_surahs`
WHEN EXISTS (SELECT 1 FROM `quran_readings`
             WHERE `start_surah` <= OLD.`number` AND `end_surah` >= OLD.`number`)
BEGIN
  SELECT RAISE(ABORT, 'quran_surahs_no_delete_when_used: a surah used by a reading cannot be deleted');
END;
--> statement-breakpoint
CREATE TRIGGER `quran_surahs_number_frozen_when_used`
BEFORE UPDATE OF `number` ON `quran_surahs`
WHEN NEW.`number` IS NOT OLD.`number`
  AND EXISTS (SELECT 1 FROM `quran_readings`
              WHERE `start_surah` <= OLD.`number` AND `end_surah` >= OLD.`number`)
BEGIN
  SELECT RAISE(ABORT, 'quran_surahs_number_frozen_when_used: number is frozen once a reading uses the surah');
END;
--> statement-breakpoint
CREATE TRIGGER `quran_surahs_ayah_count_frozen_on_insert`
BEFORE INSERT ON `quran_surahs`
WHEN EXISTS (SELECT 1 FROM `quran_surahs` AS s
             WHERE s.`number` = NEW.`number` AND s.`ayah_count` IS NOT NEW.`ayah_count`)
  AND EXISTS (SELECT 1 FROM `quran_readings`
              WHERE `start_surah` <= NEW.`number` AND `end_surah` >= NEW.`number`)
BEGIN
  SELECT RAISE(ABORT, 'quran_surahs_ayah_count_frozen_on_insert: ayah_count is frozen once a reading uses the surah');
END;
