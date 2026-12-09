import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { Pool, PoolClient } from 'pg';
import { pool as housePool } from '../db/connection';
import { AuthRequest } from './auth';
import { sendApiError } from '../utils/apiErrors';
import { stableJson } from '../utils/stableJson';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { taskReportRequestHash } from '../utils/taskReportRequestHash';

/**
 * The mutating-tool retry contract — card fb06c930, design record bf8928ee v5
 * (+ ANNEX A dd3aaa9e), owner rulings 94ecf329 Batch 1 and 1d8dcd5c.
 *
 * ONE per-route middleware, mounted INSIDE each protected router, so it runs
 * after `authMiddleware` / `mcpAuthMiddleware` AND after
 * `sharedAuthorizationMiddleware` (server.ts:199-201, mcp/inProcess.ts:94-104).
 * A replay is therefore served only to the same scope the guard chain has just
 * admitted on THIS request — the 067 ordering property
 * (ProjectResourceService.ts:626-631) that a generic middleware cannot
 * reproduce by running the handler's own gates first.
 *
 * The header is OPTIONAL at REST and REQUIRED on the MCP tool surface: the
 * requirement is enforced in the tool handler (`req(args, 'idempotencyKey')`),
 * because nothing validates a tool's inputSchema (census C-1).
 */

export type ReplayPolicy = 'return' | 'refuse';
export type ScopeKind = 'principal' | 'credential';

export interface IdempotentOperationDeclaration {
  readonly scope: ScopeKind;
  readonly replay: ReplayPolicy;
}

/**
 * The closed operation set (design §3.3). `credential` is the DEFAULT for any
 * operation added later — an explicit `scope` is required here, and the
 * scope-declaration census of §4.3 fails any operation declared `principal`
 * whose route file reads `req.credentialId`. The direction matters: a wrongly
 * credential-scoped operation merely creates two records after a credential
 * rotation, while a wrongly principal-scoped one could serve a replay to a
 * second credential.
 */
/**
 * DECLARED AMENDMENT to design record `bf8928ee` v5 §3.5 / ruling 3, made by the
 * dispatcher under ruling `623632b0` on review round 3's finding B1/B2.
 *
 * WHAT CHANGED. `task.create`, `task.patch` and `task.stream.append` move from
 * `principal` scope to `credential` scope. Everything else is unchanged.
 *
 * WHY. §3.2's ordering argument was that "a replay is served only to the SAME
 * scope the guard chain has just admitted on THIS request", and design round 2
 * traced the mounts and found no handler-level binding a same-scope replay would
 * bypass. It missed two, and they are FIELD-level rather than route-level:
 *
 *   - `POST /tasks` and `PATCH /tasks/:id` refuse an `executionProfile` that
 *     targets a Service without `services:invoke` (`routes/tasks.ts:293-305` —
 *     "bare task-write must never be enough", and the check runs BEFORE any
 *     Service lookup so a bare task-writer learns nothing);
 *   - `POST /tasks/:id/stream` refuses `provenance: 'reported'` without
 *     `services:write` (`routes/tasks.ts:2041-2044`).
 *
 * Under principal scope a full-authority credential could commit one of those
 * calls and a SECOND credential of the SAME principal — carrying `tasks:write`
 * but not the field-level scope — would be served the stored 2xx, receiving a
 * result the handler would have refused it. Credential scope removes that by
 * construction: the second credential resolves to a different scope, so there is
 * no row to replay and the request reaches the handler that refuses it.
 *
 * Ruling 3 already makes `credential` the DEFAULT for exactly this reason: "a
 * wrongly credential-scoped operation merely creates two records after a
 * credential rotation (today's behaviour); a wrongly principal-scoped one can
 * serve a replay to a second credential, which is B4." These three operations
 * are that case. The COST, stated: two credentials of one principal now create
 * two records for these three operations instead of sharing one replay — the
 * behaviour §3.5 assigned to principal-scoped operations is given up for them,
 * deliberately, because it is what carries the bypass.
 *
 * The remaining principal-scoped operations have no field-level authority check
 * beyond their route scope, which `4.1.4`'s no-record baseline now measures with
 * credentials of DIFFERING effective authority rather than identical ones.
 */
