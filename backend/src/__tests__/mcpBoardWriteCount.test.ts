/**
 * Card 62fc7bef (task-activity contract v2, round 1 B1): what `callBoard`
 * counts as a board write. A 2xx non-GET answer counts unless the request was
 * a dry run, or the answer says nothing changed — the retry middleware's
 * `Retry-Replayed: true`, or one of the no-change fields routes already
 * return (`BOARD_NO_CHANGE_ANSWERS`). The board is replaced by a stub that
 * answers each case, so every signal is measured on its own.
 */
jest.mock('../mcp/inProcess', () => ({ dispatchInProcess: jest.fn() }));

import { dispatchInProcess } from '../mcp/inProcess';
import { answerChangedNothing, callBoard, type McpCallContext } from '../mcp/rest';
import { BOARD_NO_CHANGE_ANSWERS } from '../services/McpActionLog';

const dispatch = dispatchInProcess as jest.MockedFunction<typeof dispatchInProcess>;

async function count(answer: { status: number; body?: unknown; headers?: Record<string, string> },
  call: { method: 'GET' | 'POST' | 'PATCH'; body?: unknown } = { method: 'POST' }): Promise<number> {
  dispatch.mockResolvedValueOnce({ status: answer.status, body: answer.body, headers: answer.headers ?? {} });
  const ctx: McpCallContext = { authorization: 'Bearer rh_dev_x.y', toolName: 'relayhall_task_stream_append', boardWrites: 0 };
  await callBoard(ctx, { path: '/tasks/x/stream', tolerate: [409], ...call });
  return ctx.boardWrites as number;
}

describe('callBoard counts only answers that changed the board', () => {
  it('a 2xx non-GET answer with no no-change signal counts once', async () => {
    expect(await count({ status: 201, body: { success: true } })).toBe(1);
    expect(await count({ status: 200, body: { success: true } }, { method: 'PATCH' })).toBe(1);
  });

  it('a GET, a dry-run request and a tolerated non-2xx never count', async () => {
    expect(await count({ status: 200, body: {} }, { method: 'GET' })).toBe(0);
    expect(await count({ status: 200, body: {} }, { method: 'POST', body: { dryRun: true } })).toBe(0);
    expect(await count({ status: 409, body: {} })).toBe(0);
  });

  it('an answer served from the retry store (Retry-Replayed: true) never counts', async () => {
    expect(await count({ status: 201, body: { success: true }, headers: { 'retry-replayed': 'true' } })).toBe(0);
    expect(await count({ status: 201, body: { success: true }, headers: { 'retry-replayed': 'TRUE' } })).toBe(0);
    // Only the exact signal: another value is not a replay.
    expect(await count({ status: 201, body: { success: true }, headers: { 'retry-replayed': 'false' } })).toBe(1);
  });

  it('each no-change body field a route returns never counts, and only its exact value', async () => {
    expect(await count({ status: 200, body: { success: true, dryRun: true, outcome: {} } })).toBe(0);
    expect(await count({ status: 200, body: { success: true, alreadyLinked: true } })).toBe(0);
    expect(await count({ status: 200, body: { success: true, claim: { outcome: 'already_assignee' } } })).toBe(0);
    expect(await count({ status: 200, body: { success: true, recovery: { outcome: 'replayed' } } })).toBe(0);
    expect(await count({ status: 201, body: { success: true, alreadyLinked: false } })).toBe(1);
    expect(await count({ status: 200, body: { success: true, claim: { outcome: 'claimed' } } })).toBe(1);
    expect(await count({ status: 200, body: { success: true, recovery: { outcome: 'recovered' } } })).toBe(1);
    expect(await count({ status: 200, body: { success: true, dryRun: false } })).toBe(1);
  });

  it('the no-change list is exactly the four reviewed signals', () => {
    expect(BOARD_NO_CHANGE_ANSWERS.map(([path, value]) => `${path.join('.')}=${String(value)}`)).toEqual([
      'dryRun=true', 'alreadyLinked=true', 'claim.outcome=already_assignee', 'recovery.outcome=replayed',
    ]);
    expect(answerChangedNothing({ body: 'not an object', headers: {} })).toBe(false);
    expect(answerChangedNothing({ body: { claim: 'already_assignee' }, headers: {} })).toBe(false);
  });
});
