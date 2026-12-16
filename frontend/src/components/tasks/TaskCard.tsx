import { activityApplies } from '../../hooks/useTaskActivity';
import type { TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import { TaskAgentWriteLine, agentWriteTitle, agentWriteWords } from './TaskAgentWriteLine';
import { activeWorkSessionCount, sessionLineApplies, type TaskSessionActivity } from '../../hooks/useTaskSessionActivity';
import { classifyMapActivityGlow } from '../map/mapActivityGlow';
import { TaskSessionLine, formatTokenSpend, sessionActivityWords, sessionProducts, sinceLastSeen } from './TaskSessionLine';
import { formatElapsed } from '../../utils/dateFormat';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Task, type SubtaskTransitionHandler } from '../../types/task';
import { AlertTriangle, Ban, Brain, CalendarClock, CheckCircle2, Clock, Eye, Flag, Folder, GripVertical, Link, Lock, OctagonAlert, RefreshCw, Square, Tag, Terminal } from 'lucide-react';
import { TaskCardMoveMenu } from './TaskCardMoveMenu';
import { captureTaskBoardOrigin } from '../../utils/taskBoardNavigation';
import { dueTone, formatDateTimeLong, formatRelativeDue } from '../../utils/dateFormat';
import { PersonalityBadge } from '../PersonalityBadge';
import { VerificationNoneBadge } from './VerificationNoneBadge';
import { NeedsAdjustmentBadge } from './RoleNeedsAdjustmentNotice';
import { PrincipalAvatar } from '../PrincipalAvatar';
import type { Principal } from '../../types/task';
import { openInPlace, useRouteHref } from '../../utils/openInPlace';
import { SubtaskProgressBar, subtaskBarLabel, subtaskCountsFromSummary } from './SubtaskProgressBar';
import './TaskCard.css';

interface TaskCardProps {
  task: Task;
  onDragStart: () => void;
  onDragEnd: () => void;
  onUpdate: (updates: Partial<Task>) => void;
  onSubtaskTransition: SubtaskTransitionHandler;
  onDelete: () => void;
  disableDrag?: boolean;
  /** The move menu performs the same PATCH {status} as a drop (C2 §2.2). */
  onMoveTask?: (taskId: string, targetStatus: string) => void;
  /** Archive appears in the menu only where the board offers it (parity). */
  archiveAvailable?: boolean;
  onArchiveTask?: (taskId: string) => void;
  /** Roving tab stop (C2 §2.2): only one opener board-wide is tabbable. */
  openerTabbable?: boolean;
  /** A7 (986be411 §6): the map tile IS this card — density variants render
   *  the same visual language without the board-only machinery. */
  density?: 'board' | 'map-tile' | 'map-detail';
  /** Map density only (§3): the Task's newest agent write (contract v2), shown
   *  in the tile's agent slot as the same words the board card says, with a
   *  dot that survives EVERY zoom. Shown on an In Progress tile only. */
  mapAgent?: TaskAgentWrite | null;
  /** Map density only (telemetry design v3 section 4.3): the Task's linked
   *  agent sessions. When any is linked, the agent slot shows the liveness dot
   *  (and a count when more than one is active) at every zoom, and the
   *  products and token spend, or the stale nudge, at close zoom. */
  mapSessions?: TaskSessionActivity | null;
  /** Map density only: synchronized clock timestamp for deterministic glow timeout transitions. */
  mapGlowNowMs?: number;
  /** Map density only (§3): subtask progress for the tile bar; per-state
   *  counts draw it with Task detail's segments (E795). */
  mapProgress?: { done: number; total: number; byStatus?: Partial<Record<string, number>> | null } | null;
  /** Map density only (§5): the RESOLVED detail band flags. These GOVERN what
   *  the tile composes — the table in useMapData is authoritative, not
   *  decorative. Omitted (board density) means "draw everything". */
  mapDetail?: { title: boolean; meta: boolean; progress: boolean; agentName: boolean } | null;
  /** Map open contract: Enter/plain click opens the routed Task details;
   *  the opener is a link, so a modified or middle click opens a new tab. */
  onOpen?: () => void;
  onOpenerFocus?: (taskId: string) => void;
  onTagClick?: (tag: string) => void;
  /** The Task's newest agent write (contract v2); shown on an In Progress card only. */
  agentWrite?: TaskAgentWrite;
  /** The Task's linked agent sessions (telemetry design v3 section 4.3). In
   *  Progress shows them; Review and Stuck only while one is active. With no
   *  linked session the card shows its agent-write line instead. */
  sessionActivity?: TaskSessionActivity;
  deepLinkTaskId?: string | null;
  onDeepLinkHandled?: () => void;
  /** Principal directory for attribution; empty until the substrate is live. */
  principalsById?: Map<string, Principal>;
  /** The viewing principal — being your own Assignee is the unremarkable case. */
  viewerPrincipalId?: string | null;
}

