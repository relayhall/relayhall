import type { TaskPriority, TaskStatus } from '../../types/task';
import { REPORT_GROUP_WARN_ABOVE } from './mapReportGroups';
import { SUBTASK_PROGRESS_SEGMENTS, type SubtaskSegment } from '../tasks/SubtaskProgressBar';

/**
 * The Map's one table of what its ink means (card af674b06, E682).
 *
 * The Map draws with classes and stylesheet rules, so that is what this table
 * holds. Three things keep it from drifting:
 *
 * - The vocabulary lives here and the drawing reads it: MapView asks
 *   edgeStateOfUpstream for a line's state and REGION_STATE_CLASS for a region's
 *   tint, and a meaning below is computed from the same mapping.
 * - A swatch IS the ink: MapLegend renders each one with the classes and
 *   attributes the Map draws with, so a changed rule repaints the legend too.
 * - The WORDS cannot be repainted that way, so each entry states the declared
 *   values its words were computed from, and MapLegend.test.tsx resolves the
 *   cascade of every stylesheet under src/ against them. That file's header says
 *   exactly what it binds and what it does not.
 */

/** Which state each upstream status gives a dependency line. */
export type MapEdgeState = 'dammed' | 'active' | 'satisfied' | 'neutral';

export const EDGE_STATE_BY_UPSTREAM: Readonly<Record<TaskStatus, MapEdgeState>> = {
  stuck: 'dammed',
  'in-progress': 'active',
  review: 'active',
  completed: 'satisfied',
  archived: 'satisfied',
  ideas: 'neutral',
  todo: 'neutral',
};

export const edgeStateOfUpstream = (status: string | undefined): MapEdgeState => (
  status !== undefined && Object.prototype.hasOwnProperty.call(EDGE_STATE_BY_UPSTREAM, status)
    ? EDGE_STATE_BY_UPSTREAM[status as TaskStatus]
    : 'neutral'
);

/** The tint a project or phase region takes from what it holds. */
export type MapRegionState = 'stuck' | 'archived' | 'complete';

export const REGION_STATE_CLASS: Readonly<Record<MapRegionState, string>> = {
  stuck: 'map-container--stuck',
  archived: 'map-container--archived',
  complete: 'map-container--complete',
};

/** How a sentence says a task is in this status: "the task is ...". */
const STATUS_WORD: Readonly<Record<TaskStatus, string>> = {
  ideas: 'in Ideas',
  todo: 'in To Do',
  'in-progress': 'in progress',
  stuck: 'stuck',
  review: 'in review',
  completed: 'completed',
  archived: 'archived',
};

/** The upstream statuses that give a state, in words, from the drawing's own mapping. */
const statusList = (
  state: MapEdgeState,
  mapping: Readonly<Record<TaskStatus, MapEdgeState>> = EDGE_STATE_BY_UPSTREAM,
): string => {
  const statuses = (Object.keys(mapping) as TaskStatus[]).filter(status => mapping[status] === state);
  const words = statuses.map(status => STATUS_WORD[status]);
  return words.length > 1
    ? `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`
    : words.join('');
};

export const edgeStateMeaning = (
  state: MapEdgeState,
  mapping: Readonly<Record<TaskStatus, MapEdgeState>> = EDGE_STATE_BY_UPSTREAM,
): string => `Dependency: the task it depends on is ${statusList(state, mapping)}.`;

/**
 * A token's colour in words. MapLegend.test.tsx measures each word against every
 * Theme's value for the token, so a token that changes hue fails there.
 */
export const COLOUR_WORD = {
  '--status-danger': 'red',
  '--danger-color': 'red',
  '--status-info': 'cyan',
  '--text-info': 'cyan',
  '--map-hover-ink': 'cyan',
  '--status-ideas': 'cyan',
  '--status-todo': 'blue',
  '--status-in-progress': 'yellow',
  '--status-review': 'orange',
  '--status-success': 'green',
  '--status-success-strong': 'green',
  '--status-skipped': 'green',
  '--status-archived': 'green',
  '--status-warning': 'amber',
  '--status-warning-strong': 'amber',
  '--status-idea': 'violet',
  '--accent-color': 'teal',
  '--accent-hover': 'teal',
  '--border-strong': 'grey',
  '--border-default': 'grey',
  '--border-subtle': 'grey',
  '--bg-chip-neutral': 'grey',
  '--overlay-strong': 'grey',
  '--overlay-medium': 'grey',
} as const;

