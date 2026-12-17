import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Check, ChevronDown, ChevronRight, Copy, History, KeyRound, Loader2, Network, PauseCircle, Plug, RefreshCw, ShieldOff, Sliders,
  SlidersHorizontal, X,
} from 'lucide-react';
import { Button } from '../components/Button';
import { Select } from '../components/ui/Select';
import { HelpLabel, HelpTip } from '../components/ui/HelpTip';
import { ScopeNarrowing } from '../components/connections/ScopeNarrowing';
import { seedNodeIdForPrincipal } from '../components/accessMap/accessMapModel';
import { authenticatedFetch } from '../utils/auth';
import { formatDateTime } from '../utils/dateFormat';
import { useMyPrincipal } from '../hooks/usePrincipals';
import { useMyConnections } from '../hooks/useMyConnections';
import { clearConnectorOptionCaches } from '../hooks/useConnectorOptions';
import { CreateIdentityWizard } from '../components/identity/CreateIdentityWizard';
import { CredentialPermissionsEditor } from '../components/connections/CredentialPermissionsEditor';
import { useStepUpRetry } from '../components/access/useStepUpRetry';
import { readStepUpChallenge } from '../utils/stepUpChallenge';
import { BudgetsEnrolment } from '../components/connections/BudgetsEnrolment';
import { LinkedChatIdentitiesPanel } from '../components/connections/LinkedChatIdentitiesPanel';
import { CliHandoffRequesterControl } from '../components/connections/CliHandoffRequesterControl';
import { AffectedAssignmentsPanel } from '../components/connections/AffectedAssignmentsPanel';
import { DescriptorOptionsHistoryPanel } from '../components/connections/DescriptorOptionsHistoryPanel';
import { InvokerDisclosurePanel } from '../components/connections/InvokerDisclosurePanel';
import { ConnectorHealthNotice } from '../components/connections/ConnectorHealthNotice';
import {
  dedupeNormalizedHostnames,
  isMultipleHostnamesCardDismissed,
  isSingleConfirmedDeviceFingerprint,
  loadConnectorHealthDismissals,
  type ConnectorHealthDismissal,
} from '../components/connections/connectorHealth';
import { PairComputerPanel } from '../components/connections/PairComputerPanel';
import { ConnectionSetupPane } from '../components/connections/PairingSetupPane';
import { DeviceBindingPanel } from '../components/connections/DeviceBindingPanel';
import {
  Connection, ConnectionCredential, ConnectionObjectCap, ConnectionTransport,
  REGENERATE_ADMIN_ONLY, isOauthConnection, kindLabelForConnection, lostCredentialRecovery,
  connectableScopes, isHarnessTemplate, mayRegenerateCredential,
  templateForDescription,
} from '../types/connections';
import { PAIR_COMPUTER_LABEL } from '../types/connectionSteps';
import '../components/connections/connections.css';
// E803: scopes wear the product's scope chip (.axm-scope), owned there.
import './AccessManagerPage.css';
import './MyConnectionsPage.css';
import '../components/pickers/ObjectPickers.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * My connections (owner design record 99d6b0ad §3.1).
 *
 * "The person's connectors with status/last use; endpoints and instructions
 * re-shown any time (not secret). Per connection an **Advanced** tab: scopes
 * editor, transport pin, expiry, the agents minted beneath, their warrants and
 * grants — the manual path for edge cases, clearly labelled; not the day-one
 * flow."
 *
 * OWN CHAIN ONLY, BY CONSTRUCTION. Every read this page makes is either
 * `GET /principals/me/connectors` (no id to point elsewhere) or a route
 * carrying the ratified AZ-S4 self-scope arm — `GET /warrants` conceals every
 * holder outside the session's subtree, and effective object/role access links
 * directly into Access Map. Nothing here can be aimed at another
 * person's chain, so there is no filter to forget.
 *
 * WHAT THIS PAGE DOES NOT DO. It never reveals a credential. Re-showing the
 * instructions re-renders the pack around the server's placeholder; the secret
 * itself was one-time (§7.4) and re-revealing a stored secret is the Access
 * manager's step-up flow, not this page's.
 */

const relative = (iso: string | null): string => {
  if (!iso) return 'never';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'never';
  const minutes = Math.floor((Date.now() - then) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
};

/** The one live credential of a connection, or the newest one if none is live. */
function primaryCredential(connection: Connection): ConnectionCredential | null {
  return connection.credentials.find((c) => c.state === 'live') ?? connection.credentials[0] ?? null;
}

/**
 * Which credential the "Credential to edit" picker starts on (E476 finding).
 * The actions beneath it (revoke, regenerate) act on exactly ONE credential,
 * so a connection that holds several starts on NO pick: a press must follow a
 * choice, never a guess at which credential was meant. A connection with
 * exactly one credential has nothing to choose between and stays preselected.
 */
function initialCredentialId(connection: Connection): string {
  return connection.credentials.length === 1 ? connection.credentials[0].id : '';
}

/**
 * The grace window the page asks for when it replaces a credential's secret.
 * Sent explicitly (it equals the board's default) so the sentence on the
 * button is true by construction, not by coincidence with a server default.
 */
const REPLACE_GRACE_HOURS = 24;

const credentialName = (item: ConnectionCredential): string => item.label || item.keyId || 'Unlabelled credential';

/** E803: a scope list is a row of scope chips, the product's one scope mark. */
const ScopeChips: React.FC<{ scopes: string[]; label: string }> = ({ scopes, label }) => (
  scopes.length === 0
    ? <span className="conn-scope-none">none</span>
    : <ul className="conn-scope-chips" aria-label={label}>
        {scopes.map((scope) => <li key={scope} className="axm-scope">{scope}</li>)}
      </ul>
);

/**
 * What a row says about itself. An ENUMERATED set with its own label and its
 * own class — never a class name built by interpolation, which is how an
 * unstyled state slips through a stylesheet review unnoticed.
 *
 * A disabled Connector principal outranks its credential's state: the kill
 * switch refuses every credential the principal holds, so reporting a 
 * credential under a disabled Connector would be a true fact told misleadingly.
 */
type RowState = 'live' | 'graced' | 'replaced' | 'expired' | 'revoked' | 'none' | 'disabled';

const ROW_STATE_LABEL: Record<RowState, string> = {
  live: 'live',
  // Only the LIVE half of a rotation grace window. Past `grace_until` the door
  // answers CREDENTIAL_GRACE_ELAPSED, so "still working" would be false.
  graced: 'replaced, still working',
  replaced: 'replaced, no longer working',
  expired: 'expired',
  revoked: 'revoked',
  none: 'no credential',
  disabled: 'disabled',
};

function resolvedObjectCap(connection: Connection): ConnectionObjectCap {
  if (connection.objectCap) return connection.objectCap;
  return isOauthConnection(connection)
    ? { mode: 'none', rules: [], projectIds: [] }
    : { mode: 'parent', rules: [], projectIds: [] };
}

function objectCapBadgeText(connection: Connection): string {
  if (connection.ownerControl) return 'Object access: All Account items (Main)';
  const cap = resolvedObjectCap(connection);
  if (cap.mode === 'none') return 'Object access: No board objects';
  if (cap.mode === 'projects') {
    const count = cap.projectIds.length;
    return `Object access: ${count} ${count === 1 ? 'Project' : 'Projects'}`;
  }
  if (cap.mode === 'custom') return 'Object access: Custom rules';
  return 'Object access: All Account items';
}

function objectCapBadgeClass(connection: Connection): string {
  if (connection.ownerControl) return 'conn-status conn-status--live';
  const cap = resolvedObjectCap(connection);
  if (cap.mode === 'parent') return 'conn-status conn-status--live';
  if (cap.mode === 'none') return 'conn-status conn-status--graced';
  return 'conn-status conn-status--none';
}

const ObjectCapEditor: React.FC<{
  connection: Connection;
  busy: boolean;
  onBusyChange: (next: boolean) => void;
  askForToken: (challenge: NonNullable<ReturnType<typeof readStepUpChallenge>>) => Promise<string | null>;
  surface: (kind: 'notice' | 'error', text: string) => void;
  onSaved: () => void;
  onClose: () => void;
}> = ({ connection, busy, onBusyChange, askForToken, surface, onSaved, onClose }) => {
  const initial = resolvedObjectCap(connection);
  const [mode, setMode] = useState<'none' | 'projects' | 'custom' | 'parent'>(initial.mode);
  const [capProjectIds, setCapProjectIds] = useState<string[]>(initial.projectIds);
  const [manualProjectUuids, setManualProjectUuids] = useState('');
  const [customJson, setCustomJson] = useState(() =>
    initial.rules.length > 0 ? JSON.stringify(initial.rules, null, 2) : '[]'
  );
  const [reason, setReason] = useState('');
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE}/projects`);
        if (!res.ok) return;
        const data = await res.json().catch(() => ({}));
        const rows = Array.isArray(data?.projects) ? data.projects : [];
        if (active) {
          setProjects(rows.map((p: any) => ({ id: String(p.id), name: String(p.name || p.id) })));
        }
      } catch {
        // Project listing is convenience only; UUID entry remains available.
      } finally {
        if (active) setProjectsLoaded(true);
      }
    })();
    return () => { active = false; };
  }, [connection.principalId]);

  const toggleProject = (id: string) => {
    const lower = id.toLowerCase();
    setCapProjectIds((prev) =>
      prev.includes(lower) ? prev.filter((item) => item !== lower) : [...prev, lower]
    );
  };

  const save = async () => {
    let objectsPayload: unknown;
    if (mode === 'parent') {
      objectsPayload = 'parent';
    } else if (mode === 'none') {
      objectsPayload = [];
    } else if (mode === 'projects') {
      const extra = manualProjectUuids
        .split(/[\s,]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const merged = [...new Set([...capProjectIds.map((s) => s.toLowerCase()), ...extra])];
      objectsPayload = { projectIds: merged };
    } else {
      try {
        const parsed = JSON.parse(customJson);
        if (!Array.isArray(parsed)) {
          surface('error', 'Custom rules must be a JSON array.');
          return;
        }
        objectsPayload = parsed;
      } catch {
        surface('error', 'Custom rules JSON could not be parsed.');
        return;
      }
    }

    onBusyChange(true);
    try {
      const sendPatch = (stepUpToken?: string) =>
        authenticatedFetch(`${API_BASE}/principals/me/connectors/${connection.principalId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            objects: objectsPayload,
            ...(reason.trim() ? { reason: reason.trim() } : {}),
            ...(stepUpToken ? { stepUpToken } : {}),
          }),
        });
      let response = await sendPatch();
      let data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const challenge = readStepUpChallenge(response.status, data);
        if (
          challenge &&
          challenge.action === 'connector.object_cap.widen' &&
          challenge.targetId.toLowerCase() === connection.principalId.toLowerCase()
        ) {
          const token = await askForToken(challenge);
          if (!token) return;
          response = await sendPatch(token);
          data = await response.json().catch(() => ({}));
        }
      }
      if (!response.ok) {
        surface('error', data?.message || data?.error || 'Could not update Connector object access.');
        return;
      }
      surface('notice', `Updated object access on ${connection.service.name}.`);
      onSaved();
      onClose();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      onBusyChange(false);
    }
  };

  return (
    <section className="conn-adv-section" aria-labelledby={`conn-objcap-heading-${connection.principalId}`}>
      <h3 id={`conn-objcap-heading-${connection.principalId}`}>Edit object access</h3>
      <p className="conn-note">
        Restrict this non-Main Connector by Project or rule without changing credentials. Widening or unlocking object access requires confirmation.
      </p>
      <div className="conn-objcap-modes" role="radiogroup" aria-labelledby={`conn-objcap-heading-${connection.principalId}`}>
        <label className="conn-objcap-mode-option">
          <input type="radio" name={`objcap-mode-${connection.principalId}`} value="none" checked={mode === 'none'} onChange={() => setMode('none')} />
          <span>No board objects (fail-closed)</span>
        </label>
        <label className="conn-objcap-mode-option">
          <input type="radio" name={`objcap-mode-${connection.principalId}`} value="projects" checked={mode === 'projects'} onChange={() => setMode('projects')} />
          <span>Selected Projects</span>
        </label>
        <label className="conn-objcap-mode-option">
          <input type="radio" name={`objcap-mode-${connection.principalId}`} value="custom" checked={mode === 'custom'} onChange={() => setMode('custom')} />
          <span>Custom rules JSON</span>
        </label>
        <label className="conn-objcap-mode-option">
          <input type="radio" name={`objcap-mode-${connection.principalId}`} value="parent" checked={mode === 'parent'} onChange={() => setMode('parent')} />
          <span>All Account items (objects: &apos;parent&apos;)</span>
        </label>
      </div>
      {mode === 'projects' && (
        <div className="conn-credential-choice">
          <span className="conn-note">
            {projectsLoaded
              ? projects.length > 0
                ? 'Choose Projects this Connector may reach:'
                : 'No readable Projects listed.'
              : 'Loading readable Projects...'}
          </span>
          {projects.length > 0 && (
            <div className="conn-objcap-projects">
              {projects.map((p) => {
                const lower = p.id.toLowerCase();
                return (
                  <label key={p.id} className="conn-objcap-project-row">
                    <input
                      type="checkbox"
                      checked={capProjectIds.includes(lower)}
                      onChange={() => toggleProject(p.id)}
                    />
                    <span>{p.name}</span>
                  </label>
                );
              })}
            </div>
          )}
          <details className="object-picker-advanced" open={manualProjectUuids.trim() ? true : undefined}>
            <summary>Advanced: enter Project ids</summary>
            <label htmlFor={`objcap-project-uuids-${connection.principalId}`}>Additional Project ids (comma-separated)</label>
            <input
              id={`objcap-project-uuids-${connection.principalId}`}
              className="form-input"
              type="text"
              value={manualProjectUuids}
              onChange={(e) => setManualProjectUuids(e.target.value)}
              placeholder="00000000-0000-4000-8000-000000000000"
            />
          </details>
        </div>
      )}
      {mode === 'custom' && (
        <div className="conn-credential-choice">
          <label htmlFor={`objcap-json-${connection.principalId}`}>Custom ProfileRule[] JSON</label>
          <textarea
            id={`objcap-json-${connection.principalId}`}
            className="form-input conn-objcap-json"
            value={customJson}
            onChange={(e) => setCustomJson(e.target.value)}
          />
        </div>
      )}
      <div className="conn-credential-choice">
        <label htmlFor={`objcap-reason-${connection.principalId}`}>Reason (optional)</label>
        <input
          id={`objcap-reason-${connection.principalId}`}
          className="form-input"
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Why object access is being updated"
        />
      </div>
      <div className="conn-item-tools">
        <Button variant="primary" size="compact" disabled={busy} onClick={save}>
          Save object access
        </Button>
        <Button variant="secondary" size="compact" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
      </div>
    </section>
  );
};

