import { Request, Response } from 'express';
import { pool } from '../db/connection';
import { checkSchemaConsistency } from '../db/migrate';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { taskOrchestrationService } from '../services/TaskOrchestrationService';
import { isGatewayBorderEnabled, runGatewaySignatureCanary } from '../services/gateway/GatewaySecurity';

export const READINESS_DB_TIMEOUT_MS = 2_000;
export const STRICT_SCHEMA_CACHE_TTL_MS = 5_000;

let serverDraining = false;

export function setServerDraining(draining: boolean = true): void {
  serverDraining = draining;
}

export function isServerDraining(): boolean {
  return serverDraining;
}

interface SchemaCheckOutcome {
  ok: boolean;
  errorId?: string;
}

interface SchemaCacheEntry extends SchemaCheckOutcome {
  checkedAt: number;
}

let defaultSchemaCache: SchemaCacheEntry | null = null;
let defaultSchemaCheckInFlight: Promise<SchemaCheckOutcome> | null = null;

export function resetReadinessStateForTest(): void {
  serverDraining = false;
  defaultSchemaCache = null;
  defaultSchemaCheckInFlight = null;
}

/**
 * GET /livez — unauthenticated synchronous Kubernetes liveness probe.
 * Touches zero database connections so a transient PG failover never
 * triggers kubelet pod restarts.
 */
export function livezHandler(_req: Request, res: Response): void {
  res.status(200).json({ alive: true });
}

