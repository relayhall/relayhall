-- Migration 260: Extend Board-to-RelayBrain v2 publication protocol to Project
-- metadata (name, description, goal, non-archived Phases with goals, and Charter)
-- for approved deployments (Task 05127ab9 / RB-12).
--
-- Keeps Board-to-RelayBrain publication OFF by default (`enabled = FALSE` until
-- explicitly configured & enabled per deployment) and performs zero general backfill.

DO $$
DECLARE
  rec RECORD;
BEGIN
  FOR rec IN
    SELECT c.relname AS table_name, con.conname AS constraint_name
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname IN ('board_publication_ledger', 'board_publication_heads')
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) LIKE '%object_kind%'
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', rec.table_name, rec.constraint_name);
  END LOOP;
END $$;

ALTER TABLE board_publication_ledger
  ADD CONSTRAINT board_publication_ledger_object_kind_check
  CHECK (object_kind IN ('task', 'report', 'project'));

ALTER TABLE board_publication_heads
  ADD CONSTRAINT board_publication_heads_object_kind_check
  CHECK (object_kind IN ('task', 'report', 'project'));

-- Charter edits can change published Project content while projects.updated_at stays unchanged;
-- projects and phases triggers are already attached by 246_board_publication_pilot.sql.
DROP TRIGGER IF EXISTS trg_bp_authz_project_charters ON project_charters;
CREATE TRIGGER trg_bp_authz_project_charters
  AFTER INSERT OR UPDATE OR DELETE ON project_charters
  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();
