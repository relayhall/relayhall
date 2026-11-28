import { agentWriteAge, type TaskAgentWrite } from '../../hooks/useTaskAgentWrites';
import { formatDateTimeLong, formatElapsed } from '../../utils/dateFormat';
import './TaskAgentWriteLine.css';

/** What a reader is told when the board may not name who wrote. */
export const HIDDEN_WRITER = 'an agent';

/**
 * Who wrote, as plain text. The label is the server's (a Connector's name, or
 * "<connector> run agent") and is untrusted: it is only ever rendered as a
 * text node, never as markup or a link. A hidden or missing name reads
 * "an agent".
 */
export function agentWriteLabel(write: TaskAgentWrite): string {
  if (!write.by || write.by.kind === 'hidden' || !write.by.label) return HIDDEN_WRITER;
  return write.by.label;
}

export interface AgentWriteWords {
  /** The whole line as one sentence: what a screen reader and a title say. */
  sentence: string;
  /** "Agent wrote" / "No agent write for" / the whole none sentence. */
  lead: string;
  /** "3 min ago", "just now" (active) or "2 h" (stale); null for none. */
  time: string | null;
  /** Shown after the time on an active line only. */
  label: string | null;
  /** The exact time of the write in the reader's zone; null for none. */
  exact: string | null;
}

/**
 * The three sentences of the design, and nothing else: they say "wrote",
 * never "running", "working" or "alive", because a write is not a heartbeat.
 */
export function agentWriteWords(write: TaskAgentWrite, now = performance.now()): AgentWriteWords {
  if (write.state === 'none' || !write.at) {
    return { sentence: 'No agent write recorded', lead: 'No agent write recorded', time: null, label: null, exact: null };
  }
  const age = agentWriteAge(write, now) ?? 0;
  const exact = formatDateTimeLong(write.at);
  const label = agentWriteLabel(write);
  if (write.state === 'active') {
    const time = age < 60_000 ? 'just now' : `${formatElapsed(age)} ago`;
    return { sentence: `Agent wrote ${time} · ${label}`, lead: 'Agent wrote', time, label, exact };
  }
  const time = formatElapsed(age);
  return { sentence: `No agent write for ${time}`, lead: 'No agent write for', time, label: null, exact };
}

/** The exact-time title: when, and by whom, for every state that has a write. */
export function agentWriteTitle(write: TaskAgentWrite, words: AgentWriteWords): string | undefined {
  return words.exact ? `Last agent write ${words.exact} by ${agentWriteLabel(write)}` : undefined;
}

/**
 * One line: a dot and the words. Green with a filled dot while the newest
 * write is under nine minutes old; grey with a hollow ring after, or when
 * there is none — the words and the dot's form say the state, so colour is
 * never the only signal. Nothing at all when the read said nothing about the
 * Task (not yet read, unreadable, or the read failed): an omitted Task is
 * never "No agent write recorded".
 *
 * `focusableTime` makes the time a tab stop that shows the exact time when
 * focused; surfaces with a roving tab stop (the board, the Map) leave it off
 * and carry the exact time in the hover title and the spoken words.
 */
export function TaskAgentWriteLine({ write, focusableTime = false }: { write?: TaskAgentWrite; focusableTime?: boolean }) {
  if (!write) return null;
  const words = agentWriteWords(write);
  const state = write.state;
  return (
    <span className={`task-agent-write task-agent-write--${state}`} data-state={state} title={agentWriteTitle(write, words)}>
      <span className={state === 'active' ? 'task-agent-write-dot task-agent-write-dot--filled' : 'task-agent-write-dot task-agent-write-dot--hollow'} aria-hidden="true" />
      <span className="task-agent-write-text">
        {words.time === null ? words.lead : (
          <>
            {`${words.lead} `}
            <time
              className="task-agent-write-time"
              dateTime={write.at ?? undefined}
              data-exact={words.exact ?? undefined}
              tabIndex={focusableTime ? 0 : undefined}
            >
              {words.time}
            </time>
            {words.label !== null ? <>{' · '}<span className="task-agent-write-label">{words.label}</span></> : null}
          </>
        )}
      </span>
      {words.exact ? <span className="sr-only">{`, last write ${words.exact}`}</span> : null}
    </span>
  );
}
