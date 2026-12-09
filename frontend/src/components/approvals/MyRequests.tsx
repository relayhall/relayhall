import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ArrowRight, ExternalLink, Loader2, RefreshCw, Send, Undo2, UserCog, X } from 'lucide-react';
import { Button } from '../Button';
import { HelpTip } from '../ui/HelpTip';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import { ACTION_CENTER_PATH } from '../../pages/actionCenterAlias';
import { approvalKindLabel } from './approvals';
import {
  DEFAULT_MY_REQUEST_FILTERS, isNeedsSomeoneElseSupportedState, MY_REQUEST_KINDS,
  MY_REQUEST_QUICK_STATES, MY_REQUEST_STATES, MY_REQUEST_STATE_LABELS, myRequestsQuery,
  type MyRequestFiledBy, type MyRequestFilters, type MyRequestItem, type MyRequestKind, type MyRequestState,
} from './myRequests';
import { RequestRow, requestKindLabel } from './RequestRow';
import '../../pages/AccessManagerPage.css';
import './ApprovalDrawer.css';
import './ChangeRequests.css';
import './MyRequests.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

type ListState =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; items: MyRequestItem[]; nextCursor: string | null; more: 'idle' | 'loading' | 'failed' };

/** The roles a person may ask for its own Account (design section 12 Q4 (a)): up to the editor class, never an elevated role. */
export const SELF_REQUESTABLE_ROLES = ['editor', 'user', 'reviewer', 'qa', 'viewer'];
const REASON_MIN = 20;
const REASON_MAX = 2000;

/**
 * ASK FOR A DIFFERENT ROLE (change-request design section 3 `identity.role`,
 * section 12 Q4 (a); card 9ce0b0b0, slice S4): files an identity.role change
 * for the signed-in Account on `POST /approvals/requests`. It changes nothing
 * itself: an administrator decides it on the approvals hub with step-up. The
 * server refuses an elevated role, the role already held, or a pending
 * request of the same kind, by name.
 */
export const RequestRoleChange: React.FC<{ principalId: string; onFiled: () => void; embedded?: boolean }> = ({ principalId, onFiled, embedded = false }) => {
  const idBase = useId();
  const [role, setRole] = useState(SELF_REQUESTABLE_ROLES[0]);
  const [reason, setReason] = useState('');
  // Design section 7.4 (slice S6): keep (the natural choice for an Account's
  // role), or until a date, after which the previous role comes back unless it
  // was changed since. The server admits a date for a higher role only.
  const [lifetime, setLifetime] = useState<'keep' | 'until-date'>('keep');
  const [revertInput, setRevertInput] = useState('');
  const [state, setState] = useState<{ status: 'idle' | 'sending' } | { status: 'filed' } | { status: 'refused'; text: string }>({ status: 'idle' });
  const length = [...reason.trim()].length;
  const revertAt = lifetime === 'until-date' && revertInput && Number.isFinite(Date.parse(`${revertInput}Z`)) && Date.parse(`${revertInput}Z`) > Date.now()
    ? new Date(Date.parse(`${revertInput}Z`)).toISOString() : null;
  const lifetimeOk = lifetime === 'keep' || revertAt !== null;
  const file = async () => {
    if (state.status === 'sending') return;
    setState({ status: 'sending' });
    try {
      const response = await authenticatedFetch(`${API_BASE}/approvals/requests`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType: 'identity.role', targetId: principalId, change: { role }, reason: reason.trim(),
          ...(lifetime === 'until-date' && revertAt ? { lifetime: { choice: 'until-date', revertAt } } : {}),
        }),
      });
      const body = await response.json().catch(() => null);
      if (response.status === 202) {
        setState({ status: 'filed' });
        setReason('');
        onFiled();
        return;
      }
      const code = typeof body?.code === 'string' ? body.code : `HTTP_${response.status}`;
      setState({ status: 'refused', text: `${code}: ${typeof body?.message === 'string' ? body.message : 'The board refused the request.'}` });
    } catch {
      setState({ status: 'refused', text: 'The request could not be sent.' });
    }
  };
  const fields = (
    <>
      <p className="change-request-muted">An administrator decides it on the approvals hub. You may ask for a role up to editor.</p>
      <div className="form-group">
        <label htmlFor={`${idBase}-role`}>Role</label>
        <Select id={`${idBase}-role`} value={role} onChange={(event) => setRole(event.target.value)}>
          {SELF_REQUESTABLE_ROLES.map((value) => <option key={value} value={value}>{value}</option>)}
        </Select>
      </div>
      <div className="form-group">
        <label htmlFor={`${idBase}-lifetime`}>For how long</label>
        <Select id={`${idBase}-lifetime`} value={lifetime} onChange={(event) => setLifetime(event.target.value as 'keep' | 'until-date')}>
          <option value="keep">Keep (until reversed)</option>
          <option value="until-date">Until a date (a higher role only)</option>
        </Select>
        {lifetime === 'until-date' && (
          <>
            <label htmlFor={`${idBase}-revert`}>Back to my current role at (UTC)</label>
            <input id={`${idBase}-revert`} className="form-input" type="datetime-local" value={revertInput} onChange={(event) => setRevertInput(event.target.value)} />
          </>
        )}
      </div>
      <div className="form-group">
        <label htmlFor={`${idBase}-reason`}>Reason <span className="change-request-muted">{REASON_MIN}-{REASON_MAX} characters</span></label>
        <textarea id={`${idBase}-reason`} className="form-input" value={reason} onChange={(event) => setReason(event.target.value)} />
      </div>
      {state.status === 'filed' && <p role="status">Filed. It is listed in My requests until a person decides it.</p>}
      {state.status === 'refused' && <p role="alert">{state.text}</p>}
      <div className="change-request-actions">
        <Button variant="primary" size="compact" icon={<Send size={16} />}
          disabled={length < REASON_MIN || length > REASON_MAX || !lifetimeOk}
          ariaDisabled={state.status === 'sending'}
          onClick={() => { void file(); }}>
          {state.status === 'sending' ? 'Working…' : 'Ask for this role'}
        </Button>
      </div>
    </>
  );
  // In the My requests drawer the form stands alone; elsewhere it folds behind its summary.
  if (embedded) return <div className="change-request-form">{fields}</div>;
  return (
    <details className="change-request-item">
      <summary>Ask for a different role</summary>
      {fields}
    </details>
  );
};


