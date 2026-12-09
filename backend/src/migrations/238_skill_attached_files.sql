-- E1514 (423a35d2): immutable content-addressed files attached to Skill Versions.
-- Preserves 083_skill_version_registry.sql immutability on skill_versions without rewriting rows or views.

CREATE TABLE skill_blobs (
  sha256                   TEXT PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes                    BYTEA NOT NULL,
  byte_size                INTEGER NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
  declared_mime            TEXT NOT NULL CHECK (char_length(declared_mime) BETWEEN 1 AND 128),
  uploaded_by_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ix_skill_blobs_uploader_created
  ON skill_blobs (uploaded_by_principal_id, created_at DESC);

CREATE TABLE skill_version_files (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_version_id UUID NOT NULL REFERENCES skill_versions(id) ON DELETE RESTRICT,
  rel_path         TEXT NOT NULL CHECK (char_length(rel_path) BETWEEN 1 AND 240 AND octet_length(rel_path) <= 240),
  blob_sha256      TEXT NOT NULL REFERENCES skill_blobs(sha256) ON DELETE RESTRICT,
  executable       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (skill_version_id, rel_path)
);

CREATE UNIQUE INDEX ux_skill_version_files_lower_path
  ON skill_version_files (skill_version_id, lower(rel_path));

CREATE INDEX ix_skill_version_files_blob
  ON skill_version_files (blob_sha256);

CREATE TRIGGER skill_version_files_immutable
BEFORE UPDATE OR DELETE ON skill_version_files
FOR EACH ROW EXECUTE FUNCTION relayhall_reject_skill_version_mutation();

CREATE TABLE skill_version_bundles (
  skill_version_id UUID PRIMARY KEY REFERENCES skill_versions(id) ON DELETE RESTRICT,
  bundle_sha256    TEXT NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  file_count       INTEGER NOT NULL DEFAULT 0 CHECK (file_count >= 0 AND file_count <= 32),
  total_file_bytes BIGINT NOT NULL DEFAULT 0 CHECK (total_file_bytes >= 0 AND total_file_bytes <= 8388608),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER skill_version_bundles_immutable
BEFORE UPDATE OR DELETE ON skill_version_bundles
FOR EACH ROW EXECUTE FUNCTION relayhall_reject_skill_version_mutation();

INSERT INTO skill_version_bundles (skill_version_id, bundle_sha256, file_count, total_file_bytes, created_at)
SELECT
  v.id,
  encode(
    digest(
      'relayhall-skill-bundle/v1' || E'\n' ||
      'SKILL.md ' || v.content_sha256 || ' ' || octet_length(convert_to(v.skill_md, 'UTF8'))::text || E'\n',
      'sha256'
    ),
    'hex'
  ),
  0,
  0,
  v.created_at
FROM skill_versions v
ON CONFLICT (skill_version_id) DO NOTHING;

COMMENT ON TABLE skill_blobs IS
  'Content-addressed binary/text blobs attached to Skill Versions (<= 2 MiB each)';
COMMENT ON TABLE skill_version_files IS
  'Append-only per-Version relative path -> skill_blobs manifest';
COMMENT ON TABLE skill_version_bundles IS
  'Append-only deterministic bundle_sha256 digest covering SKILL.md and sorted attached files';
