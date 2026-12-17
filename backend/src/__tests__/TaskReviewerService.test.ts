import type { Task } from '../services/TaskManagerDB';
import {
  TaskReviewerService,
  type ReviewerDependencies,
} from '../services/TaskReviewerService';
import { buildCanonicalReviewSlice, hashReviewReports } from '../services/TaskReviewAttemptService';
import type { ReviewHistoryEntry } from '../services/TaskManagerDB';
import type { ReportSupersessionLink } from '../services/ReportManager';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-123',
    title: 'The automated Verifier test task',
    description: 'Verify Verifier behavior',
    status: 'review',
    priority: 'normal',
    subtasks: [
      { id: 'sub-1', text: 'Ship feature', status: 'review' },
    ],
    links: [],
    autoStart: true,
    blockedBy: [],
    tags: ['qa'],
    created: '2026-04-21T10:00:00.000Z',
    updated: '2026-04-21T10:00:00.000Z',
    attemptCount: 0,
    ...overrides,
  };
}

const A_ID = '4bf48b65-0000-4000-8000-000000000001';
const B_ID = '4d512f82-f80e-49e1-8f7f-32c9295f0a73';
const OTHER_ID = '98d1f793-0000-4000-8000-000000000002';
const T1 = '2026-11-05T09:50:00.000Z';
const T2 = '2026-11-05T12:30:00.000Z';

/** The recorded writer that holds the verify act on the Task (its Verifier or account owner/Main, E762). */
const STANDING_WRITER = 'aa000000-0000-4000-8000-000000000001';
/** A recorded writer in an implementation seat of the Task (claimant, Assignee, executor). */
const IMPLEMENTER = 'bb000000-0000-4000-8000-000000000002';

/** A supersession link as the server records it: a Task Reference (kind report) whose target supersedes `superseded`. */
function link(superseded: string, superseding: string, writer: string | null = STANDING_WRITER): ReportSupersessionLink {
  return {
    referenceId: '7e1f0000-0000-4000-8000-00000000000a',
    supersedingReportId: superseding,
    supersededReportId: superseded,
    createdByPrincipalId: writer,
    createdAt: '2026-11-05T13:00:00.000Z',
  };
}

function createDeps(
  task: Task,
  reports: Array<Record<string, any> & { id: string; title: string; summary: string | null; content: string }> = [],
  supersessionLinks: ReportSupersessionLink[] = [],
): ReviewerDependencies {
  return {
    getSupersessionLinks: jest.fn(async () => supersessionLinks),
    supersessionLinkWriterHoldsStanding: jest.fn(async (_taskId: string, principalId: string | null) => principalId === STANDING_WRITER),
    getTask: jest.fn(async (taskId: string) => (taskId == task.id ? task : undefined)),
    updateTask: jest.fn(async (_taskId: string, updates: Partial<Task>) => ({
      ...task,
      ...updates,
      reviewHistory: updates.reviewHistory as ReviewHistoryEntry[] | undefined,
    } as Task)),
    getReportsForTask: jest.fn(async () => reports),
    getExecutionEvidence: jest.fn(async () => ({ sessionRefs: ['sess-1'], completedBy: null })),
    notifyEscalation: jest.fn(async () => undefined),
  };
}

