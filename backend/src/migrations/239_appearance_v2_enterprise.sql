-- Migration 239: Enterprise Branding & Appearance v2 (E1534 / 56a1a803)
-- Additive columns on appearances + widened asset kinds/mimes/sizes on appearance_assets.

ALTER TABLE appearances
  ADD COLUMN IF NOT EXISTS theme_tokens JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS radius_density TEXT,
  ADD COLUMN IF NOT EXISTS sidebar_footer_text TEXT,
  ADD COLUMN IF NOT EXISTS sidebar_footer_url TEXT,
  ADD COLUMN IF NOT EXISTS sidebar_footer_position TEXT NOT NULL DEFAULT 'beside',
  ADD COLUMN IF NOT EXISTS custom_js_on_login BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'appearances'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) LIKE '%radius_density%'
        OR pg_get_constraintdef(oid) LIKE '%sidebar_footer%'
      )
  LOOP
    EXECUTE format('ALTER TABLE appearances DROP CONSTRAINT %I', con.conname);
  END LOOP;
END $$;

ALTER TABLE appearances
  ADD CONSTRAINT appearances_radius_density_check
    CHECK (radius_density IS NULL OR radius_density IN ('compact', 'standard', 'rounded')),
  ADD CONSTRAINT appearances_sidebar_footer_text_check
    CHECK (sidebar_footer_text IS NULL OR char_length(sidebar_footer_text) <= 80),
  ADD CONSTRAINT appearances_sidebar_footer_url_check
    CHECK (sidebar_footer_url IS NULL OR sidebar_footer_url ~ '^https://'),
  ADD CONSTRAINT appearances_sidebar_footer_position_check
    CHECK (sidebar_footer_position IN ('beside', 'below'));

ALTER TABLE appearance_assets
  ALTER COLUMN width DROP NOT NULL,
  ALTER COLUMN height DROP NOT NULL;

DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'appearance_assets'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) LIKE '%kind%'
        OR pg_get_constraintdef(oid) LIKE '%mime%'
        OR pg_get_constraintdef(oid) LIKE '%width%'
        OR pg_get_constraintdef(oid) LIKE '%height%'
        OR pg_get_constraintdef(oid) LIKE '%byte_size%'
      )
  LOOP
    EXECUTE format('ALTER TABLE appearance_assets DROP CONSTRAINT %I', con.conname);
  END LOOP;
END $$;

ALTER TABLE appearance_assets
  ADD CONSTRAINT appearance_assets_kind_v2_check
    CHECK (kind IN ('logo', 'favicon', 'mark', 'font-body', 'font-mono', 'custom-css', 'custom-js')),
  ADD CONSTRAINT appearance_assets_mime_v2_check
    CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp', 'font/woff2', 'text/css', 'application/javascript')),
  ADD CONSTRAINT appearance_assets_dims_v2_check
    CHECK (
      (kind IN ('logo', 'favicon', 'mark') AND width IS NOT NULL AND width > 0 AND width <= 2048 AND height IS NOT NULL AND height > 0 AND height <= 2048)
      OR (kind NOT IN ('logo', 'favicon', 'mark') AND width IS NULL AND height IS NULL)
    ),
  ADD CONSTRAINT appearance_assets_size_v2_check
    CHECK (
      (kind IN ('font-body', 'font-mono') AND byte_size > 0 AND byte_size <= 1048576)
      OR (kind IN ('custom-css', 'custom-js') AND byte_size > 0 AND byte_size <= 65536)
      OR (kind IN ('logo', 'favicon', 'mark') AND byte_size > 0 AND byte_size <= 524288)
    );

DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'appearance_versions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%reason%'
  LOOP
    EXECUTE format('ALTER TABLE appearance_versions DROP CONSTRAINT %I', con.conname);
  END LOOP;
END $$;

ALTER TABLE appearance_versions
  ADD CONSTRAINT appearance_versions_reason_v2_check
    CHECK (reason IN ('save', 'revert', 'reset', 'advanced-save', 'safe-disable'));
