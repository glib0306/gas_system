-- =====================================================================
-- IGPMS database schema, migration 003
-- 1. State for the aggregation job (SDD 6.2, 6.4).
-- 2. Table-level grants for the API role, so it has no UPDATE or DELETE
--    on audit_log (SDD 10.4). Migration 001 granted it the whole schema
--    and relied on the triggers alone.
-- =====================================================================

SET NAMES utf8mb4;
USE igpms_db;

-- Watermarks: epoch milliseconds for time positions, IDs for event copies.
CREATE TABLE agg_state (
  name       VARCHAR(32)     NOT NULL PRIMARY KEY,
  value      BIGINT UNSIGNED NOT NULL,
  updated_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

-- 15-minute buckets that received rows after they may already have been
-- aggregated (backfill, journal replay). Ingest marks them in the same
-- transaction as the rows. seq goes up on every new mark, so the job only
-- removes a mark it has fully processed.
CREATE TABLE agg_dirty (
  bucket DATETIME     NOT NULL PRIMARY KEY COMMENT 'Start of the 15-minute bucket, UTC',
  seq    INT UNSIGNED NOT NULL DEFAULT 1
) ENGINE=InnoDB;

GRANT SELECT, INSERT, UPDATE ON igpms_db.agg_dirty TO 'igpms_ingest_role';

GRANT SELECT, DELETE         ON igpms_db.agg_dirty      TO 'igpms_agg_role';
GRANT SELECT, INSERT, UPDATE ON igpms_db.agg_state      TO 'igpms_agg_role';
GRANT SELECT                 ON igpms_db.channels       TO 'igpms_agg_role';
GRANT SELECT                 ON igpms_db.devices        TO 'igpms_agg_role';
GRANT SELECT                 ON igpms_db.zones          TO 'igpms_agg_role';
GRANT SELECT                 ON igpms_db.incident_zones TO 'igpms_agg_role';

-- API role: replace the schema-wide grant with one grant per table.
REVOKE SELECT, INSERT, UPDATE, DELETE ON igpms_db.* FROM 'igpms_api_role';

DELIMITER $$
CREATE PROCEDURE tmp_grant_api()
BEGIN
  DECLARE done INT DEFAULT 0;
  DECLARE t VARCHAR(64);
  DECLARE cur CURSOR FOR
    SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'igpms_db' AND table_type = 'BASE TABLE' ORDER BY table_name;
  DECLARE CONTINUE HANDLER FOR NOT FOUND SET done = 1;
  OPEN cur;
  grant_loop: LOOP
    FETCH cur INTO t;
    IF done THEN LEAVE grant_loop; END IF;
    SET @privs = CASE
      WHEN t = 'audit_log' THEN 'SELECT, INSERT'
      WHEN t = 'audit_chain_head' THEN 'SELECT, UPDATE'
      WHEN t IN ('readings_raw','readings_event','readings_1m','readings_15m',
                 'schema_migrations','agg_state','agg_dirty') THEN 'SELECT'
      ELSE 'SELECT, INSERT, UPDATE, DELETE'
    END;
    SET @sql = CONCAT('GRANT ', @privs, ' ON igpms_db.`', t, '` TO ''igpms_api_role''');
    PREPARE stmt FROM @sql;
    EXECUTE stmt;
    DEALLOCATE PREPARE stmt;
  END LOOP;
  CLOSE cur;
END$$
DELIMITER ;

CALL tmp_grant_api();
DROP PROCEDURE tmp_grant_api;

INSERT INTO schema_migrations (version, description)
VALUES ('003', 'Aggregation job state; table-level API grants');
