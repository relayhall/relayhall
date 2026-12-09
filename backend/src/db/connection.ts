import { Pool, PoolConfig } from 'pg';
import dotenv from 'dotenv';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { refusePlaceholderDatabasePassword } from '../config/placeholderSecrets';
import { instrumentPool } from './poolMetrics';

dotenv.config();

/**
 * STATEMENT CEILINGS (Item 25). Every connection either pool opens carries a
 * server-side `statement_timeout`, sent as a startup parameter, so EVERY
 * statement — every read included, on every code path, with no wrapper a
 * route author could forget — is cancelled by PostgreSQL at the ceiling and
 * can never hold a connection for minutes. A path that genuinely needs longer
 * (the migration runner) raises it explicitly on its own client, and the
 * shorter `SET LOCAL statement_timeout` ceilings individual reads already
 * carry keep working underneath this one.
 *
 * Bounded configuration: an operator may tune the values, never remove them.
 */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
export const DEFAULT_TELEMETRY_STATEMENT_TIMEOUT_MS = 15_000;
export const DEFAULT_TELEMETRY_POOL_MAX = 4;
export const MAIN_POOL_MAX = 20;
export const MAIN_POOL_MAX_BOUNDS = { min: 1, max: 50 } as const;
const STATEMENT_TIMEOUT_BOUNDS = { min: 1_000, max: 120_000 } as const;
const TELEMETRY_POOL_MAX_BOUNDS = { min: 1, max: 8 } as const;

function boundedInteger(raw: string | undefined, fallback: number, bounds: { min: number; max: number }): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (!Number.isInteger(value)) return fallback;
  return Math.min(bounds.max, Math.max(bounds.min, value));
}

/** The main pool's statement ceiling: `RELAYHALL_DB_STATEMENT_TIMEOUT_MS`, 1 s..120 s, default 30 s. */
export function mainStatementTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.RELAYHALL_DB_STATEMENT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS, STATEMENT_TIMEOUT_BOUNDS);
}

/** The telemetry read pool's ceiling: `RELAYHALL_TELEMETRY_DB_STATEMENT_TIMEOUT_MS`, 1 s..120 s, default 15 s. */
export function telemetryStatementTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.RELAYHALL_TELEMETRY_DB_STATEMENT_TIMEOUT_MS, DEFAULT_TELEMETRY_STATEMENT_TIMEOUT_MS,
    STATEMENT_TIMEOUT_BOUNDS);
}

/** The main pool's size: `DB_POOL_MAX`, 1..50, default 20 (set lower e.g. 10 per pod in multi-replica K8s). */
export function mainPoolMax(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.DB_POOL_MAX, MAIN_POOL_MAX, MAIN_POOL_MAX_BOUNDS);
}

/** The telemetry read pool's size: `RELAYHALL_TELEMETRY_DB_POOL_MAX`, 1..8, default 4. */
export function telemetryPoolMax(env: NodeJS.ProcessEnv = process.env): number {
  return boundedInteger(env.RELAYHALL_TELEMETRY_DB_POOL_MAX, DEFAULT_TELEMETRY_POOL_MAX, TELEMETRY_POOL_MAX_BOUNDS);
}

// The .env.example POSTGRES_PASSWORD placeholder is public: a backend (or a
// migration run) started with it refuses here, before any pool exists, in
// every mode (config/placeholderSecrets).
refusePlaceholderDatabasePassword(process.env);

// Boot-check mode (RELAYHALL_BOOT_CHECK=1) exists so a boot gate can prove the
// server constructs and binds without ever reaching a database — even when the
// environment carries live credentials. The pool is pinned to an unreachable
// endpoint here, at construction, so no code path in the process can open a
// live connection regardless of what the environment contains.
export const BOOT_CHECK_MODE = process.env.RELAYHALL_BOOT_CHECK === '1';

