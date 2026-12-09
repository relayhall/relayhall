import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '../Button';
import { SearchableSelect } from '../ui/SearchableSelect';
import { SearchableMultiSelect } from '../ui/SearchableMultiSelect';
import {
  TASK_SEARCH_MIN_CHARS,
  TASK_SEARCH_STATUSES,
  splitIdList,
  useReadableAccessProfiles,
  useReadableGroups,
  useReadablePhases,
  useReadableProjects,
  useReadableWarrants,
  useTaskSearch,
  useTaskTitle,
  UUID_PATTERN,
  type LoadState,
  type PickerTask,
} from './objectPickerData';
import './ObjectPickers.css';

/**
 * Card b9402baa (owner ruling E1237): the shared pickers that replace raw-UUID
 * inputs. A person finds the object by its friendly name (a Project or Group
 * by name; a Task by id, title or part of its description). The field still
 * submits exactly the id the raw input did, so every server check is
 * unchanged. A raw-id entry stays under "Advanced" for an operator who has an
 * id in hand.
 *
 * Every list comes from a read the server narrows to this viewer BEFORE any
 * limit (see objectPickerData.ts). A selected id the viewer cannot read is
 * shown as its short id only — never a name, never a hint that it exists.
 */

const shortId = (id: string) => id.slice(0, 8);

interface NamedItem { id: string; name: string }

function AdvancedIdEntry({ noun, value, onChange, multiple = false, open }: {
  noun: string;
  value: string;
  onChange: (next: string) => void;
  multiple?: boolean;
  open?: boolean;
}) {
  const inputId = useId();
  return (
    <details className="object-picker-advanced" open={open}>
      <summary>Advanced: enter {multiple ? `${noun} ids` : `a ${noun} id`}</summary>
      <label htmlFor={inputId}>{multiple ? `${noun} ids (comma, space or newline separated)` : `${noun} id`}</label>
      {multiple ? (
        <textarea id={inputId} className="form-input" spellCheck={false} autoComplete="off" value={value} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <input id={inputId} className="form-input" type="text" spellCheck={false} autoComplete="off" pattern="[0-9a-fA-F\-]{36}" title="A full id" value={value} onChange={(event) => onChange(event.target.value)} />
      )}
    </details>
  );
}

function stateNote(state: LoadState<NamedItem>, plural: string): string | null {
  if (state.kind === 'loading') return `Loading ${plural}…`;
  if (state.kind === 'failed') return `${plural[0].toUpperCase()}${plural.slice(1)} could not be read; use Advanced to enter an id.`;
  return null;
}

interface SinglePickerProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  /** Offer an explicit empty choice with this label (e.g. "Every Project"). */
  emptyLabel?: string;
  /** Offer the raw-id entry under "Advanced" (default true). */
  advanced?: boolean;
  'aria-label'?: string;
  'data-testid'?: string;
}

