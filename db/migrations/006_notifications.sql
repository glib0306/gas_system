-- =====================================================================
-- IGPMS database schema, migration 006
-- Notification routing and delivery (SRS FR-010 item 5, HRS 12.4).
-- A route says who hears about which alarms, on which local channel, and
-- after how long. delay_s = 0 notifies when the alarm is raised; a larger
-- delay is an escalation, sent only if the alarm is still not acknowledged.
-- =====================================================================

SET NAMES utf8mb4;
USE igpms_db;

CREATE TABLE notification_routes (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name         VARCHAR(128) NOT NULL,
  min_priority ENUM('LOW','MEDIUM','HIGH','CRITICAL') NOT NULL,
  zone_id      INT UNSIGNED NULL COMMENT 'Null = every zone',
  role_id      SMALLINT UNSIGNED NULL COMMENT 'Every active user with this role',
  user_id      INT UNSIGNED NULL COMMENT 'Or one user',
  channel      ENUM('mail','push') NOT NULL,
  delay_s      INT UNSIGNED NOT NULL DEFAULT 0,
  enabled      BOOLEAN      NOT NULL DEFAULT 1,
  created_by   INT UNSIGNED NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_nr_zone FOREIGN KEY (zone_id) REFERENCES zones (id),
  CONSTRAINT fk_nr_role FOREIGN KEY (role_id) REFERENCES roles (id),
  CONSTRAINT fk_nr_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT fk_nr_created_by FOREIGN KEY (created_by) REFERENCES users (id),
  CONSTRAINT ck_nr_target CHECK ((role_id IS NULL) <> (user_id IS NULL)),
  CONSTRAINT ck_nr_delay CHECK (delay_s <= 86400)
) ENGINE=InnoDB;

ALTER TABLE notifications
  ADD COLUMN user_id         INT UNSIGNED NULL AFTER recipient,
  ADD COLUMN route_id        INT UNSIGNED NULL AFTER user_id,
  ADD COLUMN next_attempt_at DATETIME(3)  NULL AFTER attempts,
  -- One notification per alarm, route and person, even across restarts and failover.
  ADD COLUMN dedupe_key      VARCHAR(64)  NULL,
  ADD UNIQUE KEY uq_notif_dedupe (dedupe_key),
  ADD KEY ix_notif_due (status, next_attempt_at),
  ADD CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users (id),
  ADD CONSTRAINT fk_notif_route FOREIGN KEY (route_id) REFERENCES notification_routes (id);

-- Notification service account.
CREATE ROLE IF NOT EXISTS 'igpms_notify_role';
GRANT SELECT ON igpms_db.alarms              TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.alarm_rules         TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.channels            TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.devices             TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.zones               TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.users               TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.user_roles          TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.notification_routes TO 'igpms_notify_role';
GRANT SELECT, INSERT, UPDATE ON igpms_db.notifications TO 'igpms_notify_role';

-- The API manages routes and reads delivery records.
GRANT SELECT, INSERT, UPDATE, DELETE ON igpms_db.notification_routes TO 'igpms_api_role';

INSERT INTO schema_migrations (version, description)
VALUES ('006', 'Notification routes and delivery tracking');
