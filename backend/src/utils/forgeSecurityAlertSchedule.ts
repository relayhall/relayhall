/**
 * Scheduled GitHub/Forge security alert intake poller schedule.
 */
import type { IntervalRegistrar } from './orchestrationSchedules';

export const FORGE_SECURITY_ALERT_SWEEP_MS = 60_000;

export interface ForgeSecurityAlertSchedule {
  readonly label: string;
  readonly intervalMs: number;
  readonly run: () => Promise<void>;
}

export interface ForgeSecurityAlertScheduleDependencies {
  pollDueSources: () => Promise<number>;
  onFailure: (context: string, err: unknown) => void;
}

export function forgeSecurityAlertSchedules(
  deps: ForgeSecurityAlertScheduleDependencies,
): ForgeSecurityAlertSchedule[] {
  return [
    {
      label: 'forge security alert intake poll',
      intervalMs: FORGE_SECURITY_ALERT_SWEEP_MS,
      run: async () => { await deps.pollDueSources(); },
    },
  ];
}

export function registerForgeSecurityAlertSchedules(
  deps: ForgeSecurityAlertScheduleDependencies,
  registrar: IntervalRegistrar,
): ForgeSecurityAlertSchedule[] {
  const schedules = forgeSecurityAlertSchedules(deps);
  for (const schedule of schedules) {
    registrar(() => {
      schedule.run().catch((err: unknown) => {
        deps.onFailure(`[Startup] ${schedule.label} failed`, err);
      });
    }, schedule.intervalMs).unref();
  }
  return schedules;
}
