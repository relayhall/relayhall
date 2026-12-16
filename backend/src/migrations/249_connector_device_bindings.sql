-- 249_connector_device_bindings.sql — Task e40a192e:
-- Verified device identity, owner-confirmed bindings, per-account/per-organization
-- connector inventory, explicit lifecycle state transitions, and fail-closed
-- delivery receipts.
--
-- IMPORTANT (C3): NO automatic migration of existing bindings. Existing live
-- registrations remain unbound until explicitly reconciled and confirmed by
-- their owner.

ALTER TABLE services
  ADD COLUMN IF NOT EXISTS organization_key TEXT NOT NULL DEFAULT 'default'
    CHECK (char_length(btrim(organization_key)) BETWEEN 1 AND 128);

ALTER TABLE connector_pairing_reservations
  ADD COLUMN IF NOT EXISTS device_fingerprint_sha256 TEXT NULL
    CHECK (device_fingerprint_sha256 IS NULL OR device_fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS device_public_key_sha256 TEXT NULL
    CHECK (device_public_key_sha256 IS NULL OR device_public_key_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS organization_key TEXT NOT NULL DEFAULT 'default'
    CHECK (char_length(btrim(organization_key)) BETWEEN 1 AND 128);

CREATE TABLE IF NOT EXISTS connector_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_account_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  organization_key TEXT NOT NULL DEFAULT 'default'
    CHECK (char_length(btrim(organization_key)) BETWEEN 1 AND 128),
  device_fingerprint_sha256 TEXT NOT NULL
    CHECK (device_fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  device_public_key_sha256 TEXT NULL
    CHECK (device_public_key_sha256 IS NULL OR device_public_key_sha256 ~ '^[0-9a-f]{64}$'),
  display_alias TEXT NOT NULL
    CHECK (char_length(btrim(display_alias)) BETWEEN 1 AND 128),
  platform TEXT NULL CHECK (platform IS NULL OR char_length(platform) <= 64),
  client_version TEXT NULL CHECK (client_version IS NULL OR char_length(client_version) <= 64),
  install_epoch INTEGER NOT NULL DEFAULT 1 CHECK (install_epoch >= 1),
  availability TEXT NOT NULL DEFAULT 'unknown'
    CHECK (availability IN ('online', 'offline', 'unknown')),
  last_contact_at TIMESTAMPTZ NULL,
  last_report_at TIMESTAMPTZ NULL,
  lost_at TIMESTAMPTZ NULL,
  retired_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_connector_devices_active_fp
  ON connector_devices (owner_account_id, lower(organization_key), device_fingerprint_sha256)
  WHERE retired_at IS NULL;

CREATE INDEX IF NOT EXISTS ix_connector_devices_owner_org
  ON connector_devices (owner_account_id, lower(organization_key));

CREATE TABLE IF NOT EXISTS connector_device_bindings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id UUID NULL REFERENCES services(id) ON DELETE CASCADE,
  connector_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  device_id UUID NULL REFERENCES connector_devices(id) ON DELETE RESTRICT,
  owner_account_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  organization_key TEXT NOT NULL DEFAULT 'default'
    CHECK (char_length(btrim(organization_key)) BETWEEN 1 AND 128),
  binding_state TEXT NOT NULL
    CHECK (
      binding_state IN (
        'confirmed',
        'pending_confirmation',
        'unknown',
        'stale',
        'conflicting',
        'revoked',
        'lost',
        'retired'
      )
    ),
  confirmed_at TIMESTAMPTZ NULL,
  confirmed_by_principal_id UUID NULL REFERENCES principals(id),
  binding_generation INTEGER NOT NULL DEFAULT 1 CHECK (binding_generation >= 1),
  enabled_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
  adapter_qualification TEXT NOT NULL DEFAULT 'manual_only'
    CHECK (adapter_qualification IN ('qualified', 'manual_only', 'notification_only', 'unsupported')),
  working_location TEXT NULL CHECK (working_location IS NULL OR char_length(working_location) <= 256),
  conflict_reason TEXT NULL CHECK (conflict_reason IS NULL OR char_length(conflict_reason) <= 512),
  stale_reason TEXT NULL CHECK (stale_reason IS NULL OR char_length(stale_reason) <= 512),
  revoked_at TIMESTAMPTZ NULL,
  revoked_reason TEXT NULL CHECK (revoked_reason IS NULL OR char_length(revoked_reason) <= 256),
  replaced_by_binding_id UUID NULL REFERENCES connector_device_bindings(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_cdb_active_connector
  ON connector_device_bindings (connector_principal_id)
  WHERE binding_state IN ('confirmed', 'pending_confirmation', 'stale', 'conflicting')
    AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS ix_cdb_owner_org
  ON connector_device_bindings (owner_account_id, lower(organization_key), binding_state);

CREATE INDEX IF NOT EXISTS ix_cdb_device
  ON connector_device_bindings (device_id);

CREATE TABLE IF NOT EXISTS connector_device_delivery_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_kind TEXT NOT NULL
    CHECK (delivery_kind IN ('test_event', 'task_wake', 'task_webhook')),
  task_id UUID NULL REFERENCES tasks(id) ON DELETE SET NULL,
  service_id UUID NULL REFERENCES services(id) ON DELETE SET NULL,
  connector_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  target_device_id UUID NULL REFERENCES connector_devices(id) ON DELETE SET NULL,
  binding_id UUID NULL REFERENCES connector_device_bindings(id) ON DELETE SET NULL,
  organization_key TEXT NOT NULL DEFAULT 'default'
    CHECK (char_length(btrim(organization_key)) BETWEEN 1 AND 128),
  provider_name TEXT NOT NULL CHECK (char_length(btrim(provider_name)) BETWEEN 1 AND 128),
  channel TEXT NOT NULL
    CHECK (channel IN ('wake_ws', 'webhook', 'poll', 'test_channel', 'none')),
  outcome TEXT NOT NULL
    CHECK (
      outcome IN (
        'delivered',
        'refused',
        'offline',
        'stale',
        'conflicting',
        'unknown',
        'revoked',
        'lost',
        'retired',
        'unconfirmed',
        'draft_connector'
      )
    ),
  reason_code TEXT NULL CHECK (reason_code IS NULL OR char_length(reason_code) <= 128),
  failover_attempted BOOLEAN NOT NULL DEFAULT FALSE CHECK (failover_attempted = FALSE),
  initiated_by_principal_id UUID NULL REFERENCES principals(id),
  acknowledged_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_cddr_connector_created
  ON connector_device_delivery_receipts (connector_principal_id, created_at DESC);

CREATE INDEX IF NOT EXISTS ix_cddr_device_created
  ON connector_device_delivery_receipts (target_device_id, created_at DESC);
