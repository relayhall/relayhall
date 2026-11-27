-- 205_admin_area_menu_paths.sql — the Access-surface catalogue follows the one
-- Administration area (card 94e78d19, slice ADM-S3; design "One Administration
-- area" v3, ratified E988 with Q-B option A: ONE forward migration, shipped with
-- slice S3, carrying design sections 6.1 and 6.2 together). Reserved in
-- backend/src/migrations/RESERVED in the same commit. 202 and 204 are held for
-- parallel lanes; this file depends on no other lane's schema.
--
-- DATA ONLY. No schema change, and no row is added or removed. Keys never
-- change, and 109_access_surfaces.sql is not edited. The catalogue's published
-- `menuPath` and `label` (`GET /principals/me` -> `settingsSurfaces[]`, design
-- K4) follow the pages that moved:
--
--   settings.access-grants   menu_path  /settings/access          -> /admin/access
--   settings.identities      menu_path  /settings/principals      -> /admin/identities
--   settings.appearance      menu_path  /settings/appearance      -> /admin/appearance
--   settings.access-manager  menu_path  /settings/access-manager  -> /settings/agents
--   settings.access-manager  label      Access manager            -> Agents and warrants
--
-- Every old path stays a dashboard alias, so a client still holding an old value
-- lands on the same page.
--
-- EVERY STATEMENT IS GUARDED ON THE OLD VALUE of the one column it writes, and
-- on origin = 'core' and retired_at IS NULL. A re-run therefore matches 0 rows,
-- and a value someone edited by hand is left alone. The access-manager row's
-- two columns are written by two statements, each guarded on its own column
-- only, so a row hand-edited in one column still gets the other column's
-- update (design 6.2). Family, governance, lock, profile and bundle data are
-- not read or touched.
--
-- One implicit transaction, no COMMIT. A data rollback is a compensating
-- forward migration with each guard reversed (written and proven with this
-- file, kept with the slice evidence, never applied without its own approval);
-- a code-only rollback needs none, because the dashboard never reads these
-- values (design F5) and the old aliases resolve.

UPDATE access_surfaces SET menu_path = '/admin/access'
 WHERE key = 'settings.access-grants' AND menu_path = '/settings/access'
   AND origin = 'core' AND retired_at IS NULL;

UPDATE access_surfaces SET menu_path = '/admin/identities'
 WHERE key = 'settings.identities' AND menu_path = '/settings/principals'
   AND origin = 'core' AND retired_at IS NULL;

UPDATE access_surfaces SET menu_path = '/admin/appearance'
 WHERE key = 'settings.appearance' AND menu_path = '/settings/appearance'
   AND origin = 'core' AND retired_at IS NULL;

UPDATE access_surfaces SET menu_path = '/settings/agents'
 WHERE key = 'settings.access-manager' AND menu_path = '/settings/access-manager'
   AND origin = 'core' AND retired_at IS NULL;

UPDATE access_surfaces SET label = 'Agents and warrants'
 WHERE key = 'settings.access-manager' AND label = 'Access manager'
   AND origin = 'core' AND retired_at IS NULL;
