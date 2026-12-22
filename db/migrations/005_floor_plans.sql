-- =====================================================================
-- IGPMS database schema, migration 005
-- Floor plan maps (SDD 12.3). The plan image is a local file under the
-- API's plan directory. Zone outlines and device positions use the plan's
-- pixel coordinates: x to the right, y down, origin at the top left.
-- =====================================================================

SET NAMES utf8mb4;
USE igpms_db;

ALTER TABLE floors
  ADD COLUMN plan_width_px  INT UNSIGNED NULL AFTER plan_image_path,
  ADD COLUMN plan_height_px INT UNSIGNED NULL AFTER plan_width_px,
  -- A plan needs its size, so the map can be laid out before the image loads.
  ADD CONSTRAINT ck_floors_plan CHECK (
    (plan_image_path IS NULL AND plan_width_px IS NULL AND plan_height_px IS NULL)
    OR (plan_image_path IS NOT NULL AND plan_width_px > 0 AND plan_height_px > 0
        -- A file name relative to the plan directory: no folders, no '..'.
        AND REGEXP_LIKE(plan_image_path, '^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\\.(png|jpg|jpeg|webp)$', 'c')));

-- Zone outline: {"points": [[x, y], [x, y], [x, y], ...]}, at least 3 points.
ALTER TABLE zones
  ADD CONSTRAINT ck_zones_geometry CHECK (
    geometry IS NULL OR JSON_SCHEMA_VALID('{
      "type": "object",
      "required": ["points"],
      "additionalProperties": false,
      "properties": {
        "points": {
          "type": "array", "minItems": 3, "maxItems": 500,
          "items": {"type": "array", "minItems": 2, "maxItems": 2, "items": {"type": "number"}}
        }
      }
    }', geometry));

-- Alarm history across all zones, newest first (SDD 12.1 alarm history).
ALTER TABLE alarms ADD KEY ix_alarms_raised (raised_at);

INSERT INTO schema_migrations (version, description)
VALUES ('005', 'Floor plan size, zone outline format, alarm history index');