export type MapLegendToken = keyof typeof COLOUR_WORD;

const token = (name: string) => `var(${name})`;

/** Declared dash patterns, in words. */
export const DASH_WORD = {
  none: 'Solid',
  '6 5': 'Dashed',
  '4 4': 'Short-dashed',
  '3 5': 'Fine-dashed',
  '2 6': 'Dotted',
} as const;

type Dash = keyof typeof DASH_WORD;

export interface MapLegendElement {
  /** The classes the Map puts on this element. */
  className: string;
  attrs?: Readonly<Record<string, string>>;
  /** The class of the ancestor a rule needs, as `.task-card .priority-high` does. */
  within?: string;
}

/** The element an entry's words were computed from, and the values they rest on. */
export interface MapLegendInk extends MapLegendElement {
  ink: Readonly<Record<string, string>>;
}

export type MapLegendSwatch = MapLegendElement & {
  /**
   * line: an SVG route. ground: an SVG region. core: the archive circle.
   * fill: a positioned box filling the swatch. inline: a chip, drawn in flow.
   */
  form: 'line' | 'ground' | 'core' | 'fill' | 'inline';
  text?: string;
  /** A child class: the agent's dot, the progress bar's fill. */
  child?: string;
  /** The width the Map sets inline on the child (the bar's share). */
  childWidth?: string;
  icon?: 'report';
  /** What the Map sets inline on the element: the ring's share, a line's opacity. */
  style?: Readonly<Record<string, string | number>>;
};

export interface MapLegendEntry {
  id: string;
  /** How it looks, in words: colour is never the only cue. */
  look: string;
  /** What it means. */
  meaning: string;
  swatch: MapLegendSwatch;
  /** The swatch's own element's declared values. */
  ink: Readonly<Record<string, string>>;
  /** The same meaning, drawn on other elements. */
  also?: readonly MapLegendInk[];
}

export interface MapLegendSection {
  id: string;
  title: string;
  entries: readonly MapLegendEntry[];
}

/** A line entry: its look is computed from the same values the test resolves. */
const line = (
  id: string,
  className: string,
  stroke: MapLegendToken,
  dash: Dash,
  meaning: string,
  extra: Partial<Pick<MapLegendEntry, 'also'>> & {
    attrs?: Readonly<Record<string, string>>;
    style?: Readonly<Record<string, string | number>>;
    width?: string;
    wordPrefix?: string;
  } = {},
): MapLegendEntry => ({
  id,
  look: `${DASH_WORD[dash]}${extra.wordPrefix ?? ''} ${COLOUR_WORD[stroke]} line`,
  meaning,
  swatch: { form: 'line', className: `map-edge ${className}`, attrs: extra.attrs, style: extra.style },
  ink: {
    stroke: token(stroke),
    'stroke-dasharray': dash,
    ...(extra.width ? { 'stroke-width': extra.width } : {}),
  },
  also: extra.also,
});

const EDGE_STATE_LINE: Readonly<Record<MapEdgeState, { stroke: MapLegendToken; width: string; prefix: string }>> = {
  dammed: { stroke: '--status-danger', width: '2', prefix: '' },
  active: { stroke: '--status-in-progress', width: '2', prefix: '' },
  satisfied: { stroke: '--status-success', width: '2', prefix: '' },
  neutral: { stroke: '--status-todo', width: '1.5', prefix: ', thinner' },
};

