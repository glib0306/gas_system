-- =====================================================================
-- IGPMS migration 009: refuse reused authenticator codes (SDD 10.3)
-- MySQL 8.4. Run after 008.
-- =====================================================================

USE igpms_db;

-- The 30-second TOTP time step of the last code the API accepted for the
-- user. A code is accepted only from a later step, so a code seen by someone
-- else (over a shoulder, from a camera, from a phishing page) cannot be used
-- again (RFC 6238 section 5.2). Cleared when MFA is reset.
ALTER TABLE users
  ADD COLUMN mfa_last_step BIGINT UNSIGNED NULL AFTER mfa_secret_enc;

INSERT INTO schema_migrations (version, description)
VALUES ('009', 'Refuse reused authenticator codes');
