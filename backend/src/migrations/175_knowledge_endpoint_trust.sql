-- 175_knowledge_endpoint_trust.sql — the per-Service pinned trust dial for a
-- private knowledge source (the D1 container-profile design, slice D1-d:
-- choice C5, owner ruling E500). Reserved in backend/src/migrations/RESERVED in
-- the same commit, the next free number after 174.
--
-- Three columns on services, two named CHECKs, one trigger. One implicit
-- transaction, no COMMIT. Replay-safe: re-running this file against a database
-- that already has it changes nothing (ADD COLUMN IF NOT EXISTS, constraints
-- added only when absent by name, CREATE OR REPLACE FUNCTION, the trigger
-- dropped and re-created). database/init.sql is untouched. Every existing row
-- keeps knowledge_endpoint_trust = 'default', so every Service registered
-- before this migration dials exactly as before.
--
--   knowledge_endpoint_trust             'default': the core dials through
--                                        Node's default trust store, as
--                                        before. 'pinned': the core trusts
--                                        exactly the one certificate below
--                                        and nothing else.
--   knowledge_endpoint_certificate_pem   the endpoint's certificate, one PEM
--                                        block, recorded by the registration
--                                        act (bundle format /2) and changed
--                                        only by the "Replace endpoint
--                                        certificate" act.
--   knowledge_endpoint_certificate_sha256
--                                        the sha256 of that certificate's DER
--                                        bytes, 64 lower-case hex digits. The
--                                        dial refuses a peer whose certificate
--                                        has any other fingerprint.
--
-- A Service is pinned for its whole life: the trigger refuses any update that
-- takes a pinned row back to 'default'. The trust mode is chosen by the row,
-- never by the address the endpoint resolves to. A certificate is public
-- material, never a secret; the channel bearer is still never on the board.
ALTER TABLE services
  ADD COLUMN IF NOT EXISTS knowledge_endpoint_trust TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN IF NOT EXISTS knowledge_endpoint_certificate_pem TEXT,
  ADD COLUMN IF NOT EXISTS knowledge_endpoint_certificate_sha256 TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_endpoint_trust_mode'
  ) THEN
    ALTER TABLE services ADD CONSTRAINT knowledge_endpoint_trust_mode
      CHECK (knowledge_endpoint_trust IN ('default', 'pinned'));
  END IF;

  -- A pinned row carries exactly one well-formed certificate and its
  -- fingerprint; a default row carries neither.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'knowledge_endpoint_trust_certificate'
  ) THEN
    ALTER TABLE services ADD CONSTRAINT knowledge_endpoint_trust_certificate
      CHECK (
        (knowledge_endpoint_trust = 'default'
          AND knowledge_endpoint_certificate_pem IS NULL
          AND knowledge_endpoint_certificate_sha256 IS NULL)
        OR (knowledge_endpoint_trust = 'pinned'
          -- IS NOT NULL first: a NULL would make the comparisons below NULL,
          -- and a CHECK that evaluates to NULL passes.
          AND knowledge_endpoint_certificate_pem IS NOT NULL
          AND knowledge_endpoint_certificate_sha256 IS NOT NULL
          AND knowledge_endpoint_certificate_sha256 ~ '^[0-9a-f]{64}$'
          AND knowledge_endpoint_certificate_pem LIKE '-----BEGIN CERTIFICATE-----%'
          AND char_length(knowledge_endpoint_certificate_pem) <= 16384)
      );
  END IF;
END $$;

-- Pinned for its whole life: once a row is pinned, no update takes it back.
CREATE OR REPLACE FUNCTION services_knowledge_endpoint_trust_pinned_for_life()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.knowledge_endpoint_trust = 'pinned' AND NEW.knowledge_endpoint_trust IS DISTINCT FROM 'pinned' THEN
    RAISE EXCEPTION 'knowledge_endpoint_trust_pinned_for_life: a pinned knowledge source stays pinned'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS services_knowledge_endpoint_trust_pinned_for_life ON services;
CREATE TRIGGER services_knowledge_endpoint_trust_pinned_for_life
  BEFORE UPDATE OF knowledge_endpoint_trust ON services
  FOR EACH ROW EXECUTE FUNCTION services_knowledge_endpoint_trust_pinned_for_life();

COMMENT ON COLUMN services.knowledge_endpoint_trust IS
  'D1-d (E500, choice C5): default = Node default trust store; pinned = exactly knowledge_endpoint_certificate_pem. Pinned for life.';
COMMENT ON COLUMN services.knowledge_endpoint_certificate_pem IS
  'D1-d: the one endpoint certificate a pinned knowledge source is trusted by. Public material; changed only by the Replace endpoint certificate act.';
