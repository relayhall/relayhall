-- 174_cli_handoffs.sql — the CLI step-up hand-off substrate (CLI step-up
-- design §7.1 and §8, slice CS-1). Reserved in backend/src/migrations/RESERVED
-- in the same commit.
--
-- WHAT IT HOLDS. Schema only; no route reads or writes it until slice CS-2.
--
--   1. `cli_handoffs`: one row per hand-off. An enabled requester Connector
--      credential starts it (`requested_by_*`), a person approves it in her
--      stored login session (`approver_*`), the program exchanges the code for
--      a one-request act session (`act_token_hash`), and the act's HTTP status
--      and audit row are recorded (`outcome_*`). Codes and tokens are stored as
--      sha256 hashes only. Every expiry is a TIMESTAMPTZ set and compared with
--      the database clock (defaults below use NOW()).
--   2. `step_up_tokens.handoff_id`: binds a step-up to its hand-off. NULL for
--      every existing and every ordinary step-up. The foreign key takes no
--      ON DELETE action, so a hand-off whose step-up rows still exist cannot be
--      deleted out from under them: the CS-2 sweeper removes the expired step-up
--      rows first, and nothing ever unbinds a live token.
--   3. `principal_credentials.cli_handoff_requester_at`: the requester flag an
--      Account sets on one of its own Connector `api_key` credentials. NULL =
--      not enabled (every existing row). Only an `api_key` credential can carry
--      it (CHECK).
--   4. `audit_events`: the closed `auth_method` set (migration 087) gains
--      `cli_session`; three nullable columns: `transport` (`api` | `mcp` |
--      `cli`), `handoff_id`, `requested_by_principal_id`. A `cli_session` row
--      must carry transport `cli`, its hand-off id and its requester (CHECK),
--      and `cli` is only ever a `cli_session` row. Existing rows read NULL in
--      the three columns. `transport` stays NULL until a writer records it:
--      no writer sets it in this slice. `handoff_id` has no foreign key because hand-off
--      rows are swept while the ledger is indefinite.
--
-- REPLAY-SAFE. CREATE TABLE / INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS,
-- and each constraint dropped by name and re-added in the same file, so a
-- second run changes nothing. The 087 CHECK keeps its name
-- (`audit_events_auth_method_check`) and only gains a value, so every existing
-- row still satisfies it. database/init.sql is untouched.

CREATE TABLE IF NOT EXISTS cli_handoffs (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                       TEXT NOT NULL,
  registry_act               TEXT NOT NULL,
  method                     TEXT NOT NULL,
  route                      TEXT NOT NULL,
  body                       JSONB,
  body_sha256                TEXT,
  action                     TEXT,
  target_id                  TEXT,
  code_challenge             TEXT NOT NULL,
  redirect_uri               TEXT,
  pairing_phrase_sha256      TEXT NOT NULL,
  requested_by_principal_id  UUID NOT NULL REFERENCES principals(id),
  requested_by_credential_id UUID NOT NULL REFERENCES principal_credentials(id),
  requester_account_id       UUID NOT NULL REFERENCES principals(id),
  ip                         INET,
  user_agent                 TEXT,
  client_label               TEXT,
  client_version             TEXT,
  state                      TEXT NOT NULL DEFAULT 'pending',
  approver_principal_id      UUID REFERENCES principals(id),
  approver_session_id        UUID REFERENCES auth_sessions(id),
  code_hash                  TEXT,
  act_token_hash             TEXT,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '5 minutes',
  approved_at                TIMESTAMPTZ,
  code_expires_at            TIMESTAMPTZ,
  closed_at                  TIMESTAMPTZ,
  exchanged_at               TIMESTAMPTZ,
  act_expires_at             TIMESTAMPTZ,
  used_at                    TIMESTAMPTZ,
  outcome_status             INTEGER,
  outcome_audit_id           UUID
);

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_kind_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_kind_check
  CHECK (kind IN ('act', 'read'));

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_state_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_state_check
  CHECK (state IN ('pending', 'approved', 'closed', 'exchanged', 'used'));

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_method_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_method_check
  CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE'));

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_registry_act_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_registry_act_check
  CHECK (registry_act ~ '^[a-z][a-z0-9_.-]{2,63}$');

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_route_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_route_check
  CHECK (left(route, 1) = '/' AND char_length(route) <= 512);

