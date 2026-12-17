import { randomUUID } from 'crypto';
import { ConflictFault, NotFoundFault } from '../utils/httpErrors';
import {
  type ReviewEvidenceDisposition,
  type ReviewEvidenceReportSummary,
  type ReviewFinding,
  type ReviewHistoryEntry,
  type Task,
  type TaskStatus,
  allSubtaskStatusesDone,
  taskManagerDB,
} from './TaskManagerDB';
import { reportManager, type ReviewerReportSummary, type ReportSupersessionLink } from './ReportManager';
import type { FeedActorRef } from './FeedEventService';
import { taskNotificationService } from './TaskNotificationService';
import { discordThreadService } from './DiscordThreadService';
import { taskSessionEvidenceService } from './TaskSessionEvidenceService';
import { authorizationRepository } from './AuthorizationRepository';
import type { AuthorizationActor } from './AuthorizationService';
import { taskElementService } from './TaskElementService';
import { supersessionLinkWriteBasis } from './VerificationModes';
import { pool } from '../db/connection';
import { resolveEffectiveSuccessCriteria } from '../utils/defaultSuccessCriteria';
import {
  hashReviewReports,
  taskReviewAttemptService,
  type ReviewAttemptIdentity,
  type TaskReviewAttemptService,
} from './TaskReviewAttemptService';

