import { ConflictFault, ForbiddenFault } from '../utils/httpErrors';
import { assertReviewBudgetMove } from '../services/TaskManagerDB';

function mockClient(openEscalationCount: number) {
  return {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('FROM task_stuck_escalations')) {
        return { rowCount: openEscalationCount, rows: openEscalationCount ? [{ '?column?': 1 }] : [] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    }),
  } as any;
}

describe('assertReviewBudgetMove (Task 1f225c9f Stuck resume guard)', () => {
  test('refuses generic move out of Verifier-escalated Stuck (needs_review=true) while attempts remain for human assignees and owners', async () => {
    const client = mockClient(0);
    const verifierStuckRow = {
      status: 'stuck',
      attempt_count: 0,
      max_retries: 3,
      needs_review: true,
    };

    for (const targetStatus of ['todo', 'in-progress', 'review']) {
      await expect(
        assertReviewBudgetMove(client, 'task-1', verifierStuckRow, targetStatus, false),
      ).rejects.toThrow(ConflictFault);
      await expect(
        assertReviewBudgetMove(client, 'task-1', verifierStuckRow, targetStatus, false),
      ).rejects.toMatchObject({ code: 'STUCK_RESUME_REQUIRED', status: 409 });
    }
    expect(client.query).not.toHaveBeenCalled();
  });

  test('refuses generic move when agent lacks account control (403) or open direct-Stuck escalation exists (409)', async () => {
    await expect(
      assertReviewBudgetMove(mockClient(0), 'task-2', { status: 'stuck', attempt_count: 1, max_retries: 3, needs_review: true }, 'todo', true),
    ).rejects.toThrow(ForbiddenFault);

    await expect(
      assertReviewBudgetMove(mockClient(1), 'task-3', { status: 'stuck', attempt_count: 0, max_retries: 3, needs_review: false }, 'in-progress', false),
    ).rejects.toMatchObject({ code: 'STUCK_RESUME_REQUIRED', status: 409 });
  });

  test('refuses move out of Stuck or into Review when review attempts are exhausted', async () => {
    const exhaustedRow = { status: 'stuck', attempt_count: 3, max_retries: 3, needs_review: true };
    await expect(
      assertReviewBudgetMove(mockClient(0), 'task-4', exhaustedRow, 'todo', false),
    ).rejects.toMatchObject({ code: 'REVIEW_ATTEMPTS_EXHAUSTED', status: 409 });

    await expect(
      assertReviewBudgetMove(mockClient(0), 'task-5', { status: 'todo', attempt_count: 3, max_retries: 3, needs_review: false }, 'review', false),
    ).rejects.toMatchObject({ code: 'REVIEW_ATTEMPTS_EXHAUSTED', status: 409 });
  });

  test('allows non-active target status (e.g. archived) and resolved non-Verifier Stuck moves when attempts remain', async () => {
    const client = mockClient(0);
    await expect(
      assertReviewBudgetMove(client, 'task-6', { status: 'stuck', attempt_count: 0, max_retries: 3, needs_review: true }, 'archived', false),
    ).resolves.toBeUndefined();
    await expect(
      assertReviewBudgetMove(client, 'task-7', { status: 'stuck', attempt_count: 0, max_retries: 3, needs_review: false }, 'todo', false),
    ).resolves.toBeUndefined();
  });
});
