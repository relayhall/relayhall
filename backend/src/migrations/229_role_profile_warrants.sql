-- Execution Options v3.8 RB3 (§8.3, §8.2, §18 rows 16–17):
-- Per-role Warrant selection on `task_role_profiles` (`warrant_id`).
--
-- Strictly per-Task: `scope_default_role_profiles` and Blueprints NEVER carry
-- a Warrant choice (§8.3 line 678 / §18 row 17: "Not inherited. Defaults and
-- Blueprints carry no Warrant choice; a new Task starts on Auto.").
--
-- Replay-safe (`IF NOT EXISTS` + conditional backfill for existing
-- `implementer` rows mirroring `tasks.execution_warrant_id`).

ALTER TABLE task_role_profiles
  ADD COLUMN IF NOT EXISTS warrant_id UUID REFERENCES warrants(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_task_role_profiles_warrant
  ON task_role_profiles (warrant_id)
  WHERE warrant_id IS NOT NULL;

UPDATE task_role_profiles trp
   SET warrant_id = t.execution_warrant_id
  FROM tasks t
 WHERE trp.task_id = t.id
   AND trp.role = 'implementer'
   AND t.execution_warrant_id IS NOT NULL
   AND trp.warrant_id IS NULL;