const DEFAULT_MAX_RETRIES = 3;
const REVIEW_HISTORY_LIMIT = 20;
const POSITIVE_TEST_SIGNAL_PATTERN = /(?:\b\d+\s+(?:tests?\s+)?passed\b|\b(?:pytest|jest|vitest|npm test|pnpm test|bun test|cargo test|go test|tests?)\b.{0,80}\bpass(?:ed|ing)?\b|\b(?:build|compile|lint|type[ -]?check)\b.{0,80}\b(?:succeeded|passed|exit(?:ed)?\s+0)\b)/i;
const NEGATIVE_TEST_SIGNAL_PATTERN = /\b(?:pytest|jest|vitest|npm test|pnpm test|bun test|cargo test|go test|tests?|build|compile|lint|type[ -]?check)\b.{0,80}(?<!\b0\s)(?<!\bno\s)(?<!\bzero\s)\b(?:fail(?:ed|ing|ure)?|errored|timeout|timed out)\b/i;
const INLINE_MARKDOWN_PATTERN = /[`*]+|(?<!\w)_+|_+(?!\w)/g;
const ZERO_NEGATIVE_COUNT_PATTERN = /\b(?:(?:0|no|zero|without)\s+(?:[a-z0-9_-]+\s+){0,2}(?:failed|failing|failures?|errored|timeouts?)|0\s*\/\s*\d+\s+(?:failed|failing|failures?|errored)|(?:failed|failing|failures?|errored|timeouts?)[a-z0-9_]*\s*(?:=|:)\s*(?:(?:0|none|false)\b|\[\s*\]))/gi;
const BENIGN_NEGATIVE_TOPIC_PATTERN = new RegExp(
  [
    // UI / regression / classifier topic descriptors (e.g. fail-closed, failure-handling, failure alert,
    // failure hardening, failure-signal classifier, timeout fix, failed save/clear/draft)
    String.raw`\b(?:fail[-_\s]*(?:closed|safe|fast|open|forward|over)|failure[-_\s]+(?:handling|modes?|cases?|paths?|recovery|injection|scenarios?|states?|messages?|banners?|alerts?|toasts?|notices?|indicators?|warnings?|telemetry|hardening|classif(?:ier|ication)|match(?:ing|er)|patterns?|clauses?|wording|phrasing|triggers?|rules?|filters?|guards?|detect(?:ion|or)|descriptors?|terminology|regex(?:es)?|prose|false[-_\s]+positives?|signals?[-_\s]+(?:hardening|classif(?:ier|ication)|match(?:ing|er)|patterns?|clauses?|wording|phrasing|triggers?|filters?|guards?|false[-_\s]+positives?))|(?:timeout|timed[- ]out)[-_\s]+(?:fix(?:es)?|handling|regression|guards?|protection|workarounds?|budgets?|configs?|configuration|thresholds?|tests?|specs?)|failed[-_\s]+(?:save|clear|draft|login|sign[- ]?in|auth|validation|requests?|upload|submit|submission|write|mutation)(?:\s*\/\s*(?:save|clear|draft|login|sign[- ]?in|auth|validation|requests?|upload|submit|submission|write|mutation))*)\b`,
    // Negated / non-failure / zero-failure / false-positive changelog & feature-name descriptors
    // (e.g. "TaskReviewerService negated-failure hardening", "negated-failure clause",
    // "false-positive test failures", "zero-failure", "non-failure")
    String.raw`\b(?:(?:negated|non|benign|false[-_\s]+positive)[-_\s]+|(?:0|no|zero)[-_])(?:(?:test|build|check)[-_\s]+)?fail(?:ed|ing|ure)?s?\b`,
    // Meta-signal taxonomy phrases describing prior evidence-gate findings
    String.raw`\b(?:test(?:\/build)?|build)\s+signals?\s+and\s+(?:an?\s+)?unresolved\s+(?:failing|negative)\s+(?:(?:test(?:\/build)?|build)\s+)?signals?\b`,
    String.raw`\b(?:unresolved|conflicting|ambiguous(?:\/conflicting|\s+or\s+conflicting)?)\s+(?:current\s+)?(?:(?:failing|negative)\s+)?(?:(?:test(?:\/build)?|build)\s+)?signals?\b`,
    // Explicit negated-finding clauses (e.g. "neither establishes a new Sidebar test failure",
    // "do not directly establish a notification branding failure")
    String.raw`\b(?:neither\s+(?:[a-z]+\s+)?establishes|does\s+not\s+(?:[a-z]+\s+)?(?:establish|report|identify|show)|do\s+not\s+(?:[a-z]+\s+)?(?:establish|report|identify|show))\s+(?:a\s+|an\s+|any\s+)?(?:new\s+)?(?:[a-z0-9_-]+\s+){0,4}(?:failure|error|timeout)s?\b`,
  ].join('|'),
  'gi',
);
// A failing line is resolved in place only when the SAME line says the check
// then passed ("failed, fixed, now passing"). Nothing else in a Report — its
// title, its summary, a section heading, or words calling a line historical —
// turns a failing line into resolved evidence. An older failing Report is
// superseded only through a supersession link the server recorded (a Task
// Reference of kind `report` carrying `metadata.supersedesReportId`; see
// `ReportManager.getSupersessionLinksForTask`).
const RESOLVED_NEGATIVE_PATTERN = /\b(?:resolved|fixed|now|then|subsequently|after (?:the )?fix)\b.{0,60}\bpass(?:ed|ing)?\b/i;

function stripInlineMarkdown(line: string): string {
  return line.replace(INLINE_MARKDOWN_PATTERN, '');
}

/**
 * Detect genuine unresolved negative test/build/check signals after stripping
 * explicit zero-count expressions (`0 failed`, `failed=0`, `failed5xx=[]`,
 * `no failed`, `zero failed`) and benign test-topic descriptors (`fail-closed`,
 * `failure-handling`, `timeout fix`, `failed save/clear/draft`). Scrubbing
 * benign spans before testing keeps mixed lines (containing both a benign
 * phrase and a real failure) flagged as negative.
 */
function hasNegativeTestSignal(plainLine: string): boolean {
  const scrubbed = plainLine
    .replace(ZERO_NEGATIVE_COUNT_PATTERN, ' ')
    .replace(BENIGN_NEGATIVE_TOPIC_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!scrubbed) return false;
  return NEGATIVE_TEST_SIGNAL_PATTERN.test(scrubbed);
}
const TEST_REQUIRED_PATTERN = /\b(?:tests?|build|compile|lint|type[ -]?check)\b/i;
const CANDIDATE_SHA_PATTERN = /\b(?:commit|candidate|sha|deployed|exact|on)\s*[:=#]?\s*([0-9a-f]{7,40})\b/gi;
const RAW_SHA40_PATTERN = /\b([0-9a-f]{40})\b/gi;

export type { ReviewEvidenceDisposition, ReviewEvidenceReportSummary };

export interface ReviewEvidenceEvaluation {
  reports: ReviewEvidenceReportSummary[];
  testSignals: string[];
  negativeTestSignals: string[];
  resolvedTestSignals: string[];
  inaccessibleReportIds: string[];
  conflictingSignals: string[];
}

export interface ReviewerDependencies {
  getTask(taskId: string): Promise<Task | undefined>;
  updateTask(taskId: string, updates: Partial<Task>, feedActor?: FeedActorRef): Promise<Task>;
  getReportsForTask(taskId: string, actor?: AuthorizationActor | null): Promise<ReviewerReportSummary[]>;
  /** The supersession links the server recorded on this Task. Absent = none:
   * without a recorded link no failing Report is ever superseded. */
  getSupersessionLinks?(taskId: string): Promise<ReportSupersessionLink[]>;
  /** Owner ruling E762: does the recorded writer of a link hold the standing
   * to record it NOW (the Task's Verifier or account owner/Main, never an
   * implementation seat)? Absent = no link is honoured. */
  supersessionLinkWriterHoldsStanding?(taskId: string, principalId: string | null): Promise<boolean>;
  getExecutionEvidence?(taskId: string): Promise<Pick<ReviewHistoryEntry['evidence'], 'sessionRefs' | 'completedBy'>>;
  notifyEscalation(task: Task, summary: string): Promise<void>;
  resolveReviewedSubtasks?(taskId: string, outcome: 'accepted' | 'rejected' | 'stuck', note?: string): Promise<boolean>;
}

export interface ReviewOutcome {
  decision: 'pass' | 'reject' | 'escalate';
  summary: string;
  findings: ReviewFinding[];
  evidence: ReviewHistoryEntry['evidence'];
  applied: {
    status: TaskStatus;
    attemptCount: number;
    maxRetries: number;
    reviewHistoryLength: number;
    mutated: boolean;
  };
  historyEntry: ReviewHistoryEntry;
}

interface RunReviewOptions {
  dryRun?: boolean;
  triggeredBy?: 'user' | 'agent' | 'system';
  /** Card 5854f0d6, round 2: the person whose manual rejection this is; the
   * feed rows of its writes record them (attribution only, never authority). */
  feedActor?: FeedActorRef;
  /** Caller authorization identity for verifying per-Report readability. */
  actor?: AuthorizationActor | null;
}

function normalizeTextList(value: string | string[] | undefined | null): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value !== 'string') {
    return [];
  }
  return value
    .split(/\n|;/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function truncate(text: string, max = 200): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, max - 3)}...`;
}

