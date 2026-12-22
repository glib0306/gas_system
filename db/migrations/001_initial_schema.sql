-- =====================================================================
-- IGPMS database schema, migration 001
-- Target:      MySQL 8.4 LTS
-- Design:      IGPMS-SDD-001 v1.0, section 6
-- Run with:    mysql --user=<admin> -p < 001_initial_schema.sql
--              (uses DELIMITER, so run it through the mysql client)
-- Needs:       an admin account that can create databases, roles and
--              triggers. With binary logging on, set
--              log_bin_trust_function_creators=1 for the run, or use an
--              account with SET_ANY_DEFINER.
-- Notes:
--   * All timestamps are UTC, stored as DATETIME(3).
--   * Readings tables are partitioned by time. MySQL does not allow
--     foreign keys on partitioned tables, so the ingest service checks
--     channel IDs before writing (SDD 4.2).
--   * Initial partitions are a history partition and a future
--     partition. The aggregation job splits the future partition into
--     daily or monthly partitions ahead of time (SDD 6.4).
--   * Service accounts are not created here. The installer creates
--     them with site passwords and grants the roles at the end of
--     this file.
-- =====================================================================

CREATE DATABASE IF NOT EXISTS igpms_db
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE igpms_db;

SET NAMES utf8mb4;
SET time_zone = '+00:00';

CREATE TABLE schema_migrations (
  version     VARCHAR(32)  NOT NULL PRIMARY KEY,
  description VARCHAR(255) NOT NULL,
  applied_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------

CREATE TABLE users (
  id                  INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  username            VARCHAR(64)  NOT NULL,
  display_name        VARCHAR(128) NOT NULL,
  email               VARCHAR(255) NULL,
  password_hash       VARCHAR(255) NOT NULL COMMENT 'Argon2id encoded hash',
  mfa_secret_enc      VARBINARY(256) NULL COMMENT 'TOTP secret, encrypted by the API service',
  mfa_required        BOOLEAN      NOT NULL DEFAULT 0,
  status              ENUM('active','locked','disabled') NOT NULL DEFAULT 'active',
  failed_logins       SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  locked_until        DATETIME(3)  NULL,
  password_changed_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  created_at          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_users_username (username)
) ENGINE=InnoDB;

CREATE TABLE roles (
  id          SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code        VARCHAR(32)  NOT NULL,
  name        VARCHAR(64)  NOT NULL,
  description VARCHAR(255) NULL,
  UNIQUE KEY uq_roles_code (code)
) ENGINE=InnoDB;

CREATE TABLE permissions (
  id          SMALLINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code        VARCHAR(48)  NOT NULL,
  description VARCHAR(255) NULL,
  UNIQUE KEY uq_permissions_code (code)
) ENGINE=InnoDB;

CREATE TABLE role_permissions (
  role_id       SMALLINT UNSIGNED NOT NULL,
  permission_id SMALLINT UNSIGNED NOT NULL,
  PRIMARY KEY (role_id, permission_id),
  CONSTRAINT fk_rp_role FOREIGN KEY (role_id) REFERENCES roles (id),
  CONSTRAINT fk_rp_perm FOREIGN KEY (permission_id) REFERENCES permissions (id)
) ENGINE=InnoDB;

CREATE TABLE user_roles (
  user_id    INT UNSIGNED      NOT NULL,
  role_id    SMALLINT UNSIGNED NOT NULL,
  granted_by INT UNSIGNED      NULL,
  granted_at DATETIME(3)       NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, role_id),
  CONSTRAINT fk_ur_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT fk_ur_role FOREIGN KEY (role_id) REFERENCES roles (id),
  CONSTRAINT fk_ur_granted_by FOREIGN KEY (granted_by) REFERENCES users (id)
) ENGINE=InnoDB;

