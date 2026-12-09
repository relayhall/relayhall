/**
 * CliHandoffPage - where a person confirms a request her terminal made (CLI
 * step-up design sections 4.1, 4.2, 4.5, 6 and 9.2; owner ruling E560; slice
 * CS-3). The `relayhall` CLI asks the board for one exact act and prints this
 * page's URL; here she reads what was asked, by which program, checks the
 * pairing phrase against her terminal, and approves with a fresh step-up or
 * denies.
 *
 * THE PAGE DECIDES NOTHING. The board builds the page model under the signed-in
 * Account (a target she cannot read and an absent one are the same "not
 * found"), binds the step-up, checks the Origin, verifies her password and
 * issues the code. What the page adds is refusal: it renders only what it can
 * render exactly (`targetVerdict`, fail closed), it offers only the step-up arm
 * the hand-off requires (section 4.5, `StepUpDialog`'s hand-off arm), and it
 * follows only a loopback redirect of the shape the board accepted.
 *
 * nginx serves this URL with `frame-ancestors 'none'` and `X-Frame-Options:
 * DENY` (section 9.2), so no page can frame it, the dashboard included.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AlertTriangle, Terminal } from 'lucide-react';
import { Button } from '../components/Button';
import { StepUpDialog } from '../components/access/StepUpDialog';
import { authenticatedFetch } from '../utils/auth';
import { formatDateTime } from '../utils/dateFormat';
import {
  CliHandoffTarget, bulkRevokeHashMismatch, registrationConfirmation, type FingerprintDraft,
} from '../components/cliHandoff/CliHandoffTarget';
import {
  TYPED_BACK_WARNING, actWords, loopbackRedirect, targetVerdict, type HandoffTarget, type HandoffView,
} from '../components/cliHandoff/cliHandoff';
import './CliHandoffPage.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * The page's route, matched CASE-SENSITIVELY. nginx sends the stricter
 * framing headers (frame-ancestors 'none', DENY) only for the exact path
 * /dashboard/cli-handoff/ (nginx prefix locations are case-sensitive); any
 * other spelling, such as /dashboard/CLI-HANDOFF/<id>, is served by the
 * /dashboard/ location with SAMEORIGIN. React Router matches
 * case-insensitively by default, so without this the page would render
 * under that weaker policy.
 */
export { CLI_HANDOFF_ROUTE } from '../config/linkOnlyRoutes';

type Load =
  | { status: 'loading' }
  | { status: 'problem'; title: string; text: string }
  | { status: 'ready'; handoff: HandoffView; target: HandoffTarget | null };

type Outcome =
  | { status: 'deciding' }
  | { status: 'denied' }
  | { status: 'closed'; text: string }
  | { status: 'returning'; to: string }
  | { status: 'code'; code: string; expiresAt: string | null };

const NOT_FOUND_TEXT = 'This request does not exist, has expired, or is not one you can see. If your terminal is waiting, ask it again.';

/** The sentence for a refusal the board names; never its own text for an unknown one. */
function refusalText(code: unknown, status: number): string {
  switch (code) {
    case 'HANDOFF_PASSWORD_INVALID': return 'That password does not match your account.';
    case 'HANDOFF_STEP_UP_ARM': return 'Your account confirms in a different way for a request from a terminal. Close this dialog and approve again.';
    case 'STEP_UP_REQUIRED': return 'The confirmation was not accepted for this request. Approve again.';
    case 'HANDOFF_CONFIRMATION_REQUIRED': return 'Confirm the fingerprint before approving.';
    case 'HANDOFF_THROTTLED': return 'Too many attempts. Wait a minute, then try again.';
    case 'HANDOFF_ORIGIN_MISMATCH':
    case 'HANDOFF_ORIGIN_UNCONFIGURED': return 'This board is not set up to accept confirmations from this address. An administrator sets its public address.';
    case 'HANDOFF_STORED_SESSION_REQUIRED': return 'Sign in with your own account to confirm a request from a terminal. The break-glass sign-in cannot confirm one.';
    default: return status === 429 ? 'Too many attempts. Wait a minute, then try again.' : 'The board did not accept this. Try again, or deny the request.';
  }
}

