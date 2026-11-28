import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { FilePlus2, X } from 'lucide-react';
import { Button } from '../Button';
import { IconButton } from '../ui/IconButton';
import { Select } from '../ui/Select';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { authenticatedFetch } from '../../utils/auth';
import './ChangeRequests.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const REASON_MIN = 20;
const REASON_MAX = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** What the dialog files on POST /approvals/requests, or null while the form is incomplete. */
export function pluginCapabilityBody(values: { pluginName: string; capability: string; expiryDate: string }): Record<string, unknown> | null {
  if (!values.pluginName || !values.capability) return null;
  const change: Record<string, unknown> = { capability: values.capability };
  if (values.expiryDate) change.expiresAt = new Date(`${values.expiryDate}T23:59:59.000Z`).toISOString();
  return { kind: 'change', targetType: 'plugin.capability', targetId: values.pluginName, change };
}

type Result = { status: 'idle' | 'sending' } | { status: 'filed'; id: string } | { status: 'refused'; code: string; message: string };
type Preview = { status: 'loading' } | { status: 'ready'; capabilities: string[] } | { status: 'refused'; code: string };

/**
 * THE PLUGIN "REQUEST A CHANGE" DIALOG (change-request design section 9.4, Plugin
 * settings; T3 S8). It asks for one more capability on one plugin, for the
 * signed-in Account, and changes nothing itself: root or an administrator decides
 * on the approvals hub. The capabilities it offers are the ones the board's preview
 * reads from the plugin's manifest; `view` is the default and is never offered.
 */
export function RequestPluginCapabilityDialog({ pluginName, pluginLabel, onClose }: { pluginName: string; pluginLabel: string; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const headingId = useId();
  const idBase = useId();
  const [preview, setPreview] = useState<Preview>({ status: 'loading' });
  const [capability, setCapability] = useState('');
  const [expiryDate, setExpiryDate] = useState('');
  const [reason, setReason] = useState('');
  const [result, setResult] = useState<Result>({ status: 'idle' });

  // Design section 4.3: what the board would refuse is named before anything is filed.
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ targetType: 'plugin.capability', targetId: pluginName });
    authenticatedFetch(`${API_BASE}/approvals/requests/preview?${query.toString()}`, { signal: controller.signal })
      .then((response) => response.json().catch(() => null))
      .then((answer) => {
        const entry = Array.isArray(answer?.requestable) ? answer.requestable.find((item: { targetType: string }) => item.targetType === 'plugin.capability') : null;
        if (entry) {
          setPreview({ status: 'ready', capabilities: Array.isArray(entry.bound?.capabilities) ? entry.bound.capabilities.map(String) : [] });
          return;
        }
        const refused = Array.isArray(answer?.refused) ? answer.refused.find((item: { targetType: string }) => item.targetType === 'plugin.capability') : null;
        setPreview({ status: 'refused', code: String(refused?.code ?? 'PREVIEW_UNAVAILABLE') });
      })
      .catch(() => { if (!controller.signal.aborted) setPreview({ status: 'refused', code: 'NETWORK' }); });
    return () => controller.abort();
  }, [pluginName]);

  const body = pluginCapabilityBody({ pluginName, capability, expiryDate });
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
          A request changes nothing by itself. Root or an administrator decides it on the approvals hub,
          after confirming it is them. What a request gives ends on its date.
        </p>
        {result.status === 'filed' ? (
          <div className="change-request-form" role="status">
            <p>Filed. Request {result.id.slice(0, 8)} waits for a decision.</p>
            <p><Link className="approval-drawer-link" to="/action-center?tab=requests">See it under My requests</Link></p>
            <div className="change-request-actions"><Button variant="secondary" size="compact" onClick={onClose}>Close</Button></div>
          </div>
        ) : (
          <form className="change-request-form" onSubmit={submit}>
            {preview.status === 'loading' && <p role="status">Reading what this plugin offers…</p>}
            {preview.status === 'refused' && <p role="alert">The board would refuse this for you ({preview.code}).</p>}
            {preview.status === 'ready' && preview.capabilities.length === 0 && <p role="status">{pluginLabel} has nothing more to ask for.</p>}
            {preview.status === 'ready' && preview.capabilities.length > 0 && (
              <div className="form-group">
                <label htmlFor={`${idBase}-capability`}>Capability on {pluginLabel}</label>
                <Select id={`${idBase}-capability`} value={capability} onChange={(event) => setCapability(event.target.value)}>
                  <option value="">Choose a capability</option>
                  {preview.capabilities.map((name) => <option key={name} value={name}>{name}</option>)}
                </Select>
              </div>
            )}
            <div className="form-group">
              <label htmlFor={`${idBase}-expiry`}>Until (UTC) <span className="change-request-muted">optional; default 14 days, at most 90</span></label>
              <input id={`${idBase}-expiry`} className="form-input" type="date" value={expiryDate}
                max={new Date(Date.now() + 90 * DAY_MS).toISOString().slice(0, 10)} onChange={(event) => setExpiryDate(event.target.value)} />
            </div>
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

/** The "Request a change" entry on a plugin in My plugins (design section 9.4). */
export function RequestPluginCapabilityButton({ pluginName, pluginLabel }: { pluginName: string; pluginLabel: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="secondary" size="compact" icon={<FilePlus2 size={16} />} ariaHaspopup="dialog" onClick={() => setOpen(true)}>
        Request a change
      </Button>
      {open && <RequestPluginCapabilityDialog pluginName={pluginName} pluginLabel={pluginLabel} onClose={() => setOpen(false)} />}
    </>
  );
}
