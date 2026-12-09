-- Migration 230: Connector option lifecycle (card e8abb985), slice OL-3.
-- Widens the per-caller SEEN mark of the Action Center to the new item kind
-- `adjust` ("Needs adjustment"). Strictly additive: every existing key stays
-- valid; no row is written or rewritten. Replay-safe.
ALTER TABLE notification_action_seen
  DROP CONSTRAINT IF EXISTS notification_action_seen_item_key_shape;
ALTER TABLE notification_action_seen
  ADD CONSTRAINT notification_action_seen_item_key_shape CHECK (
    item_key ~ '^(decision|verify|stuck|skill|adjust):[0-9A-Za-z._-]{1,128}$'
  );
