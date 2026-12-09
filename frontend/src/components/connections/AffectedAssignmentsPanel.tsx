/**
 * Card e8abb985 OL-3 (Connector option lifecycle, design v0.2 section 5): the
 * "Affected assignments" of one Connector. It reads `GET /services/:id/drift`:
 * the groups of open Task roles, Project and Phase defaults and Blueprint
 * drafts whose saved choice has drifted from the Connector's current options,
 * keyed by the withdrawn option, with counts per holder kind; "Show" expands a
 * group into its holders, a page at a time (`?group=&cursor=`).
 *
 * It renders only what the read gives this reader. The server has already
 * left out every holder the reader cannot read (neither listed nor counted)
 * and, where the reader cannot read the Connector, every option label,
 * version, date and held value (C2): such a group says "needs adjustment" with
 * its class only. A free unit input's value never arrives (C3). It computes no
 * drift of its own.
 *
 * OL-4 (design v0.2 section 6): a readable group can be remapped in bulk.
 * "Remap" opens a form that previews the change (`POST .../drift/remap?dryRun=true`:
 * per holder before, after, what the cascade clears, eligibility and the pending
 * change requests that go stale) and applies exactly that preview, sending its
 * previewHash and one Idempotency-Key kept for the preview (a retry of the same
 * apply returns the first answer). If anything changed since the preview the
 * board refuses with nothing written and the form asks for a new preview.
 */
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, Loader2, RefreshCw } from 'lucide-react';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';
import { makeIdempotencyKey } from '../../utils/resources';
import { formatRetiredDay } from '../tasks/RoleNeedsAdjustmentNotice';
import type { ExecutionDriftClass } from '../../types/task';
import './AffectedAssignmentsPanel.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export const HOLDER_KINDS = [
  { kind: 'task', one: 'Task role', many: 'Task roles' },
  { kind: 'projectDefault', one: 'Project default', many: 'Project defaults' },
  { kind: 'phaseDefault', one: 'Phase default', many: 'Phase defaults' },
  { kind: 'blueprintDraft', one: 'Blueprint draft', many: 'Blueprint drafts' },
] as const;
export type DriftHolderKind = (typeof HOLDER_KINDS)[number]['kind'];
export type DriftHolderCounts = Partial<Record<DriftHolderKind | 'total', number>>;

export interface DriftGroup {
  key: string;
  concealed: boolean;
  serviceId?: string;
  connectorName?: string;
  address?: string;
  legacyLabel?: string;
  classes: ExecutionDriftClass[];
  retiredInVersion?: number;
  retiredAt?: string | null;
  currentVersion?: number;
  blocksAutoRun: boolean;
  counts: DriftHolderCounts;
}

export interface DriftQueueItem {
  holder: { kind: DriftHolderKind; id: string; role: string; title: string; href: string; version?: number; status?: string };
  classes: ExecutionDriftClass[];
  blocksAutoRun: boolean;
  legacyLabel?: string;
  heldValue?: string;
  retiredInVersion?: number;
  retiredAt?: string | null;
  pinnedVersion?: number | null;
  currentVersion?: number;
}

const CLASS_WORDS: Record<ExecutionDriftClass, string> = {
  VERSION_RETIRED: 'Pinned options version retired',
  UNIT_WITHDRAWN: 'Unit withdrawn',
  CHOICE_WITHDRAWN: 'Choice withdrawn',
  CHOICE_UNAVAILABLE: 'Choice not available with the other choices',
  REQUIRED_MISSING: 'Required choice missing',
  NEVER_OFFERED: 'Choice never offered',
  ESTIMATE_WITHDRAWN: 'Estimated effort withdrawn',
  PIN_BEHIND: 'Newer options available',
};

const ROLE_WORDS: Record<string, string> = { implementer: 'Assignee', shepherd: 'Shepherd', verifier: 'Verifier' };

/** "4 Task roles, 1 Project default" from the counts per holder kind. */
export function holderCountsText(counts: DriftHolderCounts | undefined): string {
  const parts = HOLDER_KINDS
    .map(({ kind, one, many }) => {
      const n = Number(counts?.[kind]) || 0;
      return n > 0 ? `${n} ${n === 1 ? one : many}` : null;
    })
    .filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(', ') : 'No holders';
}

/** What a group is about, from the server's words only. A concealed group names no option (C2). */
export function groupTitle(group: DriftGroup): string {
  if (group.concealed) return 'A choice on a Connector you cannot read needs adjustment';
  const label = group.legacyLabel && group.legacyLabel.trim() ? group.legacyLabel : group.address ?? 'A choice';
  if (group.classes.includes('PIN_BEHIND') && group.classes.length === 1) {
    return `Pinned to ${label}${typeof group.currentVersion === 'number' ? `; current is v${group.currentVersion}` : ''}`;
  }
  return label;
}

