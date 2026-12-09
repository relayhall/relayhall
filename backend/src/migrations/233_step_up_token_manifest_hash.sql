-- 233_step_up_token_manifest_hash.sql — each batch-approved decision names its
-- batch (cards aa3f2a58 and 86bdd138, owner ruling E1425; My requests and bulk
-- approval design v0.2, Change 2, open question D3: a migration, not a join on
-- token_id). Reserved in backend/src/migrations/RESERVED in the same commit.
--
-- One change, one implicit transaction, no COMMIT, replay-safe: re-running this
-- file against a database that already has it changes nothing. Additive only:
-- one nullable column and one CHECK; no row is rewritten, and every existing
-- token (interactive, grace, or a batch token minted before this file) keeps
-- `manifest_hash` NULL, which the CHECK admits.
--
-- `manifest_hash` is the sha256 (lower-case hex) of the manifest one batch
-- sign-in was bound to: the reviewed set of approval ids, each with the digest
-- of the request as shown. Only the batch mint writes it, on every token of
-- that sign-in; the consumer returns it in the step-up evidence, so every
-- `approval.approve` audit row and `approval.approved` event of a batch item
-- names its batch on its own row. No other provenance may carry one.
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS manifest_hash TEXT;

ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_manifest_hash_batch;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_manifest_hash_batch
  CHECK (manifest_hash IS NULL OR (provenance = 'batch' AND manifest_hash ~ '^[0-9a-f]{64}$'));

COMMENT ON COLUMN step_up_tokens.manifest_hash IS
  'E1425 (design v0.2 D3): the sha256 hex of the manifest a batch sign-in was bound to, written by the batch mint on each of its tokens and returned in the step-up evidence as manifestHash. NULL on every other row.';
