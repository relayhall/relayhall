-- 206_private_report_defaults.sql — Reports with no Project stay private by
-- default (card a4ee4a62; amendment to design v3 §3.2, ratified E1006, Part 2:
-- decided by E1004 (1) "A"). Reserved in backend/src/migrations/RESERVED in the
-- same commit; it depends on no other lane's schema.
--
-- This writes into the code what production already has. The trigger
-- function `relayhall_private_report_default`, the trigger of the same name and
-- the column default 'private' on reports.visibility come from an unmerged
-- branch's migration (numbered 134 there; that number was later used by another
-- file, so it is not reused here). Production carries them; development, test
-- and fresh installs do not. 061_reports_visibility.sql, which added the column
-- with DEFAULT 'default', is published and is not edited.
--
-- SAFE ON BOTH SHAPES. Where the objects exist this re-states them unchanged
-- (the function body below is byte-for-byte production's, so its source and
-- its trigger definition read back identical); where they do not, it creates
-- them. A re-run changes nothing.
--
-- NO DATA REWRITE. Nothing here updates or deletes a row: existing Reports keep
-- the visibility they have. The trigger acts only on rows written after it
-- exists: an INSERT, or an UPDATE of visibility, that stores NULL or 'default'
-- stores 'private' instead. 'shared' and 'public' are untouched.
--
-- One implicit transaction, no COMMIT.

CREATE OR REPLACE FUNCTION relayhall_private_report_default() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN IF NEW.visibility IS NULL OR NEW.visibility = 'default' THEN NEW.visibility := 'private'; END IF; RETURN NEW; END $$;

DROP TRIGGER IF EXISTS relayhall_private_report_default ON reports;
CREATE TRIGGER relayhall_private_report_default
  BEFORE INSERT OR UPDATE OF visibility ON reports
  FOR EACH ROW EXECUTE FUNCTION relayhall_private_report_default();

ALTER TABLE reports ALTER COLUMN visibility SET DEFAULT 'private';
