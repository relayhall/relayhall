import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useInRouterContext } from 'react-router-dom';
import { Layers, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { IdentityPicker } from '../principals/IdentityPicker';
import { PhaseMultiPicker, ProjectPicker, TaskMultiSearchPicker } from '../pickers/ObjectPickers';
import { usePrincipals } from '../../hooks/usePrincipals';
import { fileBulkChange, previewBulkChange, type BulkPreviewResponse } from './approvals';
import './ChangeRequests.css';

const REASON_MIN = 20;
const REASON_MAX = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BulkDrawerTargetType = 'task.roles' | 'task.access' | 'phase.access' | 'task.account_owner';

export function RequestBulkChangeDrawer({
  projectId,
  projectName,
  defaultTargetType = 'task.roles',
  onClose,
}: {
  projectId?: string;
  projectName?: string;
  defaultTargetType?: BulkDrawerTargetType;
  onClose: () => void;
}) {
  const headingId = useId();
  const idBase = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const inRouter = useInRouterContext();
  const { principals } = usePrincipals();
  const activeAccounts = useMemo(
    () => principals.filter((p) => p.status === 'active' && (p.kind === 'human' || p.kind === 'service')),
    [principals],
  );

  const [targetType, setTargetType] = useState<BulkDrawerTargetType>(defaultTargetType);
  const [bulkMode, setBulkMode] = useState<'predicate' | 'explicit'>('predicate');
  const [projectInput, setProjectInput] = useState(projectId ?? '');
  const [statusesInput, setStatusesInput] = useState('todo,in-progress,review,stuck');
  const [targetIds, setTargetIds] = useState<string[]>([]);
  const [phaseProjectId, setPhaseProjectId] = useState(projectId ?? '');
  const [onIneligible, setOnIneligible] = useState<'skip' | 'reject'>('skip');
  const [shepherdId, setShepherdId] = useState('');
  const [verifierId, setVerifierId] = useState('');
  const [restricted, setRestricted] = useState(true);
  const [accountOwnerId, setAccountOwnerId] = useState('');
  const [reason, setReason] = useState('');

  const [previewBusy, setPreviewBusy] = useState(false);
  const [preview, setPreview] = useState<BulkPreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [submitState, setSubmitState] = useState<
    | { status: 'idle' | 'sending' }
    | { status: 'filed'; id: string; count: number }
    | { status: 'refused'; code: string; message: string }
  >({ status: 'idle' });

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const buildPayload = (includeReason: boolean): Record<string, unknown> | null => {
    let change: Record<string, unknown> | null = null;
    if (targetType === 'task.roles') {
      const c: Record<string, unknown> = {};
      if (shepherdId) c.shepherdPrincipalId = shepherdId;
      if (verifierId === '__clear__') c.verifierPrincipalId = null;
      else if (verifierId) c.verifierPrincipalId = verifierId;
      if (Object.keys(c).length === 0) return null;
      change = c;
    } else if (targetType === 'task.access' || targetType === 'phase.access') {
      change = { restricted };
    } else if (targetType === 'task.account_owner') {
      if (!UUID_RE.test(accountOwnerId)) return null;
      change = { accountOwnerPrincipalId: accountOwnerId };
    }
    if (!change) return null;

    const payload: Record<string, unknown> = { targetType, change, onIneligible };
    if (bulkMode === 'explicit') {
      const ids = targetIds.map((s) => s.trim()).filter(Boolean);
      if (ids.length === 0) return null;
      payload.targetIds = ids;
    } else {
      const trimmedProject = projectInput.trim();
      if (!UUID_RE.test(trimmedProject)) return null;
      if (targetType === 'phase.access') {
        payload.selector = { scopeType: 'phase', projectId: trimmedProject };
      } else {
        const statuses = statusesInput.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
        payload.selector = {
          scopeType: 'task',
          projectId: trimmedProject,
          ...(statuses.length > 0 ? { statuses } : {}),
        };
      }
    }

    if (includeReason) {
      const trimmedReason = reason.trim();
      if ([...trimmedReason].length < REASON_MIN || [...trimmedReason].length > REASON_MAX) return null;
      payload.reason = trimmedReason;
      if (preview?.previewHash) payload.expectedPreviewHash = preview.previewHash;
    }
    return payload;
  };

  const runPreview = async () => {
    const payload = buildPayload(false);
    if (!payload) {
      setPreviewError('Complete the target scope and requested change before previewing.');
      return;
    }
    setPreviewBusy(true);
    setPreviewError(null);
    setSubmitState({ status: 'idle' });
    try {
      const res = await previewBulkChange(payload);
      if (!res.ok || !res.data?.success) {
        setPreview(null);
        setPreviewError(
          `${typeof res.data?.code === 'string' ? `${res.data.code}: ` : ''}${res.data?.message || 'Bulk preview failed'}`,
        );
      } else {
        setPreview(res.data as BulkPreviewResponse);
      }
    } catch {
      setPreview(null);
      setPreviewError('Network error while previewing bulk change.');
    } finally {
      setPreviewBusy(false);
    }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const payload = buildPayload(true);
    if (!payload) return;
    setSubmitState({ status: 'sending' });
    try {
      const res = await fileBulkChange(payload);
      if (res.ok && res.data?.approval?.id) {
        setSubmitState({
          status: 'filed',
          id: String(res.data.approval.id),
          count: Number(res.data.approval.change?.bulkTargetCount ?? preview?.matchedCount ?? 0),
        });
      } else {
        setSubmitState({
          status: 'refused',
          code: typeof res.data?.code === 'string' ? res.data.code : `HTTP_${res.status}`,
          message: typeof res.data?.message === 'string' ? res.data.message : 'The board refused this bulk change request.',
        });
      }
    } catch {
      setSubmitState({ status: 'refused', code: 'NETWORK', message: 'The request could not be sent. Try again.' });
    }
  };

  const canPreview = buildPayload(false) !== null && !previewBusy;
  const canSubmit = buildPayload(true) !== null && submitState.status !== 'sending';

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
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="change-request-dialog-head">
          <h2 id={headingId}>Request bulk change{projectName ? ` · ${projectName}` : ''}</h2>
          <IconButton icon={<X size={16} aria-hidden="true" />} ariaLabel="Close bulk change drawer" onClick={onClose} />
        </div>
        <p className="change-request-muted">
          Files a single change request covering up to 500 chosen items or 5,000 selector matches. A person decides on the approvals hub after step-up.
        </p>

        {submitState.status === 'filed' ? (
          <div className="change-request-form" role="status">
            <p>
              Filed bulk request {submitState.id.slice(0, 8)} covering {submitState.count} object{submitState.count === 1 ? '' : 's'}.
            </p>
            <p>
              {inRouter ? (
                <Link className="approval-drawer-link" to="/action-center?tab=requests">See it under My requests</Link>
              ) : (
                <a className="approval-drawer-link" href="/action-center?tab=requests">See it under My requests</a>
              )}
            </p>
            <div className="change-request-actions">
              <Button variant="secondary" size="compact" onClick={onClose}>Close</Button>
            </div>
          </div>
        ) : (
          <form className="change-request-form" onSubmit={submit}>
            <div className="form-group">
              <label htmlFor={`${idBase}-target-type`}>Target type</label>
              <Select
                id={`${idBase}-target-type`}
                value={targetType}
                onChange={(event) => {
                  const next = event.target.value as BulkDrawerTargetType;
                  // Tasks and Phases are different id sets: a switch between
                  // them never carries chosen targets across.
                  if ((next === 'phase.access') !== (targetType === 'phase.access')) setTargetIds([]);
                  setTargetType(next);
                  setPreview(null);
                  setPreviewError(null);
                }}
              >
                <option value="task.roles">Task roles (Shepherd / Verifier)</option>
                <option value="task.access">Task restricted access</option>
                <option value="phase.access">Phase restricted access</option>
                <option value="task.account_owner">Task account owner</option>
              </Select>
            </div>

            <div className="form-group">
              <label htmlFor={`${idBase}-mode`}>Targeting mode</label>
              <Select
                id={`${idBase}-mode`}
                value={bulkMode}
                onChange={(event) => {
                  const next = event.target.value as 'predicate' | 'explicit';
                  setBulkMode(next);
                  setOnIneligible(next === 'predicate' ? 'skip' : 'reject');
                  setPreview(null);
                }}
              >
                <option value="predicate">Selector (predicate, up to 5,000)</option>
                <option value="explicit">Chosen items (up to 500)</option>
              </Select>
            </div>

            {bulkMode === 'predicate' ? (
              <>
                <div className="form-group">
                  <label htmlFor={`${idBase}-project`}>Project</label>
                  <ProjectPicker
                    id={`${idBase}-project`}
                    value={projectInput}
                    onChange={(next) => { setProjectInput(next); setPreview(null); }}
                    placeholder="Choose a Project"
                  />
                </div>
                {targetType !== 'phase.access' && (
                  <div className="form-group">
                    <label htmlFor={`${idBase}-statuses`}>Task statuses (comma-separated)</label>
                    <input
                      id={`${idBase}-statuses`}
                      className="form-input"
                      type="text"
                      value={statusesInput}
                      onChange={(event) => { setStatusesInput(event.target.value); setPreview(null); }}
                    />
                  </div>
                )}
              </>
            ) : (
              <div className="form-group">
                {targetType === 'phase.access' ? (
                  <>
                    <label htmlFor={`${idBase}-target-ids`}>Phases</label>
                    <PhaseMultiPicker
                      id={`${idBase}-target-ids`}
                      projectId={phaseProjectId}
                      onProjectChange={(next) => { setPhaseProjectId(next); setPreview(null); }}
                      value={targetIds}
                      onChange={(next) => { setTargetIds(next.slice(0, 500)); setPreview(null); }}
                      placeholder="Add Phases…"
                    />
                  </>
                ) : (
                  <>
                    <label htmlFor={`${idBase}-target-ids`}>Tasks</label>
                    <TaskMultiSearchPicker
                      id={`${idBase}-target-ids`}
                      value={targetIds}
                      max={500}
                      onChange={(next) => { setTargetIds(next); setPreview(null); }}
                    />
                  </>
                )}
              </div>
            )}

            {targetType === 'task.roles' && (
              <>
                <div className="form-group">
                  <label htmlFor={`${idBase}-shepherd`}>Shepherd</label>
                  <IdentityPicker
                    id={`${idBase}-shepherd`}
                    value={shepherdId}
                    onChange={(next) => { setShepherdId(next); setPreview(null); }}
                    leadingOptions={[{ value: '', label: 'Keep current Shepherd' }]}
                    candidates={activeAccounts}
                    context={principals}
                    labelFor={(p) => p.handle}
                  />
                </div>
                <div className="form-group">
                  <label htmlFor={`${idBase}-verifier`}>Verifier</label>
                  <IdentityPicker
                    id={`${idBase}-verifier`}
                    value={verifierId}
                    onChange={(next) => { setVerifierId(next); setPreview(null); }}
                    leadingOptions={[
                      { value: '', label: 'Keep current Verifier' },
                      { value: '__clear__', label: 'None (clear Verifier)' },
                    ]}
                    candidates={activeAccounts}
                    context={principals}
                    labelFor={(p) => p.handle}
                  />
                </div>
              </>
            )}

            {(targetType === 'task.access' || targetType === 'phase.access') && (
              <div className="form-group">
                <label htmlFor={`${idBase}-restricted`}>Restricted access</label>
                <Select
                  id={`${idBase}-restricted`}
                  value={restricted ? 'true' : 'false'}
                  onChange={(e) => { setRestricted(e.target.value === 'true'); setPreview(null); }}
                >
                  <option value="true">Restricted (true)</option>
                  <option value="false">Unrestricted (false)</option>
                </Select>
              </div>
            )}

            {targetType === 'task.account_owner' && (
              <div className="form-group">
                <label htmlFor={`${idBase}-acct-owner`}>New account owner</label>
                <IdentityPicker
                  id={`${idBase}-acct-owner`}
                  value={accountOwnerId}
                  onChange={(next) => { setAccountOwnerId(next); setPreview(null); }}
                  placeholder="Select Account"
                  leadingOptions={[{ value: '', label: 'Select Account' }]}
                  candidates={activeAccounts}
                  context={principals}
                  labelFor={(p) => p.handle}
                />
              </div>
            )}

            <div className="form-group">
              <label htmlFor={`${idBase}-ineligible`}>Ineligible items policy</label>
              <Select
                id={`${idBase}-ineligible`}
                value={onIneligible}
                onChange={(e) => { setOnIneligible(e.target.value as 'skip' | 'reject'); setPreview(null); }}
              >
                <option value="skip">Skip ineligible items</option>
                <option value="reject">Reject whole request on ineligible item</option>
              </Select>
            </div>

            <div className="change-request-actions">
              <Button type="button" variant="secondary" size="compact" disabled={!canPreview} onClick={() => void runPreview()}>
                {previewBusy ? 'Previewing…' : 'Preview bulk change'}
              </Button>
            </div>

            {previewError && <p className="bulk-change-alert" role="alert">{previewError}</p>}

            {preview && (
              <div className="bulk-change-preview" role="region" aria-label="Bulk change preview">
                <p>
                  Matched <strong>{preview.matchedCount}</strong> · Actionable <strong>{preview.actionableCount}</strong> ·
                  Already at target {preview.skippedCounts.alreadyAtTarget} · Ineligible {preview.skippedCounts.ineligible}
                </p>
                {preview.exceedsLimit && (
                  <p className="bulk-change-alert" role="alert">Matches exceed limit of {preview.limit}; narrow your selector.</p>
                )}
                {preview.sampleItems.length > 0 && (
                  <p className="change-request-muted">
                    Sample: {preview.sampleItems.slice(0, 5).map((s) => s.title || s.objectId.slice(0, 8)).join(', ')}
                  </p>
                )}
              </div>
            )}

            <div className="form-group">
              <label htmlFor={`${idBase}-reason`}>
                Reason <span className="change-request-muted">{REASON_MIN} to {REASON_MAX} characters</span>
              </label>
              <textarea
                id={`${idBase}-reason`}
                className="form-input"
                value={reason}
                maxLength={REASON_MAX}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>

            {submitState.status === 'refused' && (
              <p className="bulk-change-alert" role="alert">{submitState.code}: {submitState.message}</p>
            )}

            <div className="change-request-actions">
              <Button type="button" variant="secondary" size="compact" onClick={onClose}>Cancel</Button>
              <Button type="submit" variant="primary" size="compact" disabled={!canSubmit}>
                {submitState.status === 'sending' ? 'Filing…' : 'Submit bulk change request'}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function RequestBulkChangeDrawerButton({
  projectId,
  projectName,
  defaultTargetType,
  label = 'Bulk change',
}: {
  projectId?: string;
  projectName?: string;
  defaultTargetType?: BulkDrawerTargetType;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        size="compact"
        icon={<Layers size={16} />}
        onClick={() => setOpen(true)}
      >
        {label}
      </Button>
      {open && (
        <RequestBulkChangeDrawer
          projectId={projectId}
          projectName={projectName}
          defaultTargetType={defaultTargetType}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
