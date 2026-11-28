/**
 * rest — the one call a tool handler makes.
 *
 * Every tool composes board routes through `callBoard`, which dispatches
 * in-process with the `mcp` stamp (see `mcp/inProcess`) and turns a non-2xx
 * into the instructive `McpToolError` §3 requires. No tool reaches a service,
 * a repository or the pool directly: "every authorization decision therefore
 * happens exactly once, in the backend's central authz helper"
 * (de73f9f8 §1.1), and that helper sits behind these routes.
 */
import { dispatchInProcess, type InProcessRequest } from './inProcess';
import { errorFromRest } from './shape';
import { BOARD_NO_CHANGE_ANSWERS } from '../services/McpActionLog';

export interface McpCallContext {
  /** The caller's `Authorization` header, forwarded verbatim (§2.1). */
  authorization: string;
  /** `clientInfo` from the MCP handshake — audit correlation only (§4.3). */
  client?: { name?: string; version?: string };
  /** The tool being executed, for error text and audit correlation. */
  toolName: string;
  /**
   * Board writes this ONE call made (card 62fc7bef, task-activity contract
   * v2): `callBoard` adds one for each 2xx non-GET board request whose body is
   * not a dry run and whose answer does not say that nothing changed
   * (`answerChangedNothing`). `tools/call` starts it at zero for every call
   * and hands the count to the action log; a context without it counts
   * nothing.
   */
  boardWrites?: number;
}

/**
 * A request body that asks for a dry run. The four tools that offer one pass
 * `dryRun` in the body, and the board routes and services behind them test it
 * for truthiness (`if (input.dryRun)`), so any truthy value is a dry run here
 * too: a call the board did not write never counts as a write.
 */
export function isDryRunBody(body: unknown): boolean {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    && Boolean((body as Record<string, unknown>).dryRun);
}

function fieldAt(body: unknown, path: ReadonlyArray<string>): unknown {
  let value: unknown = body;
  for (const key of path) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * Did this 2xx answer say that nothing changed (card 62fc7bef, round 1 B1)?
 * Only signals the board already gives: the retry middleware's
 * `Retry-Replayed: true` (an answer served from its store, so nothing ran),
 * or one of the body fields routes return for their own no-op
 * (`BOARD_NO_CHANGE_ANSWERS`). No tool is guessed at.
 */
export function answerChangedNothing(result: Pick<BoardResult, 'body' | 'headers'>): boolean {
  if (String(result.headers['retry-replayed'] ?? '').toLowerCase() === 'true') return true;
  return BOARD_NO_CHANGE_ANSWERS.some(([path, expected]) => fieldAt(result.body, path) === expected);
}

export interface BoardCall extends Omit<InProcessRequest, 'authorization'> {
  /** The scope this route requires, quoted back on a 403 (§3). */
  requiredScope?: string;
  /** Statuses to hand back as a value instead of throwing (e.g. 304, 409). */
  tolerate?: number[];
}

export interface BoardResult {
  status: number;
  body: unknown;
  headers: Record<string, string | number | string[] | undefined>;
}

export async function callBoard(ctx: McpCallContext, call: BoardCall): Promise<BoardResult> {
  const { requiredScope, tolerate, ...request } = call;
  const result = await dispatchInProcess({ ...request, authorization: ctx.authorization });
  if (result.status >= 200 && result.status < 300) {
    if (ctx.boardWrites !== undefined && request.method !== 'GET' && !isDryRunBody(request.body)) {
      if (!answerChangedNothing(result)) ctx.boardWrites += 1;
    }
    return result;
  }
  if (tolerate?.includes(result.status)) return result;
  throw errorFromRest(ctx.toolName, result.status, result.body, requiredScope);
}

/** The common case: a 2xx JSON envelope, returned as a plain object. */
export async function board(ctx: McpCallContext, call: BoardCall): Promise<Record<string, unknown>> {
  const result = await callBoard(ctx, call);
  return (result.body ?? {}) as Record<string, unknown>;
}