const CONNECTIONS: readonly MapLegendEntry[] = [
  ...(Object.keys(EDGE_STATE_LINE) as MapEdgeState[]).map(state => line(
    `dependency-${state}`,
    `map-edge--dependency map-edge--${state}`,
    EDGE_STATE_LINE[state].stroke,
    'none',
    edgeStateMeaning(state),
    { width: EDGE_STATE_LINE[state].width, wordPrefix: EDGE_STATE_LINE[state].prefix },
  )),
  line(
    'dependency-rolled-up',
    'map-edge--dependency map-edge--aggregate',
    '--border-default',
    'none',
    'Dependencies between phases or projects, once zoomed out. This line has no state colour; thicker lines carry more links.',
    { width: '2' },
  ),
  line(
    'knowledge',
    'map-edge--knowledge',
    '--accent-color',
    '6 5',
    `Knowledge link between tasks, phases or projects. Its colour ignores state; between tasks it is thinner when the other task is ${statusList('neutral')}.`,
    {
      width: '2',
      also: [
        {
          className: 'map-edge map-edge--knowledge map-edge--dammed',
          ink: { stroke: token('--accent-color'), 'stroke-dasharray': '6 5' },
        },
        {
          className: 'map-edge map-edge--knowledge map-edge--neutral',
          ink: { stroke: token('--accent-color'), 'stroke-width': '1.5' },
        },
      ],
    },
  ),
  line(
    'report-link',
    'map-edge--knowledge map-edge--report',
    '--accent-color',
    '4 4',
    'A Report cited by this task.',
  ),
  line(
    'unrouted',
    'map-edge--dependency map-edge--neutral map-edge--unrouted',
    '--status-todo',
    '2 6',
    'Any connection the Map could not draw without crossing other tiles: it keeps its own colour but goes dotted. The connection is real; only the path is imperfect.',
    {
      // A line between tasks carries its fade inline, as it does on the Map, and
      // that beats the marker's own 0.45.
      style: { opacity: 1 },
      also: [
        {
          className: 'map-edge map-edge--knowledge map-edge--unrouted',
          ink: { stroke: token('--accent-color'), 'stroke-dasharray': '2 6' },
        },
      ],
    },
  ),
  line(
    'route-pending',
    'map-edge--dependency map-edge--neutral',
    '--status-todo',
    '3 5',
    'Any connection the Map is still working out a path for, or could not work one out: it keeps its own colour and shows this fine dash meanwhile.',
    {
      attrs: { 'data-route-state': 'pending' },
      also: [{
        className: 'map-edge map-edge--dependency map-edge--neutral',
        attrs: { 'data-route-state': 'failed' },
        ink: { stroke: token('--status-todo'), 'stroke-dasharray': '3 5' },
      }],
    },
  ),
  line(
    'chain-highlight',
    'map-edge--dependency map-edge--dammed map-edge--lit',
    '--map-hover-ink',
    'none',
    'A line between two tasks while one is hovered, or while both are connected to the task you selected. It replaces the line\'s colour for as long as that lasts; a knowledge link keeps its dashes.',
    {
      attrs: { 'data-edge-from': '' },
      width: '3',
      wordPrefix: ', thick and glowing',
      also: [{
        className: 'map-edge map-edge--dependency map-edge--dammed map-edge--hovered',
        attrs: { 'data-edge-from': '' },
        ink: { stroke: token('--map-hover-ink'), 'stroke-width': '3' },
      }],
    },
  ),
];