// Shared configuration is also used by the tiny, independent lifecycle-policy
// denial-evidence pool. Keeping it explicit prevents a saturated mutation pool
// from deadlocking every enforced denial while each transaction waits to write
// its durable evidence.
export const databasePoolConfig: PoolConfig = BOOT_CHECK_MODE
    ? {
        host: '127.0.0.1',
        port: 59998,
        database: 'relayhall_boot_check_none',
        user: 'none',
        password: 'none',
        max: 1,
        connectionTimeoutMillis: 500,
      }
    : {
        host: process.env.DB_HOST || 'localhost',
        port: parseInt(process.env.DB_PORT || '5432'),
        database: process.env.DB_NAME || 'relayhall_dev',
        user: process.env.DB_USER || 'relayhall_dev',
        password: process.env.DB_PASSWORD || 'dev_password_change_me',
        max: mainPoolMax(), // Maximum number of clients in the pool
        application_name: 'relayhall',
        statement_timeout: mainStatementTimeoutMs(),
        idleTimeoutMillis: 30000,
        // 590e88cc. This was 2000, and it was the second half of the reported
        // "intermittent 500s across five task-read paths and the AutoArchive
        // job". The first half was a per-row fan-out in GET /tasks that offered
        // this pool nine thousand acquisitions for one request; that is gone.
        // What remained was this number, and what it was being spent on.
        //
        // MEASURED, on the 5,200-Task fixture, GET /tasks alone, nine runs at
        // each value (concurrency 12, 16 and 24, three runs each):
        //
        //   2000ms   127 of 156 requests answered 200 — twenty-nine lost
        //   15000ms  156 of 156 requests answered 200 — none lost
        //
        // Every one of the twenty-nine was pg's acquisition timeout: a plain
        // Error with no `code`, message "timeout exceeded when trying to
        // connect", which is exactly the class=Error code=ERROR_UNCLASSIFIED
        // this card's fifteen recorded failures carried. Some of them did not
        // even surface as 500s: a failed session read on that path answers 401,
        // so a signed-in operator was told their credential was invalid.
        //
        // THE POOL WAS NEVER EXHAUSTED IN EITHER RUN. `waitingCount` peaked at
        // 32 against a `max` of 20 and drained continuously, at BOTH values,
        // and the event loop stalled by the same 0.5-0.9s at both. The deadline
        // is wall-clock, and wall clock includes the time this process spends
        // not running the pool's callbacks — serializing an unpaginated
        // whole-estate list response is ~6MB of JSON, and sixteen concurrent
        // copies of it stall the loop for longer than a fifth of the old
        // deadline at a time. So 2000ms was not protecting the database from
        // anything; it was failing requests the database was ready to serve.
        //
        // 15000ms is chosen against that measurement and not against taste: it
        // is an order of magnitude above the worst stall observed under a load
        // mix this product supports, and comfortably below the proxy and
        // browser deadlines that bound a request anyway. A database that is
        // genuinely unreachable does not wait for it — a refused or unresolved
        // connection fails immediately with its own error, not through this
        // timer.
        //
        // The RIGHT long-term repair is to stop building 6MB responses (card
        // 7104b5c2, an API-contract decision). This makes the failure stop; it
        // does not make the response small.
        connectionTimeoutMillis: 15000,
      };

// D11 containment: reject inherited source-database configuration before
// constructing any pool. Keep the exact legacy names below: these are denied
// targets, not product defaults or supported deployment names. An unset name
// is also refused so a missing variable cannot silently choose a database.
// The host denial cannot be released by the explicit database-name opt-in.
export const REFUSED_DB_NAMES: readonly string[] = ['clawboard', 'clawboard_dev'];
export const REFUSED_DB_HOSTS: readonly string[] = ['clawboard-db', 'clawboard-dev-db'];

export function assertDatabaseTargetAllowed(env: NodeJS.ProcessEnv = process.env): void {
  const name = (env.DB_NAME ?? '').trim();
  const host = (env.DB_HOST ?? '').trim();
  const allow = (env.RELAYHALL_ALLOW_DB_NAME ?? '').trim();

  const refuse = (target: string, what: string): never => {
    throw new Error(
      `[db] refusing to create a connection pool: ${what} (${target || '<unset>'}). `
      + 'RelayHall must not inherit a foreign database environment (incident D11, '
      + 'reference 47718b8f). Set DB_NAME to the RelayHall database you mean, or set '
      + `RELAYHALL_ALLOW_DB_NAME=${target || '<name>'} to allow that exact name explicitly.`,
    );
  };

  // The HOST rule is checked FIRST, above the opt-in, and nothing releases it.
  // The incident was reached by a session on the source database SERVER; an
  // opt-in that released this would let one environment variable rebuild that
  // exact configuration under a sibling database name, which is the shape of
  // `relayhall_w2_r4_review` (W1d 4). Reaching that server is never a naming
  // mistake to be waived — it needs a different host.
  if (REFUSED_DB_HOSTS.includes(host.toLowerCase())) refuse(host, 'DB_HOST names a refused database server');

  // The single escape hatch, and it releases the NAME rules only: an operator
  // naming the exact database they mean. An unset DB_NAME can never match it,
  // so the opt-in cannot re-open the "no environment at all" case either.
  if (name !== '' && allow !== '' && allow === name) return;

  if (name === '') refuse('', 'DB_NAME is unset, so the pool would choose a database nobody named');
  if (REFUSED_DB_NAMES.includes(name.toLowerCase())) refuse(name, 'DB_NAME names a refused database');
}

