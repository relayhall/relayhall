-- 4.4 Device Names (E1492/E1493): human-configured device label + OS hostname export toggle on principals
ALTER TABLE principals
  ADD COLUMN IF NOT EXISTS device_name TEXT NULL,
  ADD COLUMN IF NOT EXISTS share_os_hostname BOOLEAN NOT NULL DEFAULT TRUE;

COMMENT ON COLUMN principals.device_name IS
  'Optional human-configured device label (advisory display only, never auth); overrides reported OS hostname.';
COMMENT ON COLUMN principals.share_os_hostname IS
  'When TRUE (default), connector may report OS hostname and telemetry projections fall back to reported hostname when device_name is unset.';
