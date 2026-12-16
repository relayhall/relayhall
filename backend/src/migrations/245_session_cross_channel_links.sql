-- 245_session_cross_channel_links.sql — verified cross-channel session binding
-- (Task 89ce8441: Agent Sessions — Connect verified task activity to native model and token usage).
--
-- Records ONLY explicit, authenticated prospective bindings between two distinct
-- session triples `(connector_id, product, session_ref)` belonging to the same
-- Account, active Organization root, and Connector. Never written from timing
-- overlap, display name, model, or unverified claims; never fabricated for
-- historical rows. Revocation (`revoked_at`) hides the edge immediately on read
-- and blocks replay of the same attestation.
--
-- Additive and idempotent within one implicit transaction (no BEGIN/COMMIT).

CREATE TABLE IF NOT EXISTS session_cross_channel_links (
  id                     BIGSERIAL PRIMARY KEY,
  account_id             UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  organization_id        UUID REFERENCES principals(id) ON DELETE RESTRICT,
  connector_id           UUID NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  agent_id               UUID REFERENCES principals(id) ON DELETE RESTRICT,
  primary_product        TEXT NOT NULL,
  primary_session_ref    TEXT NOT NULL,
  paired_product         TEXT NOT NULL,
  paired_session_ref     TEXT NOT NULL,
  binding_source         TEXT NOT NULL,
  attestation_hash       TEXT NOT NULL,
  first_linked_at        TIMESTAMPTZ NOT NULL,
  last_linked_at         TIMESTAMPTZ NOT NULL,
  revoked_at             TIMESTAMPTZ,
  revoked_by             UUID REFERENCES principals(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sccl_products_distinct CHECK (primary_product <> paired_product),
  CONSTRAINT sccl_canonical_order CHECK (
    primary_product COLLATE "C" < paired_product COLLATE "C"
    OR (primary_product = paired_product AND primary_session_ref COLLATE "C" < paired_session_ref COLLATE "C")
  ),
  CONSTRAINT sccl_primary_product_shape CHECK (primary_product ~ '^[a-z][a-z0-9._-]{0,63}$'),
  CONSTRAINT sccl_paired_product_shape CHECK (paired_product ~ '^[a-z][a-z0-9._-]{0,63}$'),
  CONSTRAINT sccl_primary_ref_shape CHECK (primary_session_ref ~ '^rhp_[A-Za-z0-9_-]{27}$'),
  CONSTRAINT sccl_paired_ref_shape CHECK (paired_session_ref ~ '^rhp_[A-Za-z0-9_-]{27}$'),
  CONSTRAINT sccl_binding_source_check
    CHECK (binding_source IN ('mcp_bootstrap_attestation', 'envelope_pair_attestation', 'operator_verified')),
  CONSTRAINT sccl_attestation_hash_shape CHECK (attestation_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT sccl_linked_order CHECK (first_linked_at <= last_linked_at),
  CONSTRAINT sccl_unique UNIQUE (account_id, connector_id, primary_product, primary_session_ref, paired_product, paired_session_ref)
);

CREATE INDEX IF NOT EXISTS idx_sccl_primary_active
  ON session_cross_channel_links (account_id, connector_id, primary_product, primary_session_ref)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sccl_paired_active
  ON session_cross_channel_links (account_id, connector_id, paired_product, paired_session_ref)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sccl_retention
  ON session_cross_channel_links (last_linked_at);

COMMENT ON TABLE session_cross_channel_links IS
  'Task 89ce8441: Verified prospective cross-channel bindings between distinct session triples under the same Account, Organization, and Connector. Supports one-to-many and many-to-one without double-counting tokens or conflating Board MCP activity with native reporting.';
