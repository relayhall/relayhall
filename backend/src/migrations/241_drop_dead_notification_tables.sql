-- Migration 241: Drop unused notification tables (card 2085231 / E1546 M1).
--
-- Retires notification_reads (superseded by notification_read_marks and
-- notification_action_seen) and journal_run_notifications (legacy 046
-- table with zero readers or writers).
-- Live notification tables (task_notification_deliveries,
-- notification_read_marks, notification_action_seen, notification_endpoints,
-- notification_dispatch_rate) remain untouched.
--
-- No CASCADE: an unexpected dependent view or FK must fail fast.

DROP TABLE IF EXISTS notification_reads;
DROP TABLE IF EXISTS journal_run_notifications;