/**
 * The role form in a right-hand drawer over a scrim (the approval drawer's
 * shape), opened from the My requests toolbar and closed by default.
 */
const RoleChangeDrawer: React.FC<{ principalId: string; onClose: () => void; onFiled: () => void }> = ({ principalId, onClose, onFiled }) => {
  const drawerRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  useFocusTrap(drawerRef);
  return createPortal(
    <div className="approval-drawer-scrim" onClick={onClose}>
      <div
        className="approval-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        ref={drawerRef}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}
      >
        <div className="approval-drawer-head">
          <h2 id={headingId}>Ask for a different role</h2>
          <IconButton icon={<X size={16} aria-hidden="true" />} ariaLabel="Close the role request" onClick={onClose} />
        </div>
        <RequestRoleChange principalId={principalId} onFiled={onFiled} embedded />
      </div>
    </div>,
    document.body,
  );
};

const FILED_BY_OPTIONS: Array<{ value: MyRequestFiledBy; label: string }> = [
  { value: '', label: 'Anyone' },
  { value: 'me', label: 'Me' },
  { value: 'connectors', label: 'My Connectors' },
  { value: 'agents', label: 'My Agents' },
];

function emptyText(filters: MyRequestFilters): string {
  if (filters.needsSomeoneElse) return 'Nothing you filed is waiting on someone else.';
  if (filters.kind || filters.filedBy) return 'No requests match these filters.';
  if (filters.status === 'open') {
    return 'You have no open requests (neither pending a decision nor approved and awaiting collection). What you, your Connectors and their Agents ask for appears here.';
  }
  if (filters.status === 'pending') return 'No pending requests waiting on an approval decision.';
  if (filters.status === 'all') return 'Nothing has been requested by you, your Connectors or their Agents yet.';
  return `No ${MY_REQUEST_STATE_LABELS[filters.status].toLowerCase()} requests.`;
}