function NamedSinglePicker({ id, value, onChange, required, disabled, placeholder, emptyLabel, advanced = true, noun, plural, state, onWant, ...rest }: SinglePickerProps & {
  noun: string;
  plural: string;
  state: LoadState<NamedItem>;
  onWant?: () => void;
}) {
  const items = state.kind === 'ready' ? state.items : [];
  const trimmed = value.trim();
  const known = items.some((item) => item.id.toLowerCase() === trimmed.toLowerCase());
  const options = useMemo(() => {
    const list = items.map((item) => ({ value: item.id, label: item.name, keywords: [item.id] }));
    // A value from outside the readable list (a prop, or Advanced) is shown
    // as its short id: the picker never learns or shows a name it may not read.
    if (trimmed && !known) list.unshift({ value: trimmed, label: `${noun} ${shortId(trimmed)}`, keywords: [trimmed] });
    if (emptyLabel) list.unshift({ value: '', label: emptyLabel, keywords: [] });
    return list;
  }, [items, trimmed, known, noun, emptyLabel]);
  const note = stateNote(state, plural);
  // Review V-67 C1: `required` must hold the CHOSEN value, not a widget
  // attribute. A visually hidden proxy carries the constraint: while no full
  // id is chosen its custom validity blocks the form's submission, and its
  // `invalid` event shows a visible, announced error and moves focus to the
  // picker.
  const errorId = useId();
  const proxyRef = useRef<HTMLInputElement>(null);
  const [showError, setShowError] = useState(false);
  const missing = Boolean(required) && !UUID_PATTERN.test(trimmed);
  const message = trimmed ? `Enter a full ${noun} id, or choose a ${noun} by name.` : `Choose a ${noun}.`;
  useEffect(() => { proxyRef.current?.setCustomValidity(missing ? message : ''); }, [missing, message]);
  useEffect(() => { if (!missing) setShowError(false); }, [missing]);
  return (
    <div className="object-picker" onFocusCapture={onWant} onPointerDownCapture={onWant} onClickCapture={onWant}>
      {required ? (
        <input
          ref={proxyRef}
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          value={trimmed}
          onChange={() => {}}
          onInvalid={(event) => {
            event.preventDefault();
            setShowError(true);
            if (id) document.getElementById(id)?.focus();
          }}
        />
      ) : null}
      <SearchableSelect
        id={id}
        value={trimmed}
        onChange={onChange}
        options={options}
        required={required}
        disabled={disabled}
        placeholder={placeholder ?? `Choose a ${noun}`}
        searchPlaceholder={`Search ${plural} by name…`}
        emptyMessage={`No matching ${plural} you can read`}
        aria-label={rest['aria-label']}
        aria-describedby={showError && missing ? errorId : undefined}
        data-testid={rest['data-testid']}
      />
      {showError && missing ? <p id={errorId} className="object-picker-error" role="alert">{message}</p> : null}
      {note ? <p className="object-picker-hint" aria-live="polite">{note}</p> : null}
      {advanced ? <AdvancedIdEntry noun={noun} value={value} onChange={onChange} open={state.kind === 'failed' || undefined} /> : null}
    </div>
  );
}

interface MultiPickerProps {
  id?: string;
  value: readonly string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  advanced?: boolean;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'data-testid'?: string;
}