function extractCandidateShas(text: string | undefined | null): string[] {
  if (!text) return [];
  const shas = new Set<string>();
  for (const match of text.matchAll(RAW_SHA40_PATTERN)) {
    if (match[1]) shas.add(match[1].toLowerCase());
  }
  for (const match of text.matchAll(CANDIDATE_SHA_PATTERN)) {
    const candidate = match[1]?.toLowerCase();
    // Require at least one digit and one hex letter (or 40 chars) so ordinary words like "defaced" don't match.
    if (candidate && (candidate.length === 40 || (/[0-9]/.test(candidate) && /[a-f]/.test(candidate)))) {
      shas.add(candidate);
    }
  }
  return Array.from(shas);
}

function shasMatch(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function reportTimestamp(report: ReviewerReportSummary): number | null {
  return parseTimestamp(report.updatedAt ?? report.createdAt ?? null);
}

export class TaskReviewerService {
  private readonly attemptService?: TaskReviewAttemptService;

  constructor(
    private readonly deps: ReviewerDependencies = defaultDependencies,
    attemptService?: TaskReviewAttemptService,
  ) {
    this.attemptService = attemptService || (deps === defaultDependencies ? taskReviewAttemptService : undefined);
  }

  async runReview(taskId: string, options: RunReviewOptions = {}): Promise<ReviewOutcome> {
    const task = await this.requireTask(taskId);
    const triggeredBy = options.triggeredBy || 'user';
    const maxRetries = task.maxRetries ?? DEFAULT_MAX_RETRIES;
    const explicitCriteria = normalizeTextList(task.successCriteria ?? task.definitionOfDone);
    const resolvedCriteria = resolveEffectiveSuccessCriteria({
      successCriteria: explicitCriteria,
      title: task.title,
      description: task.description,
      subtasks: task.subtasks,
    });
    const successCriteria = resolvedCriteria.items;
    const reports = await this.deps.getReportsForTask(task.id, options.actor);
    const recordedLinks = this.deps.getSupersessionLinks
      ? await this.deps.getSupersessionLinks(task.id)
      : [];
    // A stored link counts only while its recorded writer holds the act: a
    // row written by an implementer (directly, or before E762) is ignored.
    const supersessionLinks: ReportSupersessionLink[] = [];
    if (this.deps.supersessionLinkWriterHoldsStanding) {
      for (const link of recordedLinks) {
        if (link.createdByPrincipalId
          && await this.deps.supersessionLinkWriterHoldsStanding(task.id, link.createdByPrincipalId)) supersessionLinks.push(link);
      }
    }
    const evaluated = this.evaluateReportEvidence(task, reports, supersessionLinks);
    const testSignals = evaluated.testSignals;
    const negativeTestSignals = evaluated.negativeTestSignals;
    const executionEvidence = await this.executionEvidence(task.id);
    const evidence: ReviewHistoryEntry['evidence'] = {
      successCriteria,
      reports: evaluated.reports,
      ...executionEvidence,
      testSignals,
      ...(evaluated.resolvedTestSignals.length > 0 ? { resolvedTestSignals: evaluated.resolvedTestSignals } : {}),
    };

    let attempt: ReviewAttemptIdentity | undefined;
    if (!options.dryRun && this.attemptService) {
      attempt = await this.attemptService.beginAttempt(task, (task.subtasks || []).length === 0
        ? { ...evidence, reportDigest: hashReviewReports(reports) }
        : evidence);
    }

    const findings: ReviewFinding[] = [];
    if (task.status !== 'review') {
      findings.push({
        severity: 'error',
        message: `Task is not currently in review (status=${task.status}).`,
        evidence: [task.status],
      });
    }

    const subtasks = task.subtasks || [];
    const firstReviewIndex = subtasks.findIndex((subtask) => subtask.status === 'review');
    const invalidPrefix = firstReviewIndex < 0
      ? subtasks
      : subtasks.slice(0, firstReviewIndex).filter((subtask) => !['completed', 'skipped'].includes(subtask.status));
    const reviewGap = firstReviewIndex >= 0 && subtasks
      .slice(firstReviewIndex + 1)
      .some((subtask, relativeIndex) => subtask.status === 'review'
        && subtasks[firstReviewIndex + relativeIndex].status !== 'review');
    if (subtasks.length > 0 && (firstReviewIndex < 0 || invalidPrefix.length > 0 || reviewGap)) {
      findings.push({
        severity: 'error',
        message: 'Task is not ready for review: review items must form a contiguous slice after a completed/skipped prefix.',
        evidence: invalidPrefix.map((subtask) => `[${subtask.status}] ${subtask.text}`),
      });
    }

    if (successCriteria.length === 0) {
      findings.push({
        severity: 'error',
        message: 'Task has no explicit success criteria for the automated Verifier to evaluate.',
      });
    }

    if (reports.length === 0) {
      findings.push({
        severity: 'error',
        message: 'No linked review report was found; session metadata alone cannot prove an implementation attempt.',
      });
    }

    if (evaluated.inaccessibleReportIds.length > 0) {
      findings.push({
        severity: 'error',
        message: 'Linked review evidence includes inaccessible or restricted report(s) that could not be inspected.',
        evidence: evaluated.inaccessibleReportIds,
      });
    }

    if (evaluated.conflictingSignals.length > 0) {
      findings.push({
        severity: 'error',
        message: 'Linked evidence contains ambiguous or conflicting current test/build signals.',
        evidence: evaluated.conflictingSignals,
      });
    }

    if (negativeTestSignals.length > 0) {
      findings.push({
        severity: 'error',
        message: 'Linked evidence contains an unresolved failing test/build signal.',
        evidence: negativeTestSignals,
      });
    }

    if (evaluated.resolvedTestSignals.length > 0) {
      findings.push({
        severity: 'info',
        message: 'Historical or superseded negative test/build signals were preserved and resolved by current evidence.',
        evidence: evaluated.resolvedTestSignals,
      });
    }

    if (successCriteria.some((criterion) => TEST_REQUIRED_PATTERN.test(criterion)) && testSignals.length === 0) {
      findings.push({
        severity: 'error',
        message: 'Success criteria require tests/build validation, but no positive test/build signal was found in linked reports.',
      });
    }

    let decision: ReviewOutcome['decision'] = 'pass';
    if (findings.some((finding) => finding.severity === 'error')) {
      decision = successCriteria.length === 0 ? 'escalate' : 'reject';
    }
    const countsAsRejection = decision === 'reject';

    const allDoneAfterAcceptance = (task.subtasks || []).every((subtask) =>
      subtask.status === 'completed' || subtask.status === 'skipped' || subtask.status === 'review');
    let nextStatus: TaskStatus = decision === 'pass'
      ? (allDoneAfterAcceptance ? 'completed' : 'todo')
      : task.status;
    let nextAttemptCount = task.attemptCount ?? 0;
    if (decision === 'reject') {
      nextAttemptCount += 1;
      if (nextAttemptCount >= maxRetries) {
        decision = 'escalate';
        nextStatus = 'stuck';
        findings.push({
          severity: 'error',
          message: `The automated Verifier retry budget exhausted (${nextAttemptCount}/${maxRetries}).`,
        });
      } else {
        nextStatus = 'todo';
      }
    } else if (decision === 'escalate') {
      nextStatus = 'stuck';
    }

    const summary = this.buildSummary(decision, task, findings, nextAttemptCount, maxRetries);
    const historyEntry: ReviewHistoryEntry = {
      id: randomUUID(),
      decision,
      summary,
      triggeredBy,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      statusBefore: task.status,
      statusAfter: options.dryRun ? task.status : nextStatus,
      charged: countsAsRejection,
      findings,
      evidence,
    };

    const reviewHistory = [...(task.reviewHistory || []), historyEntry].slice(-REVIEW_HISTORY_LIMIT);

    let mutated = false;
    let persistedReviewHistoryLength = options.dryRun ? (task.reviewHistory?.length || 0) : reviewHistory.length;
    if (options.dryRun) {
      nextStatus = task.status;
      nextAttemptCount = task.attemptCount ?? 0;
    } else {
      let authoritativeVerdictApplied = true;
      if (attempt && this.attemptService) {
        const applied = await this.attemptService.recordVerdict(
          attempt.id,
          decision,
          findings,
          { summary, historyEntryId: historyEntry.id },
          undefined,
          countsAsRejection,
        );
        nextStatus = applied.status as TaskStatus;
        nextAttemptCount = applied.attemptCount;
        historyEntry.statusAfter = nextStatus;
        authoritativeVerdictApplied = applied.applied;
      }
      if (authoritativeVerdictApplied) {
        const attemptResolvedImmutableSlice = Boolean(attempt && this.attemptService);
        let fallbackSubtasks: Task['subtasks'] | undefined;
        if (decision === 'pass' && !attemptResolvedImmutableSlice) {
          if (this.deps.resolveReviewedSubtasks) {
            const allDone = await this.deps.resolveReviewedSubtasks(task.id, 'accepted', summary);
            nextStatus = allDone ? 'completed' : 'todo';
          } else {
            const completedAt = new Date().toISOString();
            fallbackSubtasks = (task.subtasks || []).map((subtask) => subtask.status === 'review'
              ? {
                ...subtask,
                status: 'completed' as const,
                completed: true,
                reviewNote: summary,
                blockedReason: undefined,
                completedAt,
              }
              : subtask);
            nextStatus = allSubtaskStatusesDone(fallbackSubtasks.map((subtask) => subtask.status))
              ? 'completed'
              : 'todo';
          }
          historyEntry.statusAfter = nextStatus;
        } else if (decision === 'reject' && !attemptResolvedImmutableSlice) {
          if (this.deps.resolveReviewedSubtasks) {
            await this.deps.resolveReviewedSubtasks(task.id, 'rejected', summary);
          } else {
            fallbackSubtasks = (task.subtasks || []).map((subtask) => subtask.status === 'review'
              ? {
                ...subtask,
                status: 'empty' as const,
                completed: false,
                reviewNote: summary,
                blockedReason: undefined,
                completedAt: undefined,
              }
              : subtask);
          }
          nextStatus = 'todo';
          historyEntry.statusAfter = nextStatus;
        } else if (decision === 'escalate' && !attemptResolvedImmutableSlice) {
          if (this.deps.resolveReviewedSubtasks) {
            await this.deps.resolveReviewedSubtasks(task.id, 'stuck', summary);
          } else {
            fallbackSubtasks = (task.subtasks || []).map((subtask) => subtask.status === 'review'
              ? {
                ...subtask,
                status: 'stuck' as const,
                completed: false,
                reviewNote: summary,
                blockedReason: summary,
                completedAt: undefined,
              }
              : subtask);
          }
        }
        await this.deps.updateTask(task.id, {
          status: nextStatus,
          attemptCount: nextAttemptCount,
          reviewHistory,
          needsReview: decision === 'escalate',
          ...(fallbackSubtasks ? { subtasks: fallbackSubtasks } : {}),
        });
        mutated = true;
      } else {
        // A competing Verifier already committed this attempt. The attempt row
        // is authoritative; do not append duplicate compatibility history or
        // repeat escalation side effects from this stale outcome.
        const current = await this.requireTask(task.id);
        nextStatus = current.status;
        nextAttemptCount = current.attemptCount ?? nextAttemptCount;
        historyEntry.statusAfter = nextStatus;
        persistedReviewHistoryLength = current.reviewHistory?.length || 0;
      }
      if (decision === 'escalate' && authoritativeVerdictApplied) {
        await this.deps.notifyEscalation(task, summary);
      }
    }

    return {
      decision,
      summary,
      findings,
      evidence,
      applied: {
        status: nextStatus,
        attemptCount: nextAttemptCount,
        maxRetries,
        reviewHistoryLength: persistedReviewHistoryLength,
        mutated,
      },
      historyEntry,
    };
  }

  async rejectTask(taskId: string, reason: string, options: RunReviewOptions = {}): Promise<ReviewOutcome> {
    const task = await this.requireTask(taskId);
    const reports = (task.subtasks || []).length === 0
      ? await this.deps.getReportsForTask(task.id, options.actor)
      : [];
    const triggeredBy = options.triggeredBy || 'user';
    const maxRetries = task.maxRetries ?? DEFAULT_MAX_RETRIES;
    let nextAttemptCount = (task.attemptCount ?? 0) + 1;
    const exhausted = nextAttemptCount >= maxRetries;
    const decision: ReviewOutcome['decision'] = exhausted ? 'escalate' : 'reject';
    let nextStatus: TaskStatus = exhausted ? 'stuck' : 'todo';
    const findings: ReviewFinding[] = [{ severity: 'error', message: reason }];
    const summary = exhausted
      ? `Verifier escalation after manual rejection: ${reason}`
      : `Verifier rejected task: ${reason}`;
    const manualEvidence: ReviewHistoryEntry['evidence'] = {
      successCriteria: normalizeTextList(task.successCriteria ?? task.definitionOfDone),
      reports: (task.subtasks || []).length === 0
        ? reports.map((report) => ({ id: report.id, title: report.title, summary: report.summary }))
        : [],
      ...await this.executionEvidence(task.id),
    };
    const attempt = this.attemptService
      ? await this.attemptService.beginAttempt(task, (task.subtasks || []).length === 0
        ? { ...manualEvidence, reportDigest: hashReviewReports(reports) }
        : manualEvidence)
      : undefined;
    const historyEntry: ReviewHistoryEntry = {
      id: randomUUID(),
      decision,
      summary,
      triggeredBy,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      statusBefore: task.status,
      statusAfter: nextStatus,
      charged: true,
      findings,
      evidence: manualEvidence,
    };
    const reviewHistory = [...(task.reviewHistory || []), historyEntry].slice(-REVIEW_HISTORY_LIMIT);

    let authoritativeVerdictApplied = true;
    let persistedReviewHistoryLength = reviewHistory.length;
    if (attempt && this.attemptService) {
      const verdictRecord = { summary, historyEntryId: historyEntry.id };
      // A person's manual rejection records them (card 5854f0d6, round 2).
      const applied = options.feedActor
        ? await this.attemptService.recordVerdict(attempt.id, decision, findings, verdictRecord, undefined, true,
          undefined, options.feedActor)
        : await this.attemptService.recordVerdict(attempt.id, decision, findings, verdictRecord, undefined, true);
      nextStatus = applied.status as TaskStatus;
      nextAttemptCount = applied.attemptCount;
      historyEntry.statusAfter = nextStatus;
      authoritativeVerdictApplied = applied.applied;
    }
    if (authoritativeVerdictApplied) {
      if (!(attempt && this.attemptService)) {
        await this.deps.resolveReviewedSubtasks?.(
          task.id,
          decision === 'escalate' ? 'stuck' : 'rejected',
          summary,
        );
      }
      const verdictUpdate: Partial<Task> = {
        status: nextStatus,
        attemptCount: nextAttemptCount,
        reviewHistory,
        needsReview: decision === 'escalate',
        ...(decision === 'escalate' ? { blockedReason: reason } : {}),
      };
      if (options.feedActor) await this.deps.updateTask(task.id, verdictUpdate, options.feedActor);
      else await this.deps.updateTask(task.id, verdictUpdate);
    } else {
      const current = await this.requireTask(task.id);
      nextStatus = current.status;
      nextAttemptCount = current.attemptCount ?? nextAttemptCount;
      historyEntry.statusAfter = nextStatus;
      persistedReviewHistoryLength = current.reviewHistory?.length || 0;
    }
    if (decision === 'escalate' && authoritativeVerdictApplied) {
      await this.deps.notifyEscalation(task, summary);
    }

    return {
      decision,
      summary,
      findings,
      evidence: historyEntry.evidence,
      applied: {
        status: nextStatus,
        attemptCount: nextAttemptCount,
        maxRetries,
        reviewHistoryLength: persistedReviewHistoryLength,
        mutated: authoritativeVerdictApplied,
      },
      historyEntry,
    };
  }

  async escalateTask(taskId: string, reason: string, options: RunReviewOptions = {}): Promise<Task> {
    const task = await this.requireTask(taskId);
    if (task.status !== 'review') {
      throw new ConflictFault('Only a Task in review can be escalated to stuck', 'TASK_NOT_IN_REVIEW');
    }
    const now = new Date().toISOString();
    const historyEntry: ReviewHistoryEntry = {
      id: randomUUID(),
      decision: 'escalate',
      summary: `Verifier escalated task: ${reason}`,
      triggeredBy: options.triggeredBy || 'user',
      createdAt: now,
      completedAt: now,
      statusBefore: task.status,
      statusAfter: 'stuck',
      charged: false,
      findings: [{ severity: 'error', message: reason }],
      evidence: {
        successCriteria: normalizeTextList(task.successCriteria ?? task.definitionOfDone),
        reports: [],
        ...await this.executionEvidence(task.id),
      },
    };
    const reviewHistory = [...(task.reviewHistory || []), historyEntry].slice(-REVIEW_HISTORY_LIMIT);
    const updated = await this.deps.updateTask(
      task.id,
      { status: 'stuck', blockedReason: reason, needsReview: true, reviewHistory },
      options.feedActor,
    );
    await this.deps.notifyEscalation(updated, `Verifier escalated task: ${reason}`);
    return updated;
  }

  private executionEvidence(taskId: string): Promise<Pick<ReviewHistoryEntry['evidence'], 'sessionRefs' | 'completedBy'>> {
    return this.deps.getExecutionEvidence
      ? this.deps.getExecutionEvidence(taskId)
      : Promise.resolve({ sessionRefs: [], completedBy: null });
  }

  private async requireTask(taskId: string): Promise<Task> {
    const task = await this.deps.getTask(taskId);
    if (!task) {
      throw new NotFoundFault(`Task not found: ${taskId}`, 'TASK_NOT_FOUND');
    }
    return task;
  }

  private extractReportSignals(report: ReviewerReportSummary): {
    positive: string[];
    unresolvedNegative: string[];
    inlineResolvedNegative: string[];
    hasUnresolvedHandoverQuestions: boolean;
    candidateShas: string[];
    timestamp: number | null;
    inaccessible: boolean;
  } {
    const inaccessible = report.accessible === false
      || report.visibility === 'inaccessible'
      || (report.content === null || report.content === undefined);
    if (inaccessible) {
      return {
        positive: [],
        unresolvedNegative: [],
        inlineResolvedNegative: [],
        hasUnresolvedHandoverQuestions: false,
        candidateShas: [],
        timestamp: reportTimestamp(report),
        inaccessible: true,
      };
    }

    const positive: string[] = [];
    const unresolvedNegative: string[] = [];
    const inlineResolvedNegative: string[] = [];
    const text = `${report.title}\n${report.summary || ''}\n${report.content || ''}`;

    // Each line is judged on its own words. A title, a summary or a heading
    // never changes how the lines under it are read.
    for (const line of text.split(/\n+/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const plainLine = stripInlineMarkdown(trimmed);
      const isNegative = hasNegativeTestSignal(plainLine);
      const isResolvedInline = RESOLVED_NEGATIVE_PATTERN.test(plainLine);
      const isPositive = POSITIVE_TEST_SIGNAL_PATTERN.test(plainLine);

      if (isNegative) {
        if (isResolvedInline) {
          inlineResolvedNegative.push(truncate(trimmed));
          if (isPositive) positive.push(truncate(trimmed));
        } else {
          unresolvedNegative.push(truncate(trimmed));
        }
      } else if (isPositive) {
        positive.push(truncate(trimmed));
      }
    }

    const hasUnresolvedHandoverQuestions = Boolean(
      report.handover?.unresolved_questions && report.handover.unresolved_questions.length > 0,
    );

    return {
      positive,
      unresolvedNegative,
      inlineResolvedNegative,
      hasUnresolvedHandoverQuestions,
      candidateShas: extractCandidateShas(text),
      timestamp: reportTimestamp(report),
      inaccessible: false,
    };
  }

  private evaluateReportEvidence(
    _task: Task,
    reports: ReviewerReportSummary[],
    supersessionLinks: ReportSupersessionLink[] = [],
  ): ReviewEvidenceEvaluation {
    const perReport = reports.map((report, index) => ({
      report,
      index,
      createdTimestamp: parseTimestamp(report.createdAt ?? null),
      ...this.extractReportSignals(report),
    }));

    // Reports that may stand as the superseding side of a recorded link:
    // accessible, active (not archived), at least one positive test/build
    // signal, no unresolved negative, and no unresolved handover questions.
    const cleanVerifyingReports = perReport.filter((item) =>
      !item.inaccessible
      && item.report.status !== 'archived'
      && item.positive.length > 0
      && item.unresolvedNegative.length === 0
      && !item.hasUnresolvedHandoverQuestions
    );
    const cleanById = new Map(cleanVerifyingReports.map((item) => [item.report.id.toLowerCase(), item]));

    const reportSummaries: ReviewEvidenceReportSummary[] = [];
    const currentPositiveSignals = new Set<string>();
    const currentNegativeSignals = new Set<string>();
    const resolvedSignals = new Set<string>();
    const inaccessibleReportIds: string[] = [];
    const conflictingSignals = new Set<string>();

    for (const item of perReport) {
      if (item.inaccessible) {
        inaccessibleReportIds.push(item.report.id);
        reportSummaries.push({
          id: item.report.id,
          title: item.report.title,
          summary: item.report.summary,
          disposition: 'inaccessible',
          dispositionReason: 'Report content is restricted or unavailable to the Verifier.',
        });
        continue;
      }

      for (const sig of item.inlineResolvedNegative) {
        resolvedSignals.add(sig);
      }

      // A Report with failing lines is superseded ONLY through a supersession
      // link the server recorded on this Task, naming this Report as the
      // superseded one and a clean, strictly newer Report of the same evidence
      // set as the superseding one. Words in either Report, a newer Report's
      // existence, an archived status and commit shas never supersede.
      let supersededBy: typeof perReport[number] | undefined;
      let supersessionReason: string | undefined;

      if (item.unresolvedNegative.length > 0) for (const link of supersessionLinks) {
        if (link.supersededReportId.toLowerCase() !== item.report.id.toLowerCase()) continue;
        const clean = cleanById.get(link.supersedingReportId.toLowerCase());
        if (!clean || clean.report.id === item.report.id) continue;
        if (item.createdTimestamp === null || clean.createdTimestamp === null
          || !(clean.createdTimestamp > item.createdTimestamp)) continue;
        supersededBy = clean;
        supersessionReason = `Superseded by Report ${clean.report.id.slice(0, 8)} through Task Reference `
          + `${link.referenceId.slice(0, 8)}${link.createdByPrincipalId ? ` recorded by ${link.createdByPrincipalId.slice(0, 8)}` : ''}.`;
        break;
      }

      if (supersededBy) {
        for (const sig of item.unresolvedNegative) {
          resolvedSignals.add(`${sig} (superseded by ${supersededBy.report.id.slice(0, 8)})`);
        }
        reportSummaries.push({
          id: item.report.id,
          title: item.report.title,
          summary: item.report.summary,
          disposition: 'resolved_historical',
          dispositionReason: supersessionReason,
        });
        continue;
      }

      // Not superseded: this is a current report.
      // Check for ambiguous / conflicting signals on the current candidate:
      // e.g. same current report has both positive pass and unresolved negative fail,
      // or two current reports on the same candidate SHA conflict (one passes, one fails).
      let itemConflicting = false;
      if (item.unresolvedNegative.length > 0 && item.positive.length > 0) {
        itemConflicting = true;
        for (const sig of item.unresolvedNegative) {
          conflictingSignals.add(`${sig} (conflicts with positive signal in Report ${item.report.id.slice(0, 8)})`);
        }
      }
      if (item.unresolvedNegative.length > 0 && cleanVerifyingReports.length > 0) {
        for (const clean of cleanVerifyingReports) {
          const sameCandidate = (item.candidateShas.length > 0 && clean.candidateShas.length > 0
            && item.candidateShas.some((shaA) => clean.candidateShas.some((shaB) => shasMatch(shaA, shaB))))
            || (item.timestamp !== null && clean.timestamp !== null && item.timestamp === clean.timestamp)
            || (item.timestamp === null && clean.timestamp === null);
          if (sameCandidate) {
            itemConflicting = true;
            for (const sig of item.unresolvedNegative) {
              conflictingSignals.add(`${sig} (Report ${item.report.id.slice(0, 8)} conflicts with Report ${clean.report.id.slice(0, 8)})`);
            }
          }
        }
      }

      for (const sig of item.positive) {
        currentPositiveSignals.add(sig);
      }
      for (const sig of item.unresolvedNegative) {
        currentNegativeSignals.add(sig);
      }

      let disposition: ReviewEvidenceDisposition;
      let dispositionReason: string | undefined;
      if (itemConflicting) {
        disposition = 'conflicting';
        dispositionReason = 'Conflicting pass and failure signals for the same candidate.';
      } else if (item.unresolvedNegative.length > 0) {
        disposition = 'current_failure';
        dispositionReason = 'Unresolved negative test or runtime signal in report.';
      } else if (item.positive.length > 0) {
        disposition = 'current_pass';
        dispositionReason = item.inlineResolvedNegative.length > 0
          ? 'Current verification evidence with resolved historical context.'
          : 'Current verification evidence with positive signal.';
      } else if (item.inlineResolvedNegative.length > 0) {
        disposition = 'resolved_historical';
        dispositionReason = 'Contains only resolved or historical negative signals.';
      } else {
        disposition = 'informational';
      }

      reportSummaries.push({
        id: item.report.id,
        title: item.report.title,
        summary: item.report.summary,
        disposition,
        ...(dispositionReason ? { dispositionReason } : {}),
      });
    }

    return {
      reports: reportSummaries,
      testSignals: Array.from(currentPositiveSignals).slice(0, 10),
      negativeTestSignals: Array.from(currentNegativeSignals).slice(0, 10),
      resolvedTestSignals: Array.from(resolvedSignals).slice(0, 10),
      inaccessibleReportIds,
      conflictingSignals: Array.from(conflictingSignals).slice(0, 10),
    };
  }

  private buildSummary(
    decision: ReviewOutcome['decision'],
    task: Task,
    findings: ReviewFinding[],
    attemptCount: number,
    maxRetries: number,
  ): string {
    if (decision === 'pass') {
      return `The automated Verifier passed task ${task.id.slice(0, 8)} with ${findings.length} finding(s).`;
    }
    const topFinding = findings.find((finding) => finding.severity === 'error') || findings[0];
    const prefix = decision === 'escalate' ? 'The automated Verifier escalated' : 'The automated Verifier rejected';
    return `${prefix} task ${task.id.slice(0, 8)} (${attemptCount}/${maxRetries} attempts): ${topFinding?.message || 'unspecified issue'}`;
  }
}

const INTERNAL_REVIEWER_ACTOR = {
  principalId: null,
  handle: 'task-reviewer-service',
  role: 'reviewer',
  authMethod: 'system',
} as const;

async function getReportsForTaskWithAccess(taskId: string, actor?: AuthorizationActor | null): Promise<ReviewerReportSummary[]> {
  const reports = await reportManager.getByTaskId(taskId);
  if (!actor || reports.length === 0) {
    return reports;
  }
  const ids = reports.map((r) => r.id);
  const readable = await authorizationRepository.authorizedIds(actor, 'report', ids, 'read');
  const contextRows = await reportManager.getContextRows(ids.filter((id) => readable.has(id)));
  const sourceTaskIds = [...new Set(contextRows
    .filter((row) => row.auto_promoted && row.source_task_id)
    .map((row) => row.source_task_id as string))];
  const visibleTasks = sourceTaskIds.length > 0
    ? await authorizationRepository.authorizedIds(actor, 'task', sourceTaskIds, 'read')
    : new Set<string>();
  const taskScoped = contextRows.filter((row) => !row.auto_promoted
    || (row.source_task_id ? visibleTasks.has(row.source_task_id) : false));
  const promotedRows = await taskElementService.filterPromotedReports(taskScoped, {
    principalId: actor.principalId ?? '00000000-0000-4000-8000-000000000000',
    handle: actor.handle,
    root: Boolean(actor.scopes?.includes('root')),
  });
  const promotedVisible = new Set(promotedRows.map((row: { id: string }) => row.id));

  return reports.map((report) => {
    if (!readable.has(report.id) || !promotedVisible.has(report.id)) {
      return {
        id: report.id,
        title: 'Restricted report',
        summary: null,
        content: '',
        accessible: false,
        visibility: 'inaccessible',
      };
    }
    return { ...report, accessible: true };
  });
}

const defaultDependencies: ReviewerDependencies = {
  getTask: (taskId: string) => taskManagerDB.getTask(taskId),
  updateTask: (taskId: string, updates: Partial<Task>, feedActor?: FeedActorRef) =>
    taskManagerDB.updateTask(taskId, updates, INTERNAL_REVIEWER_ACTOR, undefined, undefined, undefined, undefined, feedActor),
  getReportsForTask: (taskId: string, actor?: AuthorizationActor | null) => getReportsForTaskWithAccess(taskId, actor),
  getSupersessionLinks: (taskId: string) => reportManager.getSupersessionLinksForTask(taskId),
  supersessionLinkWriterHoldsStanding: async (taskId: string, principalId: string | null) => {
    const basis = await supersessionLinkWriteBasis(pool, taskId, principalId);
    return basis === 'verifier' || basis === 'account-owner';
  },
  getExecutionEvidence: (taskId: string) => taskSessionEvidenceService.reviewEvidence(taskId),
  resolveReviewedSubtasks: (taskId, outcome, note) => taskManagerDB.resolveReviewedSubtasks(taskId, outcome, note),
  notifyEscalation: async (task: Task, summary: string) => {
    const notificationDestination = task.discordThreadId || discordThreadService.getSystemNotificationChannelId();
    if (notificationDestination) {
      const result = await taskNotificationService.deliver({
        taskId: task.id,
        kind: 'review-escalation',
        stateVersion: `attempt-${(task.attemptCount ?? 0) + 1}`,
        destination: notificationDestination,
        message: [
          '## 🚨 RelayHall review escalation',
          `**${task.title}** exhausted its bounded review retry budget and requires independent human/orchestrator attention.`,
          summary,
        ].join('\n\n'),
      });
      if (result.status === 'failed') {
        console.warn(`[TaskReviewerService] Discord escalation delivery for ${task.id} remains retryable`);
      }
    }
    console.warn(`[TaskReviewerService] Escalated task ${task.id}: ${summary}`);
  },
};

export const taskReviewerService = new TaskReviewerService();
