-- =====================================================================
-- IGPMS migration 013: exposure calculation detail, software update record
-- (SRS FR-013 item 4, Module 15; SDD 7.2). MySQL 8.4. Run after 012.
-- =====================================================================

SET NAMES utf8mb4;
USE igpms_db;

-- How much of the period the calculation could see: minutes in monitored
-- zones, minutes with no usable reading, the limits used. A result built on
-- thin data must say so.
ALTER TABLE exposure_results
  ADD COLUMN detail      JSON        NULL AFTER exceeded,
  ADD COLUMN computed_at DATETIME(3) NULL AFTER detail,
  ADD COLUMN computed_by INT UNSIGNED NULL AFTER computed_at,
  ADD UNIQUE KEY uq_er_period (worker_id, gas_code, period_start, period_end, data_source),
  ADD CONSTRAINT fk_er_computed_by FOREIGN KEY (computed_by) REFERENCES users (id);

-- Software updates installed from a signed bundle (deploy/bundle). The
-- installer checks the signature on the host; an administrator records the
-- result here so the update history sits with the rest of the audit trail.
CREATE TABLE software_updates (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  version         VARCHAR(32)  NOT NULL,
  manifest_sha256 CHAR(64)     NOT NULL,
  installed_at    DATETIME(3)  NOT NULL,
  hosts           VARCHAR(255) NOT NULL COMMENT 'For example APP-1, APP-2',
  result          ENUM('installed','rolled_back','failed') NOT NULL,
  notes           TEXT         NULL,
  recorded_by     INT UNSIGNED NOT NULL,
  recorded_at     DATETIME(3)  NOT NULL,
  KEY ix_su_installed (installed_at),
  CONSTRAINT fk_su_recorded_by FOREIGN KEY (recorded_by) REFERENCES users (id)
) ENGINE=InnoDB;

GRANT SELECT, INSERT, UPDATE ON igpms_db.software_updates TO 'igpms_api_role';

INSERT INTO schema_migrations (version, description)
VALUES ('013', 'Exposure calculation detail and software update record');
