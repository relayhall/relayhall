ALTER TABLE notification_action_seen
  ADD COLUMN IF NOT EXISTS adjust_holder_digests bytea;