CREATE TABLE sessions (
  id_hash         BINARY(32)   NOT NULL PRIMARY KEY COMMENT 'SHA-256 of the cookie value; the raw value is never stored',
  user_id         INT UNSIGNED NOT NULL,
  csrf_token      CHAR(64)     NOT NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at      DATETIME(3)  NOT NULL,
  client_ip       VARCHAR(45)  NOT NULL,
  user_agent      VARCHAR(255) NULL,
  console_cert_fp CHAR(64)     NULL COMMENT 'Set for control room shift sessions (SDD 10.2)',
  mfa_passed      BOOLEAN      NOT NULL DEFAULT 0,
  KEY ix_sessions_user (user_id),
  KEY ix_sessions_expires (expires_at),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB;

CREATE TABLE login_events (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ts                 DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  user_id            INT UNSIGNED NULL,
  username_attempted VARCHAR(64)  NOT NULL,
  success            BOOLEAN      NOT NULL,
  reason             VARCHAR(64)  NULL,
  client_ip          VARCHAR(45)  NOT NULL,
  KEY ix_login_events_ts (ts),
  KEY ix_login_events_user (user_id, ts)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Facility
-- ---------------------------------------------------------------------

CREATE TABLE facilities (
  id                  INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code                VARCHAR(16)  NOT NULL,
  name                VARCHAR(128) NOT NULL,
  classification      VARCHAR(64)  NOT NULL COMMENT 'For example chemical_plant, factory, water_treatment',
  address             VARCHAR(255) NULL,
  timezone            VARCHAR(64)  NOT NULL DEFAULT 'UTC' COMMENT 'Used for display and reports only',
  responsible_user_id INT UNSIGNED NULL,
  created_at          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_facilities_code (code),
  CONSTRAINT fk_facilities_resp FOREIGN KEY (responsible_user_id) REFERENCES users (id)
) ENGINE=InnoDB;

CREATE TABLE buildings (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  facility_id INT UNSIGNED NOT NULL,
  code        VARCHAR(16)  NOT NULL,
  name        VARCHAR(128) NOT NULL,
  UNIQUE KEY uq_buildings_code (facility_id, code),
  CONSTRAINT fk_buildings_facility FOREIGN KEY (facility_id) REFERENCES facilities (id)
) ENGINE=InnoDB;

CREATE TABLE floors (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  building_id     INT UNSIGNED NOT NULL,
  code            VARCHAR(16)  NOT NULL,
  name            VARCHAR(128) NOT NULL,
  level_index     SMALLINT     NOT NULL DEFAULT 0,
  plan_image_path VARCHAR(255) NULL COMMENT 'Local floor plan image used as the map layer',
  UNIQUE KEY uq_floors_code (building_id, code),
  CONSTRAINT fk_floors_building FOREIGN KEY (building_id) REFERENCES buildings (id)
) ENGINE=InnoDB;

CREATE TABLE zones (
  id                  INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  facility_id         INT UNSIGNED NOT NULL,
  floor_id            INT UNSIGNED NULL,
  code                VARCHAR(16)  NOT NULL,
  name                VARCHAR(128) NOT NULL,
  hazard_class        VARCHAR(64)  NULL,
  area_classification VARCHAR(64)  NULL COMMENT 'For example Zone 1 IIB T4',
  responsible_user_id INT UNSIGNED NULL,
  geometry            JSON         NULL COMMENT 'Polygon on the floor plan or site map',
  UNIQUE KEY uq_zones_code (facility_id, code),
  CONSTRAINT fk_zones_facility FOREIGN KEY (facility_id) REFERENCES facilities (id),
  CONSTRAINT fk_zones_floor FOREIGN KEY (floor_id) REFERENCES floors (id),
  CONSTRAINT fk_zones_resp FOREIGN KEY (responsible_user_id) REFERENCES users (id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Devices and channels
-- ---------------------------------------------------------------------

CREATE TABLE gateways (
  id               INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tag              VARCHAR(40)  NOT NULL COMMENT 'For example S01-A03-GW-001',
  zone_id          INT UNSIGNED NULL,
  model            VARCHAR(64)  NULL,
  serial_no        VARCHAR(64)  NULL,
  firmware_version VARCHAR(32)  NULL,
  cert_fingerprint CHAR(64)     NOT NULL COMMENT 'SHA-256 of the client certificate',
  ip_address       VARCHAR(45)  NULL,
  status           ENUM('online','offline','unknown') NOT NULL DEFAULT 'unknown',
  last_seen_at     DATETIME(3)  NULL,
  clock_offset_ms  INT          NULL,
  buffer_fill_pct  TINYINT UNSIGNED NULL,
  created_at       DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_gateways_tag (tag),
  UNIQUE KEY uq_gateways_cert (cert_fingerprint),
  CONSTRAINT fk_gateways_zone FOREIGN KEY (zone_id) REFERENCES zones (id)
) ENGINE=InnoDB;

CREATE TABLE safety_systems (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tag          VARCHAR(40)  NOT NULL,
  name         VARCHAR(128) NOT NULL,
  vendor       VARCHAR(64)  NULL,
  model        VARCHAR(64)  NULL,
  protocol     ENUM('opcua','modbus_tcp') NOT NULL,
  endpoint     VARCHAR(255) NOT NULL,
  poll_ms      INT UNSIGNED NOT NULL DEFAULT 500,
  status       ENUM('healthy','degraded','comm_lost','unknown') NOT NULL DEFAULT 'unknown',
  last_seen_at DATETIME(3)  NULL,
  UNIQUE KEY uq_safety_systems_tag (tag),
  CONSTRAINT ck_safety_poll CHECK (poll_ms BETWEEN 100 AND 10000)
) ENGINE=InnoDB;

CREATE TABLE devices (
  id                    INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tag                   VARCHAR(40)  NOT NULL COMMENT 'For example S01-A03-GD-017 (HDD 3.4)',
  device_type           ENUM('GD','OP','UD','TT','MT','PT','PDT','FT','FN','SC','GW','PS','OTHER') NOT NULL,
  zone_id               INT UNSIGNED NOT NULL,
  manufacturer          VARCHAR(64)  NULL,
  model                 VARCHAR(64)  NULL,
  serial_no             VARCHAR(64)  NULL,
  technology            ENUM('electrochemical','catalytic','infrared','ndir','pid','ultrasonic',
                             'open_path_ir','thermal_conductivity','paramagnetic','zirconia','mos','other') NULL,
  certification         VARCHAR(128) NULL COMMENT 'Ex marking and certificate number',
  safety_function       BOOLEAN      NOT NULL DEFAULT 0 COMMENT '1 if wired to the safety controller',
  gateway_id            INT UNSIGNED NULL,
  safety_system_id      INT UNSIGNED NULL,
  map_x                 DOUBLE       NULL,
  map_y                 DOUBLE       NULL,
  purchase_date         DATE         NULL,
  installed_at          DATE         NULL,
  commissioned_at       DATE         NULL,
  warranty_until        DATE         NULL,
  end_of_life           DATE         NULL,
  status                ENUM('planned','active','maintenance','retired') NOT NULL DEFAULT 'planned',
  replaced_by_device_id INT UNSIGNED NULL,
  created_at            DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at            DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_devices_tag (tag),
  KEY ix_devices_zone (zone_id),
  CONSTRAINT fk_devices_zone FOREIGN KEY (zone_id) REFERENCES zones (id),
  CONSTRAINT fk_devices_gateway FOREIGN KEY (gateway_id) REFERENCES gateways (id),
  CONSTRAINT fk_devices_safety FOREIGN KEY (safety_system_id) REFERENCES safety_systems (id),
  CONSTRAINT fk_devices_replaced FOREIGN KEY (replaced_by_device_id) REFERENCES devices (id),
  CONSTRAINT ck_devices_safety_source CHECK (safety_function = 0 OR safety_system_id IS NOT NULL)
) ENGINE=InnoDB;

CREATE TABLE channels (
  id                    INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_id             INT UNSIGNED NOT NULL,
  param                 VARCHAR(8)   NOT NULL COMMENT 'PV, ALM, FLT, INH, DIAG, RUN',
  tag                   VARCHAR(48)  NOT NULL COMMENT 'Device tag plus param, for example S01-A03-GD-017.PV',
  measurement_type      ENUM('concentration','path_concentration','acoustic','environmental','status') NOT NULL,
  gas_code              VARCHAR(16)  NULL COMMENT 'CH4, CO, H2S ... for gas channels',
  unit                  VARCHAR(16)  NOT NULL COMMENT 'ppm, ppb, %LEL, %vol, mg/m3, ppm.m, %LEL.m, dB, degC, %RH, Pa, m/s, state',
  range_min             DOUBLE       NOT NULL,
  range_max             DOUBLE       NOT NULL,
  lel_basis             VARCHAR(64)  NULL COMMENT 'For example IEC 60079-20-1 (CH4 4.4 %vol)',
  conv_ref_temp_c       DOUBLE       NULL COMMENT 'Reference temperature for mg/m3 conversion',
  conv_ref_pressure_kpa DOUBLE       NULL COMMENT 'Reference pressure for mg/m3 conversion',
  scan_ms               INT UNSIGNED NOT NULL DEFAULT 1000,
  stale_timeout_ms      INT UNSIGNED NOT NULL DEFAULT 5000,
  source                ENUM('gateway','safety_system') NOT NULL,
  source_address        VARCHAR(128) NOT NULL COMMENT 'I/O point, Modbus register or OPC UA node ID',
  calibration_due       DATE         NULL,
  enabled               BOOLEAN      NOT NULL DEFAULT 1,
  created_at            DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at            DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_channels_tag (tag),
  UNIQUE KEY uq_channels_device_param (device_id, param),
  CONSTRAINT fk_channels_device FOREIGN KEY (device_id) REFERENCES devices (id),
  CONSTRAINT ck_channels_range CHECK (range_max > range_min),
  CONSTRAINT ck_channels_stale CHECK (stale_timeout_ms >= scan_ms AND stale_timeout_ms >= 5000),
  CONSTRAINT ck_channels_lel CHECK (unit NOT IN ('%LEL','%LEL.m') OR lel_basis IS NOT NULL),
  CONSTRAINT ck_channels_mgm3 CHECK (unit <> 'mg/m3' OR (conv_ref_temp_c IS NOT NULL AND conv_ref_pressure_kpa IS NOT NULL)),
  CONSTRAINT ck_channels_gas CHECK (measurement_type NOT IN ('concentration','path_concentration') OR gas_code IS NOT NULL)
) ENGINE=InnoDB;

CREATE TABLE channel_fault_bands (
  id         INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  channel_id INT UNSIGNED NOT NULL,
  band       ENUM('valid','under_range','over_range','fault','inhibit','maintenance','beam_block') NOT NULL,
  ma_low     DECIMAL(5,2) NOT NULL,
  ma_high    DECIMAL(5,2) NOT NULL,
  source     ENUM('datasheet','namur_ne43') NOT NULL,
  KEY ix_cfb_channel (channel_id),
  CONSTRAINT fk_cfb_channel FOREIGN KEY (channel_id) REFERENCES channels (id),
  CONSTRAINT ck_cfb_range CHECK (ma_high > ma_low AND ma_low >= 0 AND ma_high <= 25)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Readings (partitioned, no foreign keys)
-- quality: 0 GOOD, 1 UNCERTAIN, 2 BAD, 3 INHIBITED, 4 STALE, 5 COMM_LOST
-- flags:   1 BACKFILLED, 2 CLAMPED_BY_RANGE, 4 MANUAL_ENTRY
-- ---------------------------------------------------------------------

CREATE TABLE readings_raw (
  channel_id INT UNSIGNED     NOT NULL,
  ts         DATETIME(3)      NOT NULL,
  value      DOUBLE           NULL,
  quality    TINYINT UNSIGNED NOT NULL,
  flags      TINYINT UNSIGNED NOT NULL DEFAULT 0,
  recv_ts    DATETIME(3)      NOT NULL,
  PRIMARY KEY (channel_id, ts),
  CONSTRAINT ck_raw_quality CHECK (quality <= 5),
  CONSTRAINT ck_raw_value CHECK (quality <> 0 OR value IS NOT NULL)
) ENGINE=InnoDB
PARTITION BY RANGE COLUMNS (ts) (
  PARTITION p_hist   VALUES LESS THAN ('2027-01-01 00:00:00'),
  PARTITION p_future VALUES LESS THAN (MAXVALUE)
);

CREATE TABLE readings_event (
  channel_id INT UNSIGNED     NOT NULL,
  ts         DATETIME(3)      NOT NULL,
  value      DOUBLE           NULL,
  quality    TINYINT UNSIGNED NOT NULL,
  flags      TINYINT UNSIGNED NOT NULL DEFAULT 0,
  recv_ts    DATETIME(3)      NOT NULL,
  PRIMARY KEY (channel_id, ts)
) ENGINE=InnoDB
PARTITION BY RANGE COLUMNS (ts) (
  PARTITION p_hist   VALUES LESS THAN ('2027-01-01 00:00:00'),
  PARTITION p_future VALUES LESS THAN (MAXVALUE)
);

CREATE TABLE readings_1m (
  channel_id    INT UNSIGNED      NOT NULL,
  ts            DATETIME          NOT NULL COMMENT 'Start of the minute',
  v_min         DOUBLE            NULL,
  v_max         DOUBLE            NULL,
  v_avg         DOUBLE            NULL,
  n_samples     SMALLINT UNSIGNED NOT NULL,
  n_good        SMALLINT UNSIGNED NOT NULL,
  worst_quality TINYINT UNSIGNED  NOT NULL,
  PRIMARY KEY (channel_id, ts),
  CONSTRAINT ck_1m_counts CHECK (n_good <= n_samples)
) ENGINE=InnoDB
PARTITION BY RANGE COLUMNS (ts) (
  PARTITION p_hist   VALUES LESS THAN ('2027-01-01 00:00:00'),
  PARTITION p_future VALUES LESS THAN (MAXVALUE)
);

CREATE TABLE readings_15m (
  channel_id    INT UNSIGNED      NOT NULL,
  ts            DATETIME          NOT NULL COMMENT 'Start of the 15-minute interval',
  v_min         DOUBLE            NULL,
  v_max         DOUBLE            NULL,
  v_avg         DOUBLE            NULL,
  n_samples     SMALLINT UNSIGNED NOT NULL,
  n_good        SMALLINT UNSIGNED NOT NULL,
  worst_quality TINYINT UNSIGNED  NOT NULL,
  PRIMARY KEY (channel_id, ts),
  CONSTRAINT ck_15m_counts CHECK (n_good <= n_samples)
) ENGINE=InnoDB
PARTITION BY RANGE COLUMNS (ts) (
  PARTITION p_hist   VALUES LESS THAN ('2027-01-01 00:00:00'),
  PARTITION p_future VALUES LESS THAN (MAXVALUE)
);

CREATE TABLE channel_last_value (
  channel_id      INT UNSIGNED     NOT NULL PRIMARY KEY,
  ts              DATETIME(3)      NOT NULL,
  value           DOUBLE           NULL,
  quality         TINYINT UNSIGNED NOT NULL,
  flags           TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_good_value DOUBLE           NULL,
  last_good_ts    DATETIME(3)      NULL,
  updated_at      DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_clv_channel FOREIGN KEY (channel_id) REFERENCES channels (id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Change control (before alarm rules, which reference it)
-- ---------------------------------------------------------------------

CREATE TABLE change_requests (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  entity        VARCHAR(48)  NOT NULL COMMENT 'Table or resource name',
  entity_id     VARCHAR(64)  NULL,
  action        ENUM('create','update','delete') NOT NULL,
  payload       JSON         NOT NULL COMMENT 'Full proposed change',
  reason        TEXT         NOT NULL,
  requested_by  INT UNSIGNED NOT NULL,
  requested_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  status        ENUM('pending','approved','rejected','applied','failed') NOT NULL DEFAULT 'pending',
  decided_by    INT UNSIGNED NULL,
  decided_at    DATETIME(3)  NULL,
  decision_note TEXT         NULL,
  applied_at    DATETIME(3)  NULL,
  KEY ix_cr_status (status, requested_at),
  CONSTRAINT fk_cr_requested_by FOREIGN KEY (requested_by) REFERENCES users (id),
  CONSTRAINT fk_cr_decided_by FOREIGN KEY (decided_by) REFERENCES users (id),
  CONSTRAINT ck_cr_two_person CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CONSTRAINT ck_cr_decided CHECK (status = 'pending' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL))
) ENGINE=InnoDB;

CREATE TABLE config_history (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ts                DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  user_id           INT UNSIGNED NOT NULL,
  entity            VARCHAR(48)  NOT NULL,
  entity_id         VARCHAR(64)  NOT NULL,
  action            ENUM('create','update','delete') NOT NULL,
  before_json       JSON         NULL,
  after_json        JSON         NULL,
  reason            TEXT         NULL,
  change_request_id BIGINT UNSIGNED NULL,
  KEY ix_ch_entity (entity, entity_id, ts),
  CONSTRAINT fk_ch_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT fk_ch_cr FOREIGN KEY (change_request_id) REFERENCES change_requests (id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Alarms
-- ---------------------------------------------------------------------

CREATE TABLE alarm_rules (
  id                          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  channel_id                  INT UNSIGNED NULL COMMENT 'Null for system rules',
  rule_type                   ENUM('HIGH','HIGH_HIGH','LOW','LOW_LOW','RATE','QUALITY','DISCRETE','SYSTEM') NOT NULL,
  source                      ENUM('igpms','safety_system','system') NOT NULL,
  advisory                    BOOLEAN      NOT NULL DEFAULT 0 COMMENT '1 for IGPMS rules on safety-wired channels (SDD 5.1)',
  setpoint                    DOUBLE       NULL,
  deadband                    DOUBLE       NULL,
  rate_per_min                DOUBLE       NULL,
  rate_window_s               INT UNSIGNED NULL,
  quality_mask                TINYINT UNSIGNED NULL COMMENT 'Bit n set = quality code n raises the alarm',
  discrete_value              DOUBLE       NULL,
  on_delay_ms                 INT UNSIGNED NOT NULL DEFAULT 0,
  off_delay_ms                INT UNSIGNED NOT NULL DEFAULT 0,
  priority                    ENUM('LOW','MEDIUM','HIGH','CRITICAL') NOT NULL,
  latching                    BOOLEAN      NOT NULL DEFAULT 0,
  message                     VARCHAR(255) NOT NULL,
  operator_action             TEXT         NOT NULL,
  cause                       TEXT         NULL,
  consequence                 TEXT         NULL,
  response_time_s             INT UNSIGNED NULL,
  enabled                     BOOLEAN      NOT NULL DEFAULT 1,
  version                     INT UNSIGNED NOT NULL DEFAULT 1,
  approved_change_request_id  BIGINT UNSIGNED NULL,
  created_at                  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at                  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_ar_channel (channel_id),
  CONSTRAINT fk_ar_channel FOREIGN KEY (channel_id) REFERENCES channels (id),
  CONSTRAINT fk_ar_cr FOREIGN KEY (approved_change_request_id) REFERENCES change_requests (id),
  CONSTRAINT ck_ar_threshold CHECK (rule_type NOT IN ('HIGH','HIGH_HIGH','LOW','LOW_LOW')
                                    OR (setpoint IS NOT NULL AND deadband IS NOT NULL AND deadband >= 0)),
  CONSTRAINT ck_ar_rate CHECK (rule_type <> 'RATE' OR (rate_per_min IS NOT NULL AND rate_window_s IS NOT NULL)),
  CONSTRAINT ck_ar_quality CHECK (rule_type <> 'QUALITY' OR quality_mask IS NOT NULL),
  CONSTRAINT ck_ar_channel CHECK (rule_type = 'SYSTEM' OR channel_id IS NOT NULL)
) ENGINE=InnoDB;

CREATE TABLE alarms (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  rule_id          INT UNSIGNED NOT NULL,
  rule_version     INT UNSIGNED NOT NULL,
  channel_id       INT UNSIGNED NULL,
  zone_id          INT UNSIGNED NULL,
  priority         ENUM('LOW','MEDIUM','HIGH','CRITICAL') NOT NULL,
  state            ENUM('UNACK_ACTIVE','ACK_ACTIVE','UNACK_RTN','LATCHED','SHELVED','OUT_OF_SERVICE','NORMAL') NOT NULL,
  raised_at        DATETIME(3)  NOT NULL,
  raised_value     DOUBLE       NULL,
  acked_at         DATETIME(3)  NULL,
  acked_by         INT UNSIGNED NULL,
  cleared_at       DATETIME(3)  NULL,
  closed_at        DATETIME(3)  NULL COMMENT 'Set when the alarm returns to NORMAL',
  state_changed_at DATETIME(3)  NOT NULL,
  KEY ix_alarms_open (state, priority, raised_at),
  KEY ix_alarms_zone (zone_id, raised_at),
  KEY ix_alarms_channel (channel_id, raised_at),
  CONSTRAINT fk_alarms_rule FOREIGN KEY (rule_id) REFERENCES alarm_rules (id),
  CONSTRAINT fk_alarms_channel FOREIGN KEY (channel_id) REFERENCES channels (id),
  CONSTRAINT fk_alarms_zone FOREIGN KEY (zone_id) REFERENCES zones (id),
  CONSTRAINT fk_alarms_acked_by FOREIGN KEY (acked_by) REFERENCES users (id)
) ENGINE=InnoDB;

CREATE TABLE alarm_events (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  alarm_id   BIGINT UNSIGNED NOT NULL,
  ts         DATETIME(3)  NOT NULL,
  from_state VARCHAR(16)  NULL,
  to_state   VARCHAR(16)  NOT NULL,
  user_id    INT UNSIGNED NULL,
  value      DOUBLE       NULL,
  comment    TEXT         NULL,
  KEY ix_ae_alarm (alarm_id, ts),
  CONSTRAINT fk_ae_alarm FOREIGN KEY (alarm_id) REFERENCES alarms (id),
  CONSTRAINT fk_ae_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB;

CREATE TABLE alarm_shelves (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  alarm_id     BIGINT UNSIGNED NOT NULL,
  shelved_by   INT UNSIGNED NOT NULL,
  shelved_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at   DATETIME(3)  NOT NULL,
  reason       TEXT         NOT NULL,
  unshelved_at DATETIME(3)  NULL,
  unshelved_by INT UNSIGNED NULL,
  KEY ix_as_alarm (alarm_id),
  KEY ix_as_expiry (unshelved_at, expires_at),
  CONSTRAINT fk_as_alarm FOREIGN KEY (alarm_id) REFERENCES alarms (id),
  CONSTRAINT fk_as_by FOREIGN KEY (shelved_by) REFERENCES users (id),
  CONSTRAINT fk_as_unby FOREIGN KEY (unshelved_by) REFERENCES users (id),
  CONSTRAINT ck_as_expiry CHECK (TIMESTAMPDIFF(MINUTE, shelved_at, expires_at) BETWEEN 1 AND 720),
  CONSTRAINT ck_as_reason CHECK (CHAR_LENGTH(TRIM(reason)) >= 5)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Incidents and leaks
-- ---------------------------------------------------------------------

CREATE TABLE incidents (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code        VARCHAR(32)  NOT NULL,
  title       VARCHAR(255) NOT NULL,
  severity    ENUM('minor','serious','major','emergency') NOT NULL,
  status      ENUM('open','contained','closed') NOT NULL DEFAULT 'open',
  facility_id INT UNSIGNED NOT NULL,
  opened_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  opened_by   INT UNSIGNED NOT NULL,
  closed_at   DATETIME(3)  NULL,
  closed_by   INT UNSIGNED NULL,
  summary     TEXT         NULL,
  UNIQUE KEY uq_incidents_code (code),
  KEY ix_incidents_status (status, opened_at),
  CONSTRAINT fk_inc_facility FOREIGN KEY (facility_id) REFERENCES facilities (id),
  CONSTRAINT fk_inc_opened_by FOREIGN KEY (opened_by) REFERENCES users (id),
  CONSTRAINT fk_inc_closed_by FOREIGN KEY (closed_by) REFERENCES users (id)
) ENGINE=InnoDB;

CREATE TABLE incident_zones (
  incident_id BIGINT UNSIGNED NOT NULL,
  zone_id     INT UNSIGNED    NOT NULL,
  PRIMARY KEY (incident_id, zone_id),
  CONSTRAINT fk_iz_incident FOREIGN KEY (incident_id) REFERENCES incidents (id),
  CONSTRAINT fk_iz_zone FOREIGN KEY (zone_id) REFERENCES zones (id)
) ENGINE=InnoDB;

CREATE TABLE incident_events (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  incident_id BIGINT UNSIGNED NOT NULL,
  ts          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  user_id     INT UNSIGNED NULL,
  event_type  VARCHAR(32)  NOT NULL COMMENT 'note, alarm_linked, notification, evacuation, status_change ...',
  detail      TEXT         NULL,
  alarm_id    BIGINT UNSIGNED NULL,
  KEY ix_ie_incident (incident_id, ts),
  CONSTRAINT fk_ie_incident FOREIGN KEY (incident_id) REFERENCES incidents (id),
  CONSTRAINT fk_ie_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT fk_ie_alarm FOREIGN KEY (alarm_id) REFERENCES alarms (id)
) ENGINE=InnoDB;

CREATE TABLE leak_events (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  incident_id         BIGINT UNSIGNED NULL,
  zone_id             INT UNSIGNED NOT NULL,
  status              ENUM('suspected','confirmed','rejected') NOT NULL DEFAULT 'suspected',
  detected_at         DATETIME(3)  NOT NULL,
  detection_method    ENUM('threshold','rate','correlation','ai','ultrasonic','manual') NOT NULL,
  evidence            JSON         NULL COMMENT 'Channel IDs, alarm IDs and time window',
  confirmed_at        DATETIME(3)  NULL,
  confirmed_by        INT UNSIGNED NULL,
  verification_method ENUM('portable_reading','visual','acoustic','other') NULL,
  verification_note   TEXT         NULL,
  KEY ix_le_zone (zone_id, detected_at),
  CONSTRAINT fk_le_incident FOREIGN KEY (incident_id) REFERENCES incidents (id),
  CONSTRAINT fk_le_zone FOREIGN KEY (zone_id) REFERENCES zones (id),
  CONSTRAINT fk_le_confirmed_by FOREIGN KEY (confirmed_by) REFERENCES users (id),
  CONSTRAINT ck_le_confirmed CHECK (status <> 'confirmed'
                                    OR (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL AND verification_method IS NOT NULL))
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Ventilation
-- ---------------------------------------------------------------------

CREATE TABLE ventilation_systems (
  id                   INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tag                  VARCHAR(40)  NOT NULL,
  name                 VARCHAR(128) NOT NULL,
  zone_id              INT UNSIGNED NOT NULL,
  fan_run_channel_id   INT UNSIGNED NULL,
  fan_fault_channel_id INT UNSIGNED NULL,
  airflow_channel_id   INT UNSIGNED NULL,
  dp_channel_id        INT UNSIGNED NULL,
  design_airflow       DOUBLE       NULL,
  design_airflow_unit  VARCHAR(16)  NULL,
  UNIQUE KEY uq_vent_tag (tag),
  CONSTRAINT fk_vent_zone FOREIGN KEY (zone_id) REFERENCES zones (id),
  CONSTRAINT fk_vent_run FOREIGN KEY (fan_run_channel_id) REFERENCES channels (id),
  CONSTRAINT fk_vent_fault FOREIGN KEY (fan_fault_channel_id) REFERENCES channels (id),
  CONSTRAINT fk_vent_airflow FOREIGN KEY (airflow_channel_id) REFERENCES channels (id),
  CONSTRAINT fk_vent_dp FOREIGN KEY (dp_channel_id) REFERENCES channels (id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Maintenance and calibration
-- ---------------------------------------------------------------------

CREATE TABLE import_jobs (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind          ENUM('dock','access_control') NOT NULL,
  file_name     VARCHAR(255) NOT NULL,
  file_sha256   CHAR(64)     NOT NULL,
  source        VARCHAR(128) NOT NULL COMMENT 'Dock station or access control system ID',
  started_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at   DATETIME(3)  NULL,
  status        ENUM('running','ok','partial','failed') NOT NULL DEFAULT 'running',
  rows_ok       INT UNSIGNED NOT NULL DEFAULT 0,
  rows_failed   INT UNSIGNED NOT NULL DEFAULT 0,
  error_summary TEXT         NULL,
  UNIQUE KEY uq_import_file (kind, file_sha256)
) ENGINE=InnoDB;

CREATE TABLE maintenance_tasks (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_id        INT UNSIGNED NULL,
  task_type        ENUM('inspection','calibration','bump_test','repair','replacement','cleaning','other') NOT NULL,
  title            VARCHAR(255) NOT NULL,
  due_date         DATE         NOT NULL,
  status           ENUM('planned','in_progress','done','cancelled') NOT NULL DEFAULT 'planned',
  assigned_to      INT UNSIGNED NULL,
  completed_at     DATETIME(3)  NULL,
  completed_by     INT UNSIGNED NULL,
  notes            TEXT         NULL,
  certificate_path VARCHAR(255) NULL,
  KEY ix_mt_due (status, due_date),
  KEY ix_mt_device (device_id),
  CONSTRAINT fk_mt_device FOREIGN KEY (device_id) REFERENCES devices (id),
  CONSTRAINT fk_mt_assigned FOREIGN KEY (assigned_to) REFERENCES users (id),
  CONSTRAINT fk_mt_completed FOREIGN KEY (completed_by) REFERENCES users (id),
  CONSTRAINT ck_mt_done CHECK (status <> 'done' OR completed_at IS NOT NULL)
) ENGINE=InnoDB;

CREATE TABLE calibration_records (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_id        INT UNSIGNED NOT NULL,
  channel_id       INT UNSIGNED NULL,
  performed_at     DATETIME(3)  NOT NULL,
  performed_by     VARCHAR(128) NOT NULL COMMENT 'Name, or user name for manual entries',
  cal_gas          VARCHAR(32)  NOT NULL,
  cal_gas_conc     DOUBLE       NOT NULL,
  cal_gas_unit     VARCHAR(16)  NOT NULL,
  cal_gas_lot      VARCHAR(64)  NULL,
  cal_gas_expiry   DATE         NULL,
  zero_before      DOUBLE       NULL,
  zero_after       DOUBLE       NULL,
  span_before      DOUBLE       NULL,
  span_after       DOUBLE       NULL,
  result           ENUM('pass','fail','adjusted') NOT NULL,
  next_due         DATE         NULL,
  certificate_path VARCHAR(255) NULL,
  source           ENUM('manual','dock_import') NOT NULL,
  import_job_id    BIGINT UNSIGNED NULL,
  KEY ix_cal_device (device_id, performed_at),
  CONSTRAINT fk_cal_device FOREIGN KEY (device_id) REFERENCES devices (id),
  CONSTRAINT fk_cal_channel FOREIGN KEY (channel_id) REFERENCES channels (id),
  CONSTRAINT fk_cal_import FOREIGN KEY (import_job_id) REFERENCES import_jobs (id)
) ENGINE=InnoDB;

CREATE TABLE bump_tests (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_id     INT UNSIGNED NOT NULL,
  performed_at  DATETIME(3)  NOT NULL,
  gas           VARCHAR(32)  NOT NULL,
  conc          DOUBLE       NOT NULL,
  unit          VARCHAR(16)  NOT NULL,
  result        ENUM('pass','fail') NOT NULL,
  source        ENUM('manual','dock_import') NOT NULL,
  import_job_id BIGINT UNSIGNED NULL,
  KEY ix_bump_device (device_id, performed_at),
  CONSTRAINT fk_bump_device FOREIGN KEY (device_id) REFERENCES devices (id),
  CONSTRAINT fk_bump_import FOREIGN KEY (import_job_id) REFERENCES import_jobs (id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Personnel and exposure (personal data: retention set by site policy)
-- ---------------------------------------------------------------------

CREATE TABLE workers (
  id          INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  employee_no VARCHAR(32)  NOT NULL,
  full_name   VARCHAR(128) NOT NULL,
  badge_id    VARCHAR(64)  NULL,
  user_id     INT UNSIGNED NULL,
  facility_id INT UNSIGNED NOT NULL,
  status      ENUM('active','inactive') NOT NULL DEFAULT 'active',
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_workers_empno (employee_no),
  UNIQUE KEY uq_workers_badge (badge_id),
  CONSTRAINT fk_workers_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT fk_workers_facility FOREIGN KEY (facility_id) REFERENCES facilities (id)
) ENGINE=InnoDB;

CREATE TABLE worker_training (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  worker_id        INT UNSIGNED NOT NULL,
  course           VARCHAR(128) NOT NULL,
  completed_on     DATE         NOT NULL,
  expires_on       DATE         NULL,
  certificate_path VARCHAR(255) NULL,
  KEY ix_wt_worker (worker_id),
  CONSTRAINT fk_wt_worker FOREIGN KEY (worker_id) REFERENCES workers (id)
) ENGINE=InnoDB;

CREATE TABLE zone_presence (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  worker_id  INT UNSIGNED NOT NULL,
  zone_id    INT UNSIGNED NOT NULL,
  entered_at DATETIME(3)  NOT NULL,
  exited_at  DATETIME(3)  NULL,
  source     ENUM('badge','muster','manual') NOT NULL,
  KEY ix_zp_open (zone_id, exited_at),
  KEY ix_zp_worker (worker_id, entered_at),
  CONSTRAINT fk_zp_worker FOREIGN KEY (worker_id) REFERENCES workers (id),
  CONSTRAINT fk_zp_zone FOREIGN KEY (zone_id) REFERENCES zones (id)
) ENGINE=InnoDB;

CREATE TABLE exposure_limits (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  gas_code       VARCHAR(16)  NOT NULL,
  limit_type     ENUM('TWA8','STEL15','CEILING') NOT NULL,
  value          DOUBLE       NOT NULL,
  unit           VARCHAR(16)  NOT NULL,
  source         VARCHAR(32)  NOT NULL COMMENT 'OSHA PEL, ACGIH TLV, EU IOELV, national list',
  source_version VARCHAR(32)  NOT NULL,
  jurisdiction   VARCHAR(32)  NOT NULL,
  UNIQUE KEY uq_el (gas_code, limit_type, source, source_version)
) ENGINE=InnoDB;

CREATE TABLE exposure_results (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  worker_id    INT UNSIGNED NOT NULL,
  gas_code     VARCHAR(16)  NOT NULL,
  period_start DATETIME(3)  NOT NULL,
  period_end   DATETIME(3)  NOT NULL,
  twa8         DOUBLE       NULL,
  stel15_max   DOUBLE       NULL,
  unit         VARCHAR(16)  NOT NULL,
  limit_id     INT UNSIGNED NOT NULL,
  method       VARCHAR(64)  NOT NULL,
  data_source  ENUM('portable','zone_estimate') NOT NULL,
  exceeded     BOOLEAN      NOT NULL,
  KEY ix_er_worker (worker_id, period_start),
  CONSTRAINT fk_er_worker FOREIGN KEY (worker_id) REFERENCES workers (id),
  CONSTRAINT fk_er_limit FOREIGN KEY (limit_id) REFERENCES exposure_limits (id),
  CONSTRAINT ck_er_period CHECK (period_end > period_start)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- AI
-- ---------------------------------------------------------------------

CREATE TABLE ai_models (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name           VARCHAR(64)  NOT NULL,
  version        VARCHAR(32)  NOT NULL,
  model_type     VARCHAR(32)  NOT NULL COMMENT 'robust_zscore, isolation_forest, gradient_boosting, exp_smoothing ...',
  output_kind    ENUM('anomaly','sensor_fault','maintenance','forecast') NOT NULL,
  package_sha256 CHAR(64)     NOT NULL,
  signature_ok   BOOLEAN      NOT NULL,
  training_from  DATE         NULL,
  training_to    DATE         NULL,
  manifest       JSON         NOT NULL,
  metrics        JSON         NULL,
  created_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_ai_models (name, version),
  CONSTRAINT ck_ai_signed CHECK (signature_ok = 1)
) ENGINE=InnoDB;

CREATE TABLE ai_model_deployments (
  id                   INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  model_id             INT UNSIGNED NOT NULL,
  stage                ENUM('shadow','active','retired') NOT NULL,
  started_at           DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ended_at             DATETIME(3)  NULL,
  confidence_threshold DOUBLE       NOT NULL,
  scope                JSON         NULL COMMENT 'Zone and channel IDs, null for the whole site',
  change_request_id    BIGINT UNSIGNED NULL,
  KEY ix_aid_model (model_id),
  CONSTRAINT fk_aid_model FOREIGN KEY (model_id) REFERENCES ai_models (id),
  CONSTRAINT fk_aid_cr FOREIGN KEY (change_request_id) REFERENCES change_requests (id),
  CONSTRAINT ck_aid_active CHECK (stage <> 'active' OR change_request_id IS NOT NULL),
  CONSTRAINT ck_aid_conf CHECK (confidence_threshold BETWEEN 0 AND 1)
) ENGINE=InnoDB;

CREATE TABLE ai_predictions (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  deployment_id INT UNSIGNED NOT NULL,
  ts            DATETIME(3)  NOT NULL,
  channel_id    INT UNSIGNED NULL,
  zone_id       INT UNSIGNED NULL,
  outcome       ENUM('normal','watch','anomaly','sensor_fault','maintenance','insufficient_data','uncertain') NOT NULL,
  score         DOUBLE       NULL,
  confidence    DOUBLE       NULL,
  horizon_min   INT UNSIGNED NULL,
  forecast      JSON         NULL,
  explanation   JSON         NULL,
  shadow        BOOLEAN      NOT NULL,
  KEY ix_aip_ts (ts),
  KEY ix_aip_channel (channel_id, ts),
  KEY ix_aip_zone (zone_id, ts),
  CONSTRAINT fk_aip_deployment FOREIGN KEY (deployment_id) REFERENCES ai_model_deployments (id),
  CONSTRAINT fk_aip_channel FOREIGN KEY (channel_id) REFERENCES channels (id),
  CONSTRAINT fk_aip_zone FOREIGN KEY (zone_id) REFERENCES zones (id),
  CONSTRAINT ck_aip_conf CHECK (confidence IS NULL OR confidence BETWEEN 0 AND 1)
) ENGINE=InnoDB;

CREATE TABLE ai_reviews (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  prediction_id BIGINT UNSIGNED NOT NULL,
  user_id       INT UNSIGNED NOT NULL,
  ts            DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  verdict       ENUM('useful','false_alert','unclear') NOT NULL,
  comment       TEXT         NULL,
  KEY ix_air_pred (prediction_id),
  CONSTRAINT fk_air_pred FOREIGN KEY (prediction_id) REFERENCES ai_predictions (id),
  CONSTRAINT fk_air_user FOREIGN KEY (user_id) REFERENCES users (id)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Audit (hash chained, SDD 10.4; no foreign keys so it outlives other rows)
-- ---------------------------------------------------------------------

CREATE TABLE audit_log (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ts                  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  user_id             INT UNSIGNED NULL,
  device_identity     VARCHAR(128) NULL COMMENT 'Client IP, console certificate or service name',
  action              VARCHAR(64)  NOT NULL,
  entity              VARCHAR(48)  NULL,
  entity_id           VARCHAR(64)  NULL,
  before_json         JSON         NULL,
  after_json          JSON         NULL,
  reason              TEXT         NULL,
  authorization_json  JSON         NULL COMMENT 'Approver and change request for two-person changes',
  related_alarm_id    BIGINT UNSIGNED NULL,
  related_incident_id BIGINT UNSIGNED NULL,
  request_id          VARCHAR(64)  NULL,
  prev_hash           BINARY(32)   NOT NULL,
  row_hash            BINARY(32)   NOT NULL,
  KEY ix_audit_ts (ts),
  KEY ix_audit_user (user_id, ts),
  KEY ix_audit_entity (entity, entity_id)
) ENGINE=InnoDB;

CREATE TABLE audit_chain_head (
  id        TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  last_id   BIGINT UNSIGNED  NOT NULL,
  last_hash BINARY(32)       NOT NULL,
  CONSTRAINT ck_ach_single CHECK (id = 1)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Operations
-- ---------------------------------------------------------------------

CREATE TABLE notifications (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ts                  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  channel             ENUM('mail','push','paging','sms') NOT NULL,
  recipient           VARCHAR(255) NOT NULL,
  subject             VARCHAR(255) NULL,
  body                TEXT         NOT NULL,
  related_alarm_id    BIGINT UNSIGNED NULL,
  related_incident_id BIGINT UNSIGNED NULL,
  status              ENUM('queued','sent','failed') NOT NULL DEFAULT 'queued',
  attempts            TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_error          VARCHAR(255) NULL,
  sent_at             DATETIME(3)  NULL,
  KEY ix_notif_status (status, ts),
  CONSTRAINT fk_notif_alarm FOREIGN KEY (related_alarm_id) REFERENCES alarms (id),
  CONSTRAINT fk_notif_incident FOREIGN KEY (related_incident_id) REFERENCES incidents (id)
) ENGINE=InnoDB;

CREATE TABLE backup_records (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  kind        ENUM('full','incremental','binlog','restore_test') NOT NULL,
  started_at  DATETIME(3)  NOT NULL,
  finished_at DATETIME(3)  NULL,
  status      ENUM('running','ok','failed') NOT NULL,
  size_bytes  BIGINT UNSIGNED NULL,
  location    VARCHAR(255) NULL,
  sha256      CHAR(64)     NULL,
  verified_at DATETIME(3)  NULL,
  notes       TEXT         NULL,
  KEY ix_backup_started (started_at)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------------
-- Triggers (defense in depth; the services also enforce these rules)
-- ---------------------------------------------------------------------

DELIMITER $$

CREATE TRIGGER trg_audit_log_no_update BEFORE UPDATE ON audit_log
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_log rows cannot be changed';
END$$

CREATE TRIGGER trg_audit_log_no_delete BEFORE DELETE ON audit_log
FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_log rows cannot be deleted';
END$$

CREATE TRIGGER trg_alarm_shelves_no_critical BEFORE INSERT ON alarm_shelves
FOR EACH ROW
BEGIN
  IF (SELECT priority FROM alarms WHERE id = NEW.alarm_id) = 'CRITICAL' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'CRITICAL alarms cannot be shelved';
  END IF;
END$$

DELIMITER ;

-- ---------------------------------------------------------------------
-- Seed data: roles, permissions and the role matrix (SDD 8.1)
-- ---------------------------------------------------------------------

INSERT INTO roles (code, name) VALUES
  ('super_admin',       'Super Administrator'),
  ('sys_admin',         'System Administrator'),
  ('safety_mgr',        'Safety Manager'),
  ('operator',          'Gas Monitoring Operator'),
  ('emergency_officer', 'Emergency Officer'),
  ('maint_eng',         'Maintenance Engineer'),
  ('instr_eng',         'Instrumentation Engineer'),
  ('ai_eng',            'AI Engineer'),
  ('facility_mgr',      'Facility Manager'),
  ('env_officer',       'Environmental Officer'),
  ('auditor',           'Auditor'),
  ('worker',            'Worker'),
  ('management',        'Management');

INSERT INTO permissions (code, description) VALUES
  ('monitor.view',       'View live and historical readings for all zones'),
  ('monitor.view_own',   'View readings for assigned zones only'),
  ('alarm.view',         'View alarms for all zones'),
  ('alarm.view_own',     'View alarms for assigned zones only'),
  ('alarm.ack',          'Acknowledge and comment on alarms'),
  ('alarm.shelve',       'Shelve and unshelve non-critical alarms'),
  ('alarm.reset',        'Reset latched alarms'),
  ('alarm.configure',    'Request alarm rule changes'),
  ('change.request',     'Create change requests'),
  ('change.approve',     'Approve or reject change requests made by others'),
  ('facility.manage',    'Request facility, building, floor and zone changes'),
  ('device.manage',      'Manage gateways, devices and channels'),
  ('role.manage',        'Request role and permission changes'),
  ('incident.manage',    'Create and update incidents'),
  ('leak.confirm',       'Confirm or reject suspected leaks with a field verification record'),
  ('maintenance.manage', 'Manage maintenance, calibration and bump test records'),
  ('personnel.manage',   'Manage worker records and training'),
  ('exposure.view',      'View exposure results for all workers'),
  ('exposure.view_own',  'View own exposure results'),
  ('ai.view',            'View AI predictions'),
  ('ai.deploy',          'Request AI model deployments'),
  ('ai.review',          'Review AI predictions'),
  ('report.view',        'Generate and view reports'),
  ('audit.view',         'View and export audit records'),
  ('user.manage',        'Manage user accounts'),
  ('system.admin',       'Manage backups, updates and system health');

CREATE TEMPORARY TABLE seed_role_permissions (
  role_code VARCHAR(32) NOT NULL,
  perm_code VARCHAR(48) NOT NULL
);

INSERT INTO seed_role_permissions (role_code, perm_code) VALUES
  -- Super Administrator
  ('super_admin','monitor.view'), ('super_admin','alarm.view'), ('super_admin','change.request'),
  ('super_admin','change.approve'), ('super_admin','role.manage'), ('super_admin','ai.view'),
  ('super_admin','report.view'), ('super_admin','audit.view'), ('super_admin','user.manage'),
  ('super_admin','system.admin'),
  -- System Administrator
  ('sys_admin','monitor.view'), ('sys_admin','alarm.view'), ('sys_admin','change.request'),
  ('sys_admin','facility.manage'), ('sys_admin','device.manage'), ('sys_admin','ai.view'),
  ('sys_admin','report.view'), ('sys_admin','user.manage'), ('sys_admin','system.admin'),
  -- Safety Manager
  ('safety_mgr','monitor.view'), ('safety_mgr','alarm.view'), ('safety_mgr','alarm.ack'),
  ('safety_mgr','alarm.shelve'), ('safety_mgr','alarm.reset'), ('safety_mgr','alarm.configure'),
  ('safety_mgr','change.request'), ('safety_mgr','change.approve'), ('safety_mgr','incident.manage'),
  ('safety_mgr','leak.confirm'), ('safety_mgr','personnel.manage'), ('safety_mgr','exposure.view'),
  ('safety_mgr','ai.view'), ('safety_mgr','ai.review'), ('safety_mgr','report.view'),
  -- Gas Monitoring Operator
  ('operator','monitor.view'), ('operator','alarm.view'), ('operator','alarm.ack'),
  ('operator','alarm.shelve'), ('operator','alarm.reset'), ('operator','incident.manage'),
  ('operator','ai.view'), ('operator','ai.review'), ('operator','report.view'),
  -- Emergency Officer
  ('emergency_officer','monitor.view'), ('emergency_officer','alarm.view'), ('emergency_officer','alarm.ack'),
  ('emergency_officer','incident.manage'), ('emergency_officer','leak.confirm'), ('emergency_officer','report.view'),
  -- Maintenance Engineer
  ('maint_eng','monitor.view'), ('maint_eng','alarm.view'), ('maint_eng','maintenance.manage'),
  ('maint_eng','report.view'),
  -- Instrumentation Engineer
  ('instr_eng','monitor.view'), ('instr_eng','alarm.view'), ('instr_eng','alarm.configure'),
  ('instr_eng','change.request'), ('instr_eng','device.manage'), ('instr_eng','maintenance.manage'),
  ('instr_eng','report.view'),
  -- AI Engineer (no change.approve, SDD 8.2)
  ('ai_eng','monitor.view'), ('ai_eng','alarm.view'), ('ai_eng','change.request'),
  ('ai_eng','ai.view'), ('ai_eng','ai.deploy'), ('ai_eng','ai.review'), ('ai_eng','report.view'),
  -- Facility Manager
  ('facility_mgr','monitor.view'), ('facility_mgr','alarm.view'), ('facility_mgr','change.request'),
  ('facility_mgr','change.approve'), ('facility_mgr','facility.manage'), ('facility_mgr','incident.manage'),
  ('facility_mgr','personnel.manage'), ('facility_mgr','report.view'),
  -- Environmental Officer
  ('env_officer','monitor.view'), ('env_officer','alarm.view'), ('env_officer','exposure.view'),
  ('env_officer','report.view'),
  -- Auditor (read only)
  ('auditor','monitor.view'), ('auditor','alarm.view'), ('auditor','report.view'), ('auditor','audit.view'),
  -- Worker
  ('worker','monitor.view_own'), ('worker','alarm.view_own'), ('worker','exposure.view_own'),
  -- Management
  ('management','monitor.view'), ('management','alarm.view'), ('management','ai.view'),
  ('management','report.view');

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM seed_role_permissions s
JOIN roles r       ON r.code = s.role_code
JOIN permissions p ON p.code = s.perm_code;

-- Stops the run with a CHECK error if a seed row names an unknown role
-- or permission code.
CREATE TEMPORARY TABLE seed_guard (
  missing INT NOT NULL,
  CONSTRAINT ck_seed_guard CHECK (missing = 0)
);
INSERT INTO seed_guard (missing)
SELECT COUNT(*) FROM seed_role_permissions s
LEFT JOIN roles r       ON r.code = s.role_code
LEFT JOIN permissions p ON p.code = s.perm_code
WHERE r.id IS NULL OR p.id IS NULL;

DROP TEMPORARY TABLE seed_guard;
DROP TEMPORARY TABLE seed_role_permissions;

-- Audit chain starts from an all-zero hash.
INSERT INTO audit_chain_head (id, last_id, last_hash) VALUES (1, 0, UNHEX(REPEAT('00', 32)));

-- ---------------------------------------------------------------------
-- Database roles for service accounts (SDD 10.5)
-- The installer creates each account and grants one role, for example:
--   CREATE USER 'igpms_ingest'@'10.<site>.10.%' IDENTIFIED BY '<site password>' REQUIRE SSL;
--   GRANT 'igpms_ingest_role' TO 'igpms_ingest'@'10.<site>.10.%';
--   SET DEFAULT ROLE 'igpms_ingest_role' TO 'igpms_ingest'@'10.<site>.10.%';
-- ---------------------------------------------------------------------

CREATE ROLE IF NOT EXISTS
  'igpms_api_role', 'igpms_ingest_role', 'igpms_alarm_role',
  'igpms_ai_role', 'igpms_agg_role', 'igpms_backup_role';

-- API: data access on the schema. The triggers above stop updates and
-- deletes on audit_log, and no TRIGGER privilege is granted, so the
-- API cannot remove them.
GRANT SELECT, INSERT, UPDATE, DELETE ON igpms_db.* TO 'igpms_api_role';

GRANT SELECT ON igpms_db.channels            TO 'igpms_ingest_role';
GRANT SELECT ON igpms_db.channel_fault_bands TO 'igpms_ingest_role';
GRANT SELECT ON igpms_db.devices             TO 'igpms_ingest_role';
GRANT SELECT, UPDATE ON igpms_db.gateways       TO 'igpms_ingest_role';
GRANT SELECT, UPDATE ON igpms_db.safety_systems TO 'igpms_ingest_role';
GRANT SELECT, INSERT, UPDATE ON igpms_db.readings_raw       TO 'igpms_ingest_role';
GRANT SELECT, INSERT, UPDATE ON igpms_db.channel_last_value TO 'igpms_ingest_role';

GRANT SELECT ON igpms_db.alarm_rules        TO 'igpms_alarm_role';
GRANT SELECT ON igpms_db.channels           TO 'igpms_alarm_role';
GRANT SELECT ON igpms_db.devices            TO 'igpms_alarm_role';
GRANT SELECT ON igpms_db.zones              TO 'igpms_alarm_role';
GRANT SELECT ON igpms_db.channel_last_value TO 'igpms_alarm_role';
GRANT SELECT, INSERT, UPDATE ON igpms_db.alarms        TO 'igpms_alarm_role';
GRANT SELECT, INSERT         ON igpms_db.alarm_events  TO 'igpms_alarm_role';
GRANT SELECT, UPDATE         ON igpms_db.alarm_shelves TO 'igpms_alarm_role';
GRANT INSERT                 ON igpms_db.notifications TO 'igpms_alarm_role';

-- AI: read only, apart from writing its own predictions. No access to
-- alarm tables (SDD 9.5).
GRANT SELECT ON igpms_db.readings_1m          TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.readings_15m         TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.channels             TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.devices              TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.zones                TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.ventilation_systems  TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.calibration_records  TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.bump_tests           TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.ai_models            TO 'igpms_ai_role';
GRANT SELECT ON igpms_db.ai_model_deployments TO 'igpms_ai_role';
GRANT INSERT ON igpms_db.ai_predictions       TO 'igpms_ai_role';

-- Aggregation: tiers, event copies and partition maintenance.
GRANT SELECT, INSERT, UPDATE, ALTER, DROP ON igpms_db.readings_raw   TO 'igpms_agg_role';
GRANT SELECT, INSERT, UPDATE, ALTER, DROP ON igpms_db.readings_event TO 'igpms_agg_role';
GRANT SELECT, INSERT, UPDATE, ALTER, DROP ON igpms_db.readings_1m    TO 'igpms_agg_role';
GRANT SELECT, INSERT, UPDATE, ALTER, DROP ON igpms_db.readings_15m   TO 'igpms_agg_role';
GRANT SELECT ON igpms_db.alarms    TO 'igpms_agg_role';
GRANT SELECT ON igpms_db.incidents TO 'igpms_agg_role';
GRANT SELECT, INSERT ON igpms_db.audit_log        TO 'igpms_agg_role';
GRANT SELECT, UPDATE ON igpms_db.audit_chain_head TO 'igpms_agg_role';

-- Backup: privileges used by Percona XtraBackup 8.4. Check the
-- XtraBackup documentation for the release in use.
GRANT BACKUP_ADMIN, PROCESS, RELOAD, LOCK TABLES, REPLICATION CLIENT ON *.* TO 'igpms_backup_role';
GRANT SELECT ON performance_schema.log_status TO 'igpms_backup_role';
GRANT SELECT ON igpms_db.* TO 'igpms_backup_role';

INSERT INTO schema_migrations (version, description)
VALUES ('001', 'Initial schema, seed roles and permissions, database roles');