const TILE_STATUS: Readonly<Record<TaskStatus, { look: string; meaning: string; ink: Readonly<Record<string, string>>; chip?: string }>> = {
  ideas: {
    look: 'Cyan border and tint',
    meaning: 'Task is in Ideas.',
    ink: { 'border-color': token('--status-ideas'), background: 'var(--status-ideas-soft)' },
    chip: 'ideas',
  },
  todo: {
    look: 'Sky blue border and tint',
    meaning: 'Task is in To Do.',
    ink: { 'border-color': token('--status-todo'), background: 'var(--status-todo-soft)' },
    chip: 'todo',
  },
  'in-progress': {
    look: 'Yellow border and tint',
    meaning: 'Task is in progress.',
    ink: { 'border-color': token('--status-in-progress'), background: 'var(--status-in-progress-soft)' },
    chip: 'in-progress',
  },
  review: {
    look: 'Orange border and tint',
    meaning: 'Task is in review.',
    ink: { 'border-color': token('--status-review'), background: 'var(--status-review-soft)' },
    chip: 'review',
  },
  stuck: {
    look: 'Red border and tint',
    meaning: 'Task is stuck. Close up it also carries a red ring that pulses when motion is enabled (steady under reduced motion).',
    ink: { 'border-color': token('--status-danger'), background: 'var(--status-danger-soft)' },
    chip: 'stuck',
  },
  completed: {
    look: 'Bright green border and tint',
    meaning: 'Task is completed.',
    ink: { 'border-color': token('--status-success'), background: 'var(--status-success-soft)' },
    chip: 'completed',
  },
  archived: {
    look: 'Dashed green border and tint',
    meaning: 'Task is archived (shown when Show archived is on).',
    ink: { 'border-color': token('--status-archived'), 'border-style': 'dashed', background: 'var(--status-archived-soft)' },
    chip: 'archived',
  },
};

const CHIP_INK: Readonly<Record<string, MapLegendToken>> = {
  ideas: '--status-ideas',
  todo: '--status-todo',
  'in-progress': '--status-in-progress',
  review: '--status-review',
  stuck: '--status-danger',
  completed: '--status-success',
  archived: '--status-archived',
};

const TILES: readonly MapLegendEntry[] = [
  ...(Object.keys(TILE_STATUS) as TaskStatus[]).map((status): MapLegendEntry => {
    const row = TILE_STATUS[status];
    return {
      id: `tile-${status}`,
      look: row.look,
      meaning: row.meaning,
      swatch: { form: 'fill', className: 'map-tile--shape', attrs: { 'data-status': status } },
      ink: row.ink,
      also: [
        {
          className: 'task-card--map-tile',
          attrs: { 'data-status': status },
          ink: row.ink,
        },
        {
          className: 'task-card--map-detail',
          attrs: { 'data-status': status },
          ink: row.ink,
        },
        ...(row.chip ? [{
          className: `task-card-map-status task-card-map-status--${row.chip}`,
          ink: { 'border-color': token(CHIP_INK[row.chip]) },
        }] : []),
      ],
    };
  }),
  {
    id: 'tile-highlight',
    look: 'Cyan outline',
    meaning: 'Task hovered, connected to the task you selected, or pointed to from the list below the map.',
    swatch: { form: 'fill', className: 'map-tile--shape map-tile--lit' },
    ink: { outline: 'calc(1px * var(--map-plane-inverse-scale, 1)) solid var(--map-hover-ink)' },
    also: [{
      className: 'map-link-ring',
      attrs: { 'data-active': '' },
      ink: { outline: 'calc(2px * var(--map-plane-inverse-scale, 1)) solid var(--map-hover-ink)' },
    }],
  },
  {
    id: 'tile-dimmed',
    look: 'Nearly invisible',
    meaning: 'While a task is selected, anything not connected to it: tiles, lines and Reports fade until you click an empty part of the Map.',
    swatch: { form: 'fill', className: 'map-tile--shape map-tile--dimmed' },
    ink: { opacity: '0.13' },
    also: [{ className: 'map-edge map-edge--dimmed', ink: { opacity: '0.05' } }],
  },
  {
    id: 'tile-pulsed',
    look: 'Brief teal glow',
    meaning: 'A task that changed a moment ago.',
    swatch: { form: 'fill', className: 'map-tile--shape map-tile--pulsed' },
    ink: { animation: 'map-tile-pulse 1400ms var(--ease-out) 1' },
  },
];

const PRIORITY_INK: Readonly<Record<TaskPriority, { ink: MapLegendToken; within?: string }>> = {
  urgent: { ink: '--danger-color', within: 'task-card' },
  high: { ink: '--status-success-strong', within: 'task-card' },
  normal: { ink: '--accent-hover', within: 'task-card' },
  low: { ink: '--bg-chip-neutral', within: 'task-card' },
  someday: { ink: '--accent-hover', within: 'task-card' },
};

