import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '../Button';
import { Select } from '../ui/Select';
import { authenticatedFetch } from '../../utils/auth';
import { formatInstantUtc } from '../../utils/dateFormat';
import { sendWithStepUpRetry } from '../../utils/stepUpChallenge';
import type { StepUpRequest } from '../access/accessShared';
import type { ApprovalItem } from './approvals';
import './NoteEraseSection.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/** The step-up the receipt-back act consumes, bound to the approval id (the API's own action name). */
export const NOTE_ERASE_RECEIPT_STEP_UP_ACTION = 'knowledge.note.erasure.receipt';

/** `decision.noteErase` of the session point read `GET /approvals/:id` (note erase design v1.4 sections 4.4 and 5). */
export interface NoteEraseView {
  orderState: 'pending' | 'ordered' | 'refused' | 'lapsed' | 'erased' | 'erased_verification_failed' | string;
  refusalCode: string | null;
  orderExpiresAt: string | null;
  receipt: {
    receiptId: string | null; closedAt: string | null; backupDeadline: string | null; walArchiveDeadline: string | null;
    /** DD-7: a document run's own check of the document after the erasure (status, basis, failures). */
    documentVerification?: { status: string; basis: string; failures: string[] };
  } | null;
  residuals: Array<{ key: string; text: string }>;
  refusalCodes: string[];
  orderLifetimeSeconds: number;
  /** The server's rule: the note's owner Account, root or an administrator session handles the order. */
  mayHandleOrder?: boolean;
  /** DD-7 (`decision.documentErase`): 'document' for a knowledge.document_erase request. */
  kind?: 'document';
  /** DD-7: what the run erases, stated to every reader. */
  statement?: string;
  /** DD-7: root's and an administrator session's order view only (whether the bytes stay referenced elsewhere). */
  bytesStatus?: string;
}

/** The record noun of a view: a document for a knowledge.document_erase request, else a note. */
function nounOf(view: NoteEraseView): 'note' | 'document' {
  return view.kind === 'document' ? 'document' : 'note';
}

type Read =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; view: NoteEraseView; signedOrder: string | null };

/** The order's state in words (design section 5: read from the order's expiry and what was recorded, at read time). */
export function noteEraseStateWords(view: NoteEraseView): string {
  const until = view.orderExpiresAt ? formatInstantUtc(view.orderExpiresAt) : null;
  const noun = nounOf(view);
  switch (view.orderState) {
    case 'pending':
      return `Not decided: no order exists until the ${noun}’s owner approves. Approving signs an order; it erases nothing by itself.`;
    case 'ordered':
      return `Ordered: the signed order is valid${until ? ` until ${until}` : ''}. The source’s operator runs it on the source’s host.`;
    case 'refused':
      return `Refused ${view.refusalCode ?? ''}: the run refused the order with this code.${until ? ` The order stays valid until ${until}.` : ''}`.replace(/\s+:/, ':');
    case 'lapsed':
      return `Lapsed: the order expired${until ? ` at ${until}` : ''} without running. A new request may be filed for this ${noun}.`;
    case 'erased':
      return `Erased: the run’s receipt${view.receipt?.receiptId ? ` ${view.receipt.receiptId}` : ''} is recorded${view.receipt?.closedAt ? `, closed ${formatInstantUtc(view.receipt.closedAt)}` : ''}.`;
    case 'erased_verification_failed':
      return `Erased, with a verification warning: the run’s receipt${view.receipt?.receiptId ? ` ${view.receipt.receiptId}` : ''} is recorded${view.receipt?.closedAt ? `, closed ${formatInstantUtc(view.receipt.closedAt)}` : ''}, but the source’s own check of the ${noun} after the erasure failed.`;
    default:
      return view.orderState;
  }
}

/** What the check compared with (RelayBrain's `basis`), in words. */
const VERIFICATION_BASIS_WORDS: Record<string, string> = {
  'before-erasure': 'the baseline read before the erasure',
  'before-resume': 'the baseline read when the interrupted run resumed',
  none: 'no baseline (a finished run replayed: only the absolute checks ran)',
};