const ROW_STATE_CLASS: Record<RowState, string> = {
  live: 'conn-status conn-status--live',
  graced: 'conn-status conn-status--graced',
  replaced: 'conn-status conn-status--replaced',
  expired: 'conn-status conn-status--expired',
  revoked: 'conn-status conn-status--revoked',
  none: 'conn-status conn-status--none',
  disabled: 'conn-status conn-status--disabled',
};

export function rowStateOf(connection: Connection): RowState {
  if (connection.status !== 'active') return 'disabled';
  const credential = primaryCredential(connection);
  return credential ? credential.state : 'none';
}

/* Card ff410dc4 (SQ-4): a connection that can no longer act - its Connector
   disabled, or its credential revoked, expired or replaced past its grace -
   stays readable but folds into one collapsed section with a count, so the
   live connections are not interleaved with dead ones. Nothing is deleted. */
const FOLDED_ROW_STATES: ReadonlySet<RowState> = new Set<RowState>(['disabled', 'revoked', 'expired', 'replaced']);

export function isFoldedConnection(connection: Connection): boolean {
  return FOLDED_ROW_STATES.has(rowStateOf(connection));
}

const CREDENTIAL_EXPIRY_WARN_MS = 168 * 3_600_000;
const CREDENTIAL_EXPIRED_GRACE_MS = 30 * 86_400_000;

export function connectionCredentialExpiryAlert(
  connection: Connection,
  now: number = Date.now(),
): { state: 'expiring' | 'expired'; expiresAt: string } | null {
  if (connection.status !== 'active' || connection.service.status === 'retired') return null;
  const checkPrincipals: Array<{ status: string; terminatedAt?: string | null; credentials: ConnectionCredential[] }> = [
    { status: connection.status, terminatedAt: null, credentials: connection.credentials },
    ...connection.agents.map((a) => ({ status: a.status, terminatedAt: a.terminatedAt, credentials: a.credentials })),
  ];
  let earliest: { state: 'expiring' | 'expired'; expiresAt: string; atMs: number } | null = null;
  for (const principal of checkPrincipals) {
    if (principal.status !== 'active' || principal.terminatedAt) continue;
    const active = principal.credentials.filter((c) => !c.revokedAt && !c.graceUntil && c.state !== 'revoked' && c.state !== 'replaced');
    for (const cred of active) {
      if (!cred.expiresAt) continue;
      const expMs = Date.parse(cred.expiresAt);
      if (Number.isNaN(expMs)) continue;
      const inExpiringWindow = expMs > now && expMs <= now + CREDENTIAL_EXPIRY_WARN_MS;
      const inExpiredWindow = expMs <= now && expMs >= now - CREDENTIAL_EXPIRED_GRACE_MS;
      if (!inExpiringWindow && !inExpiredWindow) continue;
      const hasReplacement = active.some((other) => {
        if (other.id === cred.id || other.transport !== cred.transport) return false;
        if (!other.expiresAt) return true;
        const otherMs = Date.parse(other.expiresAt);
        return !Number.isNaN(otherMs) && otherMs > now + CREDENTIAL_EXPIRY_WARN_MS;
      });
      if (hasReplacement) continue;
      const state: 'expiring' | 'expired' = inExpiredWindow ? 'expired' : 'expiring';
      if (!earliest || (state === 'expired' && earliest.state !== 'expired') || (state === earliest.state && expMs < earliest.atMs)) {
        earliest = { state, expiresAt: cred.expiresAt, atMs: expMs };
      }
    }
  }
  return earliest ? { state: earliest.state, expiresAt: earliest.expiresAt } : null;
}

