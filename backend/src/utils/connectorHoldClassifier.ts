/**
 * THE CONNECTOR HOLD CLASSIFIER — which requests a held Connector (or one of
 * its Agents) may still make (the Budgets design, ratified by owner ruling
 * E492, section 3.1, choice C2: F15 Slice A's rule, plus Agent mints and
 * collects).
 *
 * ONE exported function, `connectorHoldRefuses(method, normalizedPath, body)`,
 * the only place the rule is written. The gate in
 * `middleware/sharedAuthorization` asks it for every protected REST route and
 * every MCP tool (the MCP ingress dispatches through the same routers), and a
 * census test walks PROTECTED_ROUTE_REGISTRATIONS so a mutating route this
 * function has not classified fails the suite.
 *
 * REFUSED WHILE HELD: every request, EXCEPT
 *   - GET and HEAD requests, but `GET /tasks/next` IS refused (it hands out work);
 *   - requests whose route scope (`requiredScopeFor`) is a `:read` scope or the
 *     `authenticated` sentinel (the session bootstrap `POST /principals/me/brief`
 *     and `POST /knowledge-queries` among them), but NOT an Agent mint or its
 *     collect (`POST /delegation/agent-mints`, `.../:id/collect`): the mint is
 *     the act that starts a run, so it is refused even though its scope is the
 *     `authenticated` sentinel;
 *   - the allow-list below: what stops, keeps alive or records what already
 *     runs, and the safe handback.
 * Anything else (`:write`, `:use`, `:invoke`, `:admin`, `root`) is refused.
 * A Verifier's completing PATCH (the verify act) is refused like other
 * progress: only the fields below make a Task PATCH allowed.
 */
import { requiredScopeFor } from './scopeMap';

/** The Task fields a held caller may still PATCH: parking it, never advancing it. */
export const HOLD_ALLOWED_PATCH_STATUSES: readonly string[] = ['ideas', 'todo', 'stuck'];
const HOLD_ALLOWED_PATCH_FIELDS: readonly string[] = ['status', 'autoStart', 'blockedReason', 'notes'];

const ID = '[^/]+';
/** POST routes allowed while held, matched against the normalised (lower-case, no trailing slash) path. */
const ALLOWED_POSTS: readonly RegExp[] = [
  // lease heartbeat and release
  new RegExp(`^/tasks/orchestration/${ID}/lease/${ID}/(heartbeat|release)$`),
  // keeping alive or stopping a native execution or review that already runs
  new RegExp(`^/tasks/${ID}/native-executions/${ID}/(heartbeat|close|cancel)$`),
  new RegExp(`^/tasks/${ID}/native-reviews/${ID}/cancel$`),
  // releasing a claim, recording where it stopped, and the handback
  new RegExp(`^/tasks/${ID}/(release|stream|notes|reports|references|finish)$`),
  // telemetry ingest (quota reports among it), excluding link revocation
  /^\/telemetry\/(?!session-links\/[^/]+\/revoke$).+$/,
];
/** Report writes, every method (`/reports` and below). */
const REPORT_WRITES = /^\/reports(\/.*)?$/;
/** Starting a run: an Agent mint and its collect, refused although their scope is `authenticated` (C2). */
const RUN_STARTS: readonly RegExp[] = [
  /^\/delegation\/agent-mints$/,
  new RegExp(`^/delegation/agent-mints/${ID}/collect$`),
];
/** Mutating routes whose route ceiling is `authenticated` for multi-standing handlers, refused while held. */
const AUTHENTICATED_DELETES_REFUSED: readonly RegExp[] = [
  new RegExp(`^/blueprints/${ID}$`),
];

/**
 * An Agent mint or its collect: the act that starts a run. Under the
 * agents-only option (C12) it is still refused on the Connector's own token,
 * because the mint is how an unattended run begins (design 3.1).
 */
export function isRunStart(method: string, path: string): boolean {
  return method.toUpperCase() === 'POST' && RUN_STARTS.some((pattern) => pattern.test(path));
}

/** A Task PATCH body that only parks the Task: status in ideas/todo/stuck, autoStart false, blockedReason, notes. */
export function isParkingTaskPatch(updates: unknown): boolean {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return false;
  const entries = Object.entries(updates as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(([field, value]) => {
    if (!HOLD_ALLOWED_PATCH_FIELDS.includes(field)) return false;
    if (field === 'status') return typeof value === 'string' && HOLD_ALLOWED_PATCH_STATUSES.includes(value);
    if (field === 'autoStart') return value === false;
    return true;
  });
}

function allowListed(method: string, path: string, body: unknown): boolean {
  if (method === 'POST' && ALLOWED_POSTS.some((pattern) => pattern.test(path))) return true;
  if (REPORT_WRITES.test(path)) return true;
  if (method === 'PATCH' && path === '/tasks/batch') {
    const updates = body && typeof body === 'object' ? (body as Record<string, unknown>).updates : undefined;
    return isParkingTaskPatch(updates);
  }
  if (method === 'PATCH' && new RegExp(`^/tasks/${ID}$`).test(path)) return isParkingTaskPatch(body);
  return false;
}

/**
 * True when a held caller's request is REFUSED (423 USAGE_HOLD). `path` is the
 * normalised mounted path (`normalizePathForScope`), without the `/api` prefix.
 */
export function connectorHoldRefuses(method: string, path: string, body: unknown): boolean {
  const verb = method.toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return path === '/tasks/next';
  if (isRunStart(verb, path)) return true;
  if (verb === 'DELETE' && AUTHENTICATED_DELETES_REFUSED.some((pattern) => pattern.test(path))) return true;
  if (allowListed(verb, path, body)) return false;
  const scope = requiredScopeFor(verb, path);
  if (scope === 'authenticated' || scope.endsWith(':read')) return false;
  return true;
}

/** The Connector a request's chain carries, or null: a `service` link with a parent (design 3.1, C1). */
export function heldConnectorOf(links: readonly { kind: string; parentPrincipalId: string | null; principalId: string }[] | null | undefined): string | null {
  if (!links) return null;
  const connector = links.find((link) => link.kind === 'service' && link.parentPrincipalId !== null && link.parentPrincipalId !== undefined);
  return connector ? connector.principalId : null;
}

/** Whether the ACTING link of the chain is an Agent (the agents-only option, C12). */
export function actingIsAgent(links: readonly { kind: string }[] | null | undefined): boolean {
  return Boolean(links && links.length > 0 && links[0].kind === 'agent');
}

/** The holds in force that apply to a caller: every hold for an Agent, the non-agents-only ones for the Connector itself. */
export function holdsApplying<T extends { agentsOnly: boolean }>(holds: readonly T[], agent: boolean): T[] {
  return holds.filter((hold) => agent || !hold.agentsOnly);
}