export const IDEMPOTENT_OPERATIONS = {
  // Credential-scoped BECAUSE the handler applies a field-level authority check
  // the guard chain does not (the amendment above).
  'task.report.save':        { scope: 'credential', replay: 'refuse' },
  'task.create':             { scope: 'credential', replay: 'return' },
  'task.stream.append':      { scope: 'credential', replay: 'return' },
  'task.patch':              { scope: 'credential', replay: 'return' },
  // Principal-scoped: no field-level authority check beyond the route scope.
  'task.reference.create':   { scope: 'principal',  replay: 'return' },
  'task.note.append':        { scope: 'principal',  replay: 'return' },
  'report.create':           { scope: 'principal',  replay: 'return' },
  'project.create':          { scope: 'principal',  replay: 'return' },
  'project.resource.create': { scope: 'principal',  replay: 'return' },
  // Phase creation (planning slice; `POST /phases`, composed by
  // `relayhall_phase_create`). CREDENTIAL-scoped by ruling 3's DEFAULT for any
  // operation added after the closed set was ratified. The route also
  // checks Project readability before replay; the credential-bound default
  // keeps the narrower identity even as that field gate evolves. A wrongly
  // credential-scoped operation merely creates two
  // records after a rotation, a wrongly principal-scoped one can serve a
  // replay to a second credential. Declaring `principal` here would need the
  // §3.5 argument made afresh, and this candidate does not make it.
  //
  // Forward migration 133 extends the closed SQL operation/policy/scope set.
  'phase.create':            { scope: 'credential', replay: 'return' },
  // Credential-bound by ruling 3, and refuse-replay by ruling 2.
  'agent.mint.request':      { scope: 'credential', replay: 'refuse' },
  'agent.mint.collect':      { scope: 'credential', replay: 'refuse' },
  // RB-11 Governor v0 (card b796067e, D-8): `POST /knowledge-writes/commit`,
  // composed by `relayhall_knowledge_note_commit`. CREDENTIAL-scoped by
  // ruling 3's default for an operation added after the closed set; replay
  // `return`, because the stored answer is a sealed handle, a sha256 and a
  // compartment id — never note content. Propose and preview are not keyed:
  // their answer IS the rendered note. Forward migration 147 extends the
  // closed SQL operation/policy/scope set.
  'knowledge.note.commit':   { scope: 'credential', replay: 'return' },
  // AZ-A12 clause 10(b) (card 311229fd): `POST /projects` with the three Group
  // owner keys of the create form's selector. That shape reads the caller's
  // session and credential - the clause 9(e) standing test and the
  // step-up bound to them - so it is its OWN operation, CREDENTIAL-scoped by
  // ruling 3's default: under `project.create`'s principal scope a second
  // credential of the same principal would be served the stored Group-owned
  // create without meeting the standing test itself (the B4 class). The plain
  // create keeps `project.create`, principal-scoped, and never reads the
  // credential. Forward migration 156 extends the closed SQL
  // operation/policy/scope set.
  'project.groupowned.create': { scope: 'credential', replay: 'return' },
  // Card 549cc51f (E298, E299): `POST /knowledge-shared-writers` and
  // `POST /knowledge-shared-writers/remove`, the shared-area writer list.
  // CREDENTIAL-scoped: the handler decides standing from the login session
  // (root, or an administrator through administratorSessionOf) and burns a
  // step-up, neither of which the guard chain does, so a second identity of
  // the same principal must never be served the first one's answer. A login
  // session has no credential id, so its scope is `user:<handle>`. Replay
  // `return`: the stored answer is the before and after membership. Forward
  // migration 157 extends the closed SQL operation/policy/scope set.
  'knowledge.sharedwriter.add':    { scope: 'credential', replay: 'return' },
  'knowledge.sharedwriter.remove': { scope: 'credential', replay: 'return' },
  // Card 2bc7b303 (owner ruling E374): the Subtask structure verbs,
  // `POST /tasks/:id/subtasks`, `POST /tasks/:id/subtasks/reorder` and
  // `PATCH /tasks/:id/subtasks/by-id/:subtaskId/text`, composed by
  // `relayhall_subtask_create`, `_reorder` and `_update_text`. CREDENTIAL-scoped
  // by ruling 3's default for an operation added after the closed set, replay
  // `return`: the stored answer is the Task with its Subtasks and, for a
  // create, the new Subtask's stable id. Forward migration 163 extends the
  // closed SQL operation/policy/scope set.
  'task.subtask.create':     { scope: 'credential', replay: 'return' },
  'task.subtask.reorder':    { scope: 'credential', replay: 'return' },
  'task.subtask.text':       { scope: 'credential', replay: 'return' },
  // Card bedf50cc (plugin availability and settings, stage 1; owner ruling
  // E380): `PUT /plugin-host/:name/settings/account` and
  // `PUT /plugin-host/:name/choice` (the Account's own session),
  // `PUT /plugin-admin/:name/policy`, `PUT /plugin-admin/:name/settings` and
  // `POST /plugin-admin/:name/settings/cleanup` (an administrator's session
  // with a step-up). CREDENTIAL-scoped by ruling 3's default: each handler
  // decides from the login session itself (and the administrator acts burn a
  // step-up), which the guard chain does not, so a second identity of the same
  // principal is never served the first one's answer; a login session scopes
  // as `user:<handle>`. Replay `return`: the stored answer is a receipt (the
  // plugin, the new revision and the changed keys), never a setting value.
  // Forward migration 166 extends the closed SQL operation/policy/scope set.
  'plugin.settings.account.put':    { scope: 'credential', replay: 'return' },
  'plugin.choice.put':              { scope: 'credential', replay: 'return' },
  'plugin.policy.put':              { scope: 'credential', replay: 'return' },
  'plugin.settings.deployment.put': { scope: 'credential', replay: 'return' },
  'plugin.settings.cleanup':        { scope: 'credential', replay: 'return' },
  // Card f3322b25 (owner ruling E767, design E830 section 2.7): the Task Report
  // link door, `POST /tasks/:id/report-links` and
  // `POST /tasks/:id/report-links/:reportId/unlink`, composed by
  // `relayhall_task_report_link` and `_unlink`. CREDENTIAL-scoped by ruling 3's
  // default: the handler decides link and unlink standing (Report read, Task
  // write/Shepherd/Verifier, the implementation seat, evidence of record),
  // which the guard chain does not. Replay `return`: the stored answer is the
  // link or unlink receipt (ids, reference row, basis), never Report content.
  // Forward migration 192 extends the closed SQL operation/policy/scope set.
  'task.report.link':               { scope: 'credential', replay: 'return' },
  'task.report.unlink':             { scope: 'credential', replay: 'return' },
  // Card c3853d59 (owner ruling E832): `POST /projects/:id/phases/reorder`,
  // composed by `relayhall_phase_reorder` and `relayhall phase reorder`.
  // CREDENTIAL-scoped by ruling 3's default for an operation added after the
  // closed set: the handler applies a per-Phase write check the guard chain
  // does not (the route's point stage proves only Project read). Replay
  // `return`: the stored answer is the Project's Phases in their new order.
  // Forward migration 193 extends the closed SQL operation/policy/scope set.
  'phase.reorder':                  { scope: 'credential', replay: 'return' },
  // Card 2bc7b303 subtask 2085113 (owner ruling E960 item 3, option A):
  // `POST /tasks/bulk-archive`, composed by `relayhall_task_archive_bulk`, the
  // CLI `bulk-archive` and the dashboard's Archive completed. CREDENTIAL-scoped
  // by ruling 3's default: the handler applies a per-Task write check the
  // guard chain does not. Replay `return`, and RESUMABLE (below): a same-key
  // retry whose stored per-Task list still holds a Task that was not archived
  // applies only those Tasks. Forward migration 203 extends the closed SQL
  // operation/policy/scope set.
  'task.bulk.archive':              { scope: 'credential', replay: 'return' },
  'task.bulk.unarchive':            { scope: 'credential', replay: 'return' },
  // E1546 Migration 2 (`242_task_batch_idempotency.sql`): keyed partial-retry
  // for `PATCH /tasks/batch`. Credential-scoped because the handler enforces
  // per-Task read/write/shepherd checks; resumable when any row failed.
  'task.batch.patch':               { scope: 'credential', replay: 'return' },
  // Card e8abb985 slice OL-4 (Connector option lifecycle design v0.2 section
  // 6.2, Amendment 1 A1): `POST /services/:id/drift/remap`, the bulk remap's
  // apply. CREDENTIAL-scoped (a login session scopes as `user:<handle>`):
  // the handler decides every item by the caller's own single-edit authority,
  // which the guard chain does not. Replay `return`: the stored answer is the
  // per-item result list of the one all-or-nothing transaction, so a same-key
  // retry returns it and writes nothing. Not resumable: an apply either wrote
  // every actionable item or none. Forward migration 235 extends the closed
  // SQL operation/policy/scope set.
  'connector.drift.remap':          { scope: 'credential', replay: 'return' },
} as const satisfies Record<string, IdempotentOperationDeclaration>;