/**
 * The progress bar's tooltip used to be six bare numbers — "1 0 0 0 0 2" —
 * which is the shape of the counts object and not a sentence anybody can read.
 * Same numbers, said out loud, and the states that are zero stay quiet.
 */
export function subtaskProgressLabel(
  counts: { completed: number; inProgress: number; review: number; blocked: number; skipped: number; empty: number },
  total: number,
): string {
  const rest: string[] = [];
  if (counts.inProgress > 0) rest.push(`${counts.inProgress} in progress`);
  if (counts.review > 0) rest.push(`${counts.review} in review`);
  if (counts.blocked > 0) rest.push(`${counts.blocked} stuck`);
  if (counts.skipped > 0) rest.push(`${counts.skipped} skipped`);
  const head = `${counts.completed} of ${total} Subtasks done`;
  return rest.length > 0 ? `${head} · ${rest.join(' · ')}` : head;
}

/**
 * The map card's one opener (E795): a real link to the Task's page, so
 * middle-click, Ctrl/Cmd+click and "Open link in new tab" work, while a plain
 * click still opens in place. Not draggable: a native link drag would steal
 * the Map's pan. Its own component, so only a map card asks the router for an
 * href.
 */
const MapCardOpener: React.FC<{ taskId: string; accessibleName: string; onOpen?: () => void }> = ({
  taskId, accessibleName, onOpen,
}) => {
  const routeHref = useRouteHref();
  return (
    <a
      href={routeHref(`/tasks/${encodeURIComponent(taskId)}`)}
      className="task-card-map-open"
      draggable={false}
      /* The routed return needs to find THIS control again to give it back
         focus (review 7fc68646 B2). Same hook the board opener uses. */
      data-task-id={taskId}
      aria-label={accessibleName}
      onClick={event => openInPlace(event, () => onOpen?.())}
    />
  );
};

