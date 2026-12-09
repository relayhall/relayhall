-- Migration 240: Orb Branding on Deployment Appearance (56a1a803 / E1534)
-- Additive orb_branding JSONB column on appearances.

ALTER TABLE appearances
  ADD COLUMN IF NOT EXISTS orb_branding JSONB NOT NULL DEFAULT '{}'::jsonb;