export type IdempotentOperation = keyof typeof IDEMPOTENT_OPERATIONS;

/**
 * RESUMABLE operations (card 2bc7b303, E960 item 3). For these, an exact
 * same-key retry is NOT always served the stored answer. When the predicate
 * says the stored answer is incomplete (a bulk act with items not yet done),
 * the middleware re-claims the record (completed -> in_flight, same request
 * hash, same request id, original expiry) and runs the handler again, handing
 * it the stored answer through `resumedAnswer(req)`; the handler applies only
 * the items not yet done and its new answer replaces the stored one. A
 * refused or abandoned resume RESTORES the stored answer instead of deleting
 * the record, so the earlier per-item results are never lost. When the
 * predicate says the stored answer is complete, the ordinary replay runs.
 *
 * The SQL binding is unchanged: a resumable operation is a `return` operation
 * in both CHECKs; resumption is middleware behaviour over the same record.
 */
export const RESUMABLE_OPERATIONS: Partial<Record<IdempotentOperation, (storedBody: string) => boolean>> = {
  'task.bulk.archive': (storedBody) => {
    try {
      const answer = JSON.parse(storedBody) as { results?: unknown };
      return Array.isArray(answer.results) && answer.results.some(
        (row) => !row || typeof row !== 'object' || (row as { archived?: unknown }).archived !== true);
    } catch {
      return false;
    }
  },
  'task.bulk.unarchive': (storedBody) => {
    try {
      const answer = JSON.parse(storedBody) as { results?: unknown };
      return Array.isArray(answer.results) && answer.results.some(
        (row) => !row || typeof row !== 'object' || (row as { restored?: unknown }).restored !== true);
    } catch {
      return false;
    }
  },
  'task.batch.patch': (storedBody) => {
    try {
      const answer = JSON.parse(storedBody) as { results?: unknown };
      return Array.isArray(answer.results) && answer.results.some(
        (row) => !row || typeof row !== 'object' || (row as { success?: unknown }).success !== true);
    } catch {
      return false;
    }
  },
};