async function readBody(response: Response): Promise<Record<string, any>> {
  try { return await response.json(); } catch { return {}; }
}

export const CliHandoffPage: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [outcome, setOutcome] = useState<Outcome>({ status: 'deciding' });
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<FingerprintDraft>({ fingerprintText: '', fingerprintTicked: false });
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const response = await authenticatedFetch(`${API_BASE}/auth/cli-handoffs/${encodeURIComponent(id)}`, { cache: 'no-store' });
        const data = await readBody(response);
        if (!live) return;
        if (response.ok && data.success && data.handoff) {
          setLoad({ status: 'ready', handoff: data.handoff as HandoffView, target: (data.target ?? null) as HandoffTarget | null });
          return;
        }
        if (data.code === 'HANDOFF_STORED_SESSION_REQUIRED') {
          setLoad({ status: 'problem', title: 'Sign in with your own account', text: refusalText(data.code, response.status) });
        } else if (response.status === 404 || response.status === 400) {
          setLoad({ status: 'problem', title: 'No such request', text: NOT_FOUND_TEXT });
        } else {
          setLoad({ status: 'problem', title: 'This request could not be loaded', text: refusalText(data.code, response.status) });
        }
      } catch {
        if (live) setLoad({ status: 'problem', title: 'This request could not be loaded', text: 'The board could not be reached. Reload the page to try again.' });
      }
    })();
    return () => { live = false; };
  }, [id]);

  useEffect(() => { if (outcome.status !== 'deciding') headingRef.current?.focus(); }, [outcome.status]);

  /** Approve with whatever proof the arm produced; answers the refusal sentence, or null. */
  const approve = useCallback(async (proof: { stepUpToken?: string; password?: string }): Promise<string | null> => {
    if (load.status !== 'ready') return 'This request is not loaded.';
    const { handoff, target } = load;
    const verdict = targetVerdict(target, handoff.kind);
    if (verdict.show !== 'render') return 'This request cannot be approved here.';
    const body: Record<string, unknown> = { ...proof };
    if (verdict.renderer === 'knowledge-source-registration') {
      const confirmation = registrationConfirmation(verdict.view, draft);
      if (!confirmation) return refusalText('HANDOFF_CONFIRMATION_REQUIRED', 422);
      Object.assign(body, confirmation);
    }
    setBusy(true);
    setError(null);
    try {
      const response = await authenticatedFetch(`${API_BASE}/auth/cli-handoffs/${encodeURIComponent(handoff.id)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await readBody(response);
      if (response.ok && data.success) {
        setStepUpOpen(false);
        if (data.redirectTo !== null && data.redirectTo !== undefined) {
          // Section 4.1: only the loopback shape the board accepted is followed.
          const to = loopbackRedirect(data.redirectTo, handoff.id);
          if (!to) {
            setOutcome({ status: 'closed', text: 'The board answered with a return address this page will not follow. Your terminal did not receive the approval; ask it again.' });
            return null;
          }
          setOutcome({ status: 'returning', to });
          window.location.assign(to);
          return null;
        }
        if (typeof data.code !== 'string' || data.code.length === 0) {
          setOutcome({ status: 'closed', text: 'The board approved but sent no code. Ask your terminal again.' });
          return null;
        }
        setOutcome({ status: 'code', code: data.code, expiresAt: typeof data.codeExpiresAt === 'string' ? data.codeExpiresAt : null });
        return null;
      }
      if (data.code === 'HANDOFF_TARGET_NOT_FOUND' || data.code === 'HANDOFF_KIND_NOT_RENDERABLE' || data.code === 'HANDOFF_NOT_PENDING') {
        setStepUpOpen(false);
        setOutcome({
          status: 'closed',
          text: data.code === 'HANDOFF_KIND_NOT_RENDERABLE'
            ? 'This kind of request is decided on the dashboard. The terminal’s request is closed.'
            : data.code === 'HANDOFF_NOT_PENDING' ? 'This request is no longer waiting for a decision.' : NOT_FOUND_TEXT,
        });
        return null;
      }
      return refusalText(data.code, response.status);
    } catch {
      return 'The approval could not be sent. Try again.';
    } finally {
      setBusy(false);
    }
  }, [load, draft]);

  const deny = async () => {
    if (load.status !== 'ready') return;
    setBusy(true);
    setError(null);
    try {
      const response = await authenticatedFetch(`${API_BASE}/auth/cli-handoffs/${encodeURIComponent(load.handoff.id)}/deny`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await readBody(response);
      if (response.ok && data.success) setOutcome({ status: 'denied' });
      else if (data.code === 'HANDOFF_NOT_PENDING') setOutcome({ status: 'closed', text: 'This request is no longer waiting for a decision.' });
      else setError(refusalText(data.code, response.status));
    } catch {
      setError('The denial could not be sent. Try again.');
    } finally {
      setBusy(false);
    }
  };

  if (load.status === 'loading') {
    return <div className="cho-page"><p className="cho-muted" role="status">Loading the request from your terminal&hellip;</p></div>;
  }
  if (load.status === 'problem') {
    return (
      <div className="cho-page">
        <section className="cho-card cho-card--problem" aria-labelledby="cho-problem-title">
          <AlertTriangle size={24} aria-hidden="true" />
          <div>
            <h1 id="cho-problem-title" className="cho-title">{load.title}</h1>
            <p>{load.text}</p>
          </div>
        </section>
      </div>
    );
  }

  const { handoff, target } = load;
  const verdict = targetVerdict(target, handoff.kind);
  const pending = handoff.state === 'pending';
  const request = handoff.request ?? {};
  const by = handoff.requestedBy;
  const confirmation = verdict.show === 'render' && verdict.renderer === 'knowledge-source-registration'
    ? registrationConfirmation(verdict.view, draft) : null;
  const needsConfirmation = verdict.show === 'render' && verdict.renderer === 'knowledge-source-registration';
  const bulkHashMismatch = verdict.show === 'render' && verdict.renderer === 'grant-bulk-revoke'
    && bulkRevokeHashMismatch(verdict.view, handoff.stepUp?.targetId ?? null);
  const mayApprove = pending && verdict.show === 'render' && !bulkHashMismatch && (!needsConfirmation || confirmation !== null);

  if (outcome.status !== 'deciding') {
    return (
      <div className="cho-page">
        <section className="cho-card" aria-labelledby="cho-outcome-title">
          {outcome.status === 'denied' && (
            <>
              <h1 id="cho-outcome-title" ref={headingRef} tabIndex={-1} className="cho-title">Denied</h1>
              <p>The terminal&rsquo;s request is closed. Nothing was done.</p>
            </>
          )}
          {outcome.status === 'closed' && (
            <>
              <h1 id="cho-outcome-title" ref={headingRef} tabIndex={-1} className="cho-title">Closed</h1>
              <p>{outcome.text}</p>
            </>
          )}
          {outcome.status === 'returning' && (
            <>
              <h1 id="cho-outcome-title" ref={headingRef} tabIndex={-1} className="cho-title">Approved</h1>
              <p role="status">Returning to your terminal. If nothing happens, your terminal is no longer listening: ask it again.</p>
            </>
          )}
          {outcome.status === 'code' && (
            <>
              <h1 id="cho-outcome-title" ref={headingRef} tabIndex={-1} className="cho-title">Approved: type this code in your terminal</h1>
              <p className="cho-code-big" aria-label={`Code ${outcome.code.split('').join(' ')}`}>{outcome.code}</p>
              <p className="cho-warning" role="note"><strong>{TYPED_BACK_WARNING}.</strong></p>
              <p className="cho-muted">
                It works once{outcome.expiresAt ? `, until ${formatDateTime(outcome.expiresAt, outcome.expiresAt)}` : ', for about a minute'}.
                It is useless without the program that asked.
              </p>
            </>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="cho-page">
      <section className="cho-card" aria-labelledby="cho-title">
        <header className="cho-header">
          <Terminal size={24} aria-hidden="true" />
          <div>
            <h1 id="cho-title" className="cho-title">Confirm a request from your terminal</h1>
            <p className="cho-lede">A program asked the board to do this as you. Read it, check the phrase, then approve or deny.</p>
          </div>
        </header>

        <div className="cho-pairing" aria-labelledby="cho-pairing-label">
          <p id="cho-pairing-label" className="cho-pairing-label">Pairing phrase</p>
          <p className="cho-pairing-phrase">{handoff.pairingPhrase}</p>
          <p className="cho-pairing-hint">Check this matches your terminal.</p>
        </div>
        <p className="cho-warning" role="note">If you did not just ask for this in your own terminal, choose Deny.</p>

        <h2 className="cho-section-title">What it asks</h2>
        <dl className="cho-facts">
          <div><dt>Act</dt><dd>{actWords(handoff.act)} <code className="cho-code">{handoff.act}</code></dd></div>
          {handoff.kind === 'act' && <div><dt>Request</dt><dd><code className="cho-code">{handoff.method} {handoff.route}</code></dd></div>}
          {handoff.bodyDigest && <div><dt>Body digest</dt><dd><code className="cho-code">{handoff.bodyDigest}</code> <span className="cho-muted">(your terminal prints the same)</span></dd></div>}
          <div><dt>Waits until</dt><dd>{formatDateTime(handoff.expiresAt, handoff.expiresAt)}</dd></div>
        </dl>

        <h2 className="cho-section-title">Requested by</h2>
        <dl className="cho-facts">
          <div><dt>Program</dt><dd>{by.displayName ?? by.handle ?? by.principalId}{by.handle && by.displayName ? ` (${by.handle})` : ''}</dd></div>
          <div><dt>Credential</dt><dd>{by.credentialLabel ?? 'unlabelled'} <code className="cho-code">{by.credentialId}</code></dd></div>
          <div><dt>Allowed to ask since</dt><dd>{by.requesterFlagSince ? formatDateTime(by.requesterFlagSince, by.requesterFlagSince) : 'unknown'}</dd></div>
          <div><dt>From address</dt><dd>{by.sourceIp ?? 'unknown'}</dd></div>
          <div><dt>CLI version</dt><dd>{by.clientVersion ?? 'not given'}</dd></div>
          {by.clientLabelAsDescribed && <div><dt>Machine</dt><dd>{by.clientLabelAsDescribed} <span className="cho-muted">(as the program describes itself)</span></dd></div>}
        </dl>
        {handoff.requesterIsFiler && <p className="cho-muted">This program also filed the request it asks you to decide.</p>}

        <h2 className="cho-section-title">What it names</h2>
        {!pending && <p role="status">This request is no longer waiting for a decision ({handoff.state}).</p>}
        {pending && verdict.show === 'not_found' && <p role="status">{NOT_FOUND_TEXT}</p>}
        {pending && verdict.show === 'dashboard_only' && (
          <p role="status">This kind of request is decided on the dashboard, not from a terminal. Deny it here and decide it on the dashboard.</p>
        )}
        {pending && verdict.show === 'render' && (
          <CliHandoffTarget renderer={verdict.renderer} view={verdict.view} act={handoff.act} request={request}
            stepUpTarget={handoff.stepUp?.targetId ?? null} draft={draft} onDraft={setDraft} />
        )}

        {error && <p className="cho-error" role="alert">{error}</p>}
        {pending && (
          <div className="cho-actions">
            <Button variant="danger" disabled={busy} onClick={() => { void deny(); }}>Deny</Button>
            {verdict.show === 'render' && (
              <Button variant="primary" disabled={busy || !mayApprove}
                onClick={() => {
                  if (handoff.kind === 'read') {
                    void approve({}).then((refused) => { if (refused) setError(refused); });
                  } else {
                    setStepUpOpen(true);
                  }
                }}>
                {handoff.kind === 'read' ? 'Allow reading' : 'Approve'}
              </Button>
            )}
          </div>
        )}
      </section>

      {stepUpOpen && handoff.stepUp && verdict.show === 'render' && (
        <StepUpDialog
          action={handoff.stepUp.action}
          targetId={handoff.stepUp.targetId}
          description={`Approve the request from your terminal: ${actWords(handoff.act)}.`}
          handoffArm={{ submitPassword: (password) => approve({ password }) }}
          onToken={(token) => { void approve({ stepUpToken: token }).then((refused) => { if (refused) { setStepUpOpen(false); setError(refused); } }); }}
          onCancel={() => setStepUpOpen(false)}
        />
      )}
    </div>
  );
};