function stateSummary(status: MyRequestState, hasApprovedAwaitingCollect: boolean): { title: string; detail: string } {
  switch (status) {
    case 'open':
      return {
        title: 'Open shows pending decisions plus approved items awaiting collection',
        detail: hasApprovedAwaitingCollect
          ? 'This list includes items waiting on an approver AND already-approved items (such as an agent mint) waiting on your Connector or Agent to collect. Approved items awaiting collection do not appear in an empty admin Pending queue.'
          : 'Includes requests waiting for an approver to decide (approver acts next) and already-approved requests waiting on your Connector or Agent to collect before expiry.',
      };
    case 'pending':
      return {
        title: 'Pending decision only',
        detail: 'Shows strictly requests still waiting on an approver to decide (approver acts next). Approved items awaiting collection are excluded.',
      };
    case 'approved':
      return {
        title: 'Approved requests',
        detail: 'Includes approved requests. Uncollected credentials show "approved · awaiting collect" while your Connector or Agent still needs to collect them.',
      };
    case 'collected':
      return {
        title: 'Collected requests',
        detail: 'Finished credentials and agent mints that were approved and collected by the Connector or Agent.',
      };
    case 'denied':
      return {
        title: 'Denied requests',
        detail: 'Closed requests that an approver rejected; no collection or further action is pending.',
      };
    case 'lapsed':
      return {
        title: 'Lapsed requests',
        detail: 'Expired or withdrawn requests whose approval or collection window closed before completion.',
      };
    case 'fulfilled':
      return {
        title: 'Fulfilled requests',
        detail: 'Requests completed after approval (for example, a registration source request fulfilled by an administrator).',
      };
    case 'all':
      return {
        title: 'All states',
        detail: 'Shows every request across pending decisions, approved items awaiting collection, collected, denied, lapsed, and fulfilled.',
      };
  }
}

/**
 * MY REQUESTS (cards aa3f2a58 / 86bdd138, design v0.2 sections 2, 3.1 and 5):
 * the Action Center's `requests` tab. The list is the page: every request
 * filed by this session's Account, its Connectors and their Agents, read from
 * `GET /approvals?view=mine` — never anyone else's, also for an administrator
 * (her wider view stays on Approvals). The filters are the server's grammar;
 * "Needs someone else" is `needs=someone-else`. A row carries only the
 * requester's actions: Withdraw where the server says `withdrawable`, Open
 * task where the title is readable, and a link to Approvals where this
 * session may decide it. Who decided is never shown, deciders only by role.
 */