const resumedAnswers = new WeakMap<Request, string>();

/** The stored answer a resumed same-key retry continues from, or undefined
 * when this request is a first attempt (or carries no key). */
export function resumedAnswer(req: Request): string | undefined {
  return resumedAnswers.get(req);
}

/** §3.6 — retention is stored on the row, not derived at read time (102's reasoning). */
export const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

/** §3.2 step 5 — the crash-window take-over threshold. */
export const IDEMPOTENCY_IN_FLIGHT_TAKEOVER_MS = 60_000;

export const IDEMPOTENCY_KEY_MIN = 16;
export const IDEMPOTENCY_KEY_MAX = 128;

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const REPLAYED_HEADER = 'Retry-Replayed';
export const REQUEST_ID_HEADER = 'Retry-Request-Id';
/** Set on a same-key retry that resumed an incomplete stored answer. */
export const RESUMED_HEADER = 'Retry-Resumed';

interface IdempotencyRow {
  request_hash: string;
  state: 'in_flight' | 'completed';
  replay_policy: ReplayPolicy;
  response_status: number | null;
  response_body: string | null;
  response_content_type: string | null;
  request_id: string;
  created_at: Date;
  expires_at: Date;
}

/**
 * The pool the middleware uses. The house pool by default; the real-PostgreSQL
 * contract suite points it at its own disposable database, which is the only
 * reason this indirection exists.
 */
let activePool: Pool = housePool;
export function setIdempotencyPool(next: Pool): void { activePool = next; }
export function resetIdempotencyPool(): void { activePool = housePool; }
export function idempotencyPool(): Pool { return activePool; }

export function canonicalRequestHash(req: Request): string {
  return crypto.createHash('sha256')
    .update(stableJson({ params: req.params, body: req.body ?? {} }))
    .digest('hex');
}

/**
 * §3.5 — the scope is a single prefixed value, so a credential id can never
 * collide with a principal id and re-declaring an operation's scope kind can
 * never make an old row replay for a new kind.
 */
export function resolveScope(req: Request, kind: ScopeKind): string | null {
  const auth = req as AuthRequest;
  if (kind === 'credential') {
    // A login session IS the binding on delegation's session-mint path
    // (routes/delegation.ts:190-208), so it is the credential-equivalent there.
    if (auth.credentialId) return `cred:${auth.credentialId}`;
    if (auth.userId) return `user:${auth.userId}`;
    return null;
  }
  if (auth.principal?.id) return `prin:${auth.principal.id}`;
  if (auth.userId) return `user:${auth.userId}`;
  return null;
}

/** Shared initial/re-read decision; no writes or response side effects. */
function classifyRetryRow(row: IdempotencyRow | null, hash: string, now: number):
  'absent' | 'expired' | 'reused' | 'refuse' | 'replay' | 'in_flight' | 'takeover' {
  if (!row) return 'absent';
  if (row.expires_at.getTime() <= now) return 'expired';
  if (row.state === 'completed') {
    if (row.request_hash !== hash) return 'reused';
    return row.replay_policy === 'refuse' ? 'refuse' : 'replay';
  }
  return now - row.created_at.getTime() <= IDEMPOTENCY_IN_FLIGHT_TAKEOVER_MS
    ? 'in_flight' : 'takeover';
}

async function readRow(
  pool: Pool, scope: string, operation: string, key: string,
): Promise<IdempotencyRow | null> {
  const result = await pool.query<IdempotencyRow>(
    `SELECT request_hash, state, replay_policy, response_status, response_body,
            response_content_type, request_id, created_at, expires_at
       FROM operation_idempotency_records
      WHERE scope = $1 AND operation = $2 AND idempotency_key = $3`,
    [scope, operation, key],
  );
  return result.rows[0] ?? null;
}

