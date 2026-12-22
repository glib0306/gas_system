-- =====================================================================
-- IGPMS migration 012: emergency management (SRS FR-010, 6.3; SDD 7.2)
-- MySQL 8.4. Run after 011.
-- =====================================================================

SET NAMES utf8mb4;
USE igpms_db;

-- When the severity last changed. The notification service tells people
-- again when an open incident's severity goes up (one message per incident,
-- severity, route and person).
ALTER TABLE incidents
  ADD COLUMN severity_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) AFTER severity;
UPDATE incidents SET severity_at = opened_at;

-- Who to call. Kept by holders of incident.manage, with an audit record.
CREATE TABLE emergency_contacts (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name        VARCHAR(128) NOT NULL,
  role_title  VARCHAR(128) NOT NULL COMMENT 'Fire brigade, site emergency officer ...',
  phone       VARCHAR(32)  NOT NULL,
  alt_phone   VARCHAR(32)  NULL,
  email       VARCHAR(255) NULL,
  facility_id INT UNSIGNED NULL COMMENT 'Null = every facility',
  sort_order  SMALLINT UNSIGNED NOT NULL DEFAULT 100,
  active      BOOLEAN      NOT NULL DEFAULT 1,
  updated_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_ec_facility FOREIGN KEY (facility_id) REFERENCES facilities (id)
) ENGINE=InnoDB;

-- Approved emergency procedures (SRS 6.3). A new procedure or a new version
-- is a change request, applied when a second person with change.approve
-- approves it. Old versions stay for the record.
CREATE TABLE emergency_procedures (
  id                         INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code                       VARCHAR(32)  NOT NULL,
  version                    SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  title                      VARCHAR(255) NOT NULL,
  body                       TEXT         NOT NULL,
  zone_id                    INT UNSIGNED NULL COMMENT 'Null = every zone',
  active                     BOOLEAN      NOT NULL DEFAULT 1,
  approved_change_request_id BIGINT UNSIGNED NOT NULL,
  approved_at                DATETIME(3)  NOT NULL,
  UNIQUE KEY uq_ep_code_version (code, version),
  CONSTRAINT fk_ep_zone FOREIGN KEY (zone_id) REFERENCES zones (id),
  CONSTRAINT fk_ep_cr FOREIGN KEY (approved_change_request_id) REFERENCES change_requests (id)
) ENGINE=InnoDB;

-- Personnel accountability during an incident: one row per worker, the
-- latest status. Each change is also an incident event.
CREATE TABLE incident_accountability (
  incident_id BIGINT UNSIGNED NOT NULL,
  worker_id   INT UNSIGNED    NOT NULL,
  status      ENUM('missing','accounted','injured') NOT NULL,
  ts          DATETIME(3)     NOT NULL,
  user_id     INT UNSIGNED    NOT NULL,
  note        VARCHAR(255)    NULL,
  PRIMARY KEY (incident_id, worker_id),
  CONSTRAINT fk_ia_incident FOREIGN KEY (incident_id) REFERENCES incidents (id),
  CONSTRAINT fk_ia_worker FOREIGN KEY (worker_id) REFERENCES workers (id),
  CONSTRAINT fk_ia_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB;

GRANT SELECT, INSERT, UPDATE, DELETE ON igpms_db.emergency_contacts      TO 'igpms_api_role';
GRANT SELECT, INSERT, UPDATE, DELETE ON igpms_db.emergency_procedures    TO 'igpms_api_role';
GRANT SELECT, INSERT, UPDATE, DELETE ON igpms_db.incident_accountability TO 'igpms_api_role';

-- The notification service tells routed people about incidents.
GRANT SELECT ON igpms_db.incidents      TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.incident_zones TO 'igpms_notify_role';
GRANT SELECT ON igpms_db.facilities     TO 'igpms_notify_role';

INSERT INTO schema_migrations (version, description)
VALUES ('012', 'Emergency contacts, procedures and accountability');