export const TaskCard: React.FC<TaskCardProps> = ({
  task,
  onDragStart,
  onDragEnd,

  disableDrag = false,
  onMoveTask,
  archiveAvailable = false,
  onArchiveTask,
  openerTabbable = true,
  density = 'board',
  mapAgent = null,
  mapSessions = null,
  mapGlowNowMs,
  mapProgress = null,
  mapDetail = null,
  onOpen,
  onOpenerFocus,
  onTagClick,
  agentWrite,
  sessionActivity,
  deepLinkTaskId,
  onDeepLinkHandled,
  principalsById,
  viewerPrincipalId,
}) => {
  const navigate = useNavigate();
  const location = useLocation();
  const [isDragging, setIsDragging] = useState(false);
  const [elapsed, setElapsed] = useState('');
  const [moveMenuAnchor, setMoveMenuAnchor] = useState<{ x: number; y: number } | null>(null);
  const articleRef = useRef<HTMLElement>(null);
  const handleRef = useRef<HTMLButtonElement>(null);
  // HTML5 drag is never offered on coarse pointers at any width (§2.2) —
  // the move menu is the touch path everywhere, scroll stays scroll.
  const coarsePointer = useMemo(
    () => typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches,
    [],
  );
  const dragEnabled = !disableDrag && !coarsePointer;

  const openMoveMenu = () => {
    const rect = handleRef.current?.getBoundingClientRect();
    if (!rect) return;
    setMoveMenuAnchor({
      x: Math.min(rect.right + 4, Math.max(0, window.innerWidth - 240)),
      y: Math.min(rect.top, Math.max(0, window.innerHeight - 320)),
    });
  };
  const closeMoveMenu = () => {
    setMoveMenuAnchor(null);
    handleRef.current?.focus();
  };
  // The origin handoff carries the FULL board URL (path + query) so the
  // details page's return surfaces restore view + filters (986be411 §3).
  const openTask = () => {
    captureTaskBoardOrigin(task.id, `${location.pathname}${location.search}`);
    navigate(`/tasks/${task.id}`);
  };
  const routeHref = useRouteHref();
  const taskHref = routeHref(`/tasks/${encodeURIComponent(task.id)}`);

  // Legacy board deep links resolve against loaded cards, then replace with the
  // canonical full-UUID page route. No modal state survives this handoff.
  useEffect(() => {
    if (deepLinkTaskId && task.id === deepLinkTaskId) {
      captureTaskBoardOrigin(task.id, `${location.pathname}${location.search}`);
      navigate(`/tasks/${task.id}`, { replace: true });
      onDeepLinkHandled?.();
    }
  }, [deepLinkTaskId, task.id, navigate, onDeepLinkHandled, location.pathname, location.search]);

  const isInteractive = task.executionMode === 'interactive';
  // Card 30d198df (2): only an In Progress card shows activity; the board
  // does not read it for any other card. The card shows the agent-write line
  // (contract v2) in place of the Assignee heartbeat badge, which stays on
  // Task details (owner answer Q2 A).
  const activityShown = activityApplies(task);
  const mapWrite = activityShown ? mapAgent : null;
  // Telemetry design v3 section 4.3: linked agent sessions take the line (and
  // the Map slot) when there are any; the agent-write line is the fallback.
  const sessionShown = sessionLineApplies(task.status, sessionActivity);
  const mapSession = sessionLineApplies(task.status, mapSessions) ? mapSessions : null;

  // Duration timer for active interactive sessions
  useEffect(() => {
    if (!isInteractive || !task.startedAt || task.status === 'completed' || task.status === 'archived') return;

    const updateElapsed = () => {
      const start = new Date(task.startedAt!).getTime();
      const diff = Math.max(0, Date.now() - start);
      const mins = Math.floor(diff / 60000);
      const hrs = Math.floor(mins / 60);
      if (hrs > 0) {
        setElapsed(`${hrs}h ${mins % 60}m`);
      } else {
        setElapsed(`${mins}m`);
      }
    };

    updateElapsed();
    const interval = setInterval(updateElapsed, 60000);
    return () => clearInterval(interval);
  }, [isInteractive, task.startedAt, task.status]);

  // Check if any subtask is blocked
  const hasBlockedSubtask = task.subtasks?.some(s => s.status === 'stuck') || false;
  const dependencyIds = task.dependsOn || [];
  const blockingTasks = task.blockingTasks || [];
  const dependentTasks = task.dependentTasks || [];
  const hasDependencies = dependencyIds.length > 0;
  const dependencyTitle = hasDependencies
    ? `Depends on: ${dependencyIds.map(id => id.slice(0, 8)).join(', ')}`
    : '';
  const blockingTitle = blockingTasks.length > 0
    ? `Blocked by incomplete: ${blockingTasks.map(t => `${t.title} (${t.id.slice(0, 8)})`).join(', ')}`
    : dependencyTitle;
  const blocksTitle = dependentTasks.length > 0
    ? `Blocks: ${dependentTasks.map(t => `${t.title} (${t.id.slice(0, 8)})`).join(', ')}`
    : '';

  // The chip renders one letter — U, H, N, L, S. That is legible as a colour
  // band and illegible as a word, and a screen reader read it as "U". The
  // letter stays; the meaning is now attached to it.
  const priorityLabel = `Priority: ${task.priority}`;

  const getPriorityClass = (): string => {
    switch (task.priority) {
      case 'urgent': return 'priority-urgent';
      case 'high': return 'priority-high';
      case 'normal': return 'priority-normal';
      case 'low': return 'priority-low';
      case 'someday': return 'priority-someday';
      default: return 'priority-normal';
    }
  };


  // ---- A7 map density variants: same card language, read-only tile. ----
  // §5: contracted content is FADED, never unmounted. Keeping every element
  // mounted is also what makes the LOD continuous — the tile box is measured
  // and fed back into the layout, so adding or removing children at a
  // threshold would move tiles, bands and edge endpoints (review b74ba787 B1).
  const contracted = (shown: boolean) => (shown ? '' : ' map-contracted');
  // EXACTLY ONE real opener (the stretched link): the <article> carries no
  // role and no onClick, so the tile is a single tab stop with one name.
  if (density === 'map-tile' || density === 'map-detail') {
    const glow = classifyMapActivityGlow({
      status: task.status,
      mapSession: mapSessions,
      mapWrite: mapAgent,
      nodeAgent: (task as { agent?: string | null }).agent ?? null,
      updatedAt: task.updated ?? null,
      nowMs: mapGlowNowMs,
    });
    const isAgentActive = glow.tier !== 'none';
    const rawSession = mapSessions && mapSessions.sessions.length > 0 ? mapSessions : null;
    const displaySession = mapSession ?? (glow.tier !== 'none' ? rawSession : null);
    const displayWrite = mapWrite ?? (glow.tier === 'api-write' && mapAgent && mapAgent.state !== 'none' ? mapAgent : null);
    const mapWords = displayWrite ? agentWriteWords(displayWrite) : null;
    const sessionWords = displaySession ? sessionActivityWords(displaySession) : null;
    const sessionSince = displaySession ? sinceLastSeen(displaySession) : null;
    // Close zoom: the products and the token spend while a session runs, the
    // nudge when every linked session went stale, the line's words otherwise.
    const mapWorkActiveCount = activeWorkSessionCount(displaySession);
    const mapHasWorkActive = glow.tier === 'working' && mapWorkActiveCount > 0;
    const hasFocusedActive = displaySession
      ? displaySession.sessions.some(session => session.state === 'active' && session.isFocusedTask !== false)
      : false;
    const sessionClose = !displaySession || !sessionWords ? null
      : mapHasWorkActive
        ? [sessionProducts(displaySession).join(', '),
          displaySession.totals.allTokens === null ? null : `${formatTokenSpend(displaySession.totals.allTokens)} tok`]
          .filter(Boolean).join(' · ')
        : displaySession.needsAttention
          ? `Stale ${sessionSince === null ? '' : `${formatElapsed(sessionSince)} `}· needs nudge`
          : glow.tier === 'api-write'
            ? [`API write · ${glow.label ?? sessionProducts(displaySession).join(', ')}`,
              displaySession.totals.allTokens === null ? null : `${formatTokenSpend(displaySession.totals.allTokens)} tok`]
              .filter(Boolean).join(' · ')
            : displaySession.activeCount > 0 || glow.tier === 'api-read'
              ? [`${!hasFocusedActive && glow.tier === 'none' ? 'Active elsewhere' : 'Referenced'} · ${sessionProducts(displaySession).join(', ')}`,
                displaySession.totals.allTokens === null ? null : `${formatTokenSpend(displaySession.totals.allTokens)} tok`]
                .filter(Boolean).join(' · ')
              : sessionWords.sentence;
    const slotSentence = sessionWords ? sessionWords.sentence : mapWords ? mapWords.sentence : glow.label;
    const pillTierClass = glow.tier === 'working'
      ? ''
      : glow.tier === 'api-write'
        ? ' task-card-map-agent--api-write'
        : glow.tier === 'api-read'
          ? ' task-card-map-agent--api-read'
          : ' task-card-map-agent--quiet';
    const dotHollow = glow.tier === 'none';
    return (
      <article
        className={`task-card task-card-compact task-card--${density} ${getPriorityClass()}`}
        data-status={task.status}
        data-agent-active={isAgentActive ? 'true' : 'false'}
        data-agent-glow={glow.tier}
      >
        {/* E795: a real link to the Task's page, so middle-click, Ctrl/Cmd+click
            and "Open link in new tab" work; a plain click still opens in place.
            Not draggable: a native link drag would steal the Map's pan. */}
        <MapCardOpener
          taskId={task.id}
          accessibleName={`${task.title} — ${task.status}, priority ${task.priority}${task.project ? `, Project ${task.project}` : ''}${slotSentence ? `, ${slotSentence}` : ''}`}
          onOpen={onOpen}
        />
        {/* The agent-write badge is deliberately the FIRST child and lives
            OUTSIDE the faded content: §3 says it survives every zoom, so
            it must not be part of what the far detail band fades out. */}
        {displaySession && sessionWords ? (
          <span
            className={`task-card-map-agent${pillTierClass}`}
            data-state={glow.tier === 'working' ? 'active' : glow.tier !== 'none' ? glow.tier : displaySession.activeCount > 0 ? 'idle' : displaySession.state}
            data-sessions=""
            title={sessionWords.sentence}
          >
            <span className={`task-card-map-agent-dot${dotHollow ? ' task-card-map-agent-dot--hollow' : ''}`} aria-hidden="true" />
            {/* The count survives every zoom with the dot, and only when more
                than one linked work session is active. */}
            {mapWorkActiveCount > 1 ? (
              <span className="task-card-map-agent-count" aria-hidden="true">{mapWorkActiveCount}</span>
            ) : null}
            <span className={`task-card-map-agent-name${contracted(!mapDetail || mapDetail.agentName)}`} aria-hidden="true">
              {sessionClose}
            </span>
            <span className="sr-only">{sessionWords.sentence}</span>
          </span>
        ) : null}
        {!displaySession && displayWrite && mapWords ? (
          <span
            className={`task-card-map-agent${glow.tier === 'api-write' ? ' task-card-map-agent--api-write' : glow.tier === 'working' ? '' : ' task-card-map-agent--quiet'}`}
            data-state={displayWrite.state}
            title={agentWriteTitle(displayWrite, mapWords) ?? mapWords.sentence}
          >
            <span className={`task-card-map-agent-dot${glow.tier === 'none' ? ' task-card-map-agent-dot--hollow' : ''}`} aria-hidden="true" />
            {/* The DOT is ungated (§3: it survives every zoom); only the
                WORDS are close-only, and the table decides that — not CSS.
                The label inside them is the server's text, rendered as text. */}
            <span className={`task-card-map-agent-name${contracted(!mapDetail || mapDetail.agentName)}`} aria-hidden="true">
              {mapWords.sentence}
            </span>
            <span className="sr-only">{mapWords.exact ? `${mapWords.sentence}, last write ${mapWords.exact}` : mapWords.sentence}</span>
          </span>
        ) : null}
        {!displaySession && !displayWrite && glow.tier === 'working' && glow.label ? (
          <span
            className="task-card-map-agent"
            data-state="active"
            title={glow.label}
          >
            <span className="task-card-map-agent-dot" aria-hidden="true" />
            <span className={`task-card-map-agent-name${contracted(!mapDetail || mapDetail.agentName)}`} aria-hidden="true">
              {glow.label}
            </span>
            <span className="sr-only">{glow.label}</span>
          </span>
        ) : null}
        <p className={`task-card-title-compact${contracted(!mapDetail || mapDetail.title)}`}>
          {task.title}
        </p>
        {mapProgress && mapProgress.total > 0 ? (() => {
          // E795: every Subtask by state, with Task detail's segments and words.
          const counts = subtaskCountsFromSummary(mapProgress);
          return (
            <div className={`task-card-map-progress${contracted(!mapDetail || mapDetail.progress)}`}
              role="img"
              aria-label={subtaskBarLabel(counts, mapProgress.total)}>
              <SubtaskProgressBar counts={counts} total={mapProgress.total} />
            </div>
          );
        })() : null}
        {(
          <div className={`task-card-map-meta${contracted(!mapDetail || mapDetail.meta)}`}>
            <span className={`task-card-map-status task-card-map-status--${task.status}`}>{task.status}</span>
            {/* §3 names the priority chip as part of the tile. It reuses the
                board card's own chip so the map speaks the same language. */}
            <span
              className={`task-card-priority-compact ${getPriorityClass()}`}
              role="img"
              aria-label={priorityLabel}
              title={priorityLabel}
            >
              {task.priority.charAt(0).toUpperCase()}
            </span>
            {task.project ? (
              <span className={`task-card-map-project${contracted(density === 'map-detail')}`}>
                {task.project}
              </span>
            ) : null}
          </div>
        )}
      </article>
    );
  }

  return (
    <>
      {/* Move menu — portal-mounted OUTSIDE the handle button (§2.2) */}
      {moveMenuAnchor && (
        <TaskCardMoveMenu
          taskTitle={task.title}
          currentStatus={task.status}
          archiveAvailable={archiveAvailable && Boolean(onArchiveTask)}
          anchor={moveMenuAnchor}
          onSelect={(target) => { setMoveMenuAnchor(null); onMoveTask?.(task.id, target); }}
          onArchive={() => { setMoveMenuAnchor(null); onArchiveTask?.(task.id); }}
          onClose={closeMoveMenu}
        />
      )}

      {/* Compact Card — the article carries NO interactive role of its own
          (a7df1af repair, preserved). Drag initiates ONLY from the handle. */}
      <article
        ref={articleRef}
        className={`task-card task-card-compact ${isDragging ? 'dragging' : ''} ${task.blocked ? 'task-blocked' : ''} ${hasBlockedSubtask ? 'subtask-blocked' : ''}`}
      >
        {/* Left-edge grip-strip drag handle: 24px visible, 44px hit (§2.1).
            Enter/Space/click opens the keyboard move menu. */}
        <button
          ref={handleRef}
          type="button"
          className="task-card-drag-handle"
          aria-label={`Move task: ${task.title}`}
          aria-haspopup="menu"
          aria-expanded={moveMenuAnchor ? 'true' : 'false'}
          draggable={dragEnabled}
          onDragStart={dragEnabled ? (e) => {
            // Firefox requires setData in dragstart; the board drop path keys
            // off React state (spike-verified primary mechanism).
            e.dataTransfer.setData('text/plain', task.id);
            if (articleRef.current) e.dataTransfer.setDragImage(articleRef.current, 24, 24);
            setIsDragging(true);
            onDragStart();
          } : undefined}
          onDragEnd={dragEnabled ? () => { setIsDragging(false); onDragEnd(); } : undefined}
          onClick={openMoveMenu}
        >
          <GripVertical size={16} aria-hidden="true" />
        </button>

        {/* Stretched open surface (E1191 S-LINKS): the same address as the
            title link, so middle-click, Ctrl/Cmd+click and "Open link in new
            tab" work anywhere on the card body, as on the Map (E795). It is
            hidden from the accessibility tree and out of the tab order, so
            the tree keeps exactly ONE named opener (the title link). */}
        <a
          href={taskHref}
          className="task-card-open-surface"
          aria-hidden="true"
          tabIndex={-1}
          draggable={false}
          onClick={event => openInPlace(event, openTask)}
        />
        {/* Compact Card Content */}
        <div className="task-card-compact-header">
          {/* Title (1 line, truncated) */}
          <h3 className="task-card-title-compact">
            <a
              href={taskHref}
              className="task-card-open-button"
              data-task-id={task.id}
              aria-label={`Open task: ${task.title}`}
              tabIndex={openerTabbable ? 0 : -1}
              draggable={false}
              onFocus={() => onOpenerFocus?.(task.id)}
              onClick={event => openInPlace(event, openTask)}
            >
              {task.title}
            </a>
          </h3>
          
          {/* Header Icons: Auto-start, Blocked/NeedsReview */}
          {task.autoStart === true && (
            <span className="task-card-icon-flag" title="Auto-pickup enabled (orchestrator may pick this up)">
              <Flag size={16} />
            </span>
          )}
          {hasBlockedSubtask && (
            <span className="task-card-subtask-blocked-flag" title="A subtask is stuck">
              <OctagonAlert size={16} aria-hidden="true" />
            </span>
          )}
          {(task.blocked || task.needsReview) && (
            <span className={`task-card-icon-alert ${task.needsReview ? 'needs-review' : 'is-blocked'}`} title={task.needsReview ? 'Needs human review' : 'Blocked'}>
              <AlertTriangle size={16} />
            </span>
          )}
        </div>

        {sessionShown ? <TaskSessionLine activity={sessionActivity} /> : null}
        {activityShown && !sessionShown && (
          <TaskAgentWriteLine write={agentWrite} />
        )}
        {/* Interactive Session Badge */}
        {isInteractive && (
          <div className="task-card-interactive-row">
            <span className="task-card-interactive-badge">
              <Terminal size={16} />
              <span>Interactive</span>
            </span>
            {elapsed && task.status !== 'completed' && task.status !== 'archived' && (
              <span className="task-card-session-timer">
                <Clock size={16} />
                <span>{elapsed}</span>
              </span>
            )}
          </div>
        )}

        {/* Project Badge — before tags */}
        {task.project && (
          <a
            href={routeHref(`/projects?open=${encodeURIComponent(task.project!)}`)}
            className="task-card-project-badge"
            onClick={(e) => {
              e.stopPropagation();
              openInPlace(e, () => navigate(`/projects?open=${encodeURIComponent(task.project!)}`));
            }}
            title={`Project: ${task.project}`}
          >
            <Folder size={16} aria-hidden="true" />
            <span>{task.project}</span>
          </a>
        )}
        
        {/* Personality badge */}
        {(task as any).personality && (
          <PersonalityBadge personality={(task as any).personality} size="sm" />
        )}

        {/* E462 S4b: verification mode none (its finish completes the Task) */}
        {task.verificationNone === true && <VerificationNoneBadge />}

        {/* Card e8abb985 OL-2c (design §4.4): a role's drift holds automatic runs (the list flag only, C2) */}
        {task.executionNeedsAdjustment === true && <NeedsAdjustmentBadge />}

        {/* Tags — after project */}
        {task.tags && task.tags.length > 0 && (
          <div className="task-card-tags">
            {task.tags.slice(0, 3).map((tag) => (
              <button
                key={tag}
                className="task-card-tag"
                onClick={(e) => {
                  e.stopPropagation();
                  onTagClick?.(tag);
                }}
                title={`Filter by tag: ${tag}`}
              >
                <Tag size={16} />
                <span>{tag}</span>
              </button>
            ))}
            {task.tags.length > 3 && (
              <span className="task-card-tag-more">+{task.tags.length - 3}</span>
            )}
          </div>
        )}

        {/* Subtask Progress Bar */}
        {task.subtasks && task.subtasks.length > 0 && (() => {
          const counts = task.subtasks.reduce(
            (acc, s) => {
              if (s.status === 'completed' || s.completed) acc.completed++;
              else if (s.status === 'in-progress') acc.inProgress++;
              else if (s.status === 'review') acc.review++;
              else if (s.status === 'stuck') acc.blocked++;
              else if (s.status === 'skipped') acc.skipped++;
              else acc.empty++;
              return acc;
            },
            { completed: 0, inProgress: 0, review: 0, blocked: 0, skipped: 0, empty: 0 }
          );
          const total = task.subtasks.length;
          const pct = (n: number) => `${(n / total) * 100}%`;
          return (
            <div className="task-card-subtask-progress" title={subtaskProgressLabel(counts, total)}>
              <div className="subtask-bar">
                {counts.completed > 0 && <div className="subtask-bar-segment bar-completed" style={{ width: pct(counts.completed) }} />}
                {counts.inProgress > 0 && <div className="subtask-bar-segment bar-in-progress" style={{ width: pct(counts.inProgress) }} />}
                {counts.review > 0 && <div className="subtask-bar-segment bar-review" style={{ width: pct(counts.review) }} />}
                {counts.blocked > 0 && <div className="subtask-bar-segment bar-blocked" style={{ width: pct(counts.blocked) }} />}
                {counts.skipped > 0 && <div className="subtask-bar-segment bar-skipped" style={{ width: pct(counts.skipped) }} />}
              </div>
              <span className="subtask-counts">
                {counts.completed > 0 && <span><CheckCircle2 size={16} aria-hidden="true" />{counts.completed}</span>}
                {counts.inProgress > 0 && <span><RefreshCw size={16} aria-hidden="true" />{counts.inProgress}</span>}
                {counts.review > 0 && <span><Eye size={16} aria-hidden="true" />{counts.review}</span>}
                {counts.blocked > 0 && <span><Ban size={16} aria-hidden="true" />{counts.blocked}</span>}
                {counts.empty > 0 && <span><Square size={16} aria-hidden="true" />{counts.empty}</span>}
              </span>
            </div>
          );
        })()}

        {/* Dependency Badges */}
        {(task.blocked || hasDependencies) && (
          <div
            className={task.blocked ? "task-card-blocked" : "task-card-depends"}
            title={blockingTitle}
          >
            <Lock size={16} />
            <span>
              {task.blocked && blockingTasks.length > 0
                ? `Blocked by ${blockingTasks.length} task${blockingTasks.length > 1 ? 's' : ''}`
                : `Depends on ${dependencyIds.length} task${dependencyIds.length > 1 ? 's' : ''}`}
            </span>
          </div>
        )}
        
        {dependentTasks.length > 0 && (
          <div className="task-card-blocks" title={blocksTitle}>
            <Link size={16} />
            <span>Blocks {dependentTasks.length} task{dependentTasks.length > 1 ? 's' : ''}</span>
          </div>
        )}

        {/* Assignee, shown only when it ISN'T you. Historical rows carry none
            by design, and a chip repeating your own name on every card is
            noise — what earns space on a dense card is work belonging to
            someone else. */}
        {task.ownerPrincipalId
          && task.ownerPrincipalId !== viewerPrincipalId
          && principalsById?.get(task.ownerPrincipalId) && (
          <div className="task-card-owner">
            <PrincipalAvatar principal={principalsById.get(task.ownerPrincipalId)} size="sm" />
          </div>
        )}

        {/* Card Footer: Priority + Deadline + Thinking (moved to bottom) */}
        <div className="task-card-footer">
          <span
            className={`task-card-priority-compact ${getPriorityClass()}`}
            role="img"
            aria-label={priorityLabel}
            title={priorityLabel}
          >
            {task.priority.charAt(0).toUpperCase()}
          </span>

          {/* The deadline, said as a distance (card 7d38a6e0). Urgency is
              carried by the WORDS — "Overdue by 3 d" reads as overdue with no
              colour at all — and the tone token only reinforces it, because a
              state a reader has to see in a hue is a state some readers never
              see. The exact instant rides along for a screen reader and as the
              hover title, so the card never makes a deadline unreadable by
              abbreviating it. */}
          {task.dueAt && (
            <span
              className={`task-card-due task-card-due--${dueTone(task.dueAt)}`}
              title={`Due ${formatDateTimeLong(task.dueAt)}`}
            >
              <CalendarClock size={16} aria-hidden="true" />
              {formatRelativeDue(task.dueAt)}
              <span className="sr-only">{`, due ${formatDateTimeLong(task.dueAt)}`}</span>
            </span>
          )}
          
          {task.thinking && (
            <div className={`task-card-thinking thinking-${task.thinking}`}>
              <Brain size={16} />
              <span>{task.thinking === 'low' ? 'Low' : task.thinking === 'medium' ? 'Med' : 'High'}</span>
              {task.thinkingAutoEstimated && <span className="task-card-thinking-auto"title="Auto-estimated"></span>}
              {(task.attemptCount ?? 0) > 0 && (
                <span className="task-card-attempt"title={`Attempt #${task.attemptCount}`}>{task.attemptCount}</span>
              )}
            </div>
          )}
        </div>
      </article>
    </>
  );
};