async function reserve(
  pool: Pool, scope: string, operation: string, key: string,
  hash: string, policy: ReplayPolicy,
): Promise<string | null> {
  const result = await pool.query<{ request_id: string }>(
    `INSERT INTO operation_idempotency_records
       (scope, operation, idempotency_key, request_hash, state, replay_policy, expires_at)
     VALUES ($1, $2, $3, $4, 'in_flight', $5, now() + ($6 || ' milliseconds')::interval)
     ON CONFLICT (scope, operation, idempotency_key) DO NOTHING
     RETURNING request_id`,
    [scope, operation, key, hash, policy, String(IDEMPOTENCY_RETENTION_MS)],
  );
  return result.rows[0]?.request_id ?? null;
}

async function releaseReservation(
  pool: Pool, scope: string, operation: string, key: string,
): Promise<void> {
  if (Object.prototype.hasOwnProperty.call(RESUMABLE_OPERATIONS, operation)) {
    // A resumed record still carries the answer it resumed from: put it back
    // rather than lose the earlier per-item results. A first attempt's
    // reservation has no stored answer and is removed as for any operation.
    await pool.query(
      `UPDATE operation_idempotency_records SET state = 'completed'
        WHERE scope = $1 AND operation = $2 AND idempotency_key = $3
          AND state = 'in_flight' AND response_body IS NOT NULL`,
      [scope, operation, key],
    );
  }
  await pool.query(
    `DELETE FROM operation_idempotency_records
      WHERE scope = $1 AND operation = $2 AND idempotency_key = $3 AND state = 'in_flight'`,
    [scope, operation, key],
  );
}

/**
 * Re-claim a completed record of a RESUMABLE operation for an exact retry:
 * completed -> in_flight on the same request hash and request id, inside the
 * retention window. Answers the stored body when this request won the claim.
 */
async function claimResume(
  pool: Pool, scope: string, operation: string, key: string, hash: string, requestId: string,
): Promise<string | null> {
  const result = await pool.query<{ response_body: string | null }>(
    `UPDATE operation_idempotency_records SET state = 'in_flight', created_at = now()
      WHERE scope = $1 AND operation = $2 AND idempotency_key = $3 AND state = 'completed'
        AND request_hash = $4 AND request_id = $5 AND expires_at > now()
        AND response_body IS NOT NULL
      RETURNING response_body`,
    [scope, operation, key, hash, requestId],
  );
  return result.rows[0]?.response_body ?? null;
}

/**
 * The one durable sweep for this table (§3.6). Bounded per tick, wired beside
 * the other server sweeps and never in boot-check mode.
 */
export async function sweepExpiredIdempotencyRecords(): Promise<number> {
  const result = await activePool.query(
    `DELETE FROM operation_idempotency_records
      WHERE ctid IN (
        SELECT ctid FROM operation_idempotency_records WHERE expires_at <= now() LIMIT 1000
      )`,
  );
  return result.rowCount ?? 0;
}

/**
 * §3.2 step 6 — capture the bytes the framework actually sends.
 *
 * The route keeps calling `res.json(body)`; Express's `res.json` serializes
 * with the application's own `json replacer` / `json spaces` / `json escape`
 * settings and then calls `res.send(<string>)`. Wrapping `send` therefore
 * captures EXACTLY the string that goes on the wire, with no re-implementation
 * of Express's serializer to drift from — and the completion row is written
 * BEFORE those bytes leave.
 */
interface ReportCreateReservation {
  scope: string; key: string; hash: string; requestId: string;
  committed: boolean;
}
const reportCreateReservations = new WeakMap<Response, ReportCreateReservation>();

/** Only the standalone Report route opts into a receipt committed with its data.
 * Lock the existing reservation before effects; a disconnected caller cannot
 * delete it while this transaction is preparing its canonical response. */
export async function lockReportCreateReceipt(req: Request, res: Response, client: PoolClient): Promise<void> {
  const key = req.headers[IDEMPOTENCY_HEADER];
  if (key === undefined || key === '') return;
  const reservation = reportCreateReservations.get(res);
  if (!reservation) throw new Error('Report creation retry reservation unavailable');
  const result = await client.query(
    `SELECT request_id FROM operation_idempotency_records
      WHERE scope=$1 AND operation='report.create' AND idempotency_key=$2
        AND request_hash=$3 AND request_id=$4 AND state='in_flight'
        AND expires_at>clock_timestamp() FOR UPDATE`,
    [reservation.scope, reservation.key, reservation.hash, reservation.requestId]);
  if (result.rows.length !== 1) throw new Error('Report creation retry reservation changed');
}

/** Use Express's own serializer, then persist those exact bytes in the owning
 * transaction. The returned publisher MUST run only after its COMMIT succeeds.
 * Unkeyed REST creation still publishes only after the Report/grants commit. */
