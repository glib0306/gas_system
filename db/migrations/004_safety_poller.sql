-- =====================================================================
-- IGPMS database schema, migration 004
-- Database role for the safety interface poller (SDD 2.1, 10.5). It reads
-- its configuration only. Status and readings go through MQTT to ingest.
-- =====================================================================

SET NAMES utf8mb4;
USE igpms_db;

CREATE ROLE IF NOT EXISTS 'igpms_poller_role';

GRANT SELECT ON igpms_db.safety_systems TO 'igpms_poller_role';
GRANT SELECT ON igpms_db.devices        TO 'igpms_poller_role';
GRANT SELECT ON igpms_db.channels       TO 'igpms_poller_role';

INSERT INTO schema_migrations (version, description)
VALUES ('004', 'Safety interface poller role');