// Boot-check mode is exempt because its configuration above is pinned, at
// construction, to 127.0.0.1:59998 / relayhall_boot_check_none and therefore
// cannot reach any server the environment names — there is no target to refuse.
if (!BOOT_CHECK_MODE) {
  assertDatabaseTargetAllowed();
}

// Database connection pool
export const pool = new Pool(databasePoolConfig);
instrumentPool(pool, 'main', {
  max: databasePoolConfig.max ?? MAIN_POOL_MAX,
  statementTimeoutMs: BOOT_CHECK_MODE ? 0 : mainStatementTimeoutMs(),
});

/**
 * THE TELEMETRY READ POOL (Item 25). Sessions, Stats, presence, adapter health
 * and the rollup reads behind them are the heaviest reads this product serves
 * (whole-Account aggregates over `session_events`). On the shared pool a burst
 * of them could take every connection and starve sign-in, `/health` and the
 * board. They read through this SEPARATE, SMALL pool instead: at most
 * `telemetryPoolMax()` connections (default 4 of the database's budget), a
 * shorter statement ceiling, and a short acquisition deadline, so when it is
 * saturated a telemetry page answers an error quickly and the main pool —
 * authentication, `/health`, board reads and writes — never notices.
 *
 * Reads only. Telemetry ingest (frames, envelopes, OTLP) stays on the main
 * pool's transactions, unchanged.
 */
export const telemetryReadPoolConfig: PoolConfig = BOOT_CHECK_MODE
  ? { ...databasePoolConfig, max: 1 }
  : {
      ...databasePoolConfig,
      max: telemetryPoolMax(),
      application_name: 'relayhall-telemetry-read',
      statement_timeout: telemetryStatementTimeoutMs(),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    };

export const telemetryReadPool = new Pool(telemetryReadPoolConfig);
instrumentPool(telemetryReadPool, 'telemetry', {
  max: telemetryReadPoolConfig.max ?? DEFAULT_TELEMETRY_POOL_MAX,
  statementTimeoutMs: BOOT_CHECK_MODE ? 0 : telemetryStatementTimeoutMs(),
});

telemetryReadPool.on('error', (err) => {
  logCaughtFailure('[Database] unexpected telemetry read pool failure', err);
});

// Idempotent shutdown coupling: any test suite or shutdown hook that closes
// `pool` also drains `telemetryReadPool`, so callers that never knew about the
// second pool never hang on its idle clients.
const rawTelemetryEnd = telemetryReadPool.end.bind(telemetryReadPool);
let telemetryEndPromise: Promise<void> | null = null;
(telemetryReadPool as unknown as { end: (cb?: () => void) => Promise<void> | void }).end = (cb?: () => void) => {
  if (!telemetryEndPromise) telemetryEndPromise = rawTelemetryEnd();
  if (cb) {
    telemetryEndPromise.then(() => cb(), () => cb());
    return undefined;
  }
  return telemetryEndPromise;
};
const rawPoolEnd = pool.end.bind(pool);
let mainEndPromise: Promise<void> | null = null;
(pool as unknown as { end: (cb?: () => void) => Promise<void> | void }).end = (cb?: () => void) => {
  if (!mainEndPromise) {
    mainEndPromise = Promise.all([rawPoolEnd(), telemetryReadPool.end()]).then(() => undefined);
  }
  if (cb) {
    mainEndPromise.then(() => cb(), () => cb());
    return undefined;
  }
  return mainEndPromise;
};

// Test database connection
pool.on('connect', () => {
  console.log('✅ Database connected');
});

pool.on('error', (err) => {
  // pg-pool has already removed the failed idle client before emitting this
  // event. Keep the server alive so requests can report database unavailability
  // and later acquisitions can create a replacement after PostgreSQL recovers.
  // Startup schema/canary failures remain fatal at their existing gates.
  logCaughtFailure('[Database] unexpected pool failure', err);
});

// Helper function to query database
export const query = (text: string, params?: any[]) => {
  return pool.query(text, params);
};

export default pool;