-- An act hand-off names its step-up binding and its body digest; a read
-- hand-off (the approvals inbox) has neither a step-up nor a body.
ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_kind_shape;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_kind_shape
  CHECK (
    (kind = 'act' AND action IS NOT NULL AND target_id IS NOT NULL AND body_sha256 IS NOT NULL)
    OR (kind = 'read' AND action IS NULL AND target_id IS NULL AND body IS NULL AND body_sha256 IS NULL)
  );

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_hash_shape;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_hash_shape
  CHECK (
    pairing_phrase_sha256 ~ '^[0-9a-f]{64}$'
    AND (body_sha256 IS NULL OR body_sha256 ~ '^[0-9a-f]{64}$')
    AND (code_hash IS NULL OR code_hash ~ '^[0-9a-f]{64}$')
    AND (act_token_hash IS NULL OR act_token_hash ~ '^[0-9a-f]{64}$')
  );

-- PKCE S256: the challenge is the base64url sha256 of the verifier (43 chars).
ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_code_challenge_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_code_challenge_check
  CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$');

-- Loopback only, on the one callback path (§4.1); NULL = typed-back code.
ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_redirect_uri_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_redirect_uri_check
  CHECK (redirect_uri IS NULL
         OR redirect_uri ~ '^http://(127\.0\.0\.1|\[::1\]):[0-9]{1,5}/relayhall-cli/callback$');

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_display_bounds;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_display_bounds
  CHECK (
    (client_label IS NULL OR char_length(client_label) <= 64)
    AND (client_version IS NULL OR char_length(client_version) <= 64)
    AND (user_agent IS NULL OR char_length(user_agent) <= 512)
  );

ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_outcome_status_check;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_outcome_status_check
  CHECK (outcome_status IS NULL OR outcome_status BETWEEN 100 AND 599);

-- The lifecycle, made unrepresentable when broken: an approved, exchanged or
-- used row always names its approver and the stored session she approved in
-- (§7.1 "NOT NULL once approved"); each later state carries its timestamps.
ALTER TABLE cli_handoffs DROP CONSTRAINT IF EXISTS cli_handoffs_state_shape;
ALTER TABLE cli_handoffs ADD CONSTRAINT cli_handoffs_state_shape
  CHECK (
    (state NOT IN ('approved', 'exchanged', 'used')
      OR (approver_principal_id IS NOT NULL AND approver_session_id IS NOT NULL
          AND approved_at IS NOT NULL AND code_hash IS NOT NULL AND code_expires_at IS NOT NULL))
    AND (state NOT IN ('exchanged', 'used')
      OR (exchanged_at IS NOT NULL AND act_token_hash IS NOT NULL AND act_expires_at IS NOT NULL))
    AND (state <> 'used' OR used_at IS NOT NULL)
    AND (state <> 'closed' OR closed_at IS NOT NULL)
  );

CREATE UNIQUE INDEX IF NOT EXISTS ux_cli_handoffs_code_hash
  ON cli_handoffs (code_hash) WHERE code_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_cli_handoffs_act_token_hash
  ON cli_handoffs (act_token_hash) WHERE act_token_hash IS NOT NULL;
-- "At most 5 pending per requester Account" (§9.1) and the sweeper's walk.
CREATE INDEX IF NOT EXISTS ix_cli_handoffs_pending_requester
  ON cli_handoffs (requester_account_id) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS ix_cli_handoffs_state_expiry
  ON cli_handoffs (state, expires_at);

COMMENT ON TABLE cli_handoffs IS
  'CLI step-up hand-offs (CLI step-up design 7.1): a requester Connector asks, a person approves in a stored login session with a fresh step-up, the program performs exactly one bound request. Codes and tokens are sha256 hashes only; expiries use the database clock.';
