-- Per-Account plugin usage preferences (sidebar account selection and
-- reversible shared-account deduplication for usage-limits).
-- Owned by the Account (account_principal_id); strictly isolated per Account.
CREATE TABLE IF NOT EXISTS plugin_usage_preferences (
  plugin_name TEXT NOT NULL CHECK (plugin_name ~ '^[a-z][a-z0-9-]{1,63}$'),
  account_principal_id UUID NOT NULL REFERENCES principals(id) ON DELETE CASCADE,
  preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
  version INTEGER NOT NULL DEFAULT 1 CONSTRAINT plugin_usage_preferences_version CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT plugin_usage_preferences_object CHECK (jsonb_typeof(preferences) = 'object'),
  CONSTRAINT plugin_usage_preferences_pkey PRIMARY KEY (plugin_name, account_principal_id)
);