function NamedMultiPicker({ id, value, onChange, disabled, placeholder, advanced = true, noun, plural, state, onWant, ...rest }: MultiPickerProps & {
  noun: string;
  plural: string;
  state: LoadState<NamedItem>;
  onWant?: () => void;
}) {
  const items = state.kind === 'ready' ? state.items : [];
  const readable = useMemo(() => new Set(items.map((item) => item.id.toLowerCase())), [items]);
  const chosen = value.filter((v) => readable.has(v.toLowerCase()));
  const extras = value.filter((v) => !readable.has(v.toLowerCase()));
  const extrasKey = extras.join(',');
  const [draft, setDraft] = useState(extras.join(', '));
  // Keep the Advanced text in step when the extras change from outside.
  useEffect(() => {
    if (splitIdList(draft).join(',') !== extrasKey) setDraft(extrasKey.split(',').filter(Boolean).join(', '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extrasKey]);
  const groups = useMemo(() => [{
    key: noun,
    label: plural[0].toUpperCase() + plural.slice(1),
    options: items.map((item) => ({ value: item.id, label: item.name, keywords: [item.id] })),
  }], [items, noun, plural]);
  const note = stateNote(state, plural);
  return (
    <div className="object-picker" onFocusCapture={onWant} onPointerDownCapture={onWant} onClickCapture={onWant}>
      <SearchableMultiSelect
        id={id}
        selectedValues={chosen}
        onChange={(next) => onChange([...next, ...extras])}
        groups={groups}
        disabled={disabled}
        loading={state.kind === 'loading'}
        placeholder={placeholder ?? `Add ${plural}…`}
        searchPlaceholder={`Search ${plural} by name…`}
        emptyMessage={`No matching ${plural} you can read`}
        aria-label={rest['aria-label']}
        aria-labelledby={rest['aria-labelledby']}
        data-testid={rest['data-testid']}
      />
      {note ? <p className="object-picker-hint" aria-live="polite">{note}</p> : null}
      {advanced ? (
        <AdvancedIdEntry
          noun={noun}
          multiple
          value={draft}
          open={extras.length > 0 || state.kind === 'failed' || undefined}
          onChange={(text) => { setDraft(text); onChange([...chosen, ...splitIdList(text)]); }}
        />
      ) : null}
    </div>
  );
}

/** A list is read once the person reaches for the field (focus, pointer or
 *  click inside it) or the field already holds a value whose name to show. */
function useWanted(hasValue: boolean): [boolean, () => void] {
  const [wanted, setWanted] = useState(hasValue);
  useEffect(() => { if (hasValue) setWanted(true); }, [hasValue]);
  return [wanted, () => setWanted(true)];
}

/** One Project, found by its name among the Projects this viewer may read. */
export function ProjectPicker(props: SinglePickerProps) {
  const [wanted, want] = useWanted(props.value.trim() !== '');
  const state = useReadableProjects(wanted);
  return <NamedSinglePicker {...props} noun="Project" plural="projects" state={state} onWant={want} />;
}

/** Several Projects, found by name. */
export function ProjectMultiPicker(props: MultiPickerProps) {
  const [wanted, want] = useWanted(props.value.length > 0);
  const state = useReadableProjects(wanted);
  return <NamedMultiPicker {...props} noun="Project" plural="projects" state={state} onWant={want} />;
}

/** One Group, found by its name in the directory this viewer may read. */
export function GroupPicker(props: SinglePickerProps) {
  const [wanted, want] = useWanted(props.value.trim() !== '');
  const state = useReadableGroups(wanted);
  return <NamedSinglePicker {...props} noun="Group" plural="groups" state={state} onWant={want} />;
}

/** Several Groups, found by name. */
export function GroupMultiPicker(props: MultiPickerProps) {
  const [wanted, want] = useWanted(props.value.length > 0);
  const state = useReadableGroups(wanted);
  return <NamedMultiPicker {...props} noun="Group" plural="groups" state={state} onWant={want} />;
}

/** One Warrant, found by its name among the Warrants this session may see. */
export function WarrantPicker(props: SinglePickerProps) {
  const [wanted, want] = useWanted(props.value.trim() !== '');
  const state = useReadableWarrants(wanted);
  return <NamedSinglePicker {...props} noun="Warrant" plural="warrants" state={state} onWant={want} />;
}

/** One Access profile, found by its name in the catalogue. */
export function AccessProfilePicker(props: SinglePickerProps) {
  const [wanted, want] = useWanted(props.value.trim() !== '');
  const state = useReadableAccessProfiles(wanted);
  return <NamedSinglePicker {...props} noun="Access profile" plural="access profiles" state={state} onWant={want} />;
}

/** One Phase: choose the Project by name, then the Phase by name. */
export function PhasePicker({ projectId, onProjectChange, ...props }: SinglePickerProps & {
  projectId: string;
  onProjectChange: (projectId: string) => void;
}) {
  const projectFieldId = useId();
  const state = useReadablePhases(projectId);
  return (
    <div className="object-picker">
      <label htmlFor={projectFieldId}>Project the Phase belongs to</label>
      <ProjectPicker id={projectFieldId} value={projectId} onChange={onProjectChange} advanced={false} disabled={props.disabled} />
      <NamedSinglePicker {...props} noun="Phase" plural="phases" state={state} />
    </div>
  );
}

/** Several Phases: choose the Project by name, then its Phases by name. */
export function PhaseMultiPicker({ projectId, onProjectChange, ...props }: MultiPickerProps & {
  projectId: string;
  onProjectChange: (projectId: string) => void;
}) {
  const projectFieldId = useId();
  const state = useReadablePhases(projectId);
  return (
    <div className="object-picker">
      <label htmlFor={projectFieldId}>Project the Phases belong to</label>
      <ProjectPicker id={projectFieldId} value={projectId} onChange={onProjectChange} advanced={false} disabled={props.disabled} />
      <NamedMultiPicker {...props} noun="Phase" plural="phases" state={state} />
    </div>
  );
}

function TaskResults({ state, offered, onPick, actionLabel, busy }: {
  state: ReturnType<typeof useTaskSearch>;
  offered: PickerTask[];
  onPick: (task: PickerTask) => void;
  actionLabel: string;
  busy?: boolean;
}) {
  if (state.kind === 'idle') return <p className="object-picker-hint">Type at least {TASK_SEARCH_MIN_CHARS} characters of a Task id, title or description.</p>;
  if (state.kind === 'searching') return <p className="object-picker-hint" role="status">Searching…</p>;
  if (state.kind === 'failed') return <p className="object-picker-error" role="alert">Tasks could not be searched.</p>;
  if (!offered.length) return <p className="object-picker-hint" role="status">No matching Tasks you can read.</p>;
  return (
    <ul className="object-picker-results" aria-label="Matching Tasks">
      {offered.map((task) => (
        <li key={task.id}>
          <span className="object-picker-result-text">
            {task.title} <code>{shortId(task.id)}</code>
            {task.status ? <span className="object-picker-result-meta"> · {task.status}</span> : null}
          </span>
          <Button type="button" variant="secondary" size="compact" disabled={busy} ariaLabel={`${actionLabel} ${task.title}`} onClick={() => onPick(task)}>{actionLabel}</Button>
        </li>
      ))}
    </ul>
  );
}

export interface TaskSearchPickerProps {
  id?: string;
  value: string;
  onChange: (value: string, task?: PickerTask) => void;
  required?: boolean;
  disabled?: boolean;
  statuses?: readonly string[];
  advanced?: boolean;
  /** Ids the search should not offer (e.g. the Task being edited). */
  excludeIds?: readonly string[];
}

/** One Task, found by id, title or part of its description. */
export function TaskSearchPicker({ id, value, onChange, required, disabled, statuses = TASK_SEARCH_STATUSES, advanced = true, excludeIds = [] }: TaskSearchPickerProps) {
  const [term, setTerm] = useState('');
  const [picked, setPicked] = useState<PickerTask | null>(null);
  const state = useTaskSearch(term, statuses);
  const trimmed = value.trim();
  const title = useTaskTitle(trimmed, picked);
  const exclude = new Set(excludeIds.map((v) => v.toLowerCase()));
  const offered = state.kind === 'ready' ? state.items.filter((task) => !exclude.has(task.id.toLowerCase())) : [];
  // Review V-67 C1: `required` holds the CHOSEN Task, not the search text.
  // While none is chosen the search box carries a custom validity, so the
  // form cannot submit (typed text alone is not a choice); the `invalid`
  // event shows a visible, announced error tied to the box.
  const errorId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const [showError, setShowError] = useState(false);
  const missing = Boolean(required) && !trimmed;
  const message = 'Choose a Task from the search results.';
  useEffect(() => { searchRef.current?.setCustomValidity(missing ? message : ''); }, [missing, trimmed]);
  useEffect(() => { if (!missing) setShowError(false); }, [missing]);
  // Review V-67 C2: once a Task is chosen, the field's label names a
  // read-only box showing it, and the button has its own name.
  const chosenText = title ? `${title} (${shortId(trimmed)})` : `Task ${trimmed}`;
  return (
    <div className="object-picker">
      {trimmed ? (
        <div className="object-picker-selected" aria-live="polite">
          <input id={id} className="form-input" type="text" readOnly value={chosenText} />
          <Button type="button" variant="secondary" size="compact" disabled={disabled} ariaLabel="Change task" onClick={() => { setPicked(null); onChange(''); }}>Change</Button>
        </div>
      ) : (
        <>
          <input
            ref={searchRef}
            id={id}
            className="form-input"
            type="search"
            autoComplete="off"
            placeholder="Search Tasks by id, title or description"
            required={required}
            disabled={disabled}
            aria-invalid={showError && missing ? true : undefined}
            aria-describedby={showError && missing ? errorId : undefined}
            value={term}
            onChange={(event) => setTerm(event.target.value)}
            onInvalid={() => setShowError(true)}
          />
          {showError && missing ? <p id={errorId} className="object-picker-error" role="alert">{message}</p> : null}
          <TaskResults state={state} offered={offered} actionLabel="Choose" busy={disabled} onPick={(task) => { setPicked(task); setTerm(''); onChange(task.id, task); }} />
        </>
      )}
      {advanced ? <AdvancedIdEntry noun="Task" value={value} onChange={(next) => { setPicked(null); onChange(next); }} /> : null}
    </div>
  );
}

export interface TaskMultiSearchPickerProps {
  id?: string;
  value: readonly string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
  statuses?: readonly string[];
  max?: number;
  advanced?: boolean;
}

/** Several Tasks, each found by id, title or part of its description. */
export function TaskMultiSearchPicker({ id, value, onChange, disabled, statuses = TASK_SEARCH_STATUSES, max, advanced = true }: TaskMultiSearchPickerProps) {
  const [term, setTerm] = useState('');
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState('');
  const state = useTaskSearch(term, statuses);
  const chosen = new Set(value.map((v) => v.toLowerCase()));
  const offered = state.kind === 'ready' ? state.items.filter((task) => !chosen.has(task.id.toLowerCase())) : [];
  const full = typeof max === 'number' && value.length >= max;
  const add = (task: PickerTask) => {
    if (full) return;
    setTitles((current) => ({ ...current, [task.id.toLowerCase()]: task.title }));
    onChange([...value, task.id]);
  };
  const remove = (taskId: string) => onChange(value.filter((v) => v !== taskId));
  return (
    <div className="object-picker">
      {value.length ? (
        <ul className="object-picker-results" aria-label="Chosen Tasks">
          {value.map((taskId) => {
            const known = titles[taskId.toLowerCase()];
            return (
              <li key={taskId}>
                <span className="object-picker-result-text">{known ? <>{known} <code>{shortId(taskId)}</code></> : <>Task <code>{taskId}</code></>}</span>
                <Button type="button" variant="secondary" size="compact" disabled={disabled} ariaLabel={`Remove ${known ?? taskId}`} onClick={() => remove(taskId)}>Remove</Button>
              </li>
            );
          })}
        </ul>
      ) : <p className="object-picker-hint">No Tasks chosen yet.</p>}
      <input
        id={id}
        className="form-input"
        type="search"
        autoComplete="off"
        placeholder="Search Tasks by id, title or description"
        disabled={disabled || full}
        value={term}
        onChange={(event) => setTerm(event.target.value)}
      />
      {full ? <p className="object-picker-hint" role="status">The limit of {max} Tasks is reached.</p>
        : <TaskResults state={state} offered={offered} actionLabel="Add" busy={disabled} onPick={add} />}
      {advanced ? (
        <details className="object-picker-advanced">
          <summary>Advanced: paste Task ids</summary>
          <label htmlFor={`${id ?? 'task-multi'}-paste`}>Task ids (comma, space or newline separated)</label>
          <textarea id={`${id ?? 'task-multi'}-paste`} className="form-input" spellCheck={false} autoComplete="off" value={draft} onChange={(event) => setDraft(event.target.value)} />
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={disabled || !splitIdList(draft).length}
            onClick={() => {
              const next = [...value];
              const seen = new Set(next.map((v) => v.toLowerCase()));
              for (const pasted of splitIdList(draft)) {
                if (typeof max === 'number' && next.length >= max) break;
                if (seen.has(pasted.toLowerCase())) continue;
                seen.add(pasted.toLowerCase());
                next.push(pasted);
              }
              onChange(next);
              setDraft('');
            }}
          >
            Add pasted ids
          </Button>
        </details>
      ) : null}
    </div>
  );
}
