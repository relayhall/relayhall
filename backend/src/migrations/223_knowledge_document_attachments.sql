-- ATT-B3 (9b30eb36, design ATTACHMENTS-DIGESTION §4-5):
-- Task Reference kind 'knowledge-document' and Project Resource kind 'document'.
-- The core stores ONLY server-side document address tuples (source id,
-- descriptor version, compartment id, ref) and zero content-derived fields:
-- no filename, no sha256, no media type, no file path, and no raw address
-- ever returned by a read. Every read goes through the shared serializer.

ALTER TABLE task_references
  ADD COLUMN IF NOT EXISTS document_source_id UUID REFERENCES services(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS document_descriptor_version INTEGER,
  ADD COLUMN IF NOT EXISTS document_compartment_id TEXT,
  ADD COLUMN IF NOT EXISTS document_ref TEXT;

DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = 'task_references'
       AND c.contype = 'c'
       AND (
         c.conname IN ('task_references_kind_check', 'task_references_check', 'task_references_target_or_document_check')
         OR pg_get_constraintdef(c.oid) LIKE '%repository%'
         OR pg_get_constraintdef(c.oid) LIKE '%target_id IS NOT NULL OR NULLIF%'
       )
  LOOP
    EXECUTE format('ALTER TABLE task_references DROP CONSTRAINT IF EXISTS %I', con.conname);
  END LOOP;
END $$;

ALTER TABLE task_references
  ADD CONSTRAINT task_references_kind_check CHECK (
    kind IN ('repository','environment','workspace','reference','report','task','skill','phase','session','knowledge-document')
    OR kind ~ '^plugin:[a-z0-9][a-z0-9._-]{1,63}:[a-z0-9][a-z0-9._-]{1,63}$'
  ),
  ADD CONSTRAINT task_references_target_or_document_check CHECK (
    (
      kind <> 'knowledge-document'
      AND (target_id IS NOT NULL OR NULLIF(target_uri, '') IS NOT NULL)
      AND document_source_id IS NULL
      AND document_descriptor_version IS NULL
      AND document_compartment_id IS NULL
      AND document_ref IS NULL
    )
    OR (
      kind = 'knowledge-document'
      AND target_id IS NULL
      AND target_uri IS NULL
      AND label = ''
      AND metadata = '{}'::jsonb
      AND document_source_id IS NOT NULL
      AND document_descriptor_version IS NOT NULL
      AND document_compartment_id IS NOT NULL
      AND document_ref IS NOT NULL
    )
  );

ALTER TABLE project_resources
  ADD COLUMN IF NOT EXISTS document_source_id UUID REFERENCES services(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS document_descriptor_version INTEGER,
  ADD COLUMN IF NOT EXISTS document_compartment_id TEXT,
  ADD COLUMN IF NOT EXISTS document_ref TEXT;

ALTER TABLE project_resources DROP CONSTRAINT IF EXISTS project_resources_kind_check;
ALTER TABLE project_resources DROP CONSTRAINT IF EXISTS project_resources_workspace_installation_only;
ALTER TABLE project_resources DROP CONSTRAINT IF EXISTS project_resources_document_shape;

ALTER TABLE project_resources
  ADD CONSTRAINT project_resources_kind_check CHECK (
    kind IN ('repository', 'environment', 'workspace', 'reference', 'document')
  ),
  ADD CONSTRAINT project_resources_workspace_installation_only CHECK (
    NOT (kind IN ('workspace', 'document') AND export_policy = 'portable')
  ),
  ADD CONSTRAINT project_resources_document_shape CHECK (
    (
      kind <> 'document'
      AND document_source_id IS NULL
      AND document_descriptor_version IS NULL
      AND document_compartment_id IS NULL
      AND document_ref IS NULL
    )
    OR (
      kind = 'document'
      AND name = ('document:' || id::text)
      AND normalized_name = ('document:' || id::text)
      AND description IS NULL
      AND details = '{}'::jsonb
      AND document_source_id IS NOT NULL
      AND document_descriptor_version IS NOT NULL
      AND document_compartment_id IS NOT NULL
      AND document_ref IS NOT NULL
    )
  );