export interface ReadinessHandlerDeps {
  isDraining?: () => boolean;
  queryDb?: () => Promise<unknown>;
  checkSchema?: () => Promise<string[]>;
  isStrictSchemaEnabled?: () => boolean;
  now?: () => number;
  dbTimeoutMs?: number;
  schemaCacheTtlMs?: number;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createReadinessHandler(deps: ReadinessHandlerDeps = {}) {
  const getDraining = deps.isDraining ?? isServerDraining;
  const runDbCheck = deps.queryDb ?? (() => pool.query('SELECT 1'));
  const runSchemaCheck = deps.checkSchema ?? (() => checkSchemaConsistency());
  const strictSchemaEnabled = deps.isStrictSchemaEnabled ?? (() => process.env.RELAYHALL_STRICT_SCHEMA_READINESS === 'true');
  const now = deps.now ?? (() => Date.now());
  const dbTimeoutMs = deps.dbTimeoutMs ?? READINESS_DB_TIMEOUT_MS;
  const schemaCacheTtlMs = deps.schemaCacheTtlMs ?? STRICT_SCHEMA_CACHE_TTL_MS;

  // Per-handler cache when custom deps are injected; shared module cache for default handler.
  const useSharedCache = !deps.checkSchema && !deps.now && deps.schemaCacheTtlMs === undefined;
  let localSchemaCache: SchemaCacheEntry | null = null;
  let localInFlight: Promise<SchemaCheckOutcome> | null = null;

  async function checkSchemaCached(): Promise<SchemaCheckOutcome> {
    const cache = useSharedCache ? defaultSchemaCache : localSchemaCache;
    const current = now();
    if (cache && current - cache.checkedAt < schemaCacheTtlMs) {
      return { ok: cache.ok, ...(cache.errorId ? { errorId: cache.errorId } : {}) };
    }

    const existingInFlight = useSharedCache ? defaultSchemaCheckInFlight : localInFlight;
    if (existingInFlight) {
      return existingInFlight;
    }

    const run = (async (): Promise<SchemaCheckOutcome> => {
      try {
        const problems = await withTimeout(runSchemaCheck(), dbTimeoutMs, 'Readiness schema check timed out');
        const ok = problems.length === 0;
        const entry: SchemaCacheEntry = { ok, checkedAt: now() };
        if (useSharedCache) {
          defaultSchemaCache = entry;
        } else {
          localSchemaCache = entry;
        }
        return { ok };
      } catch (err) {
        const errorId = logCaughtFailure('[Readiness] strict schema consistency check failed:', err);
        return { ok: false, errorId };
      } finally {
        if (useSharedCache) {
          defaultSchemaCheckInFlight = null;
        } else {
          localInFlight = null;
        }
      }
    })();

    if (useSharedCache) {
      defaultSchemaCheckInFlight = run;
    } else {
      localInFlight = run;
    }
    return run;
  }

  return async function readinessProbeHandler(_req: Request, res: Response): Promise<void> {
    if (getDraining()) {
      res.status(503).json({ status: 'not-ready', ready: false, reason: 'draining' });
      return;
    }

    try {
      await withTimeout(runDbCheck(), dbTimeoutMs, 'Readiness DB check timed out');
    } catch {
      res.status(503).json({ status: 'not-ready', ready: false });
      return;
    }

    if (strictSchemaEnabled()) {
      const schemaOutcome = await checkSchemaCached();
      const schemaOk = schemaOutcome.ok;
      if (!schemaOk) {
        res.status(503).json({
          status: 'not-ready',
          ready: false,
          reason: 'schema-drift',
          ...(schemaOutcome.errorId ? { errorId: schemaOutcome.errorId } : {}),
        });
        return;
      }
    }

    if (isGatewayBorderEnabled()) {
      const canary = runGatewaySignatureCanary();
      if (!canary.ok) {
        res.status(503).json({ status: 'not-ready', ready: false, reason: 'gateway-signature-canary-failed' });
        return;
      }
    }

    res.status(200).json({ status: 'ready', ready: true });
  };
}

/**
 * GET /readiness — Kubernetes readiness probe. Returns 503 immediately on
 * SIGTERM drain, on database failure/timeout, or when
 * `RELAYHALL_STRICT_SCHEMA_READINESS=true` detects unapplied migrations.
 */
export const readinessHandler = createReadinessHandler();

/**
 * GET /health — unauthenticated liveness + database check. Lives in its own
 * module so the catch arm is behaviorally testable without booting the
 * server (review 3db17273 B2). The failure envelope follows the
 * error-envelope discipline (card 49399562): fixed developer-authored
 * message, typed code, correlating errorId — never the driver's text.
 */
export async function healthHandler(_req: Request, res: Response): Promise<void> {
  // Read at call time, never at module evaluation: dotenv loads AFTER this
  // module is imported by server.ts (review 3db17273 r2 B4).
  const NODE_ENV = process.env.NODE_ENV || 'development';
  try {
    const result = await pool.query('SELECT NOW()');
    if (isGatewayBorderEnabled()) {
      const canary = runGatewaySignatureCanary();
      if (!canary.ok) {
        res.status(503).json({
          status: 'unhealthy',
          environment: NODE_ENV,
          timestamp: new Date().toISOString(),
          database: 'connected',
          code: 'GATEWAY_SIGNATURE_CANARY_FAILED',
          error: 'Gateway cryptographic signature canary failed',
        });
        return;
      }
    }
    res.json({
      status: 'healthy',
      environment: NODE_ENV,
      timestamp: new Date().toISOString(),
      database: 'connected',
      db_time: result.rows[0].now
    });
  } catch (error) {
    const errorId = logCaughtFailure('[Health] database check failed:', error);
    res.status(500).json({
      status: 'unhealthy',
      environment: NODE_ENV,
      timestamp: new Date().toISOString(),
      database: 'disconnected',
      code: 'HEALTH_DATABASE_CHECK_FAILED',
      error: 'The database health check failed',
      errorId
    });
  }
}

/**
 * GET /health/orchestration - the EFFECTIVE orchestration configuration of
 * this process (card 590c638a, ruling 4: the reachability check).
 *
 * Why here and not in `/release-manifest.json`: the manifest is a
 * build-provenance document written into the image at build time and served
 * as a static file - it cannot know what the container's environment handed
 * the process. This answer is read back from the configured
 * TaskOrchestrationService, the object the claim path consults, so it is
 * the value that REACHED the process: an environment a compose file never
 * forwarded shows up here as "unlimited" where an operator set a number.
 * The health family is unauthenticated liveness; the values are coarse
 * policy integers, never a secret. No database is touched, so the answer is
 * available in boot-check mode too (`RELAYHALL_BOOT_CHECK_PROBE`).
 */
export function orchestrationConfigurationHandler(_req: Request, res: Response): void {
  res.json({
    status: 'configured',
    source: 'process',
    orchestration: taskOrchestrationService.effectiveConfiguration(),
  });
}