export async function prepareReportCreateResponse(res: Response, client: PoolClient, body: unknown): Promise<() => void> {
  const send = res.send;
  let text: string | undefined;
  res.send = ((value: unknown) => { if (typeof value !== 'string') throw new Error('Report response is not JSON'); text = value; return res; }) as Response['send'];
  try { res.status(201).json(body); } finally { res.send = send; }
  if (text === undefined) throw new Error('Report response serialization unavailable');
  const bytes = text;
  const reservation = reportCreateReservations.get(res);
  if (reservation) {
    const result = await client.query(
      `UPDATE operation_idempotency_records SET state='completed', response_status=201,
        response_body=$5, response_content_type=$6
        WHERE scope=$1 AND operation='report.create' AND idempotency_key=$2
          AND request_hash=$3 AND request_id=$4 AND state='in_flight'`,
      [reservation.scope, reservation.key, reservation.hash, reservation.requestId,
        bytes, String(res.getHeader('Content-Type'))]);
    if (result.rowCount !== 1) throw new Error('Report creation retry completion changed');
  }
  return () => {
    if (reservation) reservation.committed = true;
    res.status(201).send(bytes);
  };
}

function captureAndComplete(
  res: Response, pool: Pool,
  scope: string, operation: string, key: string, policy: ReplayPolicy,
): void {
  const originalSend = res.send.bind(res);
  let intercepted = false;
  /**
   * The RECORD's state, not the response's. `intercepted` says the wrapper has
   * taken the handler's answer; `resolved` says the retry record reached the
   * state this request owes it — completed for a success, gone for a refusal.
   *
   * Review r1 finding B2 turned on conflating the two: the wrapper set one flag
   * before an ASYNCHRONOUS database call and the close handler then read that
   * flag as "nothing to clean up", so a client that went away while the
   * completion or the delete was still in flight left the reservation behind.
   * The close handler now asks whether the RECORD is resolved.
   */
  let resolved = false;

  /**
   * FAIL CLOSED. The contract this middleware sells is that a retry carrying
   * the same token does not repeat the act; that promise is kept by the record,
   * and if the record could not be written the promise is not kept.
   *
   * The first build sent the handler's nominal answer anyway, with a header
   * naming the failure. Review r1 B2 is right that this is the wrong direction:
   * the caller reads a 2xx, believes the act is recorded, and a retry either
   * runs the handler AGAIN or is refused as IN_FLIGHT for a minute. A caller
   * who is told the truth can retry deliberately; a caller who is told 201 and
   * silently handed a broken contract cannot.
   *
   * What this does NOT do is undo the handler's own write — that transaction
   * committed and this middleware never rewrites a committed result. It says so
   * in the error: the act may have landed, and the retry token did not.
   */
  function failClosed(err: unknown, what: string): void {
    const errorId = logCaughtFailure(`[idempotency] ${what}`, err);
    if (res.headersSent) return;
    res.status(500);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    originalSend(JSON.stringify({
      success: false,
      error: 'The retry record for this call could not be written',
      code: 'IDEMPOTENCY_RECORD_UNAVAILABLE',
      message: 'The retry record for this call could not be written, so the retry contract cannot be honoured for this token.',
      suggestion: 'The operation itself may have been applied. Re-read the resource before retrying, and retry with a NEW token.',
      details: { errorId },
    }) as never);
  }

  (res as Response).send = ((body?: unknown) => {
    if (operation === 'report.create' && reportCreateReservations.get(res)?.committed) {
      resolved = true; return originalSend(body as never);
    }
    if (intercepted) return originalSend(body as never);
    intercepted = true;

    const status = res.statusCode;
    if (status < 200 || status >= 300) {
      // A refused first attempt is not an outcome to replay — 067 records only
      // on commit. The reservation goes BEFORE the refusal leaves: a caller that
      // has been answered may retry immediately, and a reservation still in
      // flight at that moment would answer IDEMPOTENCY_KEY_IN_FLIGHT for a call
      // that already finished (§4.1.7). If it cannot go, the caller is told.
      return void releaseReservation(pool, scope, operation, key).then(
        () => { resolved = true; originalSend(body as never); },
        (err) => { failClosed(err, 'releasing a refused reservation failed'); },
      );
    }

    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const contentType = String(res.getHeader('Content-Type') ?? 'application/json; charset=utf-8');
    const store = policy === 'refuse'
      ? { status: null as number | null, body: null as string | null, type: null as string | null }
      : { status, body: text, type: contentType };

    // The completion row is written BEFORE the bytes leave. 4.1.12 asserts that
    // ordering directly, at the trigger seam, with a synchronous send-boundary
    // count (B-3) rather than a timeout.
    return void pool.query(
      `UPDATE operation_idempotency_records
          SET state = 'completed', response_status = $4, response_body = $5, response_content_type = $6
        WHERE scope = $1 AND operation = $2 AND idempotency_key = $3`,
      [scope, operation, key, store.status, store.body, store.type],
    ).then(
      () => { resolved = true; originalSend(body as never); },
      (err) => { failClosed(err, 'completing a retry record failed'); },
    );
  }) as Response['send'];

  /**
   * A connection that goes away leaves the reservation behind unless something
   * removes it, and the DELETE is scoped to `state = 'in_flight'`, so running it
   * can never destroy a completed record — which is what makes it safe to run
   * whenever the record is UNRESOLVED, including while a completion is still in
   * flight. That is the second half of B2: the old guard skipped cleanup
   * precisely in the case that needed it.
   */
  res.on('close', () => {
    if (resolved) return;
    void releaseReservation(pool, scope, operation, key)
      .catch((err) => logCaughtFailure('[idempotency] releasing an abandoned reservation failed', err));
  });
}