export const MyRequests: React.FC = () => {
  const { me } = useMyPrincipal();
  const idBase = useId();
  const [filters, setFilters] = useState<MyRequestFilters>(DEFAULT_MY_REQUEST_FILTERS);
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [roleOpen, setRoleOpen] = useState(false);
  const roleButtonRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setList({ status: 'loading' });
    try {
      const response = await authenticatedFetch(`${API_BASE}/approvals?${myRequestsQuery(filters)}`);
      const body = response.ok ? await response.json().catch(() => null) : null;
      if (mine !== generation.current) return;
      if (!body || !Array.isArray(body.approvals)) { setList({ status: 'failed' }); return; }
      setList({ status: 'ready', items: body.approvals as MyRequestItem[], nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null, more: 'idle' });
    } catch {
      if (mine === generation.current) setList({ status: 'failed' });
    }
  }, [filters]);

  useEffect(() => { void load(); }, [load]);

  const showMore = async () => {
    if (list.status !== 'ready' || !list.nextCursor) return;
    const mine = generation.current;
    const cursor = list.nextCursor;
    setList({ ...list, more: 'loading' });
    try {
      const response = await authenticatedFetch(`${API_BASE}/approvals?${myRequestsQuery(filters, cursor)}`);
      const body = response.ok ? await response.json().catch(() => null) : null;
      if (mine !== generation.current) return;
      setList((current) => {
        if (current.status !== 'ready') return current;
        if (!body || !Array.isArray(body.approvals)) return { ...current, more: 'failed' };
        const seen = new Set(current.items.map((item) => item.id));
        const added = (body.approvals as MyRequestItem[]).filter((item) => !seen.has(item.id));
        return { status: 'ready', items: [...current.items, ...added], nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null, more: 'idle' };
      });
    } catch {
      if (mine === generation.current) setList((current) => (current.status === 'ready' ? { ...current, more: 'failed' } : current));
    }
  };

  const withdraw = async (item: MyRequestItem) => {
    setBusyId(item.id);
    setFailure(null);
    try {
      const response = await authenticatedFetch(`${API_BASE}/approvals/${encodeURIComponent(item.id)}/withdraw`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setFailure(typeof body?.message === 'string' ? body.message : `Withdrawing failed (${response.status}).`);
      }
      await load();
    } finally {
      setBusyId(null);
    }
  };

  const setFilter = <K extends keyof MyRequestFilters>(name: K, value: MyRequestFilters[K]) => {
    setFilters((current) => {
      const next: MyRequestFilters = { ...current, [name]: value };
      if (name === 'status' && !isNeedsSomeoneElseSupportedState(value as MyRequestState)) {
        next.needsSomeoneElse = false;
      }
      if (name === 'needsSomeoneElse' && value === true && !isNeedsSomeoneElseSupportedState(current.status)) {
        next.status = 'pending';
      }
      return next;
    });
  };

  const hasApprovedAwaitingCollect = list.status === 'ready'
    && list.items.some((item) => item.status === 'approved' && item.collect?.required && !item.collect.collectedAt);
  const activeStateSummary = stateSummary(filters.status, hasApprovedAwaitingCollect);

  const closeRole = () => {
    setRoleOpen(false);
    roleButtonRef.current?.querySelector('button')?.focus();
  };

  return (
    <section className="notifications-page-panel" aria-labelledby="my-requests-heading">
      <div className="notifications-page-toolbar">
        <h2 id="my-requests-heading">My requests</h2>
        <div className="my-requests-toolbar-actions" ref={roleButtonRef}>
          {me?.id && (
            <Button variant="secondary" size="compact" icon={<UserCog size={16} />} ariaExpanded={roleOpen}
              onClick={() => setRoleOpen(true)}>
              Ask for a different role
            </Button>
          )}
          <Button variant="secondary" size="compact" icon={<RefreshCw size={16} />} onClick={() => { void load(); }} ariaLabel="Refresh my requests">Refresh</Button>
        </div>
      </div>
      <p className="change-request-muted">
        Everything you, your Connectors and their Agents asked for, newest first. Who may decide each one is shown by
        role; who decided is not shown here.
      </p>
      <div className="my-requests-quick-states" role="group" aria-label="Quick state view">
        {MY_REQUEST_QUICK_STATES.map((option) => {
          const active = filters.status === option.value;
          return (
            <Button
              key={option.value}
              variant={active ? 'primary' : 'secondary'}
              size="compact"
              ariaPressed={active}
              onClick={() => setFilter('status', option.value)}
            >
              {option.label}
            </Button>
          );
        })}
      </div>
      <div className="my-requests-filters" role="group" aria-label="Filter my requests">
        <div className="my-requests-filter">
          <div className="my-requests-filter-label">
            <label htmlFor={`${idBase}-state`}>State</label>
            <HelpTip label="Help: My requests state filter" title="Open vs Pending decision only">
              <p>
                <strong>Open</strong> includes every unfinished request: both <em>pending</em> requests waiting on an
                approver and <em>approved</em> requests waiting for your Connector or Agent to collect their credential.
              </p>
              <p>
                When the admin Pending queue is empty, an already-approved agent mint or credential still shows under{' '}
                <strong>Open</strong> as <em>approved · awaiting collect</em> until collected or expired. Switch to{' '}
                <strong>Pending decision only</strong> to see strictly unapproved requests.
              </p>
            </HelpTip>
          </div>
          <Select id={`${idBase}-state`} value={filters.status} onChange={(event) => setFilter('status', event.target.value as MyRequestState)}>
            {MY_REQUEST_STATES.map((value) => <option key={value} value={value}>{MY_REQUEST_STATE_LABELS[value]}</option>)}
          </Select>
        </div>
        <div className="my-requests-filter">
          <label htmlFor={`${idBase}-kind`}>Kind</label>
          <Select id={`${idBase}-kind`} value={filters.kind} onChange={(event) => setFilter('kind', event.target.value as MyRequestKind | '')}>
            <option value="">Every kind</option>
            {MY_REQUEST_KINDS.map((value) => <option key={value} value={value}>{approvalKindLabel(value)}</option>)}
          </Select>
        </div>
        <div className="my-requests-filter">
          <label htmlFor={`${idBase}-filed-by`}>Filed by</label>
          <Select id={`${idBase}-filed-by`} value={filters.filedBy} onChange={(event) => setFilter('filedBy', event.target.value as MyRequestFiledBy)}>
            {FILED_BY_OPTIONS.map((option) => <option key={option.value || 'any'} value={option.value}>{option.label}</option>)}
          </Select>
        </div>
        <div className="my-requests-filter">
          <div className="my-requests-filter-label">
            <label className="my-requests-toggle">
              <input type="checkbox" checked={filters.needsSomeoneElse} onChange={(event) => setFilter('needsSomeoneElse', event.target.checked)} />
              Needs someone else
            </label>
            <HelpTip label="Help: Needs someone else filter" title="Needs someone else">
              <p>
                Filter to requests waiting on another approver (applies to <strong>Open</strong>,{' '}
                <strong>Pending decision only</strong>, and <strong>All states</strong>).
              </p>
            </HelpTip>
          </div>
        </div>
      </div>
      <div className="my-requests-state-note" role="note" aria-label="Selected state explanation">
        <div className="my-requests-state-note-copy">
          <strong>{activeStateSummary.title}</strong>
          <p>{activeStateSummary.detail}</p>
        </div>
        {filters.status === 'open' && (
          <Button variant="secondary" size="compact" onClick={() => setFilter('status', 'pending')}>
            Show pending decisions only
          </Button>
        )}
      </div>
      {failure && <p role="alert">{failure}</p>}
      {list.status === 'loading' && (
        <div className="notifications-page-state" role="status"><Loader2 className="axm-spin" aria-hidden="true" /> Loading your requests…</div>
      )}
      {list.status === 'failed' && (
        <div className="notifications-page-failed" role="alert">
          <span>Couldn&rsquo;t load your requests.</span>
          <Button variant="secondary" size="compact" onClick={() => { void load(); }}>Retry</Button>
        </div>
      )}
      {list.status === 'ready' && list.items.length === 0 && <p className="notifications-page-state">{emptyText(filters)}</p>}
      {list.status === 'ready' && list.items.length > 0 && (
        <ul className="request-row-list">
          {list.items.map((item) => {
            const label = `${requestKindLabel(item)}, ${formatDateTime(item.requestedAt, item.requestedAt)}`;
            const task = item.refs?.task;
            const actions = (
              <>
                {item.withdrawable && (
                  <Button variant="secondary" size="compact" icon={<Undo2 size={16} />} disabled={busyId !== null}
                    ariaLabel={`Withdraw: ${label}`} onClick={() => { void withdraw(item); }}>
                    {busyId === item.id ? 'Working…' : 'Withdraw'}
                  </Button>
                )}
                {task && task.title !== null && (
                  <Link className="request-row-link" to={`/tasks/${encodeURIComponent(task.id)}`} aria-label={`Open task: ${task.title}`}>
                    <ExternalLink size={16} aria-hidden="true" /> Open task
                  </Link>
                )}
                {item.openIn && (
                  <Link
                    className="request-row-link"
                    to={`${ACTION_CENTER_PATH}?tab=approvals&approval=${encodeURIComponent(item.id)}`}
                    aria-label={`You can decide this in Approvals: ${label}`}
                  >
                    You can decide this <ArrowRight size={16} aria-hidden="true" /> Approvals
                  </Link>
                )}
              </>
            );
            const hasActions = item.withdrawable || Boolean(task && task.title !== null) || Boolean(item.openIn);
            return <RequestRow key={item.id} item={item} mode="requester" actions={hasActions ? actions : undefined} />;
          })}
        </ul>
      )}
      {list.status === 'ready' && list.nextCursor && (
        <div className="my-requests-more">
          <Button variant="secondary" size="compact" disabled={list.more === 'loading'} onClick={() => { void showMore(); }}>
            {list.more === 'loading' ? 'Loading…' : 'Show more'}
          </Button>
          {list.more === 'failed' && <span role="alert">Couldn&rsquo;t load more requests.</span>}
        </div>
      )}
      {roleOpen && me?.id && (
        <RoleChangeDrawer principalId={me.id} onClose={closeRole} onFiled={() => { void load(); }} />
      )}
    </section>
  );
};