/**
 * The Subtask bar on a card is Task detail's bar (E795). Its states, their order
 * and their classes come from that bar's own table, SUBTASK_PROGRESS_SEGMENTS;
 * this table only says each segment's declared paint in words, and the cascade
 * test binds those words to the stylesheet that paints them.
 */
const SUBTASK_TRACK = token('--overlay-medium');
const SUBTASK_SEGMENT_WORDS: Readonly<Record<SubtaskSegment['status'], { background: string; look: string; meaning: string }>> = {
  completed: {
    background: `linear-gradient(90deg, ${token('--status-success-strong')}, ${token('--status-success-strong')})`,
    look: 'Green segment', meaning: 'Subtasks completed.',
  },
  skipped: {
    background: `linear-gradient(90deg, ${token('--status-skipped')}, ${token('--status-skipped')})`,
    look: 'Light green segment', meaning: 'Subtasks skipped: decided and done.',
  },
  review: {
    background: `linear-gradient(90deg, ${token('--status-review')}, ${token('--status-review')})`,
    look: 'Orange segment', meaning: 'Subtasks waiting for review.',
  },
  'in-progress': {
    background: `linear-gradient(90deg, ${token('--status-in-progress')}, ${token('--status-in-progress')})`,
    look: 'Yellow segment', meaning: 'Subtasks in progress.',
  },
  stuck: {
    background: `linear-gradient(90deg, ${token('--danger-color')}, ${token('--danger-color')})`,
    look: 'Red segment', meaning: 'Subtasks stuck.',
  },
};

const SUBTASK_BAR: readonly MapLegendEntry[] = [
  ...SUBTASK_PROGRESS_SEGMENTS.map(segment => ({
    id: `badge-subtask-${segment.status}`,
    look: `${SUBTASK_SEGMENT_WORDS[segment.status].look} on a grey track`,
    meaning: SUBTASK_SEGMENT_WORDS[segment.status].meaning,
    swatch: {
      form: 'inline' as const,
      className: 'subtask-progress-bar',
      child: `subtask-progress-fill ${segment.className}`,
      childWidth: '60%',
      // The legend draws a chip in flow; the bar positions its segments itself.
      style: { position: 'relative' },
    },
    ink: { background: SUBTASK_TRACK },
    also: [{
      className: `subtask-progress-fill ${segment.className}`,
      ink: { background: SUBTASK_SEGMENT_WORDS[segment.status].background },
    }],
  })),
  {
    id: 'badge-subtask-track',
    look: 'Grey track',
    meaning: 'Subtasks not started yet. The whole bar is every subtask of the task.',
    swatch: { form: 'inline', className: 'subtask-progress-bar', style: { position: 'relative' } },
    ink: { background: SUBTASK_TRACK },
  },
];

