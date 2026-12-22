-- =====================================================================
-- IGPMS migration 007: import service account, backup record keeping
-- MySQL 8.4. Run after 006.
-- =====================================================================

USE igpms_db;

-- Import service (SRS 7.3): portable dock files and access control data.
-- Reads devices, workers and zones to match records; writes its own job
-- records, bump tests, calibrations and zone presence.
CREATE ROLE IF NOT EXISTS 'igpms_import_role';
GRANT SELECT ON igpms_db.devices                       TO 'igpms_import_role';
GRANT SELECT ON igpms_db.workers                       TO 'igpms_import_role';
GRANT SELECT ON igpms_db.zones                         TO 'igpms_import_role';
GRANT SELECT, INSERT, UPDATE ON igpms_db.import_jobs   TO 'igpms_import_role';
GRANT SELECT, INSERT ON igpms_db.bump_tests            TO 'igpms_import_role';
GRANT SELECT, INSERT ON igpms_db.calibration_records   TO 'igpms_import_role';
GRANT SELECT, INSERT, UPDATE ON igpms_db.zone_presence TO 'igpms_import_role';

-- Re-exported dock records are recognised by device, time and gas.
ALTER TABLE bump_tests ADD KEY ix_bump_same (device_id, performed_at, gas);
ALTER TABLE calibration_records ADD KEY ix_cal_same (device_id, performed_at, cal_gas);

-- The backup scripts record each run in backup_records (SDD 11.5), and
-- stream the binary log to the backup NAS (mysqlbinlog needs REPLICATION SLAVE).
GRANT INSERT, UPDATE ON igpms_db.backup_records TO 'igpms_backup_role';
GRANT REPLICATION SLAVE ON *.* TO 'igpms_backup_role';

INSERT INTO schema_migrations (version, description)
VALUES ('007', 'Import service account, backup record keeping');
