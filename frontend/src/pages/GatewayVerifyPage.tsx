/**
 * GatewayVerifyPage — anti-phishing two-sided browser confirmation page (`F8`, `E743`, `CS-0`).
 *
 * Route is matched case-sensitively on `/gateway-verify/:id` so only the path
 * served by nginx with `frame-ancestors 'none'`, `X-Frame-Options: DENY`,
 * `Cache-Control: no-store`, and `Referrer-Policy: no-referrer` renders this component.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { AlertTriangle, ShieldCheck } from 'lucide-react';
import { Button } from '../components/Button';
import { StepUpDialog } from '../components/access/StepUpDialog';
import { authenticatedFetch } from '../utils/auth';
import { formatDateTime } from '../utils/dateFormat';
import './GatewayVerifyPage.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export const GATEWAY_VERIFY_ROUTE = { path: '/gateway-verify/:id', caseSensitive: true } as const;

interface InspectedChallenge {
  challengeId: string;
  state: string;
  platformProvider: string;
  workspaceId: string;
  workspaceNameHint: string | null;
  externalUserId: string;
  externalHandleHint: string | null;
  venueKind: string;
  venueExternalId: string;
  gatewaySlug: string;
  gatewayName: string;
  expiresAt: string;
}

export function extractSecretFromHash(hash: string): string {
  const trimmed = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!trimmed) return '';
  const params = new URLSearchParams(trimmed);
  const direct = params.get('t');
  if (direct && direct.trim()) return direct.trim();
  return '';
}

export const GatewayVerifyPage: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>();
  const [urlSecret] = useState<string>(() => extractSecretFromHash(typeof window !== 'undefined' ? window.location.hash : ''));
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<InspectedChallenge | null>(null);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [approved, setApproved] = useState<{ confirmCode: string; expiresAt: string } | null>(null);

  useEffect(() => {
    if (typeof window !== 'undefined' && window.location.hash) {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
  }, []);

  useEffect(() => {
    let live = true;
    if (!urlSecret) {
      setProblem('Missing one-time verification token fragment (#t=...). Re-run your link command in chat.');
      setLoading(false);
      return;
    }
    (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE}/gateway/verifications/${encodeURIComponent(id)}/inspect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ urlSecret }),
        });
        const data = await res.json().catch(() => ({}));
        if (!live) return;
        if (res.ok && data.success && data.verification) {
          setChallenge(data.verification as InspectedChallenge);
        } else {
          setProblem(data.message || data.error || 'This gateway verification challenge is unavailable or expired.');
        }
      } catch {
        if (live) setProblem('The board could not be reached. Reload to try again.');
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [id, urlSecret]);

  const submitApprove = useCallback(async (stepUpToken: string) => {
    if (!challenge) return;
    setBusy(true);
    setError(null);
    try {
      const res = await authenticatedFetch(`${API_BASE}/gateway/verifications/${encodeURIComponent(challenge.challengeId)}/approve-browser`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ urlSecret, stepUpToken }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && typeof data.confirmCode === 'string') {
        setStepUpOpen(false);
        setApproved({ confirmCode: data.confirmCode, expiresAt: String(data.expiresAt ?? '') });
      } else {
        setStepUpOpen(false);
        setError(data.message || data.error || 'Could not approve gateway link challenge.');
      }
    } catch {
      setStepUpOpen(false);
      setError('Failed to send approval to the board.');
    } finally {
      setBusy(false);
    }
  }, [challenge, urlSecret]);

  if (loading) {
    return (
      <div className="gwv-page">
        <section className="gwv-card"><p className="gwv-muted" role="status">Loading gateway link challenge&hellip;</p></section>
      </div>
    );
  }

  if (problem || !challenge) {
    return (
      <div className="gwv-page">
        <section className="gwv-card gwv-card--problem" aria-labelledby="gwv-problem-title">
          <div className="gwv-header">
            <AlertTriangle size={24} aria-hidden="true" />
            <div>
              <h1 id="gwv-problem-title" className="gwv-title">Verification challenge unavailable</h1>
              <p className="gwv-lede">{problem || 'Challenge not found.'}</p>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="gwv-page">
      <section className="gwv-card" aria-labelledby="gwv-title">
        <header className="gwv-header">
          <ShieldCheck size={24} aria-hidden="true" />
          <div>
            <h1 id="gwv-title" className="gwv-title">
              {approved ? 'Browser confirmation complete' : 'Confirm your messaging identity link'}
            </h1>
            <p className="gwv-lede">
              {approved
                ? 'Paste or type this one-time confirmation code back in your chat conversation to finish linking.'
                : 'A messaging gateway asked to link your RelayHall account to this external chat user.'}
            </p>
          </div>
        </header>

        {approved ? (
          <>
            <p className="gwv-code-big" aria-label={`Confirmation code ${approved.confirmCode.split('').join(' ')}`}>
              {approved.confirmCode}
            </p>
            <p className="gwv-warning" role="note">
              Only enter this code inside the chat workspace shown below. Never share it with another person.
            </p>
            <p className="gwv-muted">
              Valid once{approved.expiresAt ? ` until ${formatDateTime(approved.expiresAt, approved.expiresAt)}` : ''}.
            </p>
          </>
        ) : (
          <>
            <p className="gwv-warning" role="note">
              Confirm only if you just initiated linking from this exact chat workspace and handle.
            </p>
            <dl className="gwv-facts">
              <div><dt>Provider</dt><dd>{challenge.platformProvider}</dd></div>
              <div><dt>Workspace</dt><dd>{challenge.workspaceNameHint ?? challenge.workspaceId} <code className="gwv-code-inline">({challenge.workspaceId})</code></dd></div>
              <div><dt>Chat user</dt><dd>{challenge.externalHandleHint ?? challenge.externalUserId} <code className="gwv-code-inline">({challenge.externalUserId})</code></dd></div>
              <div><dt>Gateway</dt><dd>{challenge.gatewayName} <code className="gwv-code-inline">({challenge.gatewaySlug})</code></dd></div>
              <div><dt>Originating venue</dt><dd>{challenge.venueKind} <code className="gwv-code-inline">{challenge.venueExternalId}</code></dd></div>
              <div><dt>Expires</dt><dd>{formatDateTime(challenge.expiresAt, challenge.expiresAt)}</dd></div>
            </dl>
            {error && <p className="gwv-error" role="alert">{error}</p>}
            <div className="gwv-actions">
              <Button variant="primary" disabled={busy || challenge.state !== 'pending_browser'} onClick={() => setStepUpOpen(true)}>
                Approve &amp; generate confirmation code
              </Button>
            </div>
          </>
        )}
      </section>

      {stepUpOpen && (
        <StepUpDialog
          action="gateway.identity.link"
          targetId={challenge.challengeId.toLowerCase()}
          description={`Confirm linking your RelayHall account to ${challenge.platformProvider} user ${challenge.externalHandleHint ?? challenge.externalUserId}.`}
          onToken={(token) => { void submitApprove(token); }}
          onCancel={() => setStepUpOpen(false)}
        />
      )}
    </div>
  );
};