/**
 * What a refused same-key replay tells the caller. Every refuse-replay
 * operation names its OWN recovery: an Agent mint's one-time pack is never
 * stored, while a Task Report save's committed result is read back through
 * the exact operation route (card e5240c73, owner ruling D22). The refusal
 * itself, and that nothing is stored or repeated, is the same for both.
 */
function refusedReplay(req: Request, operation: IdempotentOperation, key: string):
  { message: string; suggestion: string; details?: Record<string, unknown> } {
  if (operation === 'task.report.save') {
    const requestHash = taskReportRequestHash((req.body ?? {}) as Record<string, unknown>);
    const path = `/tasks/${encodeURIComponent(String(req.params.id))}/report-operations/`
      + `${encodeURIComponent(key)}?requestHash=${requestHash}`;
    return {
      message: 'This Task Report save has already been committed under that key, and a committed save is '
        + 'never repeated or replayed. Read the committed Report with GET ' + path
        + ' (MCP: relayhall_task_report_reconcile with the same idempotencyKey and that requestHash).',
      suggestion: 'Read the committed Report first. Save a further change with a new key and the '
        + 'Report\'s current content hash.',
      details: { recovery: { method: 'GET', path, requestHash, mcpTool: 'relayhall_task_report_reconcile' } },
    };
  }
  return {
    message: 'This mint has already been committed under that key. The one-time pack is never stored, so it cannot be returned again; use relayhall_agent_reveal for the credential\'s secret, or mint again with a new key.',
    suggestion: 'Mint again with a new retry token if you need a second credential.',
  };
}

function serveReplay(res: Response, row: IdempotencyRow): void {
  res.setHeader(REPLAYED_HEADER, 'true');
  res.setHeader(REQUEST_ID_HEADER, row.request_id);
  res.status(row.response_status as number)
    .type(row.response_content_type as string)
    .send(row.response_body as string);
}

/**
 * `idempotent(operation)` — the per-route mount. Throws at module load for an
 * undeclared name, so a mount can never carry an operation the declaration
 * table does not know.
 */