/** "Withdrawn in v3 (2 Dec 2026)", for a readable group that says when. */
export function groupWhen(group: DriftGroup): string | null {
  if (group.concealed || typeof group.retiredInVersion !== 'number') return null;
  const day = formatRetiredDay(group.retiredAt);
  return `Withdrawn in v${group.retiredInVersion}${day ? ` (${day})` : ''}`;
}

export function classWords(classes: readonly ExecutionDriftClass[]): string {
  return classes.map((c) => CLASS_WORDS[c] ?? 'Needs adjustment').join(' · ');
}

/** A dashboard path, or null: a holder link is only ever a path inside this dashboard. */
function localHref(href: unknown): string | null {
  return typeof href === 'string' && href.startsWith('/') && !href.startsWith('//') ? href : null;
}

async function readJson(url: string, signal?: AbortSignal): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
  const response = await authenticatedFetch(url, { signal });
  const data = await response.json().catch(() => null);
  return { ok: response.ok && Boolean(data) && (data as { success?: unknown }).success !== false, status: response.status, data };
}

const GroupHolders: React.FC<{ serviceId: string; group: DriftGroup }> = ({ serviceId, group }) => {
  const [items, setItems] = useState<DriftQueueItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const inFlightRef = useRef(false);
  const load = useCallback(async (after: string | null) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setState('loading');
    const params = new URLSearchParams({ group: group.key, limit: '50' });
    if (after) params.set('cursor', after);
    try {
      const { ok, data } = await readJson(`${API_BASE}/services/${encodeURIComponent(serviceId)}/drift?${params.toString()}`);
      if (!ok || !data || !Array.isArray(data.items)) { setState('error'); return; }
      const incoming = data.items as DriftQueueItem[];
      setItems((previous) => {
        if (!after) return incoming;
        const seen = new Set(previous.map((row) => `${row.holder.kind}:${row.holder.id}:${row.holder.role}`));
        return [...previous, ...incoming.filter((row) => !seen.has(`${row.holder.kind}:${row.holder.id}:${row.holder.role}`))];
      });
      setCursor(data.hasMore === true && typeof data.nextCursor === 'string' ? data.nextCursor : null);
      setState('ready');
    } catch {
      setState('error');
    } finally {
      inFlightRef.current = false;
    }
  }, [serviceId, group.key]);
  useEffect(() => { void load(null); }, [load]);

  return (
    <div className="affected-holders">
      {items.length > 0 && (
        <ul className="affected-holder-list">
          {items.map((item) => {
            const kind = HOLDER_KINDS.find((k) => k.kind === item.holder.kind);
            const href = localHref(item.holder.href);
            const role = ROLE_WORDS[item.holder.role] ?? item.holder.role;
            return (
              <li key={`${item.holder.kind}:${item.holder.id}:${item.holder.role}`} className="affected-holder">
                <span className="affected-holder-kind">{kind?.one ?? 'Holder'}</span>
                {href
                  ? <Link className="affected-holder-title" to={href}>{item.holder.title || item.holder.id}</Link>
                  : <span className="affected-holder-title">{item.holder.title || item.holder.id}</span>}
                <span className="affected-holder-meta">
                  {role}
                  {typeof item.holder.version === 'number' ? ` · version ${item.holder.version}` : ''}
                  {item.heldValue ? ` · holds ${item.heldValue}` : ''}
                  {typeof item.pinnedVersion === 'number' ? ` · pinned v${item.pinnedVersion}` : ''}
                  {item.blocksAutoRun ? ' · automatic runs held' : ''}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {state === 'loading' && <p className="affected-note" role="status"><Loader2 className="conn-spin" aria-hidden="true" /> Reading the holders…</p>}
      {state === 'error' && (
        <p className="affected-error" role="alert">
          Could not read the holders.{' '}
          <Button variant="secondary" size="compact" onClick={() => { void load(items.length > 0 ? cursor : null); }}>Try again</Button>
        </p>
      )}
      {state === 'ready' && items.length === 0 && <p className="affected-note">No holders you can read are left in this group.</p>}
      {cursor && state !== 'error' && (
        <Button
          variant="secondary"
          size="compact"
          ariaDisabled={state === 'loading'}
          onClick={() => { if (state !== 'loading') void load(cursor); }}
        >
          {state === 'loading' ? 'Loading…' : 'Show more'}
        </Button>
      )}
    </div>
  );
};

export type RemapAction = 'replace' | 'clear' | 'useDefault' | 'repin';

export interface RemapItem {
  itemKey: string;
  holder: { kind: DriftHolderKind; id: string; role: string; title?: string; href?: string; version?: number };
  eligibility: 'actionable' | 'already_at_target' | 'ineligible';
  reason?: string;
  before?: { field: string; key?: string; value?: unknown };
  after?: { field: string; key?: string; value?: unknown };
  cleared: Array<{ role: string; field: string; key?: string }>;
  staleRequests: string[];
}

export interface RemapAnswer {
  dryRun: boolean;
  previewHash: string;
  currentVersion: number;
  items: RemapItem[];
  counts: { items: number; actionable: number; alreadyAtTarget: number; ineligible: number };
  batchId?: string;
}

const REASON_WORDS: Record<string, string> = {
  not_yours: 'you cannot change it',
  not_a_draft: 'not a draft (a version in review or published is not edited)',
  no_default: 'no default to copy',
  default_other_connector: 'its default is on another Connector',
  default_has_no_value: 'its default holds no value here',
  default_needs_adjustment: 'its default needs adjustment too',
  not_pinned: 'not pinned to a version',
  still_needs_adjustment: 'would still need adjustment',
  connector_needs_approval: 'the Connector needs an approval',
};

/** The words for one item's eligibility, from the server's code only. */
export function remapItemWords(item: RemapItem): string {
  if (item.eligibility === 'actionable') return 'Will be changed';
  if (item.eligibility === 'already_at_target') return 'Already as asked';
  return `Not changed: ${(item.reason && REASON_WORDS[item.reason]) ?? (item.reason ? item.reason.replace(/_/g, ' ') : 'not eligible')}`;
}

function sideWords(side: RemapItem['before']): string {
  if (!side) return '';
  const name = side.key ? `${side.field}.${side.key}` : side.field;
  return side.value === null || side.value === undefined ? name : `${name} = ${String(side.value)}`;
}

/** The actions an address takes: a pin is re-pinned, anything else replaced, cleared or set to the default. */
export function remapActionsFor(address: string | undefined): RemapAction[] {
  if (!address) return [];
  if (address.startsWith('pin:')) return ['repin'];
  if (address.startsWith('version:')) return [];
  return ['replace', 'clear', 'useDefault'];
}

const ACTION_WORDS: Record<RemapAction, string> = {
  replace: 'Replace with a current choice',
  clear: 'Clear it',
  useDefault: 'Use the Project or Phase default',
  repin: 'Move to the current options version',
};

const RemapForm: React.FC<{ serviceId: string; group: DriftGroup; onDone: () => void }> = ({ serviceId, group, onDone }) => {
  const actions = remapActionsFor(group.address);
  const [action, setAction] = useState<RemapAction>(actions[0] ?? 'clear');
  const [value, setValue] = useState('');
  const [preview, setPreview] = useState<{ answer: RemapAnswer; body: Record<string, unknown>; key: string } | null>(null);
  const [state, setState] = useState<'idle' | 'busy' | 'applied'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [applied, setApplied] = useState<RemapAnswer | null>(null);
  const isUnit = Boolean(group.address?.startsWith('unit:'));
  const fieldId = useId();
  const route = `${API_BASE}/services/${encodeURIComponent(serviceId)}/drift/remap`;

  const bodyFor = (): Record<string, unknown> | null => {
    const body: Record<string, unknown> = { address: group.address, action };
    if (action === 'replace') {
      const v = value.trim();
      if (!v) return null;
      body.target = isUnit ? { unitRef: v } : { value: v };
    }
    return body;
  };

  const post = async (url: string, body: Record<string, unknown>, key?: string) => {
    const response = await authenticatedFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null) as Record<string, unknown> | null;
    return { status: response.status, data };
  };

  const runPreview = async () => {
    const body = bodyFor();
    if (!body) { setMessage('Name the choice to replace it with.'); return; }
    setState('busy'); setMessage(null); setPreview(null);
    try {
      const { status, data } = await post(`${route}?dryRun=true`, body);
      if (status !== 200 || !data || !Array.isArray(data.items)) {
        setMessage(`The preview was refused${data && typeof data.message === 'string' ? `: ${data.message}` : '.'}`);
      } else {
        // One key per preview: retrying this apply returns the first answer and writes nothing again.
        setPreview({ answer: data as unknown as RemapAnswer, body, key: makeIdempotencyKey() });
      }
    } catch {
      setMessage('The preview could not be read.');
    }
    setState('idle');
  };

  const runApply = async () => {
    if (!preview) return;
    setState('busy'); setMessage(null);
    try {
      const { status, data } = await post(route, { ...preview.body, expectedPreviewHash: preview.answer.previewHash }, preview.key);
      if (status === 200 && data) {
        setApplied(data as unknown as RemapAnswer);
        setPreview(null);
        setState('applied');
        return;
      }
      if (status === 409 && data?.code === 'REMAP_PREVIEW_STALE') {
        setPreview(null);
        setMessage('The assignments changed since the preview; nothing was written. Preview again.');
      } else {
        setMessage(`The remap was refused${data && typeof data.message === 'string' ? `: ${data.message}` : '.'}`);
      }
    } catch {
      setMessage('The remap could not be sent; nothing is known to be written. Apply again to retry with the same key.');
    }
    setState((current) => (current === 'applied' ? current : 'idle'));
  };

  if (actions.length === 0) return <p className="affected-note">This group is adjusted on each holder, not in bulk.</p>;
  const answer = applied ?? preview?.answer ?? null;
  return (
    <div className="affected-remap">
      <div className="affected-remap-controls">
        <label className="affected-remap-field" htmlFor={`${fieldId}-action`}>
          Remap
          <select
            id={`${fieldId}-action`}
            className="affected-remap-input"
            value={action}
            disabled={state === 'busy'}
            onChange={(e) => { setAction(e.target.value as RemapAction); setPreview(null); }}
          >
            {actions.map((a) => <option key={a} value={a}>{ACTION_WORDS[a]}</option>)}
          </select>
        </label>
        {action === 'replace' && (
          <label className="affected-remap-field" htmlFor={`${fieldId}-value`}>
            {isUnit ? 'New unit' : 'New choice'}
            <input
              id={`${fieldId}-value`}
              className="affected-remap-input"
              value={value}
              disabled={state === 'busy'}
              onChange={(e) => { setValue(e.target.value); setPreview(null); }}
            />
          </label>
        )}
        <Button variant="secondary" size="compact" onClick={() => { void runPreview(); }} disabled={state === 'busy'}>Preview</Button>
      </div>
      {message && <p className="affected-error" role="alert">{message}</p>}
      {answer && (
        <>
          <p className="affected-summary" role="status">
            {applied
              ? `Remapped ${answer.counts.actionable} of ${answer.counts.items}.`
              : `${answer.counts.actionable} will be changed, ${answer.counts.alreadyAtTarget} already as asked, ${answer.counts.ineligible} not changed.`}
          </p>
          <ul className="affected-holder-list">
            {answer.items.map((item) => {
              const kind = HOLDER_KINDS.find((k) => k.kind === item.holder.kind);
              return (
                <li key={item.itemKey} className="affected-holder">
                  <span className="affected-holder-kind">{kind?.one ?? 'Holder'}</span>
                  <span className="affected-holder-title">{item.holder.title || item.holder.id}</span>
                  <span className="affected-holder-meta">
                    {ROLE_WORDS[item.holder.role] ?? item.holder.role}
                    {` · ${remapItemWords(item)}`}
                    {item.eligibility === 'actionable' && item.after ? ` · ${sideWords(item.before)} → ${sideWords(item.after)}` : ''}
                    {item.cleared.length > 0 ? ` · also clears ${item.cleared.map((c) => (c.key ? `${c.field}.${c.key}` : c.field)).join(', ')}` : ''}
                    {item.staleRequests.length > 0 ? ` · ${item.staleRequests.length} pending ${item.staleRequests.length === 1 ? 'request goes' : 'requests go'} stale` : ''}
                  </span>
                </li>
              );
            })}
          </ul>
          {applied && (
            <Button variant="secondary" size="compact" icon={<RefreshCw size={16} />} onClick={onDone}>Refresh the list</Button>
          )}
          {preview && !applied && (
            <Button
              variant="primary"
              size="compact"
              onClick={() => { void runApply(); }}
              disabled={state === 'busy' || preview.answer.counts.actionable === 0}
            >
              {`Apply to ${preview.answer.counts.actionable}`}
            </Button>
          )}
        </>
      )}
    </div>
  );
};

const GroupRow: React.FC<{ serviceId: string; group: DriftGroup; onChanged: () => void }> = ({ serviceId, group, onChanged }) => {
  const [open, setOpen] = useState(false);
  const [remapping, setRemapping] = useState(false);
  const canRemap = !group.concealed && remapActionsFor(group.address).length > 0;
  const when = groupWhen(group);
  const idBase = useId();
  const titleId = `${idBase}-title`;
  const regionId = `${idBase}-holders`;
  const remapId = `${idBase}-remap`;
  return (
    <li className={['affected-group', group.blocksAutoRun ? 'affected-group--blocking' : ''].filter(Boolean).join(' ')}>
      <div className="affected-group-head">
        <div className="affected-group-text">
          <span id={titleId} className="affected-group-title">{groupTitle(group)}</span>
          <span className="affected-group-meta">
            {classWords(group.classes)}
            {when ? ` · ${when}` : ''}
          </span>
          <span className="affected-group-counts">
            {holderCountsText(group.counts)}
            {group.blocksAutoRun ? ' · automatic runs are held until adjusted' : ''}
          </span>
        </div>
        <Button
          variant="secondary"
          size="compact"
          ariaExpanded={open}
          ariaControls={regionId}
          ariaDescribedBy={titleId}
          onClick={() => setOpen(!open)}
        >
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />} {open ? 'Hide' : 'Show'}
        </Button>
        {canRemap && (
          <Button
            variant="secondary"
            size="compact"
            ariaExpanded={remapping}
            ariaControls={remapId}
            ariaDescribedBy={titleId}
            onClick={() => setRemapping(!remapping)}
          >
            {remapping ? 'Close remap' : 'Remap'}
          </Button>
        )}
      </div>
      {remapping && <div id={remapId}><RemapForm serviceId={serviceId} group={group} onDone={onChanged} /></div>}
      {open && <div id={regionId}><GroupHolders serviceId={serviceId} group={group} /></div>}
    </li>
  );
};

export const AffectedAssignmentsPanel: React.FC<{ serviceId: string; connectorName?: string; headingLevel?: 2 | 3; refreshToken?: number }> = ({
  serviceId, connectorName, headingLevel = 3, refreshToken = 0,
}) => {
  const [groups, setGroups] = useState<DriftGroup[]>([]);
  const [totals, setTotals] = useState<DriftHolderCounts>({});
  const [capped, setCapped] = useState(false);
  const [state, setState] = useState<'loading' | 'ready' | 'error' | 'notFound'>('loading');
  const load = useCallback(async (signal?: AbortSignal) => {
    setState('loading');
    try {
      const { ok, status, data } = await readJson(`${API_BASE}/services/${encodeURIComponent(serviceId)}/drift`, signal);
      if (status === 404) { setState('notFound'); return; }
      if (!ok || !data || !Array.isArray(data.groups)) { setState('error'); return; }
      setGroups(data.groups as DriftGroup[]);
      setTotals(((data.counts as { holders?: DriftHolderCounts } | undefined)?.holders) ?? {});
      setCapped(data.capped === true);
      setState('ready');
    } catch (error) {
      if ((error as { name?: string })?.name !== 'AbortError') setState('error');
    }
  }, [serviceId]);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, refreshToken]);

  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const headingId = `affected-heading-${serviceId}`;
  return (
    <section className="affected-panel" aria-labelledby={headingId}>
      <div className="affected-panel-head">
        <Heading id={headingId} className="affected-panel-title">
          Affected assignments{connectorName ? ` on ${connectorName}` : ''}
        </Heading>
        <Button variant="secondary" size="compact" icon={<RefreshCw size={16} />} onClick={() => { void load(); }} ariaLabel="Refresh the affected assignments">
          Refresh
        </Button>
      </div>
      <p className="affected-note">
        Open Task roles, Project and Phase defaults and Blueprint drafts you can read whose saved choice on this Connector
        is no longer in its current options. Adjust each one where it lives, or remap a group in bulk after a preview.
      </p>
      {state === 'loading' && <p className="affected-note" role="status"><Loader2 className="conn-spin" aria-hidden="true" /> Checking the assignments…</p>}
      {state === 'notFound' && <p className="affected-note" role="status">This Connector is not one you can read.</p>}
      {state === 'error' && (
        <p className="affected-error" role="alert">
          Could not read the affected assignments.{' '}
          <Button variant="secondary" size="compact" onClick={() => { void load(); }}>Try again</Button>
        </p>
      )}
      {state === 'ready' && groups.length === 0 && (
        <p className="affected-note" role="status">Nothing you can read needs adjustment on this Connector.</p>
      )}
      {state === 'ready' && groups.length > 0 && (
        <>
          <p className="affected-summary" role="status">{holderCountsText(totals)} affected, in {groups.length} {groups.length === 1 ? 'group' : 'groups'}.</p>
          {capped && <p className="affected-note" role="note">Only the first open Tasks were checked; more may be affected.</p>}
          <ul className="affected-group-list">
            {groups.map((group) => <GroupRow key={group.key} serviceId={serviceId} group={group} onChanged={() => { void load(); }} />)}
          </ul>
        </>
      )}
    </section>
  );
};