COMMENT ON COLUMN cli_handoffs.body IS
  'The final stored request body (after browser amendments), purged 10 minutes after close; body_sha256 is its canonical (JCS) digest without stepUpToken.';
COMMENT ON COLUMN cli_handoffs.requested_by_credential_id IS
  'The server-verified requester credential, recorded as who asked, never as authority: its scopes never enter the act.';

-- ── step_up_tokens: the hand-off binding (§4.4 item 5) ───────────────────
ALTER TABLE step_up_tokens ADD COLUMN IF NOT EXISTS handoff_id UUID;
ALTER TABLE step_up_tokens DROP CONSTRAINT IF EXISTS step_up_tokens_handoff_id_fkey;
ALTER TABLE step_up_tokens ADD CONSTRAINT step_up_tokens_handoff_id_fkey
  FOREIGN KEY (handoff_id) REFERENCES cli_handoffs(id);
CREATE INDEX IF NOT EXISTS ix_step_up_tokens_handoff
  ON step_up_tokens (handoff_id) WHERE handoff_id IS NOT NULL;

COMMENT ON COLUMN step_up_tokens.handoff_id IS
  'CLI step-up 4.4: the hand-off this step-up is bound to; NULL for every ordinary step-up.';

-- ── principal_credentials: the requester flag (C15) ──────────────────────
ALTER TABLE principal_credentials ADD COLUMN IF NOT EXISTS cli_handoff_requester_at TIMESTAMPTZ;
ALTER TABLE principal_credentials DROP CONSTRAINT IF EXISTS pcred_cli_handoff_requester_api_key;
ALTER TABLE principal_credentials ADD CONSTRAINT pcred_cli_handoff_requester_api_key
  CHECK (cli_handoff_requester_at IS NULL OR credential_type = 'api_key');

COMMENT ON COLUMN principal_credentials.cli_handoff_requester_at IS
  'CLI step-up C15: when the owning Account enabled this credential to request CLI hand-offs; NULL = not enabled.';

-- ── audit_events: cli_session and the hand-off columns (§8) ──────────────
ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_auth_method_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_auth_method_check
  CHECK (auth_method IN (
    'local_admin', 'dashboard_jwt', 'principal_api_key', 'legacy_api_key',
    'reports_read_key', 'session', 'system', 'unknown', 'cli_session'
  ));

ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS transport TEXT;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS handoff_id UUID;
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS requested_by_principal_id UUID
  REFERENCES principals(id) ON DELETE SET NULL;

ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_transport_check;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_transport_check
  CHECK (transport IS NULL OR transport IN ('api', 'mcp', 'cli'));

ALTER TABLE audit_events DROP CONSTRAINT IF EXISTS audit_events_cli_session_shape;
ALTER TABLE audit_events ADD CONSTRAINT audit_events_cli_session_shape
  CHECK (
    (auth_method <> 'cli_session'
      OR (transport IS NOT DISTINCT FROM 'cli' AND handoff_id IS NOT NULL AND requested_by_principal_id IS NOT NULL))
    AND (transport IS DISTINCT FROM 'cli' OR auth_method = 'cli_session')
  );
-- `IS [NOT] DISTINCT FROM`, never `=`, on the nullable transport: a NULL
-- comparison makes a CHECK pass, and a cli_session row without a transport
-- must be refused.

COMMENT ON COLUMN audit_events.transport IS
  'CLI step-up 8: api | mcp | cli (cli iff authenticated by a CLI act session); NULL until a writer records the transport (every row written before migration 174, and every row whose writer does not yet set it). Not an authority input.';
COMMENT ON COLUMN audit_events.handoff_id IS
  'CLI step-up 8: the hand-off a row belongs to; no foreign key, because hand-off rows are swept and this ledger is indefinite.';
COMMENT ON COLUMN audit_events.requested_by_principal_id IS
  'CLI step-up 8: the requester of a hand-off act ("performed by the actor, requested by this principal").';
