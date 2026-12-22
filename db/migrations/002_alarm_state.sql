-- =====================================================================
-- IGPMS database schema, migration 002
-- Stores the alarm state machine's internal state with each open alarm,
-- so the alarm service can restore it after a restart (SDD 5.5).
-- Without this, a restart would drop LATCHED and SHELVED alarms back to
-- NORMAL.
-- =====================================================================

SET NAMES utf8mb4;
USE igpms_db;

ALTER TABLE alarms
  ADD COLUMN condition_active BOOLEAN     NOT NULL DEFAULT 0 COMMENT 'Debounced alarm condition',
  ADD COLUMN suppressed_from  VARCHAR(16) NULL     COMMENT 'State before SHELVED or OUT_OF_SERVICE',
  ADD COLUMN shelved_until    DATETIME(3) NULL;

INSERT INTO schema_migrations (version, description)
VALUES ('002', 'Alarm state machine snapshot columns');