export function idempotent(operation: IdempotentOperation) {
  const declaration = IDEMPOTENT_OPERATIONS[operation] as IdempotentOperationDeclaration | undefined;
  if (!declaration) {
    throw new Error(`idempotent(): '${operation}' is not a declared operation (middleware/idempotency.ts)`);
  }

  return async function idempotencyMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
    const header = req.headers[IDEMPOTENCY_HEADER];
    const key = Array.isArray(header) ? header[0] : header;

    // 1. Header absent → unchanged behaviour. OPTIONAL at REST.
    if (typeof key !== 'string' || key.length === 0) { next(); return; }

    // 2. Validate.
    if (key.length < IDEMPOTENCY_KEY_MIN || key.length > IDEMPOTENCY_KEY_MAX) {
      sendApiError(res, 400, 'IDEMPOTENCY_KEY_INVALID',
        `Idempotency-Key must be ${IDEMPOTENCY_KEY_MIN}-${IDEMPOTENCY_KEY_MAX} characters`,
        'Send the same value on every retry of the same call; a UUID is fine.');
      return;
    }

    // 3. Resolve the scope for this operation's declared kind.
    const scope = resolveScope(req, declaration.scope);
    if (!scope) {
      sendApiError(res, 400, 'IDEMPOTENCY_SCOPE_UNAVAILABLE',
        'This request carries no identity to scope a retry token to',
        'Authenticate with a principal credential and retry.');
      return;
    }

    const pool = activePool;
    const hash = canonicalRequestHash(req);

    let acquiredReservation = false;
    try {
      // A finite acquisition budget bounds contention, but the final fresh
      // observation still classifies a committed outcome before refusing.
      const MAX_ACQUISITION_WRITES = 4;
      let writes = 1;
      const resumable = RESUMABLE_OPERATIONS[operation];
      let resumedFrom: string | null = null;
      let requestId = await reserve(pool, scope, operation, key, hash, declaration.replay);
      acquiredReservation = requestId !== null;
      while (requestId === null) {
        const row = await readRow(pool, scope, operation, key);
        const decision = classifyRetryRow(row, hash, Date.now());
        if (decision === 'replay' && resumable && row!.response_body !== null && resumable(row!.response_body)) {
          if (writes >= MAX_ACQUISITION_WRITES) {
            res.setHeader(REQUEST_ID_HEADER, row!.request_id);
            sendApiError(res, 409, 'IDEMPOTENCY_KEY_IN_FLIGHT',
              'The first call carrying that retry token is still running',
              'Wait for it to answer, then retry with the same token.');
            return;
          }
          writes++;
          resumedFrom = await claimResume(pool, scope, operation, key, hash, row!.request_id);
          if (resumedFrom !== null) { requestId = row!.request_id; acquiredReservation = true; }
          continue;
        }
        if (decision === 'replay') { serveReplay(res, row!); return; }
        if (decision === 'reused') {
          res.setHeader(REQUEST_ID_HEADER, row!.request_id);
          sendApiError(res, 409, 'IDEMPOTENCY_KEY_REUSED',
            'That retry token has already been used for a different request',
            'Use a fresh token for a new act, or resend the identical request to retry the first one.');
          return;
        }
        if (decision === 'refuse') {
          res.setHeader(REQUEST_ID_HEADER, row!.request_id);
          const refusal = refusedReplay(req, operation, key);
          sendApiError(res, 409, 'IDEMPOTENCY_REPLAY_UNAVAILABLE', refusal.message, refusal.suggestion, refusal.details);
          return;
        }
        if (decision === 'in_flight' || writes >= MAX_ACQUISITION_WRITES) {
          if (row) res.setHeader(REQUEST_ID_HEADER, row.request_id);
          sendApiError(res, 409, 'IDEMPOTENCY_KEY_IN_FLIGHT',
            'The first call carrying that retry token is still running',
            'Wait for it to answer, then retry with the same token.');
          return;
        }
        if (decision === 'expired') {
          writes++;
          // Recheck CURRENT expiry at the write, so a refreshed competitor
          // survives the interval between observation and deletion.
          await pool.query(
            `DELETE FROM operation_idempotency_records
              WHERE scope = $1 AND operation = $2 AND idempotency_key = $3
                AND expires_at <= now()`,
            [scope, operation, key],
          );
          continue;
        }
        writes++;
        if (decision === 'absent') {
          requestId = await reserve(pool, scope, operation, key, hash, declaration.replay);
        } else {
          // A stale RESUMED record of a resumable operation still holds the
          // answer it resumed from; only the same request may take it over,
          // and it continues from that answer.
          const takeover = await pool.query<{ request_id: string; response_body: string | null }>(
            `UPDATE operation_idempotency_records
                SET request_hash = $4, created_at = now(),
                    expires_at = now() + ($5 || ' milliseconds')::interval
              WHERE scope = $1 AND operation = $2 AND idempotency_key = $3
                AND state = 'in_flight'
                AND created_at <= now() - ($6 || ' milliseconds')::interval
                ${resumable ? 'AND (response_body IS NULL OR request_hash = $4)' : ''}
              RETURNING request_id, response_body`,
            [scope, operation, key, hash, String(IDEMPOTENCY_RETENTION_MS),
             String(IDEMPOTENCY_IN_FLIGHT_TAKEOVER_MS)],
          );
          requestId = takeover.rows[0]?.request_id ?? null;
          if (resumable && takeover.rows[0]?.response_body) resumedFrom = takeover.rows[0].response_body;
        }
        acquiredReservation = requestId !== null;
      }

      // 6-7. Run the handler, capturing the bytes it sends.
      res.setHeader(REQUEST_ID_HEADER, requestId);
      if (resumedFrom !== null) {
        resumedAnswers.set(req, resumedFrom);
        res.setHeader(RESUMED_HEADER, 'true');
      }
      if (operation === 'report.create') reportCreateReservations.set(res, {scope, key, hash, requestId, committed: false});
      captureAndComplete(res, pool, scope, operation, key, declaration.replay);
      next();
    } catch (err) {
      if (acquiredReservation) await releaseReservation(pool, scope, operation, key).catch(() => undefined);
      const errorId = logCaughtFailure('[idempotency] retry-record handling failed', err);
      sendApiError(res, 500, 'INTERNAL_ERROR', 'Unexpected server error',
        'Retry once; if it persists check backend logs.', { errorId });
    }
  };
}

export default idempotent;
