-- Execution Options v3.8 X4 (§6.2, §10 row 7): per-role unit inputs on Task and scope default role profiles.
-- Worker (implementer) unitInputs also sync onto 	asks.execution_profile JSONB.

ALTER TABLE task_role_profiles
  ADD COLUMN IF NOT EXISTS unit_inputs JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE scope_default_role_profiles
  ADD COLUMN IF NOT EXISTS unit_inputs JSONB NOT NULL DEFAULT '{}'::jsonb;
