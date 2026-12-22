-- =====================================================================
-- IGPMS migration 010: indexes for the AI dashboard (SRS 6.4, SDD 9)
-- MySQL 8.4. Run after 009.
-- =====================================================================

USE igpms_db;

-- The AI service writes one row per channel per minute, nearly all "normal"
-- (20,000 channels give about 200 million rows a week). The dashboard reads
-- only the other outcomes, so these indexes let it skip the normal rows:
-- the alert list (shown, by outcome, newest first) and the per-deployment
-- counts for model performance.
ALTER TABLE ai_predictions
  ADD KEY ix_aip_shown (shadow, outcome, ts),
  ADD KEY ix_aip_dep_outcome (deployment_id, outcome, ts);

INSERT INTO schema_migrations (version, description)
VALUES ('010', 'AI dashboard indexes');