/** A residual line, with the backup and WAL-archive deadlines once the run's receipt holds them. */
function residualText(line: { key: string; text: string }, view: NoteEraseView): string {
  if (line.key !== 'receipt_residuals') return line.text;
  const receipt = view.receipt;
  if (!receipt) return `${line.text} The backup deadline is set when the erasure runs.`;
  const parts = [line.text];
  if (receipt.backupDeadline) parts.push(`Database backups taken before the erasure are held until ${formatInstantUtc(receipt.backupDeadline)}.`);
  if (receipt.walArchiveDeadline) parts.push(`The write-ahead log archive is held until ${formatInstantUtc(receipt.walArchiveDeadline)}.`);
  return parts.join(' ');
}

/** The order file the source's executor reads: exactly `{"signed_order": <compact JWS>}`. */
export function orderFileOf(signedOrder: string): string {
  return JSON.stringify({ signed_order: signedOrder });
}

/**
 * THE NOTE ERASE SECTION of the request page and of the decider's drawer
 * (note erase design v1.4 sections 2.2, 4.3, 4.4 and 6; owner ruling E786 Q4 =
 * B): the note's facts, the order's state, the residual lines (before the
 * decision and after the run), the signed order (for the owner, root and an
 * administrator only, as the session point read returns it) and the step-up
 * form that records the run's receipt or its refusal code. It reads the same
 * `GET /approvals/:id` the API serves and posts the same
 * `POST /approvals/:id/erasure-receipt`; the server decides every permission.
 */
