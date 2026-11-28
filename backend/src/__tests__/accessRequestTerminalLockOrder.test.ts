/**
 * Card 5752ccb0 (E767 amendment A1): the feed advisory lock is taken last.
 * The terminal reaper locks the Task's related approval rows BEFORE its
 * until-task reverts (AZ-A13 clause 6j), because a revert can emit a feed
 * event and a decide that holds one of those rows waits on the feed lock.
 * Each Task terminal writer also takes this lock before its own first feed
 * emit; the live proof is the "feed lock last" describe in
 * taskReportLinkLive.test.ts. This unit test pins the reaper's own order.
 */
jest.mock('../services/AuthorityEditExecutor', () => ({
  authorityEditExecutor: {
    revertAtTaskTerminal: jest.fn(async (client: { query: (text: string) => Promise<unknown> }) => {
      await client.query('-- until-task reverts (may emit a feed event)');
      return [];
    }),
  },
}));

import { lockRelatedApprovalsAtTerminal, reapAccessRequestsAtTerminal } from '../utils/accessRequestTerminal';

const TASK_ID = '00000000-0000-4000-8000-000000000001';

function recordingClient(): { seen: string[]; client: { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> } } {
  const seen: string[] = [];
  return { seen, client: { query: async (text: string) => { seen.push(text); return { rows: [] }; } } };
}
const isRelatedLock = (text: string) => /FROM approvals[\s\S]*WHERE related_task_id = \$1[\s\S]*ORDER BY id FOR UPDATE/.test(text);

describe('E767 A1 the terminal reaper takes the related approval rows before anything that can emit a feed event', () => {
  test('the related-approvals lock precedes the until-task reverts', async () => {
    const { seen, client } = recordingClient();
    await reapAccessRequestsAtTerminal(client, { type: 'task', id: TASK_ID, to: 'completed', via: 'updateTask' }, { handle: 'system', authMethod: 'system' });
    const lock = seen.findIndex(isRelatedLock);
    const revert = seen.findIndex((text) => text.startsWith('-- until-task reverts'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(revert).toBeGreaterThan(lock);
  });

  test('the writers\' early lock is the reaper\'s own statement, so the reaper re-takes rows already held', async () => {
    const early = recordingClient();
    await lockRelatedApprovalsAtTerminal(early.client, { type: 'task', id: TASK_ID });
    const reaper = recordingClient();
    await reapAccessRequestsAtTerminal(reaper.client, { type: 'task', id: TASK_ID, to: 'deleted', via: 'deleteTask' }, { handle: 'system', authMethod: 'system' });
    expect(early.seen).toHaveLength(1);
    expect(reaper.seen.filter(isRelatedLock)).toEqual(early.seen);
  });
});
