/**
 * The retention of the quota observations (the Budgets design, ratified by
 * owner ruling E492, section 3.3 and N7; slice H2): configurable, default 40
 * days so a monthly budget period is covered. Read once at module load with
 * the telemetry plane's parser: an ABSENT variable selects the default, a
 * present-but-invalid one refuses to boot rather than quietly keeping a
 * different number of days than the deployment was told.
 */
import { parseRetentionDays } from './telemetryRetention';

export const USAGE_QUOTA_OBSERVATION_RETENTION_DAYS_DEFAULT = 40;
export const USAGE_QUOTA_OBSERVATION_RETENTION_VARIABLE = 'RELAYHALL_USAGE_QUOTA_RETENTION_DAYS';

const retentionDays = parseRetentionDays(
  USAGE_QUOTA_OBSERVATION_RETENTION_VARIABLE,
  process.env[USAGE_QUOTA_OBSERVATION_RETENTION_VARIABLE],
  USAGE_QUOTA_OBSERVATION_RETENTION_DAYS_DEFAULT,
);

/** Quota observations older than this many days are pruned by the hourly retention tick. */
export function usageQuotaObservationRetentionDays(): number {
  return retentionDays;
}
