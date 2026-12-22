-- =====================================================================
-- IGPMS migration 011: signed AI model packages (SDD 9.4)
-- MySQL 8.4. Run after 010.
-- =====================================================================

USE igpms_db;

-- The registration tool (services/api/dist/tools/aiModel.js) checks the
-- package's Ed25519 signature against the site's trusted keys before it adds
-- the model. It keeps the signed manifest bytes, the signature and the key id,
-- so the record can be checked again later: the manifest JSON column is
-- MySQL's normalized copy and no longer matches the signed bytes.
ALTER TABLE ai_models
  ADD COLUMN signing_key_id  CHAR(16)      NULL AFTER signature_ok,
  ADD COLUMN signature       VARBINARY(64) NULL AFTER signing_key_id,
  ADD COLUMN manifest_signed MEDIUMBLOB    NULL AFTER manifest;

INSERT INTO schema_migrations (version, description)
VALUES ('011', 'Signed AI model packages');