const BADGES: readonly MapLegendEntry[] = [
  {
    id: 'badge-status',
    look: 'Status word in a pill',
    meaning: 'The status, close up, in that status\'s colour.',
    swatch: {
      form: 'inline',
      className: 'task-card-map-status task-card-map-status--stuck',
      text: 'stuck',
    },
    ink: { 'border-color': token('--status-danger'), color: 'var(--text-error)' },
    also: [{
      className: 'task-card-map-status',
      ink: { color: 'var(--text-secondary)' },
    }],
  },
  ...(Object.keys(PRIORITY_INK) as TaskPriority[]).map((priority): MapLegendEntry => {
    const letter = priority.charAt(0).toUpperCase();
    const { ink, within } = PRIORITY_INK[priority];
    return {
      id: `badge-priority-${priority}`,
      look: `Letter ${letter} on ${COLOUR_WORD[ink]}`,
      meaning: priority === 'urgent'
        ? 'Priority urgent. On every priority chip the letter names the priority, so colour is never needed to read it.'
        : `Priority ${priority}.`,
      swatch: {
        form: 'inline',
        className: `task-card-priority-compact priority-${priority}`,
        within,
        text: letter,
      },
      // Low keeps primary ink over an opaque neutral chip fill framed by a strong border.
      ink: {
        background: token(ink),
        color: priority === 'low' ? 'var(--text-primary)' : 'var(--text-on-fill)',
        ...(priority === 'low' ? { 'border-color': token('--border-strong') } : {}),
      },
    };
  }),
  {
    id: 'badge-agent',
    look: 'Green pill with a pulsing filled dot',
    meaning: 'Tier 1 working session: an agent harness is actively focused on this task within the last 5 minutes (steady under reduced motion). The words show close up.',
    swatch: {
      form: 'inline',
      className: 'task-card-map-agent',
      child: 'task-card-map-agent-dot',
      text: 'agent',
    },
    ink: { 'border-color': token('--status-success'), color: 'var(--text-success)' },
    also: [{ className: 'task-card-map-agent-dot', ink: { background: token('--status-success') } }],
  },
  {
    id: 'badge-agent-api-write',
    look: 'Cyan pill with a glowing cyan dot',
    meaning: 'Tier 2 API/MCP write: an agent wrote or completed a touch within 2.5 minutes (60 s on Completed), or handed focus to another task.',
    swatch: {
      form: 'inline',
      className: 'task-card-map-agent task-card-map-agent--api-write',
      child: 'task-card-map-agent-dot',
      text: 'api write',
    },
    ink: { 'border-color': token('--status-info'), color: 'var(--text-info)' },
    also: [{ className: 'task-card-map-agent-dot', within: 'task-card-map-agent task-card-map-agent--api-write',
      ink: { background: token('--status-info') } }],
  },
  {
    id: 'badge-agent-api-read',
    look: 'Soft cyan pill with a shimmering cyan dot',
    meaning: 'Tier 2 API/MCP read: an agent read this task over MCP within the last 60 seconds.',
    swatch: {
      form: 'inline',
      className: 'task-card-map-agent task-card-map-agent--api-read',
      child: 'task-card-map-agent-dot',
      text: 'api read',
    },
    ink: { 'border-color': token('--status-info'), color: 'var(--text-info)', opacity: '0.78' },
    also: [{ className: 'task-card-map-agent-dot', within: 'task-card-map-agent task-card-map-agent--api-read',
      ink: { background: token('--status-info') } }],
  },
  {
    id: 'badge-agent-quiet',
    look: 'Grey pill with a still hollow ring',
    meaning: 'No live working session or recent API touch (stale nudge stays visible up to nine minutes). The words show close up.',
    swatch: {
      form: 'inline',
      className: 'task-card-map-agent task-card-map-agent--quiet',
      child: 'task-card-map-agent-dot task-card-map-agent-dot--hollow',
      text: 'agent',
    },
    ink: { 'border-color': token('--border-default'), color: 'var(--text-secondary)' },
    also: [{ className: 'task-card-map-agent-dot task-card-map-agent-dot--hollow',
      ink: { 'border-color': 'var(--text-tertiary)', background: 'transparent' } }],
  },
  {
    id: 'badge-agent-far',
    look: 'Pulsing green dot and glowing border',
    meaning: 'Tier 1 working session zoomed out (stays steady under reduced motion).',
    swatch: { form: 'fill', className: 'map-tile--shape', attrs: { 'data-agent-active': 'true', 'data-agent-glow': 'working' }, child: 'map-tile-shape-agent' },
    ink: {},
    also: [{ className: 'map-tile-shape-agent', ink: { background: token('--status-success') } }],
  },
  {
    id: 'badge-agent-far-api-write',
    look: 'Breathing cyan dot and halo',
    meaning: 'Tier 2 API/MCP write zoomed out (stays steady under reduced motion).',
    swatch: { form: 'fill', className: 'map-tile--shape', attrs: { 'data-agent-active': 'true', 'data-agent-glow': 'api-write' }, child: 'map-tile-shape-agent map-tile-shape-agent--api-write' },
    ink: {},
    also: [{ className: 'map-tile-shape-agent map-tile-shape-agent--api-write', ink: { background: token('--status-info') } }],
  },
  {
    id: 'badge-agent-far-api-read',
    look: 'Soft shimmering cyan dot and halo',
    meaning: 'Tier 2 API/MCP read zoomed out (stays steady under reduced motion).',
    swatch: { form: 'fill', className: 'map-tile--shape', attrs: { 'data-agent-active': 'true', 'data-agent-glow': 'api-read' }, child: 'map-tile-shape-agent map-tile-shape-agent--api-read' },
    ink: {},
    also: [{ className: 'map-tile-shape-agent map-tile-shape-agent--api-read', ink: { background: token('--status-info'), opacity: '0.72' } }],
  },
  ...SUBTASK_BAR,
  {
    id: 'badge-report',
    look: 'Dashed teal outline with a page icon',
    meaning: 'One Report cited by this task. It opens the Report.',
    swatch: { form: 'inline', className: 'icon-btn', within: 'map-report-pill', icon: 'report' },
    ink: { 'border-style': 'dashed', 'border-color': token('--accent-color') },
  },
  {
    id: 'badge-report-group',
    look: 'Dashed teal pill with a count',
    meaning: 'How many Reports this task has, when Reports are collapsed.',
    swatch: { form: 'inline', className: 'map-report-group', within: 'map-report-pill', text: 'Reports · 3' },
    ink: { 'border-style': 'dashed', 'border-color': token('--accent-color') },
  },
  {
    id: 'badge-report-group-many',
    look: 'Solid amber pill with a count',
    meaning: `More than ${REPORT_GROUP_WARN_ABOVE} Reports on this task, when Reports are collapsed.`,
    swatch: {
      form: 'inline',
      className: 'map-report-group map-report-group--many',
      within: 'map-report-pill',
      text: `Reports · ${REPORT_GROUP_WARN_ABOVE + 1}`,
    },
    ink: { 'border-style': 'solid', 'border-color': token('--status-warning') },
  },
  {
    id: 'badge-report-area',
    look: 'Dashed teal area',
    meaning: 'A task\'s Reports grouped together, when Reports are expanded.',
    swatch: { form: 'fill', className: 'map-report-area' },
    ink: { 'border-style': 'dashed', 'border-color': token('--accent-color'), background: 'var(--accent-soft)' },
  },
];

