-- 204_step_up_token_provenance.sql — the step-up grace window and batch
-- approval (card 0ea090b2; design W95 v1.4 section 8.1, ratified by owner
-- ruling E988). Reserved in backend/src/migrations/RESERVED in the same commit
-- (ruling 0464ad54 section 2).
--
-- One change, one implicit transaction, no COMMIT, replay-safe: re-running this
-- file against a database that already has it changes nothing. Additive only:
-- the one NOT NULL column has a constant default, which PostgreSQL 11 and later
-- add without rewriting the table; every other column is nullable; no row is
-- rewritten and no existing token changes meaning (each reads `interactive`).
--
-- ── step_up_tokens: where a token came from ──
--
-- `provenance` says how a step-up row was minted:
--   * `interactive` — the person proved herself again (a password re-entry or a
--     fresh Identity-provider sign-in). Every row minted before this file.
--   * `grace` — derived, without a new sign-in, from an interactive
--     `approval.decide` sign-in of the same Account in the same stored login
--     session within 120 seconds of it (design section 3.1, G1-G11).
--   * `batch` — one of at most 10 tokens minted by one fresh sign-in for the
--     approvals she reviewed in full before it (design section 4.4).
-- Only an `interactive` row with no hand-off can anchor a grace window, and a
-- CLI hand-off spends only `interactive` rows, so grace never chains.
--
-- `authenticated_at` is the sign-in instant itself (an SSO `auth_time` capped by
-- the server's proof instant, or the database clock of the verifying password
-- request); a derived row copies its anchor's, and its `expires_at` is computed
-- in SQL from it. `source_token_id` names the anchor of a grace row. It has NO
-- foreign key on purpose: the hand-off sweeper's `DELETE FROM step_up_tokens`
-- must never be blocked by a referencing row (and an anchor is never a
-- hand-off token). `session_id`, `device_key` and `shown_digest` are the
-- binding facts the consumer re-checks on its own row: the stored login
-- session, the best-effort device tripwire, and the digest of the approval as
-- she saw it.
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS provenance TEXT NOT NULL DEFAULT 'interactive';
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS authenticated_at TIMESTAMPTZ;
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS source_token_id UUID;
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS session_id UUID;
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS device_key TEXT;
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS shown_digest TEXT;

ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_provenance_known;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_provenance_known
  CHECK (provenance IN ('interactive', 'grace', 'batch'));

ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_derived_authenticated_at;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_derived_authenticated_at
  CHECK (provenance = 'interactive' OR authenticated_at IS NOT NULL);

ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_grace_source;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_grace_source
  CHECK ((provenance = 'grace') = (source_token_id IS NOT NULL));

ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_derived_shown_digest;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_derived_shown_digest
  CHECK (provenance = 'interactive' OR shown_digest IS NOT NULL);

ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_shown_digest_hex;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_shown_digest_hex
  CHECK (shown_digest IS NULL OR shown_digest ~ '^[0-9a-f]{64}$');

ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_device_key_hex;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_device_key_hex
  CHECK (device_key IS NULL OR device_key ~ '^[0-9a-f]{64}$');

-- The anchor lookup (design G2, G3): the newest interactive approval.decide
-- sign-in of this Account in this session that carries its sign-in instant.
CREATE INDEX IF NOT EXISTS ix_step_up_tokens_grace_anchor
  ON step_up_tokens (principal_id, session_id, authenticated_at DESC)
  WHERE provenance = 'interactive' AND handoff_id IS NULL
    AND authenticated_at IS NOT NULL AND action = 'approval.decide';

COMMENT ON COLUMN step_up_tokens.provenance IS
  'W95 (E988): interactive = a fresh sign-in; grace = derived from an interactive approval.decide sign-in of the same Account and session within 120 s of it; batch = one of at most 10 tokens one fresh sign-in minted for approvals reviewed in full. Only interactive rows with no hand-off anchor grace; a CLI hand-off spends interactive rows only.';
COMMENT ON COLUMN step_up_tokens.authenticated_at IS
  'W95 (E988): the sign-in instant (SSO auth_time capped by the proof instant, or the password verify instant). Required on derived rows; a derived expires_at is computed in SQL from it.';
COMMENT ON COLUMN step_up_tokens.source_token_id IS
  'W95 (E988): the interactive anchor of a grace row. Deliberately no foreign key, so the hand-off sweeper delete is never blocked.';

-- ── sso_authentication_requests: the proven sign-in instant ──
--
-- The callback that proves a step-up stores the ID token's `auth_time` capped
-- by the server's own clock, so the anchor can count 120 seconds from the
-- sign-in itself rather than from the later collect.
ALTER TABLE sso_authentication_requests ADD COLUMN IF NOT EXISTS step_up_auth_time TIMESTAMPTZ;

COMMENT ON COLUMN sso_authentication_requests.step_up_auth_time IS
  'W95 (E988): least(to_timestamp(auth_time), now()) of the proving callback; the anchor of a grace window counts from it.';
