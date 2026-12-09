-- Migration 226: Execution Options v3.8 X3 — Connector automation mark (§2.1, §10 row 24)
-- and executionChoicesEnforced singleton settings table (Q10a, §9, §18 row 13).
--
-- Strictly additive & replay-safe:
--   - Every existing person-owned Connector starts unmarked (automation_marked = FALSE);
--   - Non-person-owned Connectors are treated as marked in application logic without
--     storing a mark or allowing removal (§10 row 24);
--   - execution_choices_enforced starts FALSE; only an administrator login session with
--     step-up may turn it ON or OFF.

-- 1. services.automation_marked + audit columns (connector/gateway only)
ALTER TABLE services
  ADD COLUMN IF NOT EXISTS automation_marked BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS automation_marked_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS automation_marked_at TIMESTAMPTZ;

ALTER TABLE services DROP CONSTRAINT IF EXISTS services_automation_marked_kind_check;
ALTER TABLE services ADD CONSTRAINT services_automation_marked_kind_check
  CHECK (kind IN ('connector', 'gateway') OR automation_marked = FALSE);

-- 2. Singleton server setting for executionChoicesEnforced (starts FALSE per E1349 / Q10a)
CREATE TABLE IF NOT EXISTS execution_choices_settings (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  execution_choices_enforced BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO execution_choices_settings (id, execution_choices_enforced)
VALUES (TRUE, FALSE)
ON CONFLICT (id) DO NOTHING;
