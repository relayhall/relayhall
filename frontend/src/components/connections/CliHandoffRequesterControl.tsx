/**
 * The CLI hand-off requester flag of one Connector credential (CLI step-up
 * design C15, section 7.2; slice CS-3). Only a credential its Account enabled
 * here may ASK the board for a CLI hand-off; it can never confirm one, and its
 * own scopes enter nothing (section 4.2). Turning it on or off is a
 * dashboard-only act of the owning Account on a stored login session with a
 * single-use step-up bound to ('credential.cli_handoff_requester', this
 * credential). The board decides all of that; this control shows the state
 * the board reports and asks it to change.
 */
import React, { useState } from 'react';
import { Button } from '../Button';
import { StepUpDialog } from '../access/StepUpDialog';
import { authenticatedFetch } from '../../utils/auth';
import { formatDateTime } from '../../utils/dateFormat';
import type { ConnectionCredential } from '../../types/connections';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/** The step-up action the requester-flag route consumes (backend routes/credentials.ts). */
export const CLI_HANDOFF_REQUESTER_STEP_UP_ACTION = 'credential.cli_handoff_requester';

function refusal(code: unknown): string {
  switch (code) {
    case 'SESSION_ONLY': return 'Sign in with your own account to change this: the break-glass sign-in and bearer credentials cannot.';
    case 'CREDENTIAL_NOT_FOUND': return 'This credential is not a live credential of one of your own connections.';
    case 'STEP_UP_REQUIRED': return 'The confirmation was not accepted. Try again.';
    case 'STEP_UP_THROTTLED': return 'Too many attempts. Wait a minute, then try again.';
    default: return 'The board did not change this setting.';
  }
}

export const CliHandoffRequesterControl: React.FC<{
  credential: ConnectionCredential;
  connectionName: string;
  onChanged: () => void;
}> = ({ credential, connectionName, onChanged }) => {
  const [asking, setAsking] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  const enabledAt = credential.cliHandoffRequesterAt ?? null;
  const usable = credential.state === 'live' || credential.state === 'graced';
  const name = credential.label || credential.keyId || credential.id;

  const change = async (enabled: boolean, stepUpToken: string) => {
    setAsking(null);
    setBusy(true);
    setMessage(null);
    try {
      const response = await authenticatedFetch(`${API_BASE}/credentials/${encodeURIComponent(credential.id)}/cli-handoff-requester`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, stepUpToken }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data?.success) {
        setMessage({
          kind: 'status',
          text: enabled
            ? `${name} may now ask for CLI hand-offs. Each request still waits for you to confirm it on the dashboard.`
            : `${name} can no longer ask for CLI hand-offs.`,
        });
        onChanged();
      } else {
        setMessage({ kind: 'alert', text: refusal(data?.code) });
      }
    } catch {
      setMessage({ kind: 'alert', text: 'Could not reach the board.' });
    } finally {
      setBusy(false);
    }
  };

  const hintId = `conn-handoff-hint-${credential.id}`;
  return (
    <div className="conn-handoff">
      <p className="conn-note" id={hintId}>
        A credential allowed here may ask the board to carry one act from your terminal (decide an approval, revoke grants,
        register a knowledge source). It can only ask: you confirm each act on the dashboard with a fresh step-up, and its own
        scopes grant nothing. Allow only the credential your own terminal uses, never one an agent can read.
      </p>
      <p className="conn-note" role="status">
        {enabledAt
          ? <>This credential may ask for CLI hand-offs, since <time dateTime={enabledAt}>{formatDateTime(enabledAt, enabledAt)}</time>.</>
          : 'This credential may not ask for CLI hand-offs.'}
      </p>
      {message && <p role={message.kind} className={message.kind === 'alert' ? 'conn-error' : 'conn-note'}>{message.text}</p>}
      {enabledAt ? (
        <Button variant="secondary" size="compact" disabled={busy} ariaDescribedBy={hintId} onClick={() => setAsking(false)}>
          Stop it asking
        </Button>
      ) : (
        <Button variant="secondary" size="compact" disabled={busy || !usable} ariaDescribedBy={hintId} onClick={() => setAsking(true)}>
          Allow it to ask
        </Button>
      )}
      {!enabledAt && !usable && <p className="conn-note">Only a live credential can be allowed to ask.</p>}
      {asking !== null && (
        <StepUpDialog
          action={CLI_HANDOFF_REQUESTER_STEP_UP_ACTION}
          targetId={credential.id}
          description={asking
            ? `Allow credential ${name} of ${connectionName} to ask for CLI hand-offs.`
            : `Stop credential ${name} of ${connectionName} asking for CLI hand-offs.`}
          onToken={(token) => { void change(asking, token); }}
          onCancel={() => setAsking(null)}
        />
      )}
    </div>
  );
};