describe('TaskReviewerService', () => {
  test('normalizes empty Report summaries identically at review read and raw verdict', () => {
    const report = { id: 'r1', title: 'Evidence', summary: '', content: 'checked' };
    expect(hashReviewReports([{ ...report, summary: null }])).toBe(hashReviewReports([report]));
  });

  test('preserves version-1 rejection receipt and does not depend on Report lookup', async () => {
    const task = makeTask();
    const deps = createDeps(task);
    (deps.getReportsForTask as jest.Mock).mockRejectedValue(new Error('Report reader unavailable'));
    const attemptService = {
      beginAttempt: jest.fn(async () => ({ id: 'attempt-v1', attemptNo: 1, status: 'running', reviewSlice: [], idempotencyKey: 'v1' })),
      recordVerdict: jest.fn(async () => ({ status: 'todo', attemptCount: 1, applied: true })),
    };
    await new TaskReviewerService(deps, attemptService as any).rejectTask(task.id, 'first reason');
    await new TaskReviewerService(deps, attemptService as any).rejectTask(task.id, 'different reason');
    expect(deps.getReportsForTask).not.toHaveBeenCalled();
    expect((attemptService.beginAttempt as jest.Mock).mock.calls[0][1]).toEqual({
      successCriteria: [], reports: [], sessionRefs: ['sess-1'], completedBy: null,
    });
    expect((attemptService.beginAttempt as jest.Mock).mock.calls[1][1])
      .toEqual((attemptService.beginAttempt as jest.Mock).mock.calls[0][1]);
  });
  test('passes tasks that have explicit criteria, review-ready subtasks, and evidence', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass', 'Report includes proof'] as any });
    const deps = createDeps(task, [
      {
        id: 'report-1',
        title: 'DEV proof',
        summary: 'Verifier smoke test passed',
        content: 'npm test -- --runInBand passed\nreviewer route returned success',
      },
    ]);

    const service = new TaskReviewerService(deps);
    const outcome = await service.runReview(task.id);

    expect(outcome.decision).toBe('pass');
    expect(outcome.applied.status).toBe('completed');
    expect(outcome.applied.attemptCount).toBe(0);
    expect(deps.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
      status: 'completed',
      subtasks: [expect.objectContaining({ status: 'completed', completed: true })],
    }));
    expect(outcome.evidence.reports).toHaveLength(1);
  });

  test('rejects tasks with unfinished subtasks and bumps the attempt counter', async () => {
    const task = makeTask({
      subtasks: [
        { id: 'sub-1', text: 'Ship feature', status: 'in-progress' },
      ],
      successCriteria: ['All subtasks reviewed'] as any,
      attemptCount: 1,
    });
    const deps = createDeps(task);

    const service = new TaskReviewerService(deps);
    const outcome = await service.runReview(task.id);

    expect(outcome.decision).toBe('reject');
    expect(outcome.applied.status).toBe('todo');
    expect(outcome.applied.attemptCount).toBe(2);
    expect(outcome.findings.some((finding) => finding.message.includes('not ready for review'))).toBe(true);
  });

  test('accepts a contiguous reviewed prefix while later work remains empty', async () => {
    const task = makeTask({
      notes: 'implementation receipt commit 0123456789012345678901234567890123456789',
      subtasks: [
        { id: 'sub-0', text: 'Plan', status: 'completed' },
        { id: 'sub-1', text: 'Implemented slice', status: 'review', reviewNote: 'commit 0123456789012345678901234567890123456789' },
        { id: 'sub-2', text: 'Future slice', status: 'empty' },
      ],
      successCriteria: ['Reviewed prefix is independently verifiable'],
    });
    const slice = buildCanonicalReviewSlice(task);
    expect(slice.map((item) => 'index' in item ? item.index : null)).toEqual([1]);

    const deps = createDeps(task, [{
      id: 'report-prefix',
      title: 'Independent prefix review',
      summary: 'Reviewed prefix is independently verifiable',
      content: 'The reviewed slice and commit receipt were independently checked.',
    }]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id);
    expect(outcome.decision).toBe('pass');
    expect(outcome.applied.status).toBe('todo');
    expect(deps.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
      subtasks: [
        expect.objectContaining({ status: 'completed' }),
        expect.objectContaining({ status: 'completed', completed: true }),
        expect.objectContaining({ status: 'empty' }),
      ],
    }));
  });

  test('rejects session-only metadata without a linked review report', async () => {
    const task = makeTask({ successCriteria: ['Independent evidence is attached'] });
    const deps = createDeps(task);

    const outcome = await new TaskReviewerService(deps).runReview(task.id);

    expect(outcome.decision).toBe('reject');
    expect(outcome.findings.some((finding) => finding.message.includes('No linked review report'))).toBe(true);
  });

  test('accepts a flat Task with explicit criteria and linked Report without inventing a subtask', async () => {
    const task = makeTask({ subtasks: [], successCriteria: ['Design is source-cited'] });
    const deps = createDeps(task, [{
      id: 'report-flat', title: 'Independent design review', summary: 'Source-cited design accepted',
      content: 'Reviewer inspected the complete design and accepted the contract.',
    }]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id);
    expect(outcome.decision).toBe('pass');
    expect(outcome.applied.status).toBe('completed');
    expect(outcome.findings.some((finding) => finding.message.includes('not ready for review'))).toBe(false);
    expect(deps.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'completed', subtasks: [] }));
  });

  test('flat manual rejection records linked evidence and returns To Do without a subtask', async () => {
    const task = makeTask({ subtasks: [], successCriteria: ['Resolve independent findings'] });
    const deps = createDeps(task, [{
      id: 'report-corrections', title: 'Independent Verifier', summary: 'Changes required',
      content: 'The resumed-session uniqueness invariant is contradictory.',
    }]);
    const outcome = await new TaskReviewerService(deps).rejectTask(task.id, 'Resolve the report findings');
    expect(outcome.decision).toBe('reject');
    expect(outcome.applied.status).toBe('todo');
    expect(outcome.evidence.reports).toEqual([expect.objectContaining({ id: 'report-corrections' })]);
    expect(deps.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'todo' }));
  });

  test('rejects an unresolved failing test signal even when a report exists', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [{
      id: 'report-failing',
      title: 'Verification result',
      summary: 'pytest failing in the authorization suite',
      content: 'The implementation is not ready for acceptance.',
    }]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id);

    expect(outcome.decision).toBe('reject');
    expect(outcome.findings.some((finding) => finding.message.includes('unresolved failing'))).toBe(true);
    expect(outcome.evidence.testSignals).toEqual([]);
    expect(deps.updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
      status: 'todo',
      subtasks: [expect.objectContaining({ status: 'empty', completed: false })],
    }));
  });

  test('rejects test-required criteria without a positive test signal', async () => {
    const task = makeTask({ successCriteria: ['Frontend tests pass'] });
    const deps = createDeps(task, [{
      id: 'report-no-test-proof',
      title: 'Visual review',
      summary: 'Layout inspected in a browser',
      content: 'No automated command result is recorded in this report.',
    }]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id);

    expect(outcome.decision).toBe('reject');
    expect(outcome.findings.some((finding) => finding.message.includes('no positive test/build signal'))).toBe(true);
  });

  test('does not accept a positive test phrase from the task description', async () => {
    const task = makeTask({
      description: 'Implementation note: npm test passed',
      successCriteria: ['Frontend tests pass'],
    });
    const deps = createDeps(task, [{
      id: 'report-unrelated',
      title: 'Visual review',
      summary: 'Layout inspected in a browser',
      content: 'This report contains no automated command result.',
    }]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id);

    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.testSignals).toEqual([]);
    expect(outcome.findings.some((finding) => finding.message.includes('no positive test/build signal'))).toBe(true);
  });

  test('does not duplicate compatibility history when another Verifier already committed the attempt', async () => {
    const existingHistory = [{ id: 'persisted-verdict' }] as unknown as ReviewHistoryEntry[];
    const task = makeTask({
      successCriteria: ['Independent evidence passes'],
      reviewHistory: existingHistory,
      attemptCount: 1,
    });
    const deps = createDeps(task);
    const attemptService = {
      beginAttempt: jest.fn(async () => ({
        id: 'attempt-1',
        attemptNo: 2,
        idempotencyKey: 'review:task-123:2:snapshot:hash',
        reviewSlice: [],
        status: 'running',
      })),
      recordVerdict: jest.fn(async () => ({
        status: 'review',
        attemptCount: 1,
        applied: false,
      })),
    };

    const outcome = await new TaskReviewerService(deps, attemptService as any).runReview(task.id);

    expect(outcome.applied.mutated).toBe(false);
    expect(outcome.applied.reviewHistoryLength).toBe(1);
    expect(deps.updateTask).not.toHaveBeenCalled();
    expect(deps.notifyEscalation).not.toHaveBeenCalled();
  });

  test('evaluates tasks without custom success criteria using built-in default baseline instead of escalating for missing criteria', async () => {
    const task = makeTask({ maxRetries: 2 as any });
    const deps = createDeps(task);

    const service = new TaskReviewerService(deps);
    const outcome = await service.runReview(task.id);

    expect(outcome.decision).toBe('reject');
    expect(outcome.applied.status).toBe('todo');
    expect(outcome.evidence.successCriteria.length).toBeGreaterThanOrEqual(2);
    expect(outcome.findings.some((finding) => /missing success criteria/i.test(finding.message))).toBe(false);
    expect(deps.notifyEscalation).not.toHaveBeenCalled();
  });

  test('supersedes an older failing Report only through the recorded supersession link, preserving it as resolved history', async () => {
    const task = makeTask({ successCriteria: ['All targeted acceptance tests pass'] });
    const reports = [
      {
        id: B_ID,
        title: 'Independent Verifier Verdict',
        summary: 'Accepted the rework',
        content: 'jest: 42 passed, 0 failed. All acceptance tests pass.',
        createdAt: T2,
        updatedAt: T2,
      },
      {
        id: A_ID,
        title: 'Round 1 verification',
        summary: 'Initial attempt',
        content: 'jest: 3 tests failed',
        createdAt: T1,
        updatedAt: T1,
      },
    ];

    const unlinked = await new TaskReviewerService(createDeps(task, reports)).runReview(task.id, { dryRun: true });
    expect(unlinked.decision).toBe('reject');
    expect(unlinked.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');

    const linked = await new TaskReviewerService(createDeps(task, reports, [link(A_ID, B_ID)])).runReview(task.id, { dryRun: true });
    expect(linked.decision).toBe('pass');
    expect(linked.evidence.reports).toHaveLength(2);
    const historical = linked.evidence.reports.find((r) => r.id === A_ID);
    expect(historical?.disposition).toBe('resolved_historical');
    expect(historical?.dispositionReason).toContain('Task Reference');
    expect(linked.evidence.reports.find((r) => r.id === B_ID)?.disposition).toBe('current_pass');
    expect(linked.evidence.resolvedTestSignals).toEqual([expect.stringContaining('jest: 3 tests failed')]);
    expect(linked.findings.some((f) => f.severity === 'info' && f.message.includes('Historical or superseded'))).toBe(true);
  });

  // Owner ruling E762: the link is a verify act. A stored row whose writer does
  // not hold that act now (an implementer, a row from before the rule, a row
  // with no recorded writer) is ignored, so it can never be used to pass.
  test.each([
    ['an implementer', IMPLEMENTER],
    ['no recorded writer', null],
  ])('a recorded link written by %s is ignored', async (_name, writer) => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Follow-up', summary: null, content: 'lint passed', createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ], [link(A_ID, B_ID, writer)]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');
  });

  test('a run without a writer-standing reader honours no link', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Verdict', summary: null, content: 'npm test passed', createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ], [link(A_ID, B_ID)]);
    delete deps.supersessionLinkWriterHoldsStanding;
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
  });

  test('a run without a supersession reader supersedes nothing', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Verdict', summary: null, content: 'npm test passed', createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ], [link(A_ID, B_ID)]);
    delete deps.getSupersessionLinks;
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
  });

  // Review brief 3.3: the beta.131 rules marked this evidence resolved; beta.128 rejected it, and so must every release after.
  test('an older failing Report naming no sha is NOT superseded by a newer Report that only says lint passed', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Follow-up', summary: null, content: 'lint passed', createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');
    expect(outcome.findings.some((f) => f.severity === 'error' && f.message.includes('unresolved failing'))).toBe(true);
  });

  test('a newer clean Report after a recorded rejection does not supersede the failing Report without a link', async () => {
    const task = makeTask({
      successCriteria: ['All Verifier tests pass'],
      reviewHistory: [{
        id: 'rev-1', decision: 'reject', summary: 'rejected', triggeredBy: 'system',
        createdAt: '2026-11-05T10:00:00.000Z', completedAt: '2026-11-05T10:05:00.000Z',
        findings: [], evidence: { successCriteria: [], reports: [], sessionRefs: [] },
      }] as unknown as ReviewHistoryEntry[],
    });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Rework', summary: null, content: 'npm test passed', createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');
  });

  test('a failing Report on an older commit is not superseded by a clean Report on the Task candidate without a link', async () => {
    const candidate = 'e43025aa99bc10df5b43c1a27b0cb59b2c1a9f1d';
    const task = makeTask({ notes: `Candidate commit ${candidate}`, successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Candidate run', summary: null, content: `commit ${candidate}: npm test passed`, createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Old run', summary: null, content: 'commit aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');
  });

  test('prose in the newer Report naming the failing Report as superseded is not a recorded link', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      {
        id: B_ID, title: 'Verdict', summary: `Supersedes ${A_ID}`,
        content: `npm test passed. Supersedes and resolves Report ${A_ID}.`,
        handover: { schema_version: 1, decisions: [`Report ${A_ID} superseded`], assumptions: [], alternatives_rejected: [], unresolved_questions: [] },
        createdAt: T2, updatedAt: T2,
      },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');
  });

  test('an archived failing Report is not superseded by a newer active clean Report without a link', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Verdict', summary: null, content: 'npm test passed', createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', status: 'archived', createdAt: T1, updatedAt: T1 },
    ]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');
  });

  test.each([
    ['the link names a different superseded Report', [link(OTHER_ID, B_ID)], {}],
    ['the link names a superseding Report outside the evidence set', [link(A_ID, OTHER_ID)], {}],
    ['the superseding Report is older than the failing one', [link(A_ID, B_ID)], { bCreatedAt: '2026-11-05T08:00:00.000Z' }],
    ['the superseding Report was created at the same instant', [link(A_ID, B_ID)], { bCreatedAt: T1 }],
    ['the superseding Report has no creation time', [link(A_ID, B_ID)], { bCreatedAt: null }],
    ['the superseding Report itself carries a failing line', [link(A_ID, B_ID)], { bContent: 'npm test passed\nvitest: 1 test failed' }],
    ['the superseding Report has no positive test signal', [link(A_ID, B_ID)], { bContent: 'Reviewed the change.' }],
    ['the superseding Report is archived', [link(A_ID, B_ID)], { bStatus: 'archived' }],
    ['the superseding Report has unresolved handover questions', [link(A_ID, B_ID)], { bQuestions: ['Is the flake real?'] }],
    ['the link points the wrong way round', [link(B_ID, A_ID)], {}],
  ])('a recorded link does not supersede when %s', async (_name, links, opts: Record<string, any>) => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      {
        id: B_ID, title: 'Verdict', summary: null,
        content: opts.bContent ?? 'npm test passed',
        ...(opts.bStatus ? { status: opts.bStatus } : {}),
        ...(opts.bQuestions ? { handover: { schema_version: 1, decisions: [], assumptions: [], alternatives_rejected: [], unresolved_questions: opts.bQuestions } } : {}),
        ...(opts.bCreatedAt === null ? {} : { createdAt: opts.bCreatedAt ?? T2 }),
        updatedAt: T2,
      },
      { id: A_ID, title: 'Verification', summary: null, content: 'jest: 3 tests failed', createdAt: T1, updatedAt: T1 },
    ], links as ReportSupersessionLink[]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).not.toBe('resolved_historical');
  });

  test.each([
    ['its title', { title: 'Rework after round 1 failure' }],
    ['its title (historical)', { title: 'Historical baseline' }],
    ['its summary', { summary: 'Prior attempt failure, preserved in historical record' }],
  ])('words in %s never mark the failing lines of a Report resolved', async (_name, fields: Record<string, string>) => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [{
      id: A_ID, title: 'Verification', summary: null,
      content: 'jest: 2 tests failed\nbuild passed',
      createdAt: T1, updatedAt: T1,
      ...fields,
    }]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.resolvedTestSignals ?? []).toEqual([]);
    expect(outcome.evidence.reports[0]?.disposition).toBe('conflicting');
  });

  test.each([
    '## Root cause',
    '## Background',
    '### Context & Historical Reconciliation',
    '## Baseline',
    '## Prior round',
  ])('a failing line under the heading "%s" is still a current failure', async (heading) => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [{
      id: A_ID, title: 'Verification', summary: null,
      content: [heading, 'jest: 3 tests failed', '## Current run', 'npm test passed'].join('\n'),
      createdAt: T1, updatedAt: T1,
    }]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports[0]?.disposition).toBe('conflicting');
    expect(outcome.evidence.resolvedTestSignals ?? []).toEqual([]);
  });

  test.each([
    'jest: 3 tests failed in the earlier run',
    'Historically, jest: 3 tests failed',
    'pytest failed in the four negative cases',
    'the stale-input test failed',
    'jest failed on the cancelled native test request',
    'pytest failed with 1 failed in baseline before fix',
    'superseded: jest failed twice',
  ])('a line calling itself historical is still a current failure: "%s"', async (line) => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [
      { id: B_ID, title: 'Current run', summary: null, content: 'npm test passed', createdAt: T2, updatedAt: T2 },
      { id: A_ID, title: 'Verification', summary: null, content: line, createdAt: T1, updatedAt: T1 },
    ]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === A_ID)?.disposition).toBe('current_failure');
  });

  test('a failing line that itself says the check then passed stays resolved in place (unchanged from before the disposition contract)', async () => {
    const task = makeTask({ successCriteria: ['All Verifier tests pass'] });
    const deps = createDeps(task, [{
      id: A_ID, title: 'Verification', summary: null,
      content: 'jest failed on the first run, fixed the fixture and it is now passing', createdAt: T1, updatedAt: T1,
    }]);
    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('pass');
    expect(outcome.evidence.resolvedTestSignals?.length).toBe(1);
  });

  test('fails closed when linked evidence includes an inaccessible or restricted Report', async () => {
    const task = makeTask({
      successCriteria: ['All Verifier tests pass'],
    });
    const deps = createDeps(task, [
      {
        id: 'report-public',
        title: 'Accessible report',
        summary: 'npm test passed',
        content: 'All Verifier tests pass.',
        accessible: true,
      },
      {
        id: 'report-private',
        title: 'Restricted report',
        summary: null,
        content: '',
        accessible: false,
        visibility: 'inaccessible',
      },
    ]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === 'report-private')?.disposition).toBe('inaccessible');
    expect(
      outcome.findings.some(
        (f) => f.severity === 'error' && f.message.includes('inaccessible or restricted report'),
      ),
    ).toBe(true);
  });

  test('fails closed on ambiguous or conflicting pass/fail signals for the same candidate', async () => {
    const candidateSha = 'cccccccccccccccccccccccccccccccccccccccc';
    const task = makeTask({
      notes: `Candidate ${candidateSha}`,
      successCriteria: ['All Verifier tests pass'],
    });
    const deps = createDeps(task, [
      {
        id: 'report-conflicting',
        title: 'Ambiguous verification report',
        summary: `Candidate ${candidateSha} test run`,
        content: [
          `Candidate ${candidateSha}: unit suite npm test passed.`,
          `Integration suite: pytest failed with 3 failed tests in live run.`,
        ].join('\n'),
        createdAt: '2026-11-05T15:00:00.000Z',
        updatedAt: '2026-11-05T15:00:00.000Z',
      },
    ]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports[0]?.disposition).toBe('conflicting');
    expect(
      outcome.findings.some(
        (f) => f.severity === 'error' && f.message.includes('ambiguous or conflicting'),
      ),
    ).toBe(true);
  });

  test('does not allow prose claims without positive test signals or reports with unresolved handover questions to supersede failures', async () => {
    const task = makeTask({
      successCriteria: ['All Verifier tests pass'],
    });
    const deps = createDeps(task, [
      {
        id: 'report-prose-only',
        title: 'Follow-up note',
        summary: 'Everything is fixed now',
        content: 'Addressed the feedback in the latest branch.',
        createdAt: '2026-11-05T16:00:00.000Z',
        updatedAt: '2026-11-05T16:00:00.000Z',
      },
      {
        id: 'report-earlier-fail',
        title: 'Earlier test failure',
        summary: 'vitest failed',
        content: 'vitest failed with 1 failed test.',
        createdAt: '2026-11-05T15:00:00.000Z',
        updatedAt: '2026-11-05T15:00:00.000Z',
      },
    ]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
    expect(outcome.decision).toBe('reject');
    expect(outcome.evidence.reports.find((r) => r.id === 'report-earlier-fail')?.disposition).toBe('current_failure');
  });

  test('leaves attemptCount retry budget and task status unchanged on dryRun even when decision is reject or escalate', async () => {
    const task = makeTask({
      attemptCount: 1,
      maxRetries: 3 as any,
      successCriteria: ['All Verifier tests pass'],
      reviewHistory: [{ id: 'existing-1' }] as unknown as ReviewHistoryEntry[],
    });
    const deps = createDeps(task, [
      {
        id: 'report-fail',
        title: 'Current failing run',
        summary: 'jest failed',
        content: 'jest failed: 2 failed tests in current candidate.',
      },
    ]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });

    expect(outcome.decision).toBe('reject');
    expect(outcome.applied).toEqual({
      mutated: false,
      status: 'review',
      attemptCount: 1,
      maxRetries: 3,
      reviewHistoryLength: 1,
    });
    expect(outcome.historyEntry.statusBefore).toBe('review');
    expect(outcome.historyEntry.statusAfter).toBe('review');
    expect(deps.updateTask).not.toHaveBeenCalled();
    expect(deps.notifyEscalation).not.toHaveBeenCalled();
  });

  test('synthesizes built-in default baseline criteria in runReview when custom criteria are absent', async () => {
    const task = makeTask({
      description: 'Compare deliverables against Task description and Subtasks',
      successCriteria: [],
      definitionOfDone: undefined,
    });
    const deps = createDeps(task, [{
      id: 'report-default-criteria',
      title: 'Baseline review evidence',
      summary: 'Checks and deliverables match description',
      content: 'npm test passed cleanly; deliverables verified against Task Description and Subtasks.',
    }]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id);

    expect(outcome.decision).toBe('pass');
    expect(outcome.evidence.successCriteria.length).toBeGreaterThanOrEqual(2);
    expect(outcome.evidence.successCriteria[0]).toContain('Task Description');
  });

  test('ignores inline markdown formatting and zero-count failure summaries when passing reports', async () => {
    const task = makeTask({
      successCriteria: ['All Verifier tests pass'],
    });
    const deps = createDeps(task, [
      {
        id: 'report-md-zero',
        title: 'Verification with markdown counts',
        summary: '**vitest**: 145 passed (`0` failed, `0` skipped)',
        content: [
          'Unit `vitest` suite: **145** passed (`0` failed, `0` skipped).',
          'Integration `jest` tests: *failed=0*, `failed: 0`, _no_ failed assertions, **zero** failed.',
          'Playwright UI tests (`desktop-1440`, `mobile-390`): `failed5xx=[]`, `0` skipped, 16 passed.',
          'Typecheck (`type-check`): `0/145` failed, exited 0.',
        ].join('\n'),
      },
    ]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });

    expect(outcome.decision).toBe('pass');
    expect(outcome.findings).toEqual([]);
    expect((outcome.evidence.testSignals ?? []).length).toBeGreaterThanOrEqual(1);
    expect(outcome.evidence.reports[0]?.disposition).toBe('current_pass');
  });

  test('ignores benign compound test-topic phrases in passing reports without false positives', async () => {
    const task = makeTask({
      successCriteria: ['All Verifier tests pass'],
    });
    const deps = createDeps(task, [
      {
        id: 'report-benign-topics',
        title: 'Regression verification report',
        summary: 'All suites passed cleanly',
        content: [
          'vitest: failure-handling regression coverage and failure mode / failure case / failure path checks passed.',
          'jest: fail-closed 401 posture and fail-safe fallback tests passed (0 failed).',
          'AccessMapService tests covering 504 timeout fix, timeout handling, and timeout regression: 281 passed.',
          'UI tests covering failed save/clear/draft coverage and failed login validation: 19 passed.',
        ].join('\n'),
      },
    ]);

    const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });

    expect(outcome.decision).toBe('pass');
    expect(outcome.findings).toEqual([]);
    expect((outcome.evidence.testSignals ?? []).length).toBeGreaterThanOrEqual(1);
    expect(outcome.evidence.reports[0]?.disposition).toBe('current_pass');
  });

  test('negative control: still catches real failures on markdown-formatted lines and mixed benign+failure lines', async () => {
    const mixedLines = [
      'vitest (`0` failed in unit, `fail-closed` ok) — integration tests failed with 2 failed tests',
      'jest: failure-handling regression coverage failed with 1 failed test',
      'npm test: 0 failed in unit suite; type-check timed out',
      'vitest: failed save/clear/draft coverage — 2 failed',
      '**pytest** `failed` with **3** failures in smoke suite',
    ];

    for (const [idx, badLine] of mixedLines.entries()) {
      const task = makeTask({
        successCriteria: ['All Verifier tests pass'],
      });
      const deps = createDeps(task, [
        {
          id: `report-mixed-${idx}`,
          title: 'Mixed signal verification',
          summary: 'Verification run',
          content: [
            'vitest: 10 passed (`0` failed).',
            badLine,
          ].join('\n'),
        },
      ]);

      const outcome = await new TaskReviewerService(deps).runReview(task.id, { dryRun: true });
      expect(outcome.decision).toBe('reject');
      expect(outcome.evidence.reports[0]?.disposition).toBe('conflicting');
      expect(
        outcome.findings.some(
          (f) => f.severity === 'error' && (f.message.includes('unresolved failing') || f.message.includes('ambiguous or conflicting')),
        ),
      ).toBe(true);
    }
  });

  test('Track 14F: ignores sanitized release/outcome quotes (failure alert, meta-signal taxonomy, negated findings) while failing closed on mixed/real lines', async () => {
    const cleanTask = makeTask({
      successCriteria: ['All Verifier tests pass'],
    });
    const cleanDeps = createDeps(cleanTask, [
      {
        id: 'report-14f-clean',
        title: 'Verification summary quoting prior gate findings and failure UI coverage',
        summary: 'All suites passed cleanly (`0` failed)',
        content: [
          'Regression test suites closing empty/null Custom CSS, Clear Custom CSS UI + failure alert, reverse classic -> relayhall Orb switch, and Orb save failure handling: 32 passed.',
          'Failure toast, failure notice, failure indicator, and failure warning regression tests passed.',
          'The automated review cited ambiguous or conflicting current test/build signals and an unresolved failing test/build signal in the C2 paragraph.',
          'The automated gate cited conflicting current test/build signals and an unresolved negative signal.',
          'The linked verification output neither establishes a new Sidebar test failure nor shows any regression.',
          'Static analysis does not establish a new build error and does not identify any test timeout.',
          'Criterion 4 — Supported by reported notify/ring/bundle contract suites: R1 267 passed with 2 live codex-cli environment skips and 13/13 gates; combined integration 271 passed with the same 2 skips and 21/21 gates, CI 10415 8/8. The skipped live codex-cli tests are disclosed and do not directly establish a notification branding failure.',
          'vitest: 44 passed (`0` failed).',
        ].join('\n'),
      },
    ]);

    const cleanOutcome = await new TaskReviewerService(cleanDeps).runReview(cleanTask.id, { dryRun: true });
    expect(cleanOutcome.decision).toBe('pass');
    expect(cleanOutcome.findings).toEqual([]);
    expect((cleanOutcome.evidence.testSignals ?? []).length).toBeGreaterThanOrEqual(1);
    expect(cleanOutcome.evidence.reports[0]?.disposition).toBe('current_pass');

    const badMixedLines = [
      'Clear Custom CSS UI + failure alert regression tests: jest: 1 failed',
      'The automated review cited ambiguous or conflicting current test/build signals and an unresolved failing test/build signal — tests failed in CI',
      'neither establishes a new Sidebar test failure, however build failed',
      'do not directly establish a notification branding failure, however build failed',
      'tests failed',
      'build failed',
    ];
    for (const [idx, badLine] of badMixedLines.entries()) {
      const badTask = makeTask({
        successCriteria: ['All Verifier tests pass'],
      });
      const badDeps = createDeps(badTask, [
        {
          id: `report-14f-bad-${idx}`,
          title: 'Mixed or genuinely failing run',
          summary: 'Verification run',
          content: [
            'vitest: 10 passed (`0` failed).',
            badLine,
          ].join('\n'),
        },
      ]);

      const badOutcome = await new TaskReviewerService(badDeps).runReview(badTask.id, { dryRun: true });
      expect(badOutcome.decision).toBe('reject');
      expect(badOutcome.evidence.reports[0]?.disposition).toBe('conflicting');
      expect(
        badOutcome.findings.some(
          (f) => f.severity === 'error' && (f.message.includes('unresolved failing') || f.message.includes('ambiguous or conflicting')),
        ),
      ).toBe(true);
    }
  });

  test('ignores changelog/feature-name prose (negated-failure hardening, failure classifier, false-positive descriptions) while still catching mixed/real failures', async () => {
    const cleanTask = makeTask({
      successCriteria: ['All Verifier tests pass'],
    });
    const cleanDeps = createDeps(cleanTask, [
      {
        id: 'report-changelog-prose-clean',
        title: 'Release report with changelog scope bullets',
        summary: 'All CI suites passed cleanly (`0` failed)',
        content: [
          '- Item 3 (f79ec3e7): RH-23 current-symlink SettingsWatch test and `TaskReviewerService` negated-failure hardening (391 passed, 0 failed).',
          '- Added test-output classifier refinement for `TaskReviewerService` negated-failure clause and watcher tests.',
          '- Improved failure-signal classifier, failure-pattern matching, failure wording, and false-positive test failure suppression across unit tests.',
          '- Verified zero-failure, non-failure, benign failure descriptors, and fail-open fallback tests in build and lint checks (266 passed).',
        ].join('\n'),
      },
    ]);

    const cleanOutcome = await new TaskReviewerService(cleanDeps).runReview(cleanTask.id, { dryRun: true });
    expect(cleanOutcome.decision).toBe('pass');
    expect(cleanOutcome.findings).toEqual([]);
    expect(cleanOutcome.evidence.reports[0]?.disposition).toBe('current_pass');

    const badMixedLines = [
      'Watcher tests & TaskReviewerService negated-failure hardening — jest: 2 failed',
      'TaskReviewerService failure-classifier hardening: pytest failed with 1 failed test',
      'false-positive test failure check ok, however build failed',
      'zero-failure check — unit tests timed out',
    ];
    for (const [idx, badLine] of badMixedLines.entries()) {
      const badTask = makeTask({
        successCriteria: ['All Verifier tests pass'],
      });
      const badDeps = createDeps(badTask, [
        {
          id: `report-changelog-prose-bad-${idx}`,
          title: 'Mixed changelog prose plus real failure',
          summary: 'Verification run',
          content: [
            'vitest: 10 passed (`0` failed).',
            badLine,
          ].join('\n'),
        },
      ]);

      const badOutcome = await new TaskReviewerService(badDeps).runReview(badTask.id, { dryRun: true });
      expect(badOutcome.decision).toBe('reject');
      expect(badOutcome.evidence.reports[0]?.disposition).toBe('conflicting');
      expect(
        badOutcome.findings.some(
          (f) => f.severity === 'error' && (f.message.includes('unresolved failing') || f.message.includes('ambiguous or conflicting')),
        ),
      ).toBe(true);
    }
  });
});
