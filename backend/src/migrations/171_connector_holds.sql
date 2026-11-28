-- 171_connector_holds.sql — the core hold switch per connector (the Budgets
-- design, ratified by owner ruling E492, sections 3.1, 3.2 and 9, slice H1).
-- Reserved in backend/src/migrations/RESERVED in the same commit.
--
-- Three tables, one implicit transaction, no COMMIT. Every statement is
-- replay-safe: re-running this file against a database that already has it
-- changes nothing (CREATE ... IF NOT EXISTS, constraints named inline).
-- database/init.sql is untouched. The core never computes a budget: a hold is
-- opened and cleared by its holder and lifted by a person (release).
--
-- ── 1. connector_holds (design 3.1) ──
--
-- One row per hold. At most one OPEN row (closed_at IS NULL) per (connector,
-- holder), so two holders can each hold one connector; the connector is held
-- while any open row is in force (expires_at absent or in the future, read
-- against the DATABASE clock). `account_id` is the connector's owning Account,
-- the reader of the Action Center item and the Timeline beside administrators.
--
--   holder_kind    plugin (an Account's hold Connector, slice H2) | account
--                  (the owning Account's own login session) | administrator
--   reason_code    a short machine code (a budget's slug), never free text
--   reason_text    the short human reason (the budget's name and numbers)
--   agents_only    hold only the Connector's Agents, not its own token (C12)
--   closed_how     reset | budget-removed (the holder's own clear) |
--                  released (a person, section 3.2) | expired (found past
--                  its expiry when the holder sets again)
CREATE TABLE IF NOT EXISTS connector_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connector_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  holder_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  holder_kind TEXT NOT NULL
    CONSTRAINT connector_holds_holder_kind CHECK (holder_kind IN ('plugin', 'account', 'administrator')),
  reason_code TEXT NOT NULL
    CONSTRAINT connector_holds_reason_code CHECK (reason_code ~ '^[a-z][a-z0-9-]{0,63}$'),
  reason_text TEXT NOT NULL
    CONSTRAINT connector_holds_reason_text CHECK (char_length(reason_text) BETWEEN 1 AND 300),
  agents_only BOOLEAN NOT NULL DEFAULT FALSE,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  closed_by UUID REFERENCES principals(id) ON DELETE SET NULL,
  closed_how TEXT
    CONSTRAINT connector_holds_closed_how CHECK (closed_how IN ('reset', 'budget-removed', 'released', 'expired')),
  CONSTRAINT connector_holds_closed_pair CHECK ((closed_at IS NULL) = (closed_how IS NULL)),
  CONSTRAINT connector_holds_expiry_after_open CHECK (expires_at IS NULL OR expires_at > opened_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS connector_holds_one_open
  ON connector_holds (connector_id, holder_principal_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS connector_holds_open_connector
  ON connector_holds (connector_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS connector_holds_open_account
  ON connector_holds (account_id) WHERE closed_at IS NULL;

-- ── 2. connector_hold_release_windows (design 3.2) ──
--
-- One row per release, written in the release transaction: who, when, the
-- extra granted and until when. While a window is open, a set by the same
-- holder on the same connector is refused HOLD_RELEASED_UNTIL unless the
-- holder states a new crossing beyond the extra granted. A hold is released
-- at most once (it closes), hence one window per hold.
CREATE TABLE IF NOT EXISTS connector_hold_release_windows (
  hold_id UUID PRIMARY KEY REFERENCES connector_holds(id) ON DELETE CASCADE,
  connector_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  holder_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  released_by UUID REFERENCES principals(id) ON DELETE SET NULL,
  released_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  extra_share DOUBLE PRECISION
    CONSTRAINT connector_hold_release_windows_extra_share CHECK (extra_share IS NULL OR (extra_share > 0 AND extra_share <= 100)),
  extra_amount DOUBLE PRECISION
    CONSTRAINT connector_hold_release_windows_extra_amount CHECK (extra_amount IS NULL OR extra_amount > 0),
  until_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT connector_hold_release_windows_span
    CHECK (until_at > released_at AND until_at <= released_at + interval '168 hours')
);
CREATE INDEX IF NOT EXISTS connector_hold_release_windows_holder
  ON connector_hold_release_windows (connector_id, holder_principal_id, until_at DESC);

-- ── 3. connector_hold_events (design 3.2, "Visibility": the Timeline) ──
--
-- One row per transition, appended and never updated: set, cleared (the
-- holder's own reset or budget-removed clear), released (a person) and
-- expired. The Timeline reads it as its own arm, keyset (occurred_at, id),
-- shown only to the connector's owning Account and to administrators.
CREATE TABLE IF NOT EXISTS connector_hold_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hold_id UUID NOT NULL REFERENCES connector_holds(id) ON DELETE CASCADE,
  connector_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  event TEXT NOT NULL
    CONSTRAINT connector_hold_events_event CHECK (event IN ('set', 'cleared', 'released', 'expired')),
  reason_code TEXT NOT NULL,
  actor_principal_id UUID REFERENCES principals(id) ON DELETE SET NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS connector_hold_events_keyset ON connector_hold_events (occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS connector_hold_events_connector ON connector_hold_events (connector_id, occurred_at DESC);