export const MyConnectionsPage: React.FC = () => {
  const { me, scopes, delegableScopes, loading: principalLoading } = useMyPrincipal();
  const { connections, instructions, mayLoosenCredentialTransport, loading, unavailable, failed, reload } = useMyConnections();
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toastSeq, setToastSeq] = useState(0);
  const [healthDismissals, setHealthDismissals] = useState<Record<string, ConnectorHealthDismissal>>(() => (
    loadConnectorHealthDismissals(me?.id)
  ));

  useEffect(() => {
    setHealthDismissals(loadConnectorHealthDismissals(me?.id));
  }, [me?.id]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(null), 3500);
    return () => window.clearTimeout(timer);
  }, [notice, toastSeq]);
  // Card e8abb985 OL-3: `?affected=<Connector id>` (the Action Center's "Needs adjustment" link) opens that
  // Connector's Affected assignments: on its own row when it is listed here, otherwise in a panel of its own.
  const [searchParams] = useSearchParams();
  const affectedParam = searchParams.get('affected');
  const affected = affectedParam && /^[0-9A-Za-z._-]{1,128}$/.test(affectedParam) ? affectedParam.toLowerCase() : null;
  const connectorParam = searchParams.get('connector');
  const focusedConnectorId = connectorParam && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(connectorParam)
    ? connectorParam.toLowerCase()
    : null;

  const isRoot = Array.isArray(scopes) && scopes.includes('root');

  if (loading || principalLoading) {
    return (
      <div className="conn-state">
        <Loader2 className="conn-spin" aria-hidden="true" /> Loading your connections…
      </div>
    );
  }

  if (unavailable) {
    return (
      <div className="conn-state" role="status">
        Connections need the identity substrate, which this deployment has not migrated yet.
      </div>
    );
  }

  return (
    <div className="conn-page">
      <header className="conn-page-head">
        <div><Plug aria-hidden="true" /><h1>My connections</h1></div>
        {!creating && (
          <Button onClick={() => setCreating(true)} icon={<Plug size={16} />}>Connect an agent</Button>
        )}
      </header>
      <p className="conn-page-intro">
        The agents, editors and scripts you have connected to this board. Each one acts inside your
        own authority and never beyond it, and you see only your own — nobody else&rsquo;s connections
        are listed here, and yours are not listed on theirs.
      </p>

      {error && (
        <div className="conn-error conn-toast conn-toast--error" role="alert">
          <span className="conn-toast-message">{error}</span>
          <button
            type="button"
            className="conn-toast-close"
            onClick={() => setError(null)}
            aria-label="Dismiss notification"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}
      {notice && (
        <div className="conn-notice conn-toast conn-toast--notice" role="status">
          <span className="conn-toast-message">{notice}</span>
          <button
            type="button"
            className="conn-toast-close"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notification"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      )}
      <ConnectorHealthNotice
        variant="connections"
        connections={connections}
        onRefresh={reload}
        onDismissalsChange={setHealthDismissals}
      />
      {failed && (
        <div className="conn-error" role="alert">
          Could not read your connections.{' '}
          <button type="button" className="conn-linkbtn" onClick={reload}>Try again</button>
        </div>
      )}

      {creating && (
        <CreateIdentityWizard
          initialKind="agent"
          lockKind
          onCreated={reload}
          onClose={() => { setCreating(false); reload(); }}
        />
      )}

      {affected && !connections.some((connection) => connection.service.id.toLowerCase() === affected) && (
        <div className="affected-standalone">
          <AffectedAssignmentsPanel serviceId={affected} headingLevel={2} />
        </div>
      )}

      {!creating && connections.length === 0 && !failed && (
        <div className="conn-empty">
          <p className="conn-empty-title">No connections yet.</p>
          <p className="conn-empty-body">
            Connect an agent and it can read the board, claim work and file reports on your behalf —
            inside your own authority, never beyond it.
          </p>
          <Button onClick={() => setCreating(true)} icon={<Plug size={16} />}>Connect your agent</Button>
        </div>
      )}

      {connections.length > 0 && (() => {
        const renderRow = (connection: Connection) => (
          <ConnectionRow
            key={connection.principalId}
            connection={connection}
            instructions={instructions}
            isRoot={isRoot}
            accountScopes={Array.isArray(scopes) ? scopes : []}
            delegableScopes={delegableScopes}
            mayLoosenCredentialTransport={mayLoosenCredentialTransport}
            accountId={me?.id ?? null}
            healthDismissals={healthDismissals}
            initialAffected={affected !== null && connection.service.id.toLowerCase() === affected}
            initialAlertFocus={focusedConnectorId !== null && connection.principalId.toLowerCase() === focusedConnectorId}
            onChanged={reload}
            surface={(kind, message) => {
              setToastSeq((seq) => seq + 1);
              if (kind === 'error') { setError(message); setNotice(null); }
              else { setNotice(message); setError(null); }
            }}
          />
        );
        const live = connections.filter((connection) => !isFoldedConnection(connection));
        const folded = connections.filter(isFoldedConnection);
        return (
          <>
            {live.length > 0 && <ul className="conn-list">{live.map(renderRow)}</ul>}
            {folded.length > 0 && (
              <details className="conn-folded">
                <summary className="conn-folded-summary">Non-active connections ({folded.length})</summary>
                <ul className="conn-list">{folded.map(renderRow)}</ul>
              </details>
            )}
          </>
        );
      })()}

      {/* Budgets design 3.2 (E492, slice H2): the Account's hold connection is kept out of the list above; its enrolment is here. */}
      {!creating && <BudgetsEnrolment />}
      {!creating && <LinkedChatIdentitiesPanel />}
    </div>
  );
};

/**
 * Holding a connection by hand (owner ruling E492, Budgets design section 3.2;
 * slice H1). A hold stops the connection and its agents from starting or
 * advancing work until a person releases it from the Action Center (signed in,
 * with step-up); reads, recording where they stopped and finishing stay open.
 * The board decides who may hold: this is the connection's own Account (or an
 * administrator); it sends the one batch the REST route and `relayhall holds
 * set` send, and says what the board answered.
 */
const ConnectionHoldForm: React.FC<{
  connection: Connection;
  surface: (kind: 'notice' | 'error', message: string) => void;
  onDone: () => void;
}> = ({ connection, surface, onDone }) => {
  const [reason, setReason] = useState('');
  const [agentsOnly, setAgentsOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const reasonId = `conn-hold-reason-${connection.principalId}`;
  const agentsId = `conn-hold-agents-${connection.principalId}`;
  const valid = reason.trim().length > 0 && reason.trim().length <= 300;
  const hold = async () => {
    setBusy(true);
    try {
      const response = await authenticatedFetch(`${API_BASE}/connector-holds/batch-set`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectorIds: [connection.principalId], reasonCode: 'manual-hold', reasonText: reason.trim(), ...(agentsOnly ? { agentsOnly: true } : {}) }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.success === false) {
        surface('error', data.message || data.error || `Could not hold the connection (${response.status})`);
        return;
      }
      surface('notice', `Held ${connection.service.name}. It may read and finish, but not start or advance work, until a person releases the hold from the Action Center.`);
      onDone();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="conn-item-detail">
      <div className="form-group">
        <label htmlFor={reasonId}>Reason for the hold</label>
        <input id={reasonId} className="form-input" type="text" maxLength={300} value={reason}
          onChange={(event) => setReason(event.target.value)} />
      </div>
      <label htmlFor={agentsId}>
        <input id={agentsId} type="checkbox" checked={agentsOnly} onChange={(event) => setAgentsOnly(event.target.checked)} />
        {' '}Hold only its agents (its own credential keeps working)
      </label>
      <p className="conn-note">Only a person releases a hold, from the Action Center, signed in with step-up.</p>
      <Button variant="danger" size="compact" icon={<PauseCircle size={16} />} disabled={busy || !valid} onClick={hold}>
        {busy ? 'Working…' : 'Hold this connection'}
      </Button>
    </div>
  );
};

interface OptionsRefreshState {
  error?: string;
  descriptorVersion?: number | null;
  driftGroupCount?: number;
  reportedVersion?: string | null;
  reportedAt?: string | null;
  clientUpdatedAfterPublish?: boolean;
}

const ConnectionRow: React.FC<{
  connection: Connection;
  instructions: ReturnType<typeof useMyConnections>['instructions'];
  isRoot: boolean;
  accountScopes: string[];
  delegableScopes: string[] | null | undefined;
  mayLoosenCredentialTransport: boolean;
  accountId: string | null;
  healthDismissals?: Record<string, ConnectorHealthDismissal>;
  /** Card e8abb985 OL-3: open this row's Affected assignments on arrival (`?affected=`). */
  initialAffected?: boolean;
  /** F6 Alerts (card 125fbef7): open this row's Advanced alert settings on arrival (`?connector=`). */
  initialAlertFocus?: boolean;
  onChanged: () => void;
  surface: (kind: 'notice' | 'error', message: string) => void;
}> = ({ connection, instructions, isRoot, accountScopes, delegableScopes, mayLoosenCredentialTransport, accountId, healthDismissals = {}, initialAffected = false, initialAlertFocus = false, onChanged, surface }) => {
  const [open, setOpen] = useState<'none' | 'setup' | 'advanced' | 'pair'>(() => (
    initialAffected || initialAlertFocus ? 'advanced' : 'none'
  ));
  const [objectCapOpen, setObjectCapOpen] = useState(false);
  const [affectedOpen, setAffectedOpen] = useState(initialAffected);
  const [optionsHistoryOpen, setOptionsHistoryOpen] = useState(false);
  const [disclosureOpen, setDisclosureOpen] = useState(false);
  const { askForToken: askForObjectCapToken, retryDialog: objectCapStepUpDialog } = useStepUpRetry(
    'Confirm widening object access on this Connector.'
  );
  const [holdOpen, setHoldOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshingOptions, setRefreshingOptions] = useState(false);
  const [driftRefreshToken, setDriftRefreshToken] = useState(0);
  const [optionsRefresh, setOptionsRefresh] = useState<OptionsRefreshState | null>(null);
  const [oauthReview, setOauthReview] = useState<{
    connectorId: string;
    clientId: string;
    client?: { clientId: string; clientName: string; clientUri: string | null };
    accountPrincipalId: string;
    accountRole: string | null;
    account?: { id: string; handle: string; displayName: string | null; role: string | null };
    liveCredentials: Array<{
      id: string;
      keyId: string | null;
      label: string | null;
      transport: string;
      scopes: string[];
      narrowedScopes: string[];
      resultingScopes: string[];
    }>;
    consentScopes: string[];
    narrowedScopes: string[];
    resultingScopes: string[];
    roleReach: string;
    objectReach: string;
    transport: string;
    reviewToken: string;
  } | null>(null);
  const [oauthTransitionReason, setOauthTransitionReason] = useState(
    'Reviewed and approved OAuth Main transition in My connections'
  );
  const { askForToken: askForOwnerControlToken, retryDialog: ownerControlStepUpDialog } = useStepUpRetry(
    'Confirm appointing this connection as Main.'
  );
  const { askForToken: askForDecisionWakeToken, retryDialog: decisionWakeStepUpDialog } = useStepUpRetry(
    'Confirm turning off decision wake on this connection.'
  );
  const { askForToken: askForSelectabilityToken, retryDialog: selectabilityStepUpDialog } = useStepUpRetry(
    'Confirm changing Connector selectability.'
  );
  const { askForToken: askForAutomationMarkToken, retryDialog: automationMarkStepUpDialog } = useStepUpRetry(
    'Confirm removing the Automation Connector mark.'
  );
  // Keep the exact choice across refreshes. If that credential disappears, do
  // not silently switch an open editor to another live credential.
  const [selectedCredentialId, setSelectedCredentialId] = useState(() => initialCredentialId(connection));
  const [optimisticCredentials, setOptimisticCredentials] = useState<ConnectionCredential[]>([]);
  const [editorLocked, setEditorLocked] = useState(false);
  const [createdSecret, setCreatedSecret] = useState<{
    id: string;
    keyId: string;
    label: string | null;
    transport: string;
    secretOnce: string;
    replacesKeyId?: string;
    replacesName?: string;
    graceHours?: number;
  } | null>(null);
  const [copiedCreatedSecret, setCopiedCreatedSecret] = useState(false);
  const secretModalId = useId();
  const secretModalTitleId = `conn-secret-modal-title-${secretModalId}`;
  const secretModalDescId = `conn-secret-modal-desc-${secretModalId}`;
  const secretModalRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!createdSecret) return;
    secretModalRef.current?.querySelector('button')?.focus();
  }, [createdSecret]);
  const credentials = useMemo(() => {
    const existingIds = new Set(connection.credentials.map((item) => item.id));
    const pending = optimisticCredentials.filter((item) => item.id && !existingIds.has(item.id));
    return pending.length > 0 ? [...pending, ...connection.credentials] : connection.credentials;
  }, [connection.credentials, optimisticCredentials]);
  const effectiveConnection = useMemo(
    () => (credentials === connection.credentials ? connection : { ...connection, credentials }),
    [connection, credentials],
  );
  useEffect(() => {
    if (optimisticCredentials.length === 0) return;
    const existingIds = new Set(connection.credentials.map((item) => item.id));
    if (optimisticCredentials.some((item) => existingIds.has(item.id))) {
      setOptimisticCredentials((prev) => prev.filter((item) => !existingIds.has(item.id)));
    }
  }, [connection.credentials, optimisticCredentials]);
  const credential = credentials.find((item) => item.id === selectedCredentialId) ?? null;
  // A pick that was made and has since vanished is a different situation from
  // no pick yet: the first asks the person to choose again, the second asks
  // them to choose at all.
  const selectionVanished = selectedCredentialId !== '' && !credential;
  const setupAvailable = !selectionVanished && connection.credentials.length > 0;
  const state = rowStateOf(connection);
  const template = templateForDescription(connection.service.description);
  const transport = (credential?.transport ?? template?.transport ?? 'any') as ConnectionTransport;
  /**
   * Card 008d6ef1 (Verifier K1): an owned, active harness connection can add a
   * computer. The new computer starts from the credential picked under
   * "Credential to edit", or the only live one; never a revoked or replaced one.
   */
  const mayPairComputer = isHarnessTemplate(template) && connection.connectorOrigin === 'registry'
    && connection.status === 'active' && connection.service.status !== 'retired';
  const liveCredentials = credentials.filter((item) => item.state === 'live');
  const pairFrom = credential?.state === 'live'
    ? credential
    : (liveCredentials.length === 1 ? liveCredentials[0] : null);
  const detailId = `conn-detail-${connection.principalId}`;

  const loadOauthTransitionReview = async () => {
    const revRes = await authenticatedFetch(
      `${API_BASE}/principals/${connection.principalId}/owner-control/oauth-transition`
    );
    const revData = await revRes.json().catch(() => ({}));
    if (!revRes.ok) {
      surface('error', revData.message || revData.error || 'Could not load OAuth Main transition review.');
      return null;
    }
    setOauthReview(revData);
    return revData;
  };

  const approveOauthTransition = async () => {
    if (!oauthReview) return;
    const trimmedReason = oauthTransitionReason.trim();
    if (!trimmedReason) {
      surface('error', 'Enter a reason before approving the OAuth Main transition.');
      return;
    }
    setBusy(true);
    try {
      const sendTransition = (stepUpToken?: string) =>
        authenticatedFetch(
          `${API_BASE}/principals/${connection.principalId}/owner-control/oauth-transition`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reviewToken: oauthReview.reviewToken,
              reason: trimmedReason,
              ...(stepUpToken ? { stepUpToken } : {}),
            }),
          }
        );
      let response = await sendTransition();
      let data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const challenge = readStepUpChallenge(response.status, data);
        if (
          challenge &&
          challenge.action === 'principal.oauth_main_transition' &&
          challenge.targetId === connection.principalId
        ) {
          const token = await askForOwnerControlToken(challenge);
          if (!token) return;
          response = await sendTransition(token);
          data = await response.json().catch(() => ({}));
        }
      }
      if (response.status === 409 && data?.code === 'OAUTH_MAIN_TRANSITION_STALE') {
        await loadOauthTransitionReview();
        surface(
          'error',
          data.message ||
            data.error ||
            'The connection changed while you were reviewing. Review the updated state and approve again.'
        );
        return;
      }
      if (!response.ok) {
        surface('error', data.message || data.error || 'The OAuth Main transition could not be approved.');
        return;
      }
      setOauthReview(null);
      surface(
        'notice',
        'OAuth Main transition approved. This OAuth connection now derives from your Account role.'
      );
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const toggleOwnerControl = async () => {
    setBusy(true);
    try {
      const enabled = !connection.ownerControl;
      const reason = enabled
        ? 'Appointed as Main by the account owner in My connections'
        : 'Main appointment revoked by the account owner in My connections';
      const sendOwnerControl = (stepUpToken?: string) =>
        authenticatedFetch(`${API_BASE}/principals/${connection.principalId}/owner-control`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled,
            reason,
            ...(stepUpToken ? { stepUpToken } : {}),
          }),
        });
      let response = await sendOwnerControl();
      let data = await response.json().catch(() => ({}));
      if (response.status === 409 && data?.code === 'OAUTH_MAIN_TRANSITION_REQUIRED') {
        await loadOauthTransitionReview();
        return;
      }
      if (!response.ok && enabled) {
        const challenge = readStepUpChallenge(response.status, data);
        if (
          challenge &&
          challenge.action === 'principal.owner_control' &&
          challenge.targetId === connection.principalId
        ) {
          const token = await askForOwnerControlToken(challenge);
          if (!token) return;
          response = await sendOwnerControl(token);
          data = await response.json().catch(() => ({}));
        }
      }
      if (!response.ok) {
        surface('error', data.message || data.error || 'The Main appointment could not be changed.');
        return;
      }
      setOauthReview(null);
      const wasCapped = enabled && resolvedObjectCap(connection).mode !== 'parent';
      surface('notice', enabled
        ? wasCapped
          ? 'Main appointed. MCP credentials derive your Account role; other credentials stay at their scopes recorded at issue unless lifted. Object access has been restored to All Account items (objects: \'parent\').'
          : 'Main appointed. MCP credentials derive your Account role; other credentials stay at their scopes recorded at issue unless lifted.'
        : 'Main appointment removed. Delegated worker permissions are unchanged.');
      onChanged();
    } catch { surface('error', 'Could not reach the board.'); }
    finally { setBusy(false); }
  };

  // Both acts take the id the person confirmed and refuse if the picker has
  // moved since: a press can only ever land on the credential it named.
  const revoke = async (credentialId: string) => {
    if (!credential || credential.id !== credentialId) return;
    setBusy(true);
    try {
      const response = await authenticatedFetch(`${API_BASE}/credentials/${credential.id}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'revoked by its owner from My connections' }),
      });
      if (!response.ok) {
        surface('error', 'The board refused to revoke that credential.');
        return;
      }
      surface('notice', `Credential ${credential.keyId ?? credential.id} (${credentialName(credential)}) for ${connection.service.name} is revoked. Calls using that credential are refused; other credentials on the connection are unchanged; the connector stays enabled.`);
      setOptimisticCredentials((prev) => prev.map((item) => (
        item.id === credential.id
          ? { ...item, state: 'revoked', revokedAt: new Date().toISOString() }
          : item
      )));
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const unflagDecisionWake = async () => {
    setBusy(true);
    try {
      const sendUnflag = (stepUpToken?: string) =>
        authenticatedFetch(`${API_BASE}/services/${connection.service.id}/owner-plane`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(connection.service.revision ? { 'If-Match': connection.service.revision } : {}),
          },
          body: JSON.stringify({
            decisionWakeEnabled: false,
            ...(stepUpToken ? { stepUpToken } : {}),
          }),
        });
      let response = await sendUnflag();
      let data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const challenge = readStepUpChallenge(response.status, data);
        if (
          challenge &&
          challenge.action === 'service.decision_wake.set' &&
          challenge.targetId === connection.service.id.toLowerCase()
        ) {
          const token = await askForDecisionWakeToken(challenge);
          if (!token) return;
          response = await sendUnflag(token);
          data = await response.json().catch(() => ({}));
        }
      }
      if (!response.ok) {
        surface('error', data.message || data.error || 'Could not disable decision wake on this connection.');
        return;
      }
      surface('notice', `Decision wake disabled for ${connection.service.name}.`);
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const setAutomationMark = async (nextMarked: boolean) => {
    setBusy(true);
    try {
      const sendUpdate = (stepUpToken?: string) =>
        authenticatedFetch(`${API_BASE}/services/${connection.service.id}/automation-mark`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            automationMarked: nextMarked,
            ...(stepUpToken ? { stepUpToken } : {}),
          }),
        });
      let response = await sendUpdate();
      let data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const challenge = readStepUpChallenge(response.status, data);
        if (
          challenge &&
          challenge.action === 'service.automation_mark.remove' &&
          challenge.targetId === connection.service.id.toLowerCase()
        ) {
          const token = await askForAutomationMarkToken(challenge);
          if (!token) return;
          response = await sendUpdate(token);
          data = await response.json().catch(() => ({}));
        }
      }
      if (!response.ok) {
        surface('error', data.message || data.error || 'Could not update the Automation Connector mark.');
        return;
      }
      surface(
        'notice',
        nextMarked
          ? `${connection.service.name} is now marked as an Automation Connector.`
          : `Removed the Automation Connector mark from ${connection.service.name}.`,
      );
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const setSelectability = async (nextMode: 'personal' | 'on_approval' | 'shared') => {
    setBusy(true);
    try {
      const sendSet = (stepUpToken?: string) =>
        authenticatedFetch(`${API_BASE}/services/${connection.service.id}/selectability`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            ...(connection.service.revision ? { 'If-Match': connection.service.revision } : {}),
          },
          body: JSON.stringify({
            selectability: nextMode,
            ...(stepUpToken ? { stepUpToken } : {}),
          }),
        });
      let response = await sendSet();
      let data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const challenge = readStepUpChallenge(response.status, data);
        if (
          challenge &&
          challenge.action === 'service.selectability.set' &&
          challenge.targetId === connection.service.id.toLowerCase()
        ) {
          const token = await askForSelectabilityToken(challenge);
          if (!token) return;
          response = await sendSet(token);
          data = await response.json().catch(() => ({}));
        }
      }
      if (!response.ok) {
        surface('error', data.message || data.error || 'Could not update Connector selectability.');
        return;
      }
      surface('notice', `Selectability for ${connection.service.name} set to ${nextMode}.`);
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const requestSharing = async () => {
    setBusy(true);
    try {
      const response = await authenticatedFetch(`${API_BASE}/services/${connection.service.id}/selectability/share-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: `Request to allow everyone to select ${connection.service.name}` }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        surface('error', data.message || data.error || 'Could not submit sharing request.');
        return;
      }
      const approvalId = data?.approval?.id;
      surface('notice', approvalId
        ? `Sharing approval requested (${approvalId}) for ${connection.service.name}.`
        : `Sharing approval requested for ${connection.service.name}.`);
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const retireConnector = async () => {
    setBusy(true);
    try {
      const retireUrl = isRoot
        ? `${API_BASE}/services/${connection.service.id}/retire`
        : `${API_BASE}/principals/me/connectors/${connection.principalId}/retire`;
      const response = await authenticatedFetch(retireUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(connection.service.revision ? { 'If-Match': connection.service.revision } : {}),
        },
        body: JSON.stringify({}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        surface('error', data.message || data.error || 'Could not retire this connector.');
        return;
      }
      surface('notice', `Retired ${connection.service.name}. Decision wake is cleared and credentials are revoked.`);
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const regenerate = async (credentialId: string) => {
    if (!credential || credential.id !== credentialId) return;
    setBusy(true);
    try {
      const response = await authenticatedFetch(`${API_BASE}/credentials/${credential.id}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ graceHours: REPLACE_GRACE_HOURS }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        surface('error', data?.message || 'The board refused the regeneration.');
        return;
      }
      // Rotating MINTS a new credential: the route answers with the new
      // credential's id and key id, and the key id it replaces. Show the
      // one-time secret in the same centered modal as credential creation so
      // it is never clipped off-screen at the top of the page (RELAYHAL-41).
      const newKeyId = data.keyId ?? data.id ?? 'the new credential';
      const previousKeyId = data.previousKeyId ?? credential.keyId ?? credential.id;
      const graceHours = data.graceHours ?? REPLACE_GRACE_HOURS;
      if (typeof data.secretOnce === 'string' && data.secretOnce.length > 0) {
        setCopiedCreatedSecret(false);
        setCreatedSecret({
          id: String(data.id ?? ''),
          keyId: String(newKeyId),
          label: credential.label ?? null,
          transport: credential.transport ?? 'any',
          secretOnce: data.secretOnce,
          replacesKeyId: String(previousKeyId),
          replacesName: credentialName(credential),
          graceHours,
        });
      }
      surface('notice', `Minted replacement key id ${newKeyId} on ${connection.service.name}. It replaces ${previousKeyId} (${credentialName(credential)}), which keeps working for ${graceHours} hours. Only that credential was replaced. This is not a revoke, and the connection's other credentials are unchanged.`);
      onChanged();
    } catch {
      surface('error', 'Could not reach the board.');
    } finally {
      setBusy(false);
    }
  };

  const liveKeys = connection.credentials.filter((item) => item.state === 'live');
  const mayRefreshOptions = Boolean(connection.service?.id) && !isOauthConnection(connection);

  const refreshOptionsNow = async () => {
    if (!connection.service?.id) return;
    setRefreshingOptions(true);
    clearConnectorOptionCaches();
    setDriftRefreshToken((n) => n + 1);
    try {
      const [descRes, driftRes, clientRes] = await Promise.all([
        authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(connection.service.id)}/descriptor`),
        authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(connection.service.id)}/drift`),
        authenticatedFetch(`${API_BASE}/connectors/${encodeURIComponent(connection.principalId)}/client-state`),
      ]);
      const descJson = descRes.ok ? await descRes.json().catch(() => null) : null;
      const driftJson = driftRes.ok ? await driftRes.json().catch(() => null) : null;
      const clientJson = clientRes.ok ? await clientRes.json().catch(() => null) : null;
      if (!descRes.ok && descRes.status !== 404 && !driftRes.ok && !clientRes.ok) {
        setOptionsRefresh({ error: 'Could not refresh Connector options or client state.' });
        return;
      }
      const components = clientJson?.components && typeof clientJson.components === 'object'
        ? Object.values(clientJson.components as Record<string, { installedVersion?: string; reportedAt?: string }>)
        : [];
      const latestComp = components
        .filter((c) => typeof c?.installedVersion === 'string' && c.installedVersion.length > 0)
        .sort((a, b) => String(b.reportedAt ?? '').localeCompare(String(a.reportedAt ?? '')))[0];
      const reportedVersion = latestComp?.installedVersion ?? null;
      const reportedAt = typeof clientJson?.reportedAt === 'string'
        ? clientJson.reportedAt
        : (typeof latestComp?.reportedAt === 'string' ? latestComp.reportedAt : null);
      const descriptorVersion = typeof descJson?.descriptorVersion?.version === 'number'
        ? descJson.descriptorVersion.version
        : null;
      const driftGroupCount = Array.isArray(driftJson?.groups) ? driftJson.groups.length : 0;
      setOptionsRefresh({
        descriptorVersion,
        driftGroupCount,
        reportedVersion,
        reportedAt,
        clientUpdatedAfterPublish: clientJson?.clientUpdatedAfterPublish === true,
      });
    } catch {
      setOptionsRefresh({ error: 'Could not reach the board.' });
    } finally {
      setRefreshingOptions(false);
    }
  };

  const expiryAlert = connectionCredentialExpiryAlert(connection);

  return (
    <li className="conn-item">
      <div className="conn-item-row">
        {/* Each connection is a SECTION of the page, not a bolded row: the
            Advanced panel beneath it carries headings of its own, and without
            a level here the page would jump h1 -> h3 (axe heading-order). */}
        <div className="conn-item-title">
          <h2 className="conn-item-name">{connection.service.name}</h2>
          <small>{kindLabelForConnection(connection)}</small>
        </div>
        <span className={ROW_STATE_CLASS[state]}>{ROW_STATE_LABEL[state]}</span>
        <div className="conn-item-caps">
          <span className={`conn-item-cap ${objectCapBadgeClass(connection)}`}>{objectCapBadgeText(connection)}</span>
          {connection.service.selectability && (
            <span className="conn-item-cap conn-status conn-status--none">
              {connection.service.selectability === 'on_approval'
                ? 'Selectable: on approval'
                : connection.service.selectability === 'shared'
                  ? 'Selectable: shared'
                  : 'Selectable: personal'}
            </span>
          )}
          {connection.service.automationMarked === true && (
            <span className="conn-item-cap conn-status conn-status--none">
              Automation Connector{connection.service.automationMarkDerived ? ' (non-person owner)' : ''}
            </span>
          )}
          {connection.service.decisionWakeEnabled === true && connection.service.status !== 'retired' && (
            <span className="conn-item-cap conn-status conn-status--none">Decision wake</span>
          )}
          {(connection.effectiveDevice || connection.shareOsHostname === false) && (
            <span className="conn-item-cap conn-status conn-status--none">
              {connection.effectiveDevice
                ? `Device: ${connection.effectiveDevice}${connection.deviceSource === 'manual' ? ' (custom)' : ' (OS host)'}`
                : 'Device: OS hostname hidden'}
            </span>
          )}
          {connection.verifiedDevice && (
            <span className="conn-item-cap conn-status conn-status--none" data-testid={`conn-verified-pill-${connection.principalId}`}>
              Verified: {connection.verifiedDevice.bindingState} · {connection.verifiedDevice.availability} · {connection.verifiedDevice.launchReadiness}
            </span>
          )}
          {expiryAlert && (
            <span
              className={`conn-item-cap conn-status ${expiryAlert.state === 'expired' ? 'conn-status--revoked' : 'conn-status--graced'}`}
              data-testid={`conn-expiry-pill-${connection.principalId}`}
            >
              {expiryAlert.state === 'expired' ? 'Credential expired' : 'Credential expiring soon'}
            </span>
          )}
          {connection.staleTelemetry?.state === 'stale' && !connection.staleAlertMuted && (
            <span
              className="conn-item-cap conn-status conn-status--graced"
              data-testid={`conn-stale-pill-${connection.principalId}`}
            >
              Telemetry stale
            </span>
          )}
          {connection.staleAlertMuted === true && (
            <span
              className="conn-item-cap conn-status conn-status--none"
              data-testid={`conn-muted-pill-${connection.principalId}`}
            >
              Stale alerts muted
            </span>
          )}
        </div>
        {(() => {
          const normalizedHosts = dedupeNormalizedHostnames(connection.reportedHostnames ?? []);
          const rawMultiFlag = Boolean(connection.multipleHostnamesDetected);
          const hasMulti = rawMultiFlag
            && !isSingleConfirmedDeviceFingerprint(connection.verifiedDevice)
            && !isMultipleHostnamesCardDismissed(connection, healthDismissals)
            && (normalizedHosts.length > 1 || (connection.reportedHostnames?.length ?? 0) === 0);
          if (!hasMulti) return null;
          const displayHosts = normalizedHosts.length > 0 ? normalizedHosts : (connection.reportedHostnames ?? []);
          return (
            <p className="conn-warn" role="status">
              Multiple OS hostnames reported ({displayHosts.join(', ')}). Credentials shared across machines can cause conflicting presence; consider creating a separate Connector per machine.
            </p>
          );
        })()}
        {expiryAlert && (
          <p className="conn-warn" role="status">
            A credential on this connection {expiryAlert.state === 'expired' ? 'expired' : 'expires soon'} ({expiryAlert.expiresAt.slice(0, 10)}). Review, replace, or revoke it in Advanced.
          </p>
        )}
        {connection.staleTelemetry?.state === 'stale' && !connection.staleAlertMuted && (
          <p className="conn-warn" role="status">
            No telemetry reported for over 24 hours after prior activity. Check the connector on its host, or mute stale alerts in Advanced.
          </p>
        )}
        <span className="conn-item-meta">
          Connection last seen {relative(connection.lastSeenAt)}
          {connection.credentials.length > 0 ? ` · ${liveKeys.length} live ${liveKeys.length === 1 ? 'key' : 'keys'}` : ''}
        </span>
        <div className="conn-item-tools">
          {mayPairComputer && (
            <Button
              variant="secondary"
              size="compact"
              ariaExpanded={open === 'pair'}
              ariaControls={detailId}
              disabled={editorLocked}
              onClick={() => setOpen(open === 'pair' ? 'none' : 'pair')}
            >
              {PAIR_COMPUTER_LABEL}
            </Button>
          )}
          <Button
            variant="secondary"
            size="compact"
            icon={<PauseCircle size={16} />}
            ariaExpanded={holdOpen}
            disabled={connection.status !== 'active'}
            onClick={() => setHoldOpen(!holdOpen)}
          >
            Hold
          </Button>
          <Button
            variant="secondary"
            size="compact"
            ariaExpanded={open === 'setup'}
            ariaControls={detailId}
            disabled={editorLocked}
            onClick={() => setOpen(open === 'setup' ? 'none' : 'setup')}
          >
            {open === 'setup' ? <ChevronDown size={16} /> : <ChevronRight size={16} />} Setup
          </Button>
          <Button
            variant="secondary"
            size="compact"
            icon={<Sliders size={16} />}
            ariaExpanded={open === 'advanced'}
            ariaControls={detailId}
            disabled={editorLocked}
            onClick={() => setOpen(open === 'advanced' ? 'none' : 'advanced')}
          >
            Advanced
          </Button>
        </div>
      </div>
      {createdSecret && (() => {
        const modal = (
          <div className="conn-secret-modal-backdrop" role="presentation">
            <div
              ref={secretModalRef}
              className="conn-secret-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby={secretModalTitleId}
              aria-describedby={secretModalDescId}
              data-testid={`created-secret-modal-${connection.principalId}`}
            >
              <p id={secretModalTitleId} className="conn-secret-modal-title">
                {createdSecret.replacesKeyId ? 'Replacement credential minted' : 'New credential minted'}
              </p>
              <p id={secretModalDescId} className="conn-note">
                {createdSecret.replacesKeyId ? (
                  <>
                    Replacement secret for new key id <code className="conn-inline-code">{createdSecret.keyId}</code> on{' '}
                    {connection.service.name} — shown once, copy it now. It replaces{' '}
                    <code className="conn-inline-code">{createdSecret.replacesKeyId}</code>
                    {createdSecret.replacesName ? ` (${createdSecret.replacesName})` : ''}, which keeps working for{' '}
                    {createdSecret.graceHours ?? REPLACE_GRACE_HOURS} hours. Only that credential was replaced. This is
                    not a revoke, and the connection&apos;s other credentials are unchanged.
                  </>
                ) : (
                  <>
                    Credential <code className="conn-inline-code">{createdSecret.keyId}</code>
                    {createdSecret.label ? ` (${createdSecret.label})` : ''} ({createdSecret.transport}) on{' '}
                    {connection.service.name}. Copy this secret now — it is shown once and never stored in plaintext on
                    the board.
                  </>
                )}
              </p>
              <code className="conn-secret-value" data-testid={`created-secret-${connection.principalId}`}>
                {createdSecret.secretOnce}
              </code>
              <div className="conn-secret-modal-actions">
                <Button
                  variant="secondary"
                  size="compact"
                  icon={copiedCreatedSecret ? <Check size={16} /> : <Copy size={16} />}
                  onClick={() => {
                    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                      void navigator.clipboard.writeText(createdSecret.secretOnce);
                    }
                    setCopiedCreatedSecret(true);
                  }}
                >
                  {copiedCreatedSecret ? 'Copied' : 'Copy secret'}
                </Button>
                <Button variant="primary" size="compact" onClick={() => setCreatedSecret(null)}>
                  I have saved it
                </Button>
              </div>
            </div>
          </div>
        );
        return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
      })()}
      {ownerControlStepUpDialog}
      {decisionWakeStepUpDialog}
      {selectabilityStepUpDialog}
      {automationMarkStepUpDialog}
      {objectCapStepUpDialog}
      {oauthReview && (
        <section
          className="conn-item-detail"
          aria-labelledby={`oauth-transition-heading-${connection.principalId}`}
        >
          <h3 id={`oauth-transition-heading-${connection.principalId}`}>
            Review OAuth Main transition
          </h3>
          <p className="conn-note">
            Approving transitions this OAuth connection from its initial consent cap to deriving your Account role in full (minus any narrowing below).
          </p>
          <p className="conn-note">
            Client: <strong>{oauthReview.client?.clientName ?? oauthReview.clientId}</strong> ({oauthReview.clientId}) · Account:{' '}
            <strong>{oauthReview.account?.handle ?? oauthReview.accountPrincipalId}</strong> (role:{' '}
            <strong>{oauthReview.accountRole ?? oauthReview.account?.role ?? 'user'}</strong>)
          </p>
          <p className="conn-note">
            Live credentials ({oauthReview.liveCredentials.length}):{' '}
            {oauthReview.liveCredentials.length > 0
              ? oauthReview.liveCredentials
                  .map((k) => `${k.keyId ?? k.id} (${k.transport}: consented [${k.scopes.join(', ') || 'none'}])`)
                  .join('; ')
              : 'none'}
          </p>
          <p className="conn-note">
            Consented scopes: <code>{oauthReview.consentScopes.join(', ') || 'none'}</code> → Resulting Account-derived scopes:{' '}
            <code>{oauthReview.resultingScopes.join(', ') || 'none'}</code>
          </p>
          <p className="conn-note">
            Role reach: <strong>{oauthReview.roleReach}</strong> · Object reach: <strong>{oauthReview.objectReach}</strong> · Transport pin:{' '}
            <strong>{oauthReview.transport}</strong> · Narrowed scopes:{' '}
            <code>{oauthReview.narrowedScopes.join(', ') || 'none'}</code>
          </p>
          <div className="conn-credential-choice">
            <label htmlFor={`oauth-transition-reason-${connection.principalId}`}>
              Reason for OAuth Main transition
            </label>
            <input
              id={`oauth-transition-reason-${connection.principalId}`}
              className="form-input"
              type="text"
              value={oauthTransitionReason}
              disabled={busy}
              onChange={(event) => setOauthTransitionReason(event.target.value)}
            />
          </div>
          <div className="conn-item-tools">
            <Button variant="primary" size="compact" disabled={busy} onClick={approveOauthTransition}>
              Approve OAuth Main transition
            </Button>
            <Button variant="secondary" size="compact" disabled={busy} onClick={() => setOauthReview(null)}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      {holdOpen && <ConnectionHoldForm connection={connection} surface={surface} onDone={() => setHoldOpen(false)} />}

      {open !== 'none' && (
        <div className="conn-item-detail" id={detailId}>
          {open === 'pair' && mayPairComputer && (
            <PairComputerPanel
              connection={connection}
              credential={pairFrom}
              delegableScopes={connectableScopes(accountScopes, delegableScopes)}
            />
          )}
          {open === 'setup' && (
            setupAvailable && instructions ? (
              <ConnectionSetupPane
                connection={effectiveConnection}
                instructions={instructions}
                transport={transport}
                template={template}
                recovery={lostCredentialRecovery(accountScopes)}
                mayPairComputer={mayPairComputer}
                onOpenPair={mayPairComputer ? () => setOpen('pair') : undefined}
              />
            ) : setupAvailable ? (
              <p className="conn-note">The board did not return the setup instructions for this session.</p>
            ) : <p className="conn-note">Choose an available credential to see its setup instructions.</p>
          )}

          {open === 'advanced' && (
            <AdvancedTab
              key={`${accountId ?? 'unknown'}:${connection.principalId}:${isRoot ? 'root' : 'member'}`}
              connection={effectiveConnection}
              credentials={credentials}
              onSelectCredentialId={setSelectedCredentialId}
              credential={credential}
              selectionVanished={selectionVanished}
              accountScopes={accountScopes}
              delegableScopes={delegableScopes}
              mayLoosenCredentialTransport={mayLoosenCredentialTransport}
              onChanged={onChanged}
              accountId={accountId}
              isRoot={isRoot}
              busy={busy || editorLocked}
              editorLocked={editorLocked}
              liveKeys={liveKeys}
              objectCapOpen={objectCapOpen}
              affectedOpen={affectedOpen}
              initialAlertFocus={initialAlertFocus}
              optionsHistoryOpen={optionsHistoryOpen}
              driftRefreshToken={driftRefreshToken}
              mayRefreshOptions={mayRefreshOptions}
              refreshingOptions={refreshingOptions}
              optionsRefresh={optionsRefresh}
              onRefreshOptions={() => { void refreshOptionsNow(); }}
              disclosureOpen={disclosureOpen}
              onToggleOwnerControl={() => { void toggleOwnerControl(); }}
              onSelectabilityChange={(next) => { void setSelectability(next); }}
              onRequestSharing={() => { void requestSharing(); }}
              onSetAutomationMark={(next) => { void setAutomationMark(next); }}
              onUnflagDecisionWake={() => { void unflagDecisionWake(); }}
              onToggleObjectCap={() => setObjectCapOpen((prev) => !prev)}
              onCloseObjectCap={() => setObjectCapOpen(false)}
              onToggleAffected={() => setAffectedOpen((prev) => !prev)}
              onToggleOptionsHistory={() => setOptionsHistoryOpen((prev) => !prev)}
              onToggleDisclosure={() => setDisclosureOpen((prev) => !prev)}
              onOpenSetup={() => setOpen('setup')}
              onBusyChange={setBusy}
              askForObjectCapToken={askForObjectCapToken}
              surface={surface}
              onRevoke={revoke}
              onRegenerate={regenerate}
              onRetireConnector={retireConnector}
              onEditorLockedChange={setEditorLocked}
              onCredentialCreated={({ credential: createdCred, secretOnce }) => {
                setCopiedCreatedSecret(false);
                setCreatedSecret({
                  id: createdCred.id,
                  keyId: createdCred.keyId ?? '',
                  label: createdCred.label,
                  transport: createdCred.transport,
                  secretOnce,
                });
                if (createdCred.id) {
                  setOptimisticCredentials((prev) => [
                    createdCred,
                    ...prev.filter((item) => item.id !== createdCred.id),
                  ]);
                  setSelectedCredentialId(createdCred.id);
                }
                onChanged();
              }}
            />
          )}
        </div>
      )}
    </li>
  );
};

type DetailRow = Record<string, unknown>;
type DetailRead =
  | { status: 'loading' }
  | { status: 'ready'; items: DetailRow[] }
  | { status: 'unavailable'; message: string };

const isDetailRow = (row: unknown): row is DetailRow =>
  typeof row === 'object' && row !== null && !Array.isArray(row);
const isWarrantRow = (row: unknown): row is DetailRow =>
  isDetailRow(row) && typeof row.id === 'string' && typeof row.name === 'string'
  && typeof row.status === 'string' && typeof row.holderPrincipalId === 'string';

async function readDetailRows(
  url: string, field: 'warrants', valid: (row: unknown) => row is DetailRow,
  denied: string, failed: string, malformed: string,
): Promise<DetailRead> {
  try {
    const response = await authenticatedFetch(url);
    if (!response.ok) {
      return { status: 'unavailable', message: [401, 403, 404].includes(response.status) ? denied : failed };
    }
    const data = await response.json();
    const rows: unknown = data?.[field];
    if (data?.success !== true || !Array.isArray(rows) || !rows.every(valid)) return { status: 'unavailable', message: malformed };
    return { status: 'ready', items: rows };
  } catch {
    return { status: 'unavailable', message: failed };
  }
}

const AdvancedTab: React.FC<{
  connection: Connection;
  credentials: ConnectionCredential[];
  onSelectCredentialId: (id: string) => void;
  credential: ConnectionCredential | null;
  selectionVanished: boolean;
  accountScopes: string[];
  delegableScopes: string[] | null | undefined;
  mayLoosenCredentialTransport: boolean;
  accountId: string | null;
  isRoot: boolean;
  busy: boolean;
  editorLocked: boolean;
  liveKeys: ConnectionCredential[];
  objectCapOpen: boolean;
  affectedOpen: boolean;
  initialAlertFocus?: boolean;
  optionsHistoryOpen: boolean;
  driftRefreshToken?: number;
  mayRefreshOptions?: boolean;
  refreshingOptions?: boolean;
  optionsRefresh?: OptionsRefreshState | null;
  onRefreshOptions?: () => void;
  disclosureOpen: boolean;
  onToggleOwnerControl: () => void;
  onSelectabilityChange: (next: 'personal' | 'on_approval' | 'shared') => void;
  onRequestSharing: () => void;
  onSetAutomationMark: (next: boolean) => void;
  onUnflagDecisionWake: () => void;
  onToggleObjectCap: () => void;
  onCloseObjectCap: () => void;
  onToggleAffected: () => void;
  onToggleOptionsHistory: () => void;
  onToggleDisclosure: () => void;
  onOpenSetup: () => void;
  onBusyChange: (next: boolean) => void;
  askForObjectCapToken: (challenge: NonNullable<ReturnType<typeof readStepUpChallenge>>) => Promise<string | null>;
  surface: (kind: 'notice' | 'error', text: string) => void;
  onChanged: () => void;
  onRevoke: (credentialId: string) => Promise<void>;
  onRegenerate: (credentialId: string) => Promise<void>;
  onRetireConnector: () => Promise<void>;
  onEditorLockedChange: (locked: boolean) => void;
  onCredentialCreated: (created: {
    credential: ConnectionCredential;
    secretOnce: string;
  }) => void;
}> = ({
  connection, credentials, onSelectCredentialId,
  credential, selectionVanished, accountScopes, delegableScopes, mayLoosenCredentialTransport,
  accountId, isRoot, busy, editorLocked, liveKeys, objectCapOpen, affectedOpen, initialAlertFocus = false, optionsHistoryOpen, driftRefreshToken = 0, mayRefreshOptions = false, refreshingOptions = false, optionsRefresh = null, onRefreshOptions, disclosureOpen,
  onToggleOwnerControl, onSelectabilityChange, onRequestSharing, onSetAutomationMark, onUnflagDecisionWake,
  onToggleObjectCap, onCloseObjectCap, onToggleAffected, onToggleOptionsHistory, onToggleDisclosure, onOpenSetup, onBusyChange,
  askForObjectCapToken, surface, onChanged, onRevoke, onRegenerate, onRetireConnector, onEditorLockedChange,
  onCredentialCreated,
}) => {
  const mayRegenerate = mayRegenerateCredential(accountScopes);
  const [warrants, setWarrants] = useState<DetailRead>({ status: 'loading' });
  const [createOpen, setCreateOpen] = useState(false);
  const [createLabel, setCreateLabel] = useState('');
  const [createTransport, setCreateTransport] = useState<ConnectionTransport>('any');
  const [createExpiresAt, setCreateExpiresAt] = useState('');
  const [createScopes, setCreateScopes] = useState<string[]>(() =>
    Array.isArray(delegableScopes) ? [...delegableScopes] : []
  );
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const requestSeq = useRef(0);
  const [agentBusy, setAgentBusy] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);

  // The in-page revoke confirmation. It holds the id the person asked about;
  // it is shown only while the picker still points at that same credential, so
  // a second press can never land on a different one than the panel names.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [confirmingRetire, setConfirmingRetire] = useState(false);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const [deviceDraft, setDeviceDraft] = useState(connection.deviceName ?? '');
  const [shareHostnameDraft, setShareHostnameDraft] = useState(connection.shareOsHostname ?? true);
  useEffect(() => {
    setDeviceDraft(connection.deviceName ?? '');
    setShareHostnameDraft(connection.shareOsHostname ?? true);
  }, [connection.deviceName, connection.shareOsHostname]);
  const confirmRef = useRef<HTMLElement | null>(null);
  const revokeWrapRef = useRef<HTMLSpanElement | null>(null);
  const scopesHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const focusAfterClose = useRef<'trigger' | 'heading' | null>(null);
  const confirming = credential !== null && confirmingId === credential.id;
  const closeConfirmation = (returnFocusTo: 'trigger' | 'heading' | null) => {
    focusAfterClose.current = returnFocusTo;
    setConfirmingId(null);
  };
  useEffect(() => {
    // The picker moved away from the credential being confirmed: drop the
    // confirmation without taking focus from the control the person is using.
    if (confirmingId !== null && credential?.id !== confirmingId) setConfirmingId(null);
  }, [confirmingId, credential?.id]);
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);
  useEffect(() => {
    if (confirmingId !== null || focusAfterClose.current === null) return;
    const target = focusAfterClose.current;
    focusAfterClose.current = null;
    if (target === 'trigger') revokeWrapRef.current?.querySelector('button')?.focus();
    else scopesHeadingRef.current?.focus();
  }, [confirmingId]);
  const confirmRevoke = () => {
    if (!credential || confirmingId !== credential.id) return;
    const id = credential.id;
    closeConfirmation('heading');
    void onRevoke(id);
  };

  const revokeAgent = async (agent: Connection['agents'][number]) => {
    setAgentBusy(agent.id); setAgentError(null);
    try {
      for (const live of agent.credentials.filter(c => c.state === 'live' || c.state === 'graced')) {
        const response = await authenticatedFetch(`${API_BASE}/credentials/${live.id}/revoke`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Agent credential revoked by the owner in My connections' }),
        });
        if (!response.ok) throw new Error('The board refused an agent credential revocation. Refresh to see any credentials already revoked.');
      }
    } catch (e) { setAgentError(e instanceof Error ? e.message : 'Could not revoke agent credentials.'); }
    finally { setAgentBusy(null); onChanged(); }
  };

  const loadChain = useCallback(() => {
    const seq = ++requestSeq.current;
    setWarrants({ status: 'loading' });
    void readDetailRows(
      `${API_BASE}/warrants`, 'warrants', isWarrantRow,
      'The board did not disclose warrants to this session.',
      'Could not read warrants from the board.',
      'The board returned an incomplete warrant response.',
    ).then((result) => {
      if (seq !== requestSeq.current) return;
      setWarrants(result.status === 'ready'
        ? { status: 'ready', items: result.items.filter((row) => row.holderPrincipalId === connection.principalId) }
        : result);
    });
  }, [connection.principalId]);

  const openCreateForm = () => {
    setCreateError(null);
    setCreateLabel('');
    setCreateTransport('any');
    setCreateExpiresAt('');
    setCreateScopes(Array.isArray(delegableScopes) ? [...delegableScopes] : []);
    setCreateOpen(true);
  };

  const submitCreateCredential = async (event: React.FormEvent) => {
    event.preventDefault();
    setCreateError(null);
    if (createScopes.length === 0) {
      setCreateError('Choose at least one scope for the new credential.');
      return;
    }
    let expiresIso: string | undefined;
    if (createExpiresAt.trim().length > 0) {
      const parsed = new Date(createExpiresAt);
      if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
        setCreateError('Expiry timestamp must be valid and in the future.');
        return;
      }
      expiresIso = parsed.toISOString();
    }
    setCreateBusy(true);
    try {
      const response = await authenticatedFetch(
        `${API_BASE}/principals/me/connectors/${connection.principalId}/credentials`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            label: createLabel.trim() || null,
            transport: createTransport,
            scopes: createScopes,
            ...(expiresIso ? { expiresAt: expiresIso } : {}),
          }),
        },
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data?.success !== true || typeof data?.secretOnce !== 'string') {
        setCreateError(data?.message || data?.error || 'Could not create credential.');
        return;
      }
      const issuedId = String(data.credential?.id ?? data.id ?? '');
      const issuedKeyId = data.credential?.keyId !== undefined
        ? (data.credential.keyId ? String(data.credential.keyId) : null)
        : (data.keyId ? String(data.keyId) : null);
      const issuedLabel = typeof data.credential?.label === 'string'
        ? data.credential.label
        : (createLabel.trim() || null);
      const issuedTransport = String(data.credential?.transport ?? createTransport);
      const issuedScopes = Array.isArray(data.credential?.scopes)
        ? data.credential.scopes.map(String)
        : [...createScopes];
      const issuedCredential: ConnectionCredential = {
        id: issuedId,
        keyId: issuedKeyId,
        label: issuedLabel,
        scopes: issuedScopes,
        narrowedScopes: Array.isArray(data.credential?.narrowedScopes) ? data.credential.narrowedScopes.map(String) : [],
        effectiveScopes: Array.isArray(data.credential?.effectiveScopes) ? data.credential.effectiveScopes.map(String) : issuedScopes,
        scopeSource: data.credential?.scopeSource === 'account-role' ? 'account-role' : 'credential',
        transport: issuedTransport,
        createdAt: typeof data.credential?.createdAt === 'string' ? data.credential.createdAt : new Date().toISOString(),
        expiresAt: typeof data.credential?.expiresAt === 'string' ? data.credential.expiresAt : (expiresIso ?? null),
        revokedAt: null,
        lastUsedAt: null,
        graceUntil: null,
        revealCount: typeof data.credential?.revealCount === 'number' ? data.credential.revealCount : 0,
        revealable: typeof data.credential?.revealable === 'boolean' ? data.credential.revealable : true,
        state: 'live',
        cliHandoffRequesterAt: null,
      };
      setCreateOpen(false);
      onCredentialCreated({
        credential: issuedCredential,
        secretOnce: data.secretOnce,
      });
    } catch {
      setCreateError('Could not reach the board.');
    } finally {
      setCreateBusy(false);
    }
  };

  useEffect(() => {
    loadChain();
    return () => { requestSeq.current += 1; };
  }, [loadChain]);

  const pid = connection.principalId;
  const replaceHelpId = `conn-replace-help-${pid}`;
  const revokeHelpId = `conn-revoke-help-${pid}`;
  const pickHintId = `conn-pick-hint-${pid}`;
  const stateHintId = `conn-state-hint-${pid}`;
  // The board refuses to rotate a credential that is already replaced or
  // revoked (ROTATE_FROM_RETIRED), so the button waits for a live one.
  const notLive = credential !== null && credential.state !== 'live';
  const confirmTitleId = `conn-confirm-title-${pid}`;
  const confirmTextId = `conn-confirm-text-${pid}`;

  const transport = credential?.transport;
  const transportDescription = !credential
    ? 'No credential transport pin is available.'
    : transport === 'any'
      ? 'any — this credential works through the MCP endpoint and the REST API'
      : transport === 'mcp'
        ? 'mcp — accepted through the MCP endpoint, refused on every REST route'
        : transport === 'api'
          ? 'api — accepted on the REST API, refused through the MCP endpoint'
          : 'The board did not report a recognized transport pin for this credential.';
  const accessMapSeed = seedNodeIdForPrincipal({ id: connection.principalId, kind: 'service' })
    ?? `connector:${connection.principalId}`;
  const activeWarrantCount = warrants.status === 'ready'
    ? warrants.items.filter((item) => item.status === 'active').length
    : 0;

  const renderScopesSection = () => {
    return (
      <section className="conn-adv-section" aria-labelledby={`conn-adv-scopes-${pid}`}>
        <h3 id={`conn-adv-scopes-${pid}`} ref={scopesHeadingRef} tabIndex={-1} className="conn-focus-target">Scopes on this credential</h3>
        {(credentials.length > 1 || (credentials.length > 0 && !credential)) && (
          <div className="conn-credential-choice">
            <label htmlFor={`conn-credential-${pid}`}>Credential to edit</label>
            <select
              id={`conn-credential-${pid}`}
              className="form-select"
              value={credential?.id ?? ''}
              disabled={busy || editorLocked}
              onChange={(event) => onSelectCredentialId(event.target.value)}
            >
              {!credential && <option value="">Choose a credential…</option>}
              {credentials.map((item) => (
                <option key={item.id} value={item.id}>
                  {credentialName(item)} · {item.transport} · {item.state} · {item.id}
                </option>
              ))}
            </select>
            {credential && <p className="conn-note">Changing credentials discards unsaved permission edits.</p>}
            {selectionVanished && (
              <p role="status" className="conn-note">
                The previously selected credential is no longer available. Choose another credential.
              </p>
            )}
          </div>
        )}
        {credential ? (
          <>
            <p className="conn-note">
              Showing credential <code className="conn-inline-code">{credential.keyId ?? credential.id}</code>
              {credential.label ? ` (${credential.label})` : ''}, state {credential.state}.
              {connection.credentials.length > 1 ? ` This is one of ${connection.credentials.length} credentials on this connection.` : ''}
            </p>
            <p className="conn-note">
              These scopes belong to the credential shown, not the connection&rsquo;s effective authority.
              Access can also depend on current Account authority, grants, warrants and route policy.
            </p>
            {/* E803: the scope lists are chips in a padded block, not one
                comma-joined run of code. */}
            <div className="conn-scope-block">
              <p className="conn-scope-label">Scopes recorded at issue:</p>
              <ScopeChips scopes={credential.scopes} label="Scopes recorded at issue" />
              {credential.scopeSource ? (
                <>
                  <p className="conn-scope-label">
                    Authority source: <code className="conn-inline-code">{credential.scopeSource}</code>; effective scopes:
                  </p>
                  <ScopeChips scopes={credential.effectiveScopes ?? credential.scopes} label="Effective scopes" />
                  {Array.isArray(credential.narrowedScopes) && credential.narrowedScopes.length > 0 && (
                    <p className="conn-note">(narrowed: {credential.narrowedScopes.join(', ')})</p>
                  )}
                </>
              ) : null}
            </div>
            <CredentialPermissionsEditor
              key={`${credential.id}:${credential.scopes.join(',')}:${credential.transport}:${credential.state}`}
              credential={credential} delegableScopes={delegableScopes}
              mayLoosenTransport={mayLoosenCredentialTransport}
              onChanged={onChanged} onLockedChange={onEditorLockedChange} />
          </>
        ) : connection.credentials.length === 0 ? (
          <p className="conn-note">No credential is available for this connection.</p>
        ) : selectionVanished ? (
          <p className="conn-note">The credential you picked is gone from this connection. Choose another credential in the picker above to see its scopes and to use the actions below.</p>
        ) : (
          <p className="conn-note">No credential is picked yet. Choose one in the picker above to see its scopes and to use the actions below.</p>
        )}
      </section>
    );
  };

  return (
    <div className="conn-advanced">
      <p className="conn-note">
        The manual path, for edge cases. The day-one flow is Setup; nothing here is needed to get a
        connection working.
      </p>

      <details className="conn-tier2-section" open={initialAlertFocus || undefined}>
        <summary className="conn-tier2-summary">
          <span className="conn-tier2-summary-head">
            <ChevronRight size={16} className="conn-tier2-chevron" aria-hidden="true" />
            <span className="conn-tier2-title">Access &amp; Authority</span>
          </span>
          <span className="conn-tier2-meta">Main role, selectability, object access, warrants &amp; assignments</span>
        </summary>
        <div className="conn-tier2-body">
          <div className="conn-tier2-controls">
            <Button
              variant="secondary"
              size="compact"
              disabled={busy || editorLocked || connection.status !== 'active'}
              onClick={onToggleOwnerControl}
            >
              {connection.ownerControl ? 'Remove Main appointment' : 'Appoint as Main'}
            </Button>
            {connection.connectorOrigin === 'registry' && connection.service.status !== 'retired' && (
              <>
                <div className="conn-tier2-field">
                  <HelpLabel
                    helpLabel={`Help: Selectability for ${connection.service.name}`}
                    helpTitle="Selectability"
                    docPath="/docs/connectors#selectability"
                    helpText="Controls who can choose this Connector for tasks: Personal (only you), On approval (others ask first), or Shared (available across the board)."
                  >
                    Selectability
                  </HelpLabel>
                  <Select
                    aria-label={`Selectability for ${connection.service.name}`}
                    value={connection.service.selectability ?? 'personal'}
                    disabled={busy || editorLocked}
                    onChange={(e) => {
                      const next = e.target.value as 'personal' | 'on_approval' | 'shared';
                      onSelectabilityChange(next);
                    }}
                  >
                    <option value="personal">Personal</option>
                    <option value="on_approval">On approval</option>
                    {(isRoot || connection.service.selectability === 'shared') && (
                      <option value="shared">Shared</option>
                    )}
                  </Select>
                </div>
                {!isRoot && connection.service.selectability !== 'shared' && (
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={busy || editorLocked}
                    onClick={onRequestSharing}
                  >
                    Request sharing
                  </Button>
                )}
                {!connection.service.automationMarkDerived && (
                  <span className="conn-tier2-field">
                    <Button
                      variant="secondary"
                      size="compact"
                      disabled={busy || editorLocked}
                      onClick={() => onSetAutomationMark(!connection.service.automationMarked)}
                    >
                      {connection.service.automationMarked ? 'Remove automation mark' : 'Mark as Automation Connector'}
                    </Button>
                    <HelpTip
                      label={`Help: Automation Connector for ${connection.service.name}`}
                      title="Automation Connector"
                      docPath="/docs/connectors#automation"
                    >
                      Marks non-interactive or scheduled Connectors so tasks and governance rules know this connector runs without a live human in the loop.
                    </HelpTip>
                  </span>
                )}
              </>
            )}
            {!connection.ownerControl && (
              <span className="conn-tier2-field">
                <Button
                  variant="secondary"
                  size="compact"
                  ariaExpanded={objectCapOpen}
                  ariaControls={`conn-objcap-${pid}`}
                  disabled={busy || editorLocked || connection.status !== 'active'}
                  onClick={onToggleObjectCap}
                >
                  Edit object access
                </Button>
                <HelpTip
                  label={`Help: Object access for ${connection.service.name}`}
                  title="Object access cap"
                  docPath="/docs/connectors#object-access"
                >
                  Limits which Projects or board rules this Connector can read or edit. Main Connectors inherit all Account items automatically.
                </HelpTip>
              </span>
            )}
            <Button
              variant="secondary"
              size="compact"
              icon={<SlidersHorizontal size={16} />}
              ariaExpanded={affectedOpen}
              ariaControls={`conn-affected-${pid}`}
              onClick={onToggleAffected}
            >
              Affected assignments
            </Button>
            <Button
              variant="secondary"
              size="compact"
              icon={<History size={16} />}
              ariaExpanded={optionsHistoryOpen}
              ariaControls={`conn-opt-history-${pid}`}
              onClick={onToggleOptionsHistory}
            >
              Options history
            </Button>
            {mayRefreshOptions && onRefreshOptions && (
              <Button
                variant="secondary"
                size="compact"
                icon={<RefreshCw size={16} />}
                disabled={refreshingOptions || editorLocked}
                onClick={onRefreshOptions}
              >
                {refreshingOptions ? 'Refreshing options…' : 'Refresh options now'}
              </Button>
            )}
          </div>
          {optionsRefresh && (
            optionsRefresh.error ? (
              <p className="conn-note" role="status">{optionsRefresh.error}</p>
            ) : (
              <>
                <p className="conn-note" role="status">
                  {optionsRefresh.reportedVersion && optionsRefresh.reportedAt
                    ? `Connector reported version ${optionsRefresh.reportedVersion} at ${formatDateTime(optionsRefresh.reportedAt)}`
                    : 'No client version reported yet'}
                  {typeof optionsRefresh.descriptorVersion === 'number'
                    ? ` · Options v${optionsRefresh.descriptorVersion}`
                    : ' · No published options'}
                  {typeof optionsRefresh.driftGroupCount === 'number'
                    ? ` · ${optionsRefresh.driftGroupCount === 0 ? 'No option drift' : `${optionsRefresh.driftGroupCount} option drift ${optionsRefresh.driftGroupCount === 1 ? 'group' : 'groups'}`}`
                    : ''}.
                </p>
                {optionsRefresh.clientUpdatedAfterPublish && (
                  <p className="conn-warn" role="status">
                    The Connector was updated after its options were last published. Its owner should review the options and publish.
                  </p>
                )}
              </>
            )
          )}

          {(connection.service.automationMarkDerived || connection.service.automationMarkedAt || connection.service.automationMarkedByPrincipalId) && (
            <p className="conn-note">
              {connection.service.automationMarkDerived
                ? 'Permanently marked as an Automation Connector (non-person owner; mark cannot be removed).'
                : `Automation mark ${connection.service.automationMarked ? 'set' : 'updated'}${
                    connection.service.automationMarkedByPrincipalId
                      ? ` by ${connection.service.automationMarkedByPrincipalId === accountId ? 'you' : connection.service.automationMarkedByPrincipalId}`
                      : ''
                  }${
                    connection.service.automationMarkedAt
                      ? ` on ${formatDateTime(connection.service.automationMarkedAt)}`
                      : ''
                  }.`}
            </p>
          )}
          {!connection.ownerControl && resolvedObjectCap(connection).mode !== 'parent' && (
            <p className="conn-note">
              Appointing this Connector as Main restores object access to All Account items (objects: &apos;parent&apos;).
            </p>
          )}
          {objectCapOpen && !connection.ownerControl && (
            <div className="conn-tier2-subpanel" id={`conn-objcap-${pid}`}>
              <ObjectCapEditor
                connection={connection}
                busy={busy}
                onBusyChange={onBusyChange}
                askForToken={askForObjectCapToken}
                surface={surface}
                onSaved={onChanged}
                onClose={onCloseObjectCap}
              />
            </div>
          )}
          {affectedOpen && (
            <div className="conn-tier2-subpanel" id={`conn-affected-${pid}`}>
              <AffectedAssignmentsPanel serviceId={connection.service.id} connectorName={connection.service.name} refreshToken={driftRefreshToken} />
            </div>
          )}
          {optionsHistoryOpen && (
            <div className="conn-tier2-subpanel" id={`conn-opt-history-${pid}`}>
              <DescriptorOptionsHistoryPanel serviceId={connection.service.id} connectorName={connection.service.name} refreshToken={driftRefreshToken} />
            </div>
          )}

          {connection.ownerControl && connection.credentials.length > 0 && (
            <section className="conn-keys" aria-labelledby={`conn-keys-${pid}`}>
              <h3 id={`conn-keys-${pid}`} className="conn-keys-title">Credentials on this Main connector:</h3>
              {liveKeys.length === 0 ? <p className="conn-note">No live credentials.</p> : (
                <ul className="conn-keys-list">
                  {liveKeys.map((item) => (
                    <li key={item.id} className="conn-key">
                      <div className="conn-key-head">
                        <span className="conn-key-name">{credentialName(item)}</span>
                        <code className="conn-inline-code">{item.transport}</code>
                      </div>
                      {item.transport === 'mcp' ? (
                        <p className="conn-key-note">Derives your Account role in full unless narrowed.</p>
                      ) : (
                        <>
                          <p className="conn-key-note">Seeded to the scopes recorded at issue; lift per credential below.</p>
                          <ScopeChips scopes={item.scopes} label={`Scopes recorded at issue on ${credentialName(item)}`} />
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <p className="conn-note">Re-appointing as Main seeds non-MCP credentials again, so an earlier lift on a non-MCP credential must be repeated.</p>
            </section>
          )}

          <details className="conn-main-help">
            <summary className="conn-main-help-summary">What Main appointment does</summary>
            <div className="conn-main-help-body">
              <p>
                Appointing this Connector as Main lets its <strong>MCP credentials</strong> derive your
                Account role automatically (unless you narrow specific scopes) and restores object access
                to <strong>All Account items</strong> (<code>objects: &apos;parent&apos;</code>).
              </p>
              <p>
                <strong>Non-MCP credentials</strong> (<code>api</code> or <code>any</code>) stay seeded
                at their scopes recorded at issue until you explicitly lift or edit them.
              </p>
              <p>
                Enable Main for a primary personal assistant that needs your Account&rsquo;s current role
                and board items. Remove Main appointment to confine this Connector with{' '}
                <strong>Edit object access</strong> (Project or rule caps). Re-appointing Main later
                restores All Account object access and re-seeds non-MCP credentials to their stored lists.
              </p>
            </div>
          </details>

          <section className="conn-adv-section" aria-labelledby={`conn-adv-warrants-${pid}`}>
            <div className="conn-adv-heading">
              <h3 id={`conn-adv-warrants-${pid}`}>Warrants and effective access</h3>
              <button type="button" className="conn-linkbtn" onClick={loadChain}>Refresh details</button>
            </div>
            {warrants.status === 'loading'
              ? <p className="conn-note" role="status">Loading warrants…</p>
              : warrants.status === 'unavailable'
                ? <p className="conn-note" role="status">{warrants.message}</p>
                : warrants.items.length === 0
                  ? <p className="conn-note">This connection holds no warrant.</p>
                  : (
                    <>
                      <p className="conn-note">
                        Active warrants: <strong>{activeWarrantCount}</strong> of {warrants.items.length}
                      </p>
                      <ul className="conn-warrants">
                        {warrants.items.slice(0, 5).map((warrant) => (
                          <li key={String(warrant.id)} className="conn-warrant">
                            <span className="conn-warrant-name">{String(warrant.name)}</span>
                            <span className="conn-agent-meta">{String(warrant.status)}</span>
                          </li>
                        ))}
                      </ul>
                      {warrants.items.length > 5 && (
                        <p className="conn-note">
                          Showing 5 of {warrants.items.length} warrants. Inspect all warrants and object grants in Access Map.
                        </p>
                      )}
                    </>
                  )}
            <div className="conn-access-map-row">
              <p className="conn-note">
                Direct object grants and effective role or object access are summarized in Access Map.
              </p>
              <Link
                className="conn-access-map-link"
                to={`/admin/access-map?${new URLSearchParams({ centre: accessMapSeed }).toString()}`}
              >
                <Network size={16} aria-hidden="true" />
                <span>Inspect in Access Map</span>
              </Link>
            </div>
            {accountId && connection.purpose && <p className="conn-note">{connection.purpose}</p>}
          </section>
        </div>
      </details>

      <details className="conn-tier2-section" open={initialAlertFocus || undefined}>
        <summary className="conn-tier2-summary">
          <span className="conn-tier2-summary-head">
            <ChevronRight size={16} className="conn-tier2-chevron" aria-hidden="true" />
            <span className="conn-tier2-title">Credentials &amp; Technical Setup</span>
          </span>
          <span className="conn-tier2-meta">Keys, scopes, transport pin, CLI hand-off &amp; invoker context</span>
        </summary>
        <div className="conn-tier2-body">
          <section className="conn-adv-section" aria-labelledby={`conn-adv-create-${pid}`}>
            <div className="conn-adv-heading">
              <h3 id={`conn-adv-create-${pid}`}>Create credential</h3>
              {!createOpen && (
                <Button
                  variant="secondary"
                  size="compact"
                  icon={<KeyRound size={16} />}
                  disabled={busy || createBusy || connection.status !== 'active' || !Array.isArray(delegableScopes) || delegableScopes.length === 0}
                  onClick={openCreateForm}
                >
                  Create new credential
                </Button>
              )}
            </div>
            {connection.status !== 'active' && (
              <p className="conn-note">Only active connectors can receive new credentials.</p>
            )}
            {createOpen && Array.isArray(delegableScopes) && (
              <form className="conn-create-cred" onSubmit={(e) => { void submitCreateCredential(e); }}>
                {createError && <p role="alert" className="conn-error">{createError}</p>}
                <div className="conn-create-cred-grid">
                  <div className="conn-create-cred-field">
                    <label htmlFor={`conn-new-cred-label-${pid}`}>Label (optional)</label>
                    <input
                      id={`conn-new-cred-label-${pid}`}
                      className="form-input"
                      type="text"
                      maxLength={128}
                      placeholder="e.g. CI runner credential"
                      value={createLabel}
                      disabled={createBusy}
                      onChange={(e) => setCreateLabel(e.target.value)}
                    />
                  </div>
                  <div className="conn-create-cred-field">
                    <label htmlFor={`conn-new-cred-transport-${pid}`}>Transport</label>
                    <Select
                      id={`conn-new-cred-transport-${pid}`}
                      value={createTransport}
                      disabled={createBusy}
                      onChange={(e) => setCreateTransport(e.target.value as ConnectionTransport)}
                    >
                      <option value="any">MCP and API</option>
                      <option value="mcp">MCP only</option>
                      <option value="api">API only</option>
                    </Select>
                  </div>
                  <div className="conn-create-cred-field">
                    <label htmlFor={`conn-new-cred-expiry-${pid}`}>Expires at (optional)</label>
                    <input
                      id={`conn-new-cred-expiry-${pid}`}
                      className="form-input"
                      type="datetime-local"
                      value={createExpiresAt}
                      disabled={createBusy}
                      onChange={(e) => setCreateExpiresAt(e.target.value)}
                    />
                  </div>
                </div>
                <div>
                  <p className="conn-scope-label">Scopes (bounded by this session&rsquo;s delegable scopes):</p>
                  <ScopeNarrowing
                    available={delegableScopes}
                    selected={createScopes}
                    onChange={setCreateScopes}
                    readOnly={createBusy}
                    idPrefix={`new-cred-${pid}`}
                  />
                </div>
                <div className="conn-actions">
                  <Button variant="primary" size="compact" type="submit" disabled={createBusy || createScopes.length === 0}>
                    {createBusy ? 'Issuing…' : 'Issue credential'}
                  </Button>
                  <Button variant="secondary" size="compact" disabled={createBusy} onClick={() => { setCreateOpen(false); setCreateError(null); }}>
                    Cancel
                  </Button>
                </div>
              </form>
            )}
          </section>

          {renderScopesSection()}

          <section className="conn-adv-section" aria-labelledby={`conn-adv-pin-${pid}`}>
            <h3 id={`conn-adv-pin-${pid}`}>Credential transport, expiry and use</h3>
            <dl className="conn-facts">
              <dt>
                <HelpLabel
                  helpLabel="Help: Transport pin"
                  helpTitle="Transport pin"
                  docPath="/docs/connectors#transport-pin"
                  helpText="Restricts whether a credential is accepted over MCP, the REST API, or both transports."
                >
                  Transport pin
                </HelpLabel>
              </dt>
              <dd>{transportDescription}</dd>
              <dt>Expires</dt><dd>{credential ? credential.expiresAt ? new Date(credential.expiresAt).toLocaleString() : 'no expiry set' : 'No credential to describe.'}</dd>
              <dt>Credential last used</dt><dd>{credential ? relative(credential.lastUsedAt) : 'No credential to describe.'}</dd>
              {isOauthConnection(connection)
                ? <><dt>OAuth client</dt><dd><code className="conn-inline-code">{connection.service.name}</code></dd></>
                : <><dt>Board address</dt><dd><code className="conn-inline-code">{connection.service.slug}</code></dd></>}
              <dt>Times its secret has been re-revealed</dt><dd>{credential?.revealCount ?? 'No credential to describe.'}</dd>
            </dl>
          </section>

          <section className="conn-adv-section" aria-labelledby={`conn-adv-handoff-${pid}`}>
            <div className="conn-tier2-heading-row">
              <h3 id={`conn-adv-handoff-${pid}`}>CLI hand-off requester</h3>
              <HelpTip
                label="Help: CLI hand-off requester"
                title="CLI hand-off requester"
                docPath="/docs/connectors#cli-handoff"
              >
                Lets this credential request an interactive CLI hand-off session on your behalf when needed.
              </HelpTip>
            </div>
            {credential
              ? <CliHandoffRequesterControl key={credential.id} credential={credential} connectionName={connection.service.name} onChanged={onChanged} />
              : <p className="conn-note">Choose a credential in the picker above to see whether it may ask for CLI hand-offs.</p>}
          </section>

          {connection.connectorOrigin === 'registry' && (
            <section className="conn-adv-section" aria-labelledby={`conn-adv-disclosure-${pid}`}>
              <div className="conn-tier2-heading-row">
                <h3 id={`conn-adv-disclosure-${pid}`}>Invoker disclosure</h3>
                <HelpTip
                  label={`Help: What this Connector is told for ${connection.service.name}`}
                  title="What this Connector is told"
                  docPath="/docs/connectors#invoker-disclosure"
                >
                  Controls what invoker identity, handle, and Group memberships are passed to this Connector during a run.
                </HelpTip>
              </div>
              <Button
                variant="secondary"
                size="compact"
                ariaExpanded={disclosureOpen}
                ariaControls={`conn-disclosure-${pid}`}
                onClick={onToggleDisclosure}
              >
                Invoker disclosure
              </Button>
              {disclosureOpen && (
                <div className="conn-tier2-subpanel" id={`conn-disclosure-${pid}`}>
                  <InvokerDisclosurePanel
                    serviceId={connection.service.id}
                    connectorName={connection.service.name}
                    onNotice={surface}
                  />
                </div>
              )}
            </section>
          )}

          {isRoot && connection.connectorOrigin === 'registry' && connection.service.decisionWakeEnabled === true && connection.service.status !== 'retired' && (
            <section className="conn-adv-section" aria-labelledby={`conn-adv-wake-${pid}`}>
              <h3 id={`conn-adv-wake-${pid}`}>Decision wake</h3>
              <Button
                variant="secondary"
                size="compact"
                disabled={busy || editorLocked}
                onClick={onUnflagDecisionWake}
              >
                Unflag decision wake
              </Button>
            </section>
          )}

          <div className="conn-action-help">
            <p id={replaceHelpId} className="conn-note">
              Replacing the secret applies to the picked credential only. The old secret keeps working for {REPLACE_GRACE_HOURS} hours,
              then stops. This is not a revoke, and the connection&rsquo;s other credentials are untouched.
            </p>
            <p id={revokeHelpId} className="conn-note">
              Revoking stops calls that use the picked credential. It leaves the connection&rsquo;s other credentials, and the
              connector itself, as they are.
            </p>
            {!credential && (
              <p id={pickHintId} className="conn-note">
                Choose a credential in the picker above first; these actions apply to one credential at a time.
              </p>
            )}
            {credential && notLive && (
              <p id={stateHintId} className="conn-note">
                Only a live credential can be regenerated; the picked one is {credential.state}.
              </p>
            )}
          </div>

          <div className="conn-actions">
            <Button
              variant="secondary"
              icon={<RefreshCw size={16} />}
              disabled={!credential || notLive || busy || !mayRegenerate || confirming}
              title={mayRegenerate ? undefined : REGENERATE_ADMIN_ONLY}
              ariaDescribedBy={`${replaceHelpId}${credential ? '' : ` ${pickHintId}`}${notLive ? ` ${stateHintId}` : ''}`}
              onClick={() => { if (credential) void onRegenerate(credential.id); }}
            >
              Regenerate credential
            </Button>
            <span ref={revokeWrapRef}>
              <Button
                variant="danger"
                icon={<ShieldOff size={16} />}
                disabled={!credential || busy || credential.state === 'revoked'}
                title={!credential
                  ? 'Choose a credential in the picker above to revoke it.'
                  : credential.state === 'revoked'
                    ? 'This credential is already revoked.'
                    : busy
                      ? 'Wait for the current action to finish.'
                      : undefined}
                ariaDescribedBy={`${revokeHelpId}${credential ? '' : ` ${pickHintId}`}`}
                onClick={() => { if (credential) setConfirmingId(credential.id); }}
              >
                Revoke this credential
              </Button>
            </span>
            <Button variant="secondary" size="compact" disabled={editorLocked} onClick={onOpenSetup}>
              Open Setup guide
            </Button>
          </div>

          {confirming && credential && (
            <section
              ref={confirmRef}
              tabIndex={-1}
              role="alertdialog"
              aria-labelledby={confirmTitleId}
              aria-describedby={confirmTextId}
              className="conn-confirm"
              onKeyDown={(event) => {
                if (event.key === 'Escape') { event.stopPropagation(); closeConfirmation('trigger'); }
              }}
            >
              <h4 id={confirmTitleId} className="conn-confirm-title">Revoke this credential?</h4>
              <dl className="conn-facts">
                <dt>Label</dt><dd>{credentialName(credential)}</dd>
                <dt>Key id</dt><dd><code className="conn-inline-code">{credential.keyId ?? 'none'}</code></dd>
                <dt>Transport</dt><dd>{credential.transport}</dd>
                <dt>Credential id</dt><dd><code className="conn-inline-code">{credential.id}</code></dd>
              </dl>
              <p id={confirmTextId} className="conn-note">
                Calls using this credential will be refused; the other credentials on this connection are unchanged; the connector stays enabled.
              </p>
              <div className="conn-actions">
                <Button variant="secondary" onClick={() => closeConfirmation('trigger')}>Cancel</Button>
                <Button variant="danger" icon={<ShieldOff size={16} />} disabled={busy} onClick={confirmRevoke}>Yes, revoke this credential</Button>
              </div>
            </section>
          )}
          {!mayRegenerate && (
            <p className="conn-note">
              {REGENERATE_ADMIN_ONLY}. Until that changes, replace a lost credential by connecting a new
              agent and revoking this credential.
            </p>
          )}
        </div>
      </details>

      <details className="conn-tier2-section" open={initialAlertFocus || undefined}>
        <summary className="conn-tier2-summary">
          <span className="conn-tier2-summary-head">
            <ChevronRight size={16} className="conn-tier2-chevron" aria-hidden="true" />
            <span className="conn-tier2-title">Sub-Agents, Budgets &amp; Lifecycle</span>
          </span>
          <span className="conn-tier2-meta">Minted agents, holds &amp; connector retirement</span>
        </summary>
        <div className="conn-tier2-body">
          <section className="conn-adv-section" aria-labelledby={`conn-adv-agents-${pid}`}>
            <h3 id={`conn-adv-agents-${pid}`}>Agents minted beneath it</h3>
            {agentError && <p role="alert" className="conn-error">{agentError}</p>}
            {connection.agents.length === 0 ? (
              <p className="conn-note">None. Agents appear here when this connection mints one for a task.</p>
            ) : (
              <ul className="conn-agents">
                {connection.agents.map((agent) => (
                  <li key={agent.id} className="conn-agent">
                    <span className="conn-agent-handle">{agent.displayName || agent.handle}</span>
                    <span className="conn-agent-meta">
                      {agent.terminatedAt ? 'terminated' : agent.status}
                      {agent.boundTaskId ? ` · bound to task ${agent.boundTaskId.slice(0, 8)}` : ' · not task-bound'}
                      {agent.mintedUnderWarrantId ? ' · minted under a warrant' : ''}
                    </span>
                    {!agent.terminatedAt && agent.status === 'active' && <Button variant="danger" size="compact"
                      disabled={agentBusy !== null || !agent.credentials.some(c => c.state === 'live' || c.state === 'graced')}
                      title={agentBusy !== null ? 'Revocation is already in progress.' : !agent.credentials.some(c => c.state === 'live' || c.state === 'graced') ? 'This agent holds no active credentials to revoke.' : undefined}
                      onClick={() => void revokeAgent(agent)}>Revoke agent credentials</Button>}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <p className="conn-note">
            Temporary safety pauses live under Hold on the card header; Account spending limits and hold enrolment sit in Budgets &amp; holds below.
          </p>

          <section className="conn-adv-section" aria-labelledby={`conn-adv-device-${pid}`}>
            <h3 id={`conn-adv-device-${pid}`}>Device &amp; hostname</h3>
            {connection.verifiedDevice && (
              <DeviceBindingPanel
                connectorPrincipalId={connection.principalId}
                serviceStatus={connection.service.status}
                verifiedDevice={connection.verifiedDevice}
                busy={busy}
                onBusyChange={onBusyChange}
                onChanged={onChanged}
                onNotice={surface}
              />
            )}
            <Button
              variant="secondary"
              size="compact"
              ariaExpanded={deviceOpen}
              ariaControls={`conn-device-panel-${pid}`}
              disabled={busy || editorLocked || connection.status !== 'active'}
              onClick={() => setDeviceOpen(!deviceOpen)}
            >
              Device settings
            </Button>
            {deviceOpen && (
              <div className="conn-device-settings conn-tier2-subpanel" id={`conn-device-panel-${pid}`}>
                <label className="conn-field" htmlFor={`conn-device-${connection.principalId}`}>
                  <span className="conn-field-label">Device name (optional)</span>
                  <input
                    id={`conn-device-${connection.principalId}`}
                    className="form-input"
                    value={deviceDraft}
                    maxLength={128}
                    disabled={busy}
                    placeholder="e.g. Work Laptop (defaults to OS hostname)"
                    onChange={(e) => setDeviceDraft(e.target.value)}
                  />
                </label>
                <label className="conn-check">
                  <input
                    type="checkbox"
                    checked={shareHostnameDraft}
                    disabled={busy}
                    onChange={(e) => setShareHostnameDraft(e.target.checked)}
                  />
                  <span>Allow connector to report OS hostname automatically</span>
                </label>
                <div className="conn-actions">
                  <Button
                    size="compact"
                    disabled={busy}
                    onClick={() => {
                      void (async () => {
                        onBusyChange(true);
                        try {
                          const res = await authenticatedFetch(`${API_BASE}/principals/me/connectors/${connection.principalId}/device`, {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              deviceName: deviceDraft.trim() || null,
                              shareOsHostname: shareHostnameDraft,
                            }),
                          });
                          const data = await res.json().catch(() => ({}));
                          if (!res.ok) {
                            surface('error', data.error || data.message || 'Could not update device settings');
                            return;
                          }
                          surface('notice', 'Device settings saved');
                          setDeviceOpen(false);
                          await onChanged();
                        } finally {
                          onBusyChange(false);
                        }
                      })();
                    }}
                  >
                    Save device
                  </Button>
                  {connection.deviceName && (
                    <Button
                      variant="secondary"
                      size="compact"
                      disabled={busy}
                      onClick={() => {
                        void (async () => {
                          onBusyChange(true);
                          try {
                            const res = await authenticatedFetch(`${API_BASE}/principals/me/connectors/${connection.principalId}/device`, {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ deviceName: null }),
                            });
                            if (!res.ok) {
                              surface('error', 'Could not reset device name');
                              return;
                            }
                            setDeviceDraft('');
                            surface('notice', 'Reset device name to OS hostname');
                            setDeviceOpen(false);
                            await onChanged();
                          } finally {
                            onBusyChange(false);
                          }
                        })();
                      }}
                    >
                      Reset to OS hostname
                    </Button>
                  )}
                </div>
              </div>
            )}
          </section>

          {connection.status === 'active' && connection.service.status !== 'retired' && (
            <section className="conn-adv-section" aria-labelledby={`conn-adv-alerts-${pid}`}>
              <h3 id={`conn-adv-alerts-${pid}`}>Stale telemetry alerts</h3>
              <p className="conn-note">
                {connection.staleAlertMuted
                  ? 'Stale telemetry alerts are muted for this connection. Credential expiry alerts still surface in your Action Center.'
                  : 'Mute stale telemetry alerts if this connection is intentionally idle between runs. Credential expiry alerts stay enabled.'}
              </p>
              <Button
                variant="secondary"
                size="compact"
                disabled={busy}
                onClick={() => {
                  const nextMuted = !Boolean(connection.staleAlertMuted);
                  void (async () => {
                    onBusyChange(true);
                    try {
                      const res = await authenticatedFetch(`${API_BASE}/principals/me/connectors/${connection.principalId}/alerts`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ staleAlertMuted: nextMuted }),
                      });
                      const data = await res.json().catch(() => ({}));
                      if (!res.ok || data.success === false) {
                        surface('error', data.message || data.error || 'Could not update stale alert setting');
                        return;
                      }
                      surface('notice', nextMuted ? 'Muted stale telemetry alerts for this connection.' : 'Unmuted stale telemetry alerts for this connection.');
                      await onChanged();
                    } catch {
                      surface('error', 'Could not reach the board.');
                    } finally {
                      onBusyChange(false);
                    }
                  })();
                }}
              >
                {connection.staleAlertMuted ? 'Unmute stale telemetry alerts' : 'Mute stale telemetry alerts'}
              </Button>
            </section>
          )}

          {connection.connectorOrigin === 'registry' && connection.service.status !== 'retired' && (
            <section className="conn-adv-section" aria-labelledby={`conn-adv-retire-${pid}`}>
              <h3 id={`conn-adv-retire-${pid}`}>Retire connector</h3>
              <p className="conn-note">
                Retiring disables this connector permanently, revokes its credentials, and clears any decision wake flag.
              </p>
              {!confirmingRetire ? (
                <Button variant="danger" size="compact" disabled={busy} onClick={() => setConfirmingRetire(true)}>
                  Retire connector
                </Button>
              ) : (
                <div className="conn-confirm" role="alertdialog" aria-labelledby={`conn-retire-title-${pid}`}>
                  <h4 id={`conn-retire-title-${pid}`} className="conn-confirm-title">
                    Retire {connection.service.name}?
                  </h4>
                  <div className="conn-actions">
                    <Button variant="secondary" disabled={busy} onClick={() => setConfirmingRetire(false)}>Cancel</Button>
                    <Button variant="danger" disabled={busy} onClick={() => { setConfirmingRetire(false); void onRetireConnector(); }}>
                      Yes, retire connector
                    </Button>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </details>
    </div>
  );
};
