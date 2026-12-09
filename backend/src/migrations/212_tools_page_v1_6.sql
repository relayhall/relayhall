-- 212_tools_page_v1_6.sql — Tools Page Amendment v1.6 (E1127-E1134, amends 207_tool_registry.sql).
-- Replay-safe DDL building on 207 (connector_tool_settings, tool_registry_settings, skill_tool_links).

-- 1. Installed tool sharing (E1131, E1132): installed tools arrive unshared ('restricted', 0 share rows).
ALTER TABLE connector_tool_settings
  ADD COLUMN IF NOT EXISTS audience_mode TEXT NOT NULL DEFAULT 'restricted';

ALTER TABLE connector_tool_settings DROP CONSTRAINT IF EXISTS connector_tool_settings_audience_mode_check;
ALTER TABLE connector_tool_settings ADD CONSTRAINT connector_tool_settings_audience_mode_check
  CHECK (audience_mode IN ('restricted', 'everyone'));

CREATE TABLE IF NOT EXISTS connector_tool_shares (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id UUID NOT NULL REFERENCES connector_tool_settings(service_id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('account', 'group')),
  subject_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  granted_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT connector_tool_shares_unique_subject UNIQUE (service_id, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS ix_connector_tool_shares_service
  ON connector_tool_shares (service_id, subject_type, subject_id);
CREATE INDEX IF NOT EXISTS ix_connector_tool_shares_subject
  ON connector_tool_shares (subject_type, subject_id, service_id);

-- 2. Built-in tool per-area audiences (E1131): 8 areas, default 'everyone'.
CREATE TABLE IF NOT EXISTS tool_area_audiences (
  area TEXT PRIMARY KEY CHECK (area IN ('tasks', 'knowledge', 'blueprints', 'projects', 'phases', 'access', 'telemetry', 'rest')),
  audience_mode TEXT NOT NULL DEFAULT 'everyone' CHECK (audience_mode IN ('everyone', 'restricted')),
  revision UUID NOT NULL DEFAULT gen_random_uuid(),
  updated_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO tool_area_audiences (area, audience_mode) VALUES
  ('tasks', 'everyone'),
  ('knowledge', 'everyone'),
  ('blueprints', 'everyone'),
  ('projects', 'everyone'),
  ('phases', 'everyone'),
  ('access', 'everyone'),
  ('telemetry', 'everyone'),
  ('rest', 'everyone')
ON CONFLICT (area) DO NOTHING;

CREATE TABLE IF NOT EXISTS tool_area_audience_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  area TEXT NOT NULL REFERENCES tool_area_audiences(area) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('account', 'group')),
  subject_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  added_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT tool_area_audience_members_unique UNIQUE (area, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS ix_tool_area_audience_members_subject
  ON tool_area_audience_members (subject_type, subject_id, area);

-- 3. Shared active-subject integrity trigger (include-only: active parentless non-legacy human OR active Group).
CREATE OR REPLACE FUNCTION relayhall_tool_audience_subject_shape() RETURNS trigger AS $$
DECLARE subj_row RECORD;
BEGIN
  SELECT kind, status, parent_principal_id, legacy_identity
    INTO subj_row
    FROM principals
   WHERE id = NEW.subject_id;
  IF NOT FOUND OR subj_row.status <> 'active' THEN
    RAISE EXCEPTION 'Tool audience subject must be an active Account or Group principal'
      USING ERRCODE = '23514', CONSTRAINT = 'tool_audience_subject_shape';
  END IF;
  IF NEW.subject_type = 'account' THEN
    IF NOT (subj_row.kind = 'human' AND subj_row.parent_principal_id IS NULL AND NOT subj_row.legacy_identity) THEN
      RAISE EXCEPTION 'Tool audience account subject must be a parentless non-legacy human Account'
        USING ERRCODE = '23514', CONSTRAINT = 'tool_audience_subject_shape';
    END IF;
  ELSIF NEW.subject_type = 'group' THEN
    IF NOT (subj_row.kind = 'group' AND EXISTS (SELECT 1 FROM groups g WHERE g.id = NEW.subject_id)) THEN
      RAISE EXCEPTION 'Tool audience group subject must be a valid Group principal'
        USING ERRCODE = '23514', CONSTRAINT = 'tool_audience_subject_shape';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS connector_tool_shares_subject_shape ON connector_tool_shares;
CREATE TRIGGER connector_tool_shares_subject_shape
  BEFORE INSERT OR UPDATE OF subject_type, subject_id ON connector_tool_shares
  FOR EACH ROW EXECUTE FUNCTION relayhall_tool_audience_subject_shape();

DROP TRIGGER IF EXISTS tool_area_audience_members_subject_shape ON tool_area_audience_members;
CREATE TRIGGER tool_area_audience_members_subject_shape
  BEFORE INSERT OR UPDATE OF subject_type, subject_id ON tool_area_audience_members
  FOR EACH ROW EXECUTE FUNCTION relayhall_tool_audience_subject_shape();