const REGIONS: readonly MapLegendEntry[] = [
  {
    id: 'region-project',
    look: 'Heavier grey border',
    meaning: 'A project\'s area, with work still open.',
    swatch: { form: 'ground', className: 'map-project-ground' },
    ink: { stroke: token('--border-strong'), fill: 'var(--bg-surface)' },
  },
  {
    id: 'region-phase',
    look: 'Thin grey border',
    meaning: 'A phase\'s area inside a project, with work still open.',
    swatch: { form: 'ground', className: 'map-phase-ground' },
    ink: { stroke: token('--border-default'), fill: 'var(--bg-elevated)' },
  },
  {
    id: 'region-stuck',
    look: 'Red border and tint',
    meaning: 'This project or phase holds stuck work. This outranks the two below.',
    swatch: { form: 'ground', className: `map-phase-ground ${REGION_STATE_CLASS.stuck}` },
    ink: { stroke: token('--status-danger'), fill: 'var(--status-danger-soft)' },
    also: [{
      className: `map-project-ground ${REGION_STATE_CLASS.stuck}`,
      ink: { stroke: token('--status-danger'), fill: 'var(--status-danger-soft)' },
    }, {
      className: `map-organic-region ${REGION_STATE_CLASS.stuck}`,
      ink: { stroke: token('--status-danger'), fill: 'var(--status-danger-soft)' },
    }],
  },
  {
    id: 'region-complete',
    look: 'Green border and tint',
    meaning: 'Everything not archived in this project or phase is completed.',
    swatch: { form: 'ground', className: `map-phase-ground ${REGION_STATE_CLASS.complete}` },
    ink: { stroke: token('--status-success'), fill: 'var(--status-success-soft)' },
    also: [{
      className: `map-project-ground ${REGION_STATE_CLASS.complete}`,
      ink: { stroke: token('--status-success'), fill: 'var(--status-success-soft)' },
    }, {
      className: `map-organic-region ${REGION_STATE_CLASS.complete}`,
      ink: { stroke: token('--status-success'), fill: 'var(--status-success-soft)' },
    }],
  },
  {
    id: 'region-archived',
    look: 'Darker green border and tint',
    meaning: 'Everything in this project or phase is archived.',
    swatch: { form: 'ground', className: `map-phase-ground ${REGION_STATE_CLASS.archived}` },
    ink: { stroke: token('--status-archived'), fill: 'var(--status-archived-soft)' },
    also: [{
      className: `map-project-ground ${REGION_STATE_CLASS.archived}`,
      ink: { stroke: token('--status-archived'), fill: 'var(--status-archived-soft)' },
    }, {
      className: `map-organic-region ${REGION_STATE_CLASS.archived}`,
      ink: { stroke: token('--status-archived'), fill: 'var(--status-archived-soft)' },
    }],
  },
  {
    id: 'region-archive-core',
    look: 'Darker green circle',
    meaning: 'Where archived tasks gather, in the Organic layout only.',
    swatch: { form: 'core', className: 'map-organic-region map-organic-region--core' },
    ink: { stroke: token('--status-archived'), fill: 'var(--status-archived-soft)' },
  },
  {
    id: 'region-counter-done',
    look: 'Green count',
    meaning: 'On a project or phase card: tasks completed or archived (checkmark icon when narrow).',
    swatch: { form: 'inline', className: 'map-lane-counter map-lane-counter--done', text: '4' },
    ink: { color: token('--status-success') },
  },
  {
    id: 'region-counter-live',
    look: 'Yellow count',
    meaning: 'On a project or phase card: tasks active (play icon), or agents working now (broadcast icon). A word beside it says which when there is room.',
    swatch: { form: 'inline', className: 'map-lane-counter map-lane-counter--live', text: '3' },
    ink: { color: token('--status-in-progress') },
  },
  {
    id: 'region-counter-review',
    look: 'Orange count',
    meaning: 'On a project or phase card: tasks in review (eye icon when narrow).',
    swatch: { form: 'inline', className: 'map-lane-counter map-lane-counter--review', text: '1' },
    ink: { color: token('--status-review') },
  },
  {
    id: 'region-counter-stuck',
    look: 'Red count',
    meaning: 'On a project or phase card: tasks stuck (alert icon when narrow).',
    swatch: { form: 'inline', className: 'map-lane-counter map-lane-counter--stuck', text: '1' },
    ink: { color: token('--status-danger') },
  },
  {
    id: 'region-counter-next',
    look: 'Sky blue count',
    meaning: 'On a project or phase card: tasks in Ideas or To Do (clock icon when narrow).',
    swatch: { form: 'inline', className: 'map-lane-counter map-lane-counter--next', text: '2' },
    ink: { color: token('--status-todo') },
  },
  {
    id: 'region-ring',
    look: 'Green ring on a grey track',
    meaning: 'On a project or phase card: the share of its work that is done.',
    swatch: {
      form: 'inline',
      className: 'map-aggregate-ring',
      style: { '--map-lane-progress': '60%' },
    },
    ink: {
      background: 'conic-gradient(var(--status-success) var(--map-lane-progress, 0%), var(--border-subtle) 0)',
    },
  },
];

export const MAP_LEGEND: readonly MapLegendSection[] = [
  { id: 'connections', title: 'Connections', entries: CONNECTIONS },
  { id: 'tiles', title: 'Task tiles', entries: TILES },
  { id: 'badges', title: 'Badges on a tile', entries: BADGES },
  { id: 'regions', title: 'Projects and phases', entries: REGIONS },
];

/** How to read the legend, in one line. */
export const MAP_LEGEND_INTRO = 'Each row shows a sample as the Map draws it, then says how it looks and what it means.';

/** Colour words are the default Themes' names; these two facts qualify them. */
export const MAP_LEGEND_NOTE = 'Colours are named as they look in the Dark and Light Themes. In High Contrast the greys are lighter, up to white. Teal is the accent colour, which a deployment can replace; a sample always shows the colour in use here.';
