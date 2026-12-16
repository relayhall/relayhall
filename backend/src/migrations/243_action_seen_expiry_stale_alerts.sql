-- Migration 243: F6 Credential-Expiry & Stale-Connector Telemetry Alerts (card 125fbef7 / E1546 M3).
--
-- 1. Widens `notification_action_seen_item_key_shape` CHECK constraint on
--    `notification_action_seen` to permit `credential_expiry:<id>` and
--    `connector_stale:<id>` Action Center seen marks.
-- 2. Adds `principals.stale_alert_muted` (default FALSE) so owners can mute
--    stale-telemetry alerts per Connector (Q2).
--
-- Strictly additive and replay-safe on both fresh installs and databases that
-- already executed 244..252.

ALTER TABLE notification_action_seen
  DROP CONSTRAINT IF EXISTS notification_action_seen_item_key_shape;

ALTER TABLE notification_action_seen
  ADD CONSTRAINT notification_action_seen_item_key_shape CHECK (
    item_key ~ '^(decision|verify|stuck|skill|adjust|credential_expiry|connector_stale):[0-9A-Za-z._-]{1,128}$'
  );

ALTER TABLE principals
  ADD COLUMN IF NOT EXISTS stale_alert_muted BOOLEAN NOT NULL DEFAULT FALSE;
