import React, { useCallback, useEffect, useState } from 'react';
import { Gauge, LogOut } from 'lucide-react';
import { Button } from '../Button';
import { authenticatedFetch } from '../../utils/auth';
import { readStepUpChallenge } from '../../utils/stepUpChallenge';
import { useStepUpRetry } from '../access/useStepUpRetry';
import { formatDateTime } from '../../utils/dateFormat';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * Budgets enrolment (owner ruling E492, Budgets design section 3.2, C4; slice
 * H2). Enrolling creates this Account's hold Connector: a connection whose one
 * credential carries exactly `holds:write`, so the Budgets plugin can hold and
 * clear holds on this Account's connections and read their usage, and nothing
 * else. It is kept out of the connection list above. Enrolling and leaving are
 * the Account's own acts, signed in, with a step-up the board asks for: the
 * card sends the act, answers the board's step-up challenge for exactly that
 * act and target, and sends it once more, the same three calls
 * `relayhall holds enrol | leave` make. The board decides who may: a viewer is
 * refused and told so. The credential is shown once, for the plugin.
 */

interface Enrolment {
  id: string;
  connectorId: string;
  connectorHandle: string | null;
  enrolledAt: string | null;
  liveCredentials: number;
}

type Shown = { secret: string; connectorId: string } | null;

export const BudgetsEnrolment: React.FC = () => {
  const [enrolment, setEnrolment] = useState<Enrolment | null>(null);
  const [loaded, setLoaded] = useState(false);
  // A board that cannot answer the enrolment read (an older one, or a failed read) shows no card at all.
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown>(null);
  const { askForToken, retryDialog } = useStepUpRetry('Confirm it is you to change your Budgets enrolment.');

  const load = useCallback(async () => {
    try {
      const response = await authenticatedFetch(`${API_BASE}/connector-holds/enrolment`);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data || typeof data.enrolled !== 'boolean') { setUnavailable(true); return; }
      setUnavailable(false);
      setEnrolment(data.enrolled && data.enrolment ? data.enrolment as Enrolment : null);
    } catch {
      setUnavailable(true);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /** Send the act; when the board asks for a step-up, ask the person once and send it once more. */
  const act = async (path: string): Promise<{ ok: boolean; status: number; data: any }> => {
    const send = async (stepUpToken?: string) => {
      const response = await authenticatedFetch(`${API_BASE}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(stepUpToken ? { stepUpToken } : {}),
      });
      return { response, data: await response.json().catch(() => ({})) };
    };
    let { response, data } = await send();
    const challenge = readStepUpChallenge(response.status, data);
    if (challenge) {
      const token = await askForToken(challenge);
      if (!token) return { ok: false, status: 0, data: { message: 'Cancelled: nothing was changed.' } };
      ({ response, data } = await send(token));
    }
    return { ok: response.ok && data.success !== false, status: response.status, data };
  };

  const enrol = async () => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const answer = await act('/connector-holds/enrolment');
      if (!answer.ok) { setError(answer.data.message || answer.data.error || `Could not enrol (${answer.status})`); return; }
      setShown({ secret: String(answer.data.credential?.secretOnce ?? ''), connectorId: String(answer.data.enrolment?.connectorId ?? '') });
      await load();
    } catch {
      setError('Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const answer = await act('/connector-holds/enrolment/leave');
      if (!answer.ok) { setError(answer.data.message || answer.data.error || `Could not leave (${answer.status})`); return; }
      setShown(null);
      setNotice(`Left Budgets: ${(answer.data.revokedCredentials ?? []).length} credential(s) revoked and ${(answer.data.closedHolds ?? []).length} hold(s) it had set closed.`);
      await load();
    } catch {
      setError('Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  if (!loaded || unavailable) return null;
  return (
    <section className="conn-item-detail" aria-labelledby="budgets-enrolment-title">
      <h2 className="conn-item-name" id="budgets-enrolment-title">Budgets</h2>
      {error && <div className="conn-error" role="alert">{error}</div>}
      {notice && <div className="conn-notice" role="status">{notice}</div>}
      {enrolment ? (
        <>
          <p className="conn-note">
            Enrolled since {enrolment.enrolledAt ? formatDateTime(enrolment.enrolledAt, 'unknown') : 'unknown'}. The Budgets
            plugin holds and clears holds on your connections through your hold connection
            {enrolment.connectorHandle ? ` (${enrolment.connectorHandle})` : ''}, which can do nothing else and is never held itself.
            Only you release a hold, from the Action Center.
          </p>
          <Button variant="danger" size="compact" icon={<LogOut size={16} />} disabled={busy} onClick={leave}>
            {busy ? 'Working…' : 'Leave Budgets'}
          </Button>
        </>
      ) : (
        <>
          <p className="conn-note">
            Enrol to let the Budgets plugin hold a connection that burns its budget ahead of plan. Enrolling creates one hold
            connection for your Account that can only set and clear holds on your own connections and read their usage.
          </p>
          <Button variant="secondary" size="compact" icon={<Gauge size={16} />} disabled={busy} onClick={enrol}>
            {busy ? 'Working…' : 'Enrol in Budgets'}
          </Button>
        </>
      )}
      {shown && (
        <div className="conn-notice" role="status">
          <p>Enrolled. The hold connection&rsquo;s credential is shown once: paste it into the Budgets plugin now. It is pinned to the REST API and carries only holds:write.</p>
          <code aria-label="Hold connection credential">{shown.secret}</code>
        </div>
      )}
      {retryDialog}
    </section>
  );
};
