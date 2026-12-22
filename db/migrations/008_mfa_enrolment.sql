-- =====================================================================
-- IGPMS migration 008: MFA enrolment (SDD 10.3)
-- MySQL 8.4. Run after 007.
-- =====================================================================

USE igpms_db;

-- One-time setup code that an administrator hands to the user in person.
-- The user needs it, as well as the password, to link an authenticator, so a
-- leaked password alone cannot enrol an attacker's device. Only the SHA-256
-- of the code is stored. The code is cleared once enrolment succeeds.
ALTER TABLE users
  ADD COLUMN mfa_setup_hash    BINARY(32)  NULL AFTER mfa_required,
  ADD COLUMN mfa_setup_expires DATETIME(3) NULL AFTER mfa_setup_hash;

-- The secret offered to the user during enrolment, sealed with the API's MFA
-- key. It moves to users.mfa_secret_enc once the user proves it with a code,
-- and dies with the session otherwise.
ALTER TABLE sessions
  ADD COLUMN mfa_enrol_enc VARBINARY(256) NULL AFTER mfa_passed;

INSERT INTO schema_migrations (version, description)
VALUES ('008', 'MFA enrolment');
