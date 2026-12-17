-- Migration 261: Minimum severity threshold per Forge security alert source (Wave 18 / Task 3112669b)
--
-- Adds forge_alert_sources.min_severity defaulting to 'high' so low/medium
-- Dependabot and CodeQL noise does not flood Kanban tasks unless configured.

ALTER TABLE forge_alert_sources
  ADD COLUMN IF NOT EXISTS min_severity TEXT NOT NULL DEFAULT 'high';

ALTER TABLE forge_alert_sources
  DROP CONSTRAINT IF EXISTS forge_alert_sources_min_severity_check;

ALTER TABLE forge_alert_sources
  ADD CONSTRAINT forge_alert_sources_min_severity_check
  CHECK (min_severity IN ('critical', 'high', 'medium', 'low'));
