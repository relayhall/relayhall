import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { FilePlus2, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { IdentityPicker } from '../principals/IdentityPicker';
import { AccessProfilePicker } from '../pickers/ObjectPickers';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { authenticatedFetch } from '../../utils/auth';
import './ChangeRequests.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const REASON_MIN = 20;
const REASON_MAX = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The acts one dialog files (change-request design sections 3 and 9.4; T3 S7).
 * Each names its target type and what the form asks for; the server decides who
 * may ask, and the preview names a refusal before anything is filed.
 */
export const GROUP_CHANGE_ACTS = {
  'member-add': { label: 'Add a member (a local row)', targetType: 'group.member', action: 'add', account: true, expires: true },
  'member-remove': { label: 'Remove a local member', targetType: 'group.member', action: 'remove', account: true },
  'manager-appoint': { label: 'Appoint a manager', targetType: 'group.steward', action: 'appoint', role: 'manager', account: true, expires: true },
  'owner-appoint': { label: 'Appoint an owner', targetType: 'group.steward', action: 'appoint', role: 'owner', account: true, expires: true },
  'manager-remove': { label: 'Remove a manager', targetType: 'group.steward', action: 'remove', account: true },
  rename: { label: 'Rename this Group', targetType: 'group.lifecycle', action: 'rename', name: true },
  delete: { label: 'Delete this Group', targetType: 'group.lifecycle', action: 'delete' },
  enable: { label: "Enable this Group's ownership", targetType: 'group.ownership_status', enabled: true },
  disable: { label: "Disable this Group's ownership", targetType: 'group.ownership_status', enabled: false },
  'profile-assign': { label: 'Assign an access profile to this Group', targetType: 'profile.assignment', action: 'assign', profile: true, expires: true },
  'profile-unassign': { label: 'Unassign an access profile from this Group', targetType: 'profile.assignment', action: 'unassign', profile: true },
  create: { label: 'Create a new Group', targetType: 'group.lifecycle', action: 'create', name: true, noGroup: true },
} as const;

export type GroupChangeAct = keyof typeof GROUP_CHANGE_ACTS;

type ActShape = { label: string; targetType: string; action?: string; role?: string; account?: boolean; expires?: boolean;
  name?: boolean; enabled?: boolean; profile?: boolean; noGroup?: boolean };

export interface GroupChangeAccount { id: string; handle: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What one act files on POST /approvals/requests, or null while the form is incomplete. */
export function groupChangeBody(act: GroupChangeAct, values: { groupId: string; accountId: string; name: string; profileId: string; expiryDate: string }): Record<string, unknown> | null {
  const shape: ActShape = GROUP_CHANGE_ACTS[act];
  const change: Record<string, unknown> = {};
  if (shape.action) change.action = shape.action;
  if (shape.role) change.role = shape.role;
  if (shape.enabled !== undefined) change.enabled = shape.enabled;
  if (shape.account) {
    if (!values.accountId) return null;
    change.accountPrincipalId = values.accountId;
  }
  if (shape.name) {
    if (!values.name.trim()) return null;
    change.name = values.name.trim();
  }
  if (shape.expires && values.expiryDate) change.expiresAt = new Date(`${values.expiryDate}T23:59:59.000Z`).toISOString();
  if (shape.noGroup) return { kind: 'change', targetType: shape.targetType, change };
  if (!values.groupId) return null;
  if (shape.profile) {
    if (!UUID.test(values.profileId.trim())) return null;
    return { kind: 'change', targetType: shape.targetType, targetId: values.profileId.trim(), granteePrincipalId: values.groupId, granteeType: 'group', change };
  }
  return { kind: 'change', targetType: shape.targetType, targetId: values.groupId, change };
}

type Result = { status: 'idle' | 'sending' } | { status: 'filed'; id: string } | { status: 'refused'; code: string; message: string };

/**
 * THE GROUP-PLANE "REQUEST A CHANGE" DIALOG (design section 9.4, the Group roles
 * panel). It files on `POST /approvals/requests` as the signed-in Account and
 * changes nothing itself: a root session decides, or for a manager row root, an
 * administrator or a live owner of the Group, on the approvals hub.
 */
export function RequestGroupChangeDialog({ groupId, groupName, accounts, onClose }: {
  groupId: string; groupName: string; accounts: GroupChangeAccount[]; onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const headingId = useId();
  const idBase = useId();
  const [act, setAct] = useState<GroupChangeAct>(groupId ? 'member-add' : 'create');
  const [accountId, setAccountId] = useState('');
  const [name, setName] = useState('');
  const [profileId, setProfileId] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [reason, setReason] = useState('');
  const [result, setResult] = useState<Result>({ status: 'idle' });
  const [refusal, setRefusal] = useState<string | null>(null);
  const shape: ActShape = GROUP_CHANGE_ACTS[act];

  // Design section 4.3: what the board would refuse is named before anything is filed.
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ targetType: shape.targetType });
    if (!shape.noGroup && !shape.profile && groupId) query.set('targetId', groupId);
    setRefusal(null);
    if (shape.profile) return () => controller.abort();
    authenticatedFetch(`${API_BASE}/approvals/requests/preview?${query.toString()}`, { signal: controller.signal })
      .then((response) => response.json().catch(() => null))
      .then((answer) => {
        const refused = Array.isArray(answer?.refused) ? answer.refused.find((entry: { targetType: string }) => entry.targetType === shape.targetType) : null;
        if (refused) setRefusal(String(refused.code));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [shape.targetType, shape.noGroup, shape.profile, groupId]);

  const body = groupChangeBody(act, { groupId, accountId, name, profileId, expiryDate });
  const reasonOk = reason.trim().length >= REASON_MIN && reason.trim().length <= REASON_MAX;
  const ready = body !== null && reasonOk && result.status !== 'sending';

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || !body) return;
    setResult({ status: 'sending' });
    try {
      const response = await authenticatedFetch(`${API_BASE}/approvals/requests`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, reason: reason.trim() }),
      });
      const answer = await response.json().catch(() => null);
      if (response.status === 202 && answer?.approval?.id) setResult({ status: 'filed', id: String(answer.approval.id) });
      else setResult({ status: 'refused', code: String(answer?.code ?? `HTTP_${response.status}`), message: String(answer?.message ?? 'The board refused the request.') });
    } catch {
      setResult({ status: 'refused', code: 'NETWORK', message: 'The request could not be sent. Try again.' });
    }
  };

  return createPortal(
    <div className="change-request-scrim" onClick={(event) => { event.stopPropagation(); onClose(); }}>
      <div
        className="change-request-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } }}
      >
        <div className="change-request-dialog-head">
          <h2 id={headingId}>Request a change</h2>
          <IconButton icon={<X size={16} aria-hidden="true" />} ariaLabel="Close the change request" onClick={onClose} />
        </div>
        <p className="change-request-muted">
          A request changes nothing by itself. A person who may make the change decides it on the approvals hub,
          after confirming it is them. A row a request adds ends on its date.
        </p>
        {result.status === 'filed' ? (
          <div className="change-request-form" role="status">
            <p>Filed. Request {result.id.slice(0, 8)} waits for a decision.</p>
            <p><Link className="approval-drawer-link" to="/action-center?tab=requests">See it under My requests</Link></p>
            <div className="change-request-actions"><Button variant="secondary" size="compact" onClick={onClose}>Close</Button></div>
          </div>
        ) : (
          <form className="change-request-form" onSubmit={submit}>
            <div className="form-group">
              <label htmlFor={`${idBase}-act`}>What to request{groupName ? ` on ${groupName}` : ''}</label>
              <Select id={`${idBase}-act`} value={act} onChange={(event) => setAct(event.target.value as GroupChangeAct)}>
                {(Object.keys(GROUP_CHANGE_ACTS) as GroupChangeAct[])
                  .filter((key) => groupId || (GROUP_CHANGE_ACTS[key] as ActShape).noGroup)
                  .map((key) => <option key={key} value={key}>{GROUP_CHANGE_ACTS[key].label}</option>)}
              </Select>
            </div>
            {refusal && <p role="alert">The board would refuse this for you ({refusal}).</p>}
            {act === 'member-add' && (
              <p className="change-request-muted">
                On a Group bound to a directory this is a local exception: the directory never removes it.
              </p>
            )}
            {shape.account && (
              <div className="form-group">
                <label htmlFor={`${idBase}-account`}>Account</label>
                <IdentityPicker
                  id={`${idBase}-account`}
                  value={accountId}
                  onChange={setAccountId}
                  leadingOptions={[{ value: '', label: 'Choose an Account' }]}
                  candidates={accounts.map((account) => ({ ...account, kind: 'human', status: 'active', parentPrincipalId: null }))}
                  labelFor={(account) => account.handle}
                />
              </div>
            )}
            {shape.name && (
              <div className="form-group">
                <label htmlFor={`${idBase}-name`}>Group name</label>
                <input id={`${idBase}-name`} className="form-input" type="text" value={name} onChange={(event) => setName(event.target.value)} />
              </div>
            )}
            {shape.profile && (
              <div className="form-group">
                <label htmlFor={`${idBase}-profile`}>Access profile</label>
                <AccessProfilePicker id={`${idBase}-profile`} value={profileId} onChange={setProfileId} />
              </div>
            )}
            {shape.expires && (
              <div className="form-group">
                <label htmlFor={`${idBase}-expiry`}>Until (UTC) <span className="change-request-muted">optional; default 14 days, at most 90</span></label>
                <input id={`${idBase}-expiry`} className="form-input" type="date" value={expiryDate}
                  max={new Date(Date.now() + 90 * DAY_MS).toISOString().slice(0, 10)} onChange={(event) => setExpiryDate(event.target.value)} />
              </div>
            )}
            <div className="form-group">
              <label htmlFor={`${idBase}-reason`}>Reason <span className="change-request-muted">{REASON_MIN} to {REASON_MAX} characters</span></label>
              <textarea id={`${idBase}-reason`} className="form-input" value={reason} maxLength={REASON_MAX} onChange={(event) => setReason(event.target.value)} />
            </div>
            {result.status === 'refused' && <p role="alert">Refused ({result.code}): {result.message}</p>}
            <div className="change-request-actions">
              <Button variant="secondary" size="compact" onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" size="compact" icon={<FilePlus2 size={16} />} disabled={!ready}>
                {result.status === 'sending' ? 'Filing…' : 'File the request'}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** The "Request a change" entry on the Group roles panel (design section 9.4). */
export function RequestGroupChangeButton({ groupId, groupName, accounts }: { groupId: string; groupName: string; accounts: GroupChangeAccount[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="change-request-entry">
      <Button variant="secondary" size="compact" icon={<FilePlus2 size={16} />} ariaHaspopup="dialog" onClick={() => setOpen(true)}>
        Request a change
      </Button>
      {open && <RequestGroupChangeDialog groupId={groupId} groupName={groupName} accounts={accounts} onClose={() => setOpen(false)} />}
    </div>
  );
}