export function NoteEraseSection({ approval, requestStepUp }: {
  approval: ApprovalItem;
  /** The hub's one step-up flow; without it the record form is not offered. */
  requestStepUp?: (request: StepUpRequest) => void;
}) {
  const ids = useId();
  const [read, setRead] = useState<Read>({ status: 'loading' });
  const [generation, setGeneration] = useState(0);
  const [copied, setCopied] = useState(false);
  const [mode, setMode] = useState<'envelope' | 'refusal'>('envelope');
  const [envelopeText, setEnvelopeText] = useState('');
  const [refusalCode, setRefusalCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const problemRef = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let live = true;
    authenticatedFetch(`${API_BASE}/approvals/${encodeURIComponent(approval.id)}`)
      .then(async (response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!live) return;
        const view = (data?.decision?.noteErase ?? data?.decision?.documentErase) as NoteEraseView | undefined;
        if (!view || !Array.isArray(view.residuals)) { setRead({ status: 'failed' }); return; }
        const token = data?.approval?.change?.appliedEffect?.order?.signedOrder;
        setRead({ status: 'ready', view, signedOrder: typeof token === 'string' ? token : null });
      })
      .catch(() => { if (live) setRead({ status: 'failed' }); });
    return () => { live = false; };
  }, [approval.id, generation]);

  useEffect(() => {
    if (problem) problemRef.current?.focus();
  }, [problem]);

  const before = (approval.change?.spec.before ?? {}) as Record<string, unknown>;
  const facts = (approval.change?.spec.facts ?? {}) as Record<string, unknown>;
  const refSha = typeof before.refSha256 === 'string' ? before.refSha256 : null;

  if (read.status === 'loading') return <p className="change-request-muted" role="status">Loading the erasure order&rsquo;s state&hellip;</p>;
  if (read.status === 'failed') return <p className="change-request-muted" role="status">Couldn&rsquo;t load the erasure order&rsquo;s state.</p>;
  const { view, signedOrder } = read;
  const noun = nounOf(view);
  const holder = view.mayHandleOrder === true;
  const showOrder = holder && signedOrder !== null;
  const verification = view.receipt?.documentVerification ?? null;
  const mayRecord = holder && Boolean(requestStepUp) && approval.status === 'approved'
    && view.orderState !== 'erased' && view.orderState !== 'erased_verification_failed' && view.orderState !== 'pending';

  const copy = () => {
    if (!signedOrder) return;
    void navigator.clipboard?.writeText(orderFileOf(signedOrder)).then(() => setCopied(true)).catch(() => undefined);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !requestStepUp) return;
    setProblem(null);
    setDone(null);
    let body: Record<string, unknown>;
    if (mode === 'envelope') {
      let envelope: unknown;
      try { envelope = JSON.parse(envelopeText); } catch { envelope = undefined; }
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
        setProblem('The receipt envelope is not a JSON object: paste exactly what the run printed.');
        return;
      }
      body = { envelope };
    } else {
      if (!view.refusalCodes.includes(refusalCode)) {
        setProblem('Choose the code the run printed.');
        return;
      }
      body = { refusal: { request_id: approval.id, refused: refusalCode } };
    }
    setBusy(true);
    requestStepUp({
      action: NOTE_ERASE_RECEIPT_STEP_UP_ACTION,
      targetId: approval.id,
      description: mode === 'envelope'
        ? 'Record the erasure run’s receipt on this request.'
        : `Record that the run refused the order: ${refusalCode}.`,
      onCancel: () => setBusy(false),
      onToken: async (stepUpToken) => {
        try {
          const sent = await sendWithStepUpRetry(
            (token) => authenticatedFetch(`${API_BASE}/approvals/${encodeURIComponent(approval.id)}/erasure-receipt`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, stepUpToken: token }),
            }),
            stepUpToken,
            { action: NOTE_ERASE_RECEIPT_STEP_UP_ACTION, targetId: approval.id },
            (challenge) => new Promise<string | null>((resolve) => requestStepUp({
              action: challenge.action, targetId: challenge.targetId,
              description: 'Your confirmation was no longer valid when the record arrived. Confirm it is you once more to finish it.',
              onToken: resolve, onCancel: () => resolve(null),
            })),
          );
          const answer = (sent.body ?? {}) as Record<string, unknown>;
          if (!sent.response.ok) {
            const code = typeof answer.code === 'string' ? answer.code : `HTTP ${sent.response.status}`;
            const message = typeof answer.message === 'string' ? answer.message : 'The board refused the record.';
            setProblem(`${code}: ${message}${typeof answer.field === 'string' ? ` (field ${answer.field})` : ''}`);
            return;
          }
          setDone(mode === 'envelope' ? 'The receipt is recorded.' : `The refusal ${refusalCode} is recorded.`);
          setEnvelopeText('');
          setGeneration((value) => value + 1);
        } catch (caught) {
          setProblem(caught instanceof Error ? caught.message : 'Could not record the receipt.');
        } finally {
          setBusy(false);
        }
      },
    });
  };

  return (
    <section className="note-erase" aria-labelledby={`${ids}-heading`}>
      <h4 id={`${ids}-heading`} className="note-erase-heading">The erasure</h4>
      <dl className="change-request-facts" aria-label={`The ${noun} this request names`}>
        {typeof before.sourceId === 'string' && (<><dt>Source</dt><dd>{before.sourceId}</dd></>)}
        {refSha && (<><dt>{noun === 'document' ? 'Document' : 'Note'}</dt><dd>ref sha256 {refSha.slice(0, 12)}&hellip;</dd></>)}
        {typeof before.compartment === 'string' && (<><dt>Compartment</dt><dd>{before.compartment}</dd></>)}
        {typeof before.firstCommitAt === 'string' && (<><dt>First commit</dt><dd>{formatInstantUtc(before.firstCommitAt)}</dd></>)}
        {typeof facts.filedBy === 'string' && (<><dt>Filed by</dt><dd>{facts.filedBy.replace(/_/g, ' ')}</dd></>)}
      </dl>
      <p className="note-erase-state" data-state={view.orderState}>
        <strong>Order: </strong>{noteEraseStateWords(view)}
      </p>
      {verification && verification.status === 'verified' && (
        <p className="change-request-muted" data-verification="verified">
          The source&rsquo;s check of the {noun} after the erasure passed (compared with {VERIFICATION_BASIS_WORDS[verification.basis] ?? verification.basis}).
        </p>
      )}
      {verification && verification.status !== 'verified' && (
        <div data-verification={verification.status}>
          <p className="note-erase-problem">
            <strong>Verification warning: </strong>the {noun} is erased, but the source&rsquo;s check after the erasure, compared with {VERIFICATION_BASIS_WORDS[verification.basis] ?? verification.basis}, found:
          </p>
          <ul className="note-erase-residuals" aria-label="What the source’s check found">
            {verification.failures.map((failure) => <li key={failure}>{failure}</li>)}
          </ul>
        </div>
      )}
      {view.statement && <p className="change-request-muted">{view.statement}</p>}
      {view.bytesStatus && <p className="note-erase-state" data-bytes-status={view.bytesStatus}><strong>Bytes: </strong>{view.bytesStatus}</p>}
      <h5 className="note-erase-subheading" id={`${ids}-residuals`}>What survives the erasure</h5>
      <ul className="note-erase-residuals" aria-labelledby={`${ids}-residuals`}>
        {view.residuals.map((line) => (
          <li key={line.key} data-residual={line.key}>{residualText(line, view)}</li>
        ))}
      </ul>
      {showOrder && (
        <div className="note-erase-order">
          <label htmlFor={`${ids}-order`}>Signed order <span className="change-request-muted">the order file the source&rsquo;s operator runs; shown to the {noun}&rsquo;s owner, root and administrators only</span></label>
          <textarea id={`${ids}-order`} className="form-input note-erase-order-text" readOnly rows={4} spellCheck={false}
            value={orderFileOf(signedOrder!)} />
          <div>
            <Button variant="secondary" size="compact" onClick={copy}>{copied ? 'Signed order copied' : 'Copy the signed order'}</Button>
          </div>
        </div>
      )}
      {mayRecord && (
        <form className="note-erase-form" onSubmit={submit} noValidate>
          <fieldset className="change-request-fieldset">
            <legend>Record what the run answered <span className="change-request-muted">(with step-up)</span></legend>
            <div className="note-erase-modes" role="radiogroup" aria-label="What the run answered">
              <label className="axm-scope">
                <input type="radio" name={`${ids}-mode`} value="envelope" checked={mode === 'envelope'} onChange={() => setMode('envelope')} /> Its receipt envelope
              </label>
              <label className="axm-scope">
                <input type="radio" name={`${ids}-mode`} value="refusal" checked={mode === 'refusal'} onChange={() => setMode('refusal')} /> A refusal code
              </label>
            </div>
            {mode === 'envelope' ? (
              <div className="form-group">
                <label htmlFor={`${ids}-envelope`}>Receipt envelope <span className="change-request-muted">the JSON the run printed, pasted as it is</span></label>
                <textarea id={`${ids}-envelope`} className="form-input note-erase-envelope" rows={6} spellCheck={false} autoComplete="off"
                  value={envelopeText} onChange={(event) => setEnvelopeText(event.target.value)} />
              </div>
            ) : (
              <div className="form-group">
                <label htmlFor={`${ids}-refusal`}>Refusal code <span className="change-request-muted">the code the run printed after &ldquo;refused&rdquo;</span></label>
                <Select id={`${ids}-refusal`} value={refusalCode} onChange={(event) => setRefusalCode(event.target.value)}>
                  <option value="">Choose the code</option>
                  {view.refusalCodes.map((code) => <option key={code} value={code}>{code}</option>)}
                </Select>
              </div>
            )}
            {problem && <p ref={problemRef} tabIndex={-1} role="alert" className="note-erase-problem">{problem}</p>}
            {done && <p role="status" className="change-request-muted">{done}</p>}
            <div>
              <Button type="submit" variant="primary" size="compact" disabled={busy}>{busy ? 'Working…' : 'Record with step-up'}</Button>
            </div>
          </fieldset>
        </form>
      )}
    </section>
  );
}
