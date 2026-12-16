import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Loader2, Plug, ShieldCheck } from 'lucide-react';
import { Button } from '../Button';
import { ConfirmationModal } from '../ConfirmationModal';
import { authenticatedFetch } from '../../utils/auth';
import { useMyPrincipal } from '../../hooks/usePrincipals';
import {
  ClientDistributionStatus,
  CONNECTION_TEMPLATES, ConnectionTemplate, OnboardingPack, PairingComputerOs,
  SCOPE_DISCLOSURE_LABEL, ONE_TIME_TOKEN_CLOSE_WARNING, UNPAIRED_CLOSE_REMINDER,
  chosenAuthoritySentence, connectableScopes, connectorDescriptorFor, defaultAuthoritySentence,
  defaultScopesFor, detectDefaultComputerOs, harnessAuthoritySentence, harnessDelegationWarning,
  harnessScopesMissing, holdsRoot, installLineFor, installNoteFor, isHarnessTemplate,
  lostCredentialRecovery, recommendedScopesFor, resolveActiveBoardOrigin, scopeCeilingFor, servablePlatformForOs,
  connectionRefusalMessage, slugForName, slugIsLegal, slugRefusal,
} from '../../types/connections';
import {
  AGENT_FIRST_HEADER, INSTALLER_TOKEN_RULE, ManualReason, VERIFIER_SEAT_HINT, WHERE,
  confirmationSwitchedOffNote, manualSetupHeader, pairingFallbackNote, pairingUnavailableReason,
  setupPlaceFor,
} from '../../types/connectionSteps';
import { BootstrapPane } from './BootstrapPane';
import { PairingSetupPane, PairingSetupData } from './PairingSetupPane';
import { ScopeNarrowing } from './ScopeNarrowing';
import { SetupStep } from './StepWhere';
import './connections.css';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

/**
 * The three-step "Connect your agent" wizard (owner design record 99d6b0ad
 * §3.1 and decision 1).
 *
 *   1. What is it for?  — a template: transport class, bootstrap tab, kind.
 *   2. Name it.
 *   3. Bootstrap pane — the one-time pack, one tab per harness.
 *
 * WHAT IT CALLS, AND WHY THAT ONE. Registration and the first credential are a
 * SINGLE act on the existing self-service route: `POST /services` with
 * `kind: 'connector'` and `issueCredential`. That route is the §7.4 sentence in
 * code — "CONNECTOR packs return in the Connector-creation response" — it is
 * login-session-only, it refuses any scope outside the session's own effective
 * set (§5.2 rule 1, `ISSUE_EXCEEDS_SESSION`), and it refuses an owner other
 * than the caller unless the caller is root (`OWNER_OUT_OF_SUBTREE`). The
 * wizard therefore adds NO authority: everything it can do, the person could
 * already do with the same session against the same route.
 *
 * DECISION 1. The default authority is everything the person may delegate. The
 * wizard reads that set from the board itself (`GET /principals/me` answers
 * `delegableScopes` per authentication kind) and pre-selects ALL of it — the
 * one-sentence summary says so — with *narrow it* revealing the same scopes
 * editor the Advanced tab uses. The template's working set stays on screen as a
 * one-click RECOMMENDATION and is never applied on its own.
 *
 * THE ADMINISTRATOR ARM (card 6e25ae48). For `admin` and `orchestrator` — the
 * two roles a fresh deployment can possibly be administered by — the session's
 * own set is exactly `['root']`, and `root` is the one scope credential
 * issuance refuses outright (§5.2 rule 2 / AZ-18). Read literally against the
 * session's OWN scopes, decision 1 named a credential the board will never
 * mint, so the headline day-one flow returned HTTP 500 to the only person who
 * could run it. What the wizard offers such a session is therefore the SERVER's
 * delegable set, never the caller's own.
 *
 * WHY THERE IS NO SECOND ARM ANY MORE (owner ruling 2026-09-07, card
 * `07d09eaf`). Declared amendment UX-A1 briefly made an administrator's default
 * the step-1 template's working set. A credential carrying only that set could
 * not bootstrap — `relayhall_brief_compile {session: true}` then needed
 * `principals:read` and no template names it — so the flow ended in a 403
 * instead of a 500. The owner ruled the default: every session, every template,
 * starts from the full delegable catalogue and narrows from there. (Card
 * 1118fefa later made the session brief a self-identity read, so a narrower set
 * bootstraps as well; the default is unchanged.) The rule and the copy both
 * live in `types/connections`, so this file chooses nothing.
 *
 * THE HARNESS TEMPLATES (E462 slice S1, universal harness connector design v1.5
 * sections 3.1 and 9). Claude Code, Codex, VS Code and Antigravity make ONE
 * `any`-pinned token with the harness scope set and register their connector
 * WITH its first descriptor (telemetry tier and product), published in the same
 * call, so the wake and the telemetry have the one published service they need.
 * For these the ceiling is the harness set rather than everything the person
 * may delegate (see `scopeCeilingFor`), the authority sentence says so, and step
 * 3 leads with the install line. Every other template is exactly as before.
 *
 * E462 S2: when the session cannot delegate part of the harness set, the
 * wizard says WHICH scopes the token will lack (`harnessDelegationWarning`),
 * instead of counting a cut-down ceiling as if it were the whole set. The
 * warning waits for the principal to load, so "reading what you can do" is
 * never shown as "you can pass on nothing".
 *
 * THE PACK IS NEVER FETCHED AGAIN. It is not stored server-side (§7.4), so step
 * 3 holds the only copy there will ever be, in this page, until it is closed.
 *
 * THE AGENT-FIRST PATH NEEDS DEVICE CONFIRMATION (card 008d6ef1; design D-5,
 * Verifier K3). The pairing arm is offered only when a signed client is
 * served for the chosen computer AND "Confirm each new device" is on
 * (`GET /connectors/pairing/policy`): with it off, the code alone would release
 * a token, and the code sits in the agent's chat. The policy is read again
 * when the computer asks, so the wizard also reads `confirmNewDevice` from the
 * reservation answer; if that says off (or says nothing), the code is
 * cancelled, never shown, and step 3 is the manual path.
 */

export interface ConnectAgentWizardProps {
  /** Called after a connection is created, so a list can refresh. */
  onCreated?: () => void;
  /** Called when the person leaves the wizard. */
  onClose?: () => void;
}

type Step = 1 | 2 | 3;

export const ConnectAgentWizard: React.FC<ConnectAgentWizardProps> = ({ onCreated, onClose }) => {
  const { scopes, delegableScopes, loading: principalLoading } = useMyPrincipal();
  const [step, setStep] = useState<Step>(1);
  const [template, setTemplate] = useState<ConnectionTemplate | null>(null);
  const [narrowing, setNarrowing] = useState(false);
  const [chosenScopes, setChosenScopes] = useState<string[]>([]);
  /**
   * Whether the person has actually EDITED the selection — not merely opened
   * the disclosure. Opening *narrow it* used to be what stopped the default
   * from tracking the session, so someone who opened it while
   * "Reading what you can do…" was still on screen ended up with every box
   * unchecked under a sentence promising the opposite, and a create call
   * carrying an empty scope set that the board refuses with 422.
   */
  const [scopesEdited, setScopesEdited] = useState(false);
  const [name, setName] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [shareOsHostname, setShareOsHostname] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pack, setPack] = useState<OnboardingPack | null>(null);
  const [computerOs, setComputerOs] = useState<PairingComputerOs>(() => detectDefaultComputerOs());
  const [manualSetup, setManualSetup] = useState(false);
  const [automationChoice, setAutomationChoice] = useState<boolean | null>(null);
  const [clientStatus, setClientStatus] = useState<ClientDistributionStatus | null>(null);
  const [clientLoading, setClientLoading] = useState(true);
  const [pairingState, setPairingState] = useState<PairingSetupData | null>(null);
  const [pairingConnected, setPairingConnected] = useState(false);
  const [manualSecretShown, setManualSecretShown] = useState(false);
  const [closeGuard, setCloseGuard] = useState<'token' | 'unpaired' | null>(null);
  const [discardingDraft, setDiscardingDraft] = useState(false);
  /** "Confirm each new device", as the board answered; null while unread or unreadable. */
  const [confirmNewDevice, setConfirmNewDevice] = useState<boolean | null>(null);
  const [policyLoading, setPolicyLoading] = useState(true);
  /** Why step 3 is the manual path, fixed when the connection is created. */
  const [manualReason, setManualReason] = useState<ManualReason | null>(null);
  /** K3: the reservation answer said confirmation is off; was the code cancelled? */
  const [switchedOff, setSwitchedOff] = useState<null | { cancelled: boolean }>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE}/connectors/client/status`);
        if (!res.ok) {
          if (active) setClientStatus({ configured: false, instanceKeyFingerprint: null, platforms: [] });
          return;
        }
        const data = await res.json().catch(() => null);
        if (active) {
          if (data && typeof data === 'object' && Array.isArray(data.platforms)) {
            setClientStatus(data as ClientDistributionStatus);
          } else {
            setClientStatus({ configured: false, instanceKeyFingerprint: null, platforms: [] });
          }
        }
      } catch {
        if (active) setClientStatus({ configured: false, instanceKeyFingerprint: null, platforms: [] });
      } finally {
        if (active) setClientLoading(false);
      }
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await authenticatedFetch(`${API_BASE}/connectors/pairing/policy`);
        const data = res.ok ? await res.json().catch(() => null) : null;
        const value = data?.policy?.confirmNewDevice;
        if (active) setConfirmNewDevice(typeof value === 'boolean' ? value : null);
      } catch {
        if (active) setConfirmNewDevice(null);
      } finally {
        if (active) setPolicyLoading(false);
      }
    })();
    return () => { active = false; };
  }, []);

  /** Whether this session holds the sentinel it can never pass on. */
  const sessionHoldsRoot = useMemo(() => holdsRoot(scopes), [scopes]);

  /** What the session may DELEGATE: never the caller's literal `root` — see
   *  `connectableScopes`. */
  const connectable = useMemo(
    () => connectableScopes(scopes, delegableScopes),
    [scopes, delegableScopes],
  );

  /** What THIS connection may be given: the ceiling, the menu and the default's
   *  source. For a harness template it is the harness set (E462 S1), cut down to
   *  what the session may delegate; for every other template it is the whole
   *  delegable set, which is decision 1. */
  const available = useMemo(
    () => scopeCeilingFor(template, connectable),
    [template, connectable],
  );
  const harness = isHarnessTemplate(template);
  const pairingPlatform = useMemo(
    () => (harness && clientStatus?.configured ? servablePlatformForOs(computerOs, clientStatus.platforms) : null),
    [harness, clientStatus, computerOs],
  );
  const unavailableReason = pairingUnavailableReason({
    harness,
    manualSetup,
    clientStatus,
    platformServable: Boolean(pairingPlatform),
    confirmNewDevice,
    os: computerOs,
  });
  const usesPairingPath = Boolean(
    harness && unavailableReason === null && pairingPlatform && clientStatus?.instanceKeyFingerprint && template?.harness,
  );
  const usesExchangeBootstrapPath = Boolean(
    harness && !manualSetup && confirmNewDevice === true && unavailableReason === 'no-signing-key' && template?.harness,
  );
  const usesOnboardingCodePath = usesPairingPath || usesExchangeBootstrapPath;
  const fallbackNote = harness && !clientLoading && !policyLoading && unavailableReason
    ? pairingFallbackNote(unavailableReason, computerOs)
    : null;
  const automationMarked = automationChoice ?? !usesOnboardingCodePath;
  /** The harness scopes this session cannot pass on, named (E462 S2). */
  const harnessMissing = useMemo(
    () => (harness && !principalLoading ? harnessScopesMissing(connectable) : []),
    [harness, principalLoading, connectable],
  );
  const delegationWarning = harnessDelegationWarning(harnessMissing);

  /** Choosing a template keeps the person's edits unless the CEILING changes
   *  kind (harness set <-> whole delegable set): a selection made against one
   *  menu is not carried onto another, because it could name scopes the new
   *  ceiling does not offer. Harness to harness keeps it, the menu is identical. */
  const selectTemplate = (candidate: ConnectionTemplate) => {
    if (isHarnessTemplate(candidate) !== harness) setScopesEdited(false);
    setAutomationChoice(null);
    setTemplate(candidate);
  };

  useEffect(() => {
    // Decision 1: everything you may delegate, selected by default, every time
    // the ceiling resolves — and it keeps tracking a LATE answer until the
    // person has edited the selection themselves. The gate is "have they chosen
    // something?", never "have they opened the panel?".
    //
    // The 2026-09-07 ruling in one line: for the ordinary templates the default
    // does not depend on what the connection is for, so changing the step-1
    // choice cannot silently rewrite an authority the person has already read.
    // A HARNESS template is the one named exception (design v1.5 section 3.1):
    // its token is the harness set, and the authority sentence on screen says
    // so the moment the choice is made.
    if (!scopesEdited) setChosenScopes(defaultScopesFor(available));
  }, [available, scopesEdited]);

  /** Every path that changes the selection goes through here, so the flag
   *  cannot be set by one control and missed by another. */
  const chooseScopes = (next: string[]) => {
    setScopesEdited(true);
    setChosenScopes(next);
  };

  const slug = slugForName(name);
  const nameIsUsable = name.trim().length > 0 && slugIsLegal(slug);

  const handleCloseRequest = useCallback(() => {
    if (step === 3 && (pack || manualSecretShown)) {
      setCloseGuard('token');
      return;
    }
    if (step === 3 && pairingState && !pairingConnected) {
      setCloseGuard('unpaired');
      return;
    }
    onClose?.();
  }, [step, pack, manualSecretShown, pairingState, pairingConnected, onClose]);

  useEffect(() => {
    if (step !== 3 || !onClose || closeGuard !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      handleCloseRequest();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [step, onClose, closeGuard, handleCloseRequest]);

  const activeBoardOrigin = resolveActiveBoardOrigin();

  const discardUnpairedDraftAndClose = async () => {
    const pid = pairingState?.connectorPrincipalId;
    if (!pid) {
      setCloseGuard(null);
      onClose?.();
      return;
    }
    setDiscardingDraft(true);
    try {
      await authenticatedFetch(`${API_BASE}/connectors/${pid}/pairing`, { method: 'DELETE' }).catch(() => null);
      await authenticatedFetch(`${API_BASE}/principals/me/connectors/${pid}/retire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }).catch(() => null);
      setPairingState(null);
      setCloseGuard(null);
      onCreated?.();
      onClose?.();
    } finally {
      setDiscardingDraft(false);
    }
  };

  const create = async () => {
    if (!template || !nameIsUsable) return;
    setSubmitting(true);
    setError(null);
    const filteredScopes = chosenScopes.filter((scope) => available.includes(scope));
    try {
      const descriptor = connectorDescriptorFor(template);
      if (usesOnboardingCodePath && template.harness) {
        const regRes = await authenticatedFetch(`${API_BASE}/services`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            slug,
            name: name.trim(),
            description: template.registrationText,
            kind: 'connector',
            automationMarked,
            creationFlow: 'pairing',
            ...(descriptor ? { descriptor } : {}),
            ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
            ...(!shareOsHostname ? { shareOsHostname: false } : {}),
          }),
        });
        const regData = await regRes.json().catch(() => ({}));
        if (!regRes.ok) {
          setError(connectionRefusalMessage(regRes.status, regData, name.trim()));
          return;
        }
        const connectorPrincipalId = String(
          regData?.connectorPrincipalId ?? regData?.service?.principalId ?? regData?.service?.id ?? '',
        );
        if (!connectorPrincipalId) {
          setError('The connection was registered, but the board did not return its pairing handle. Check My connections to pair it.');
          onCreated?.();
          return;
        }
        const pairRes = await authenticatedFetch(`${API_BASE}/connectors/${connectorPrincipalId}/pairing`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scopes: filteredScopes,
            transport: template.transport,
            label: name.trim().slice(0, 128),
            automationMarked,
          }),
        });
        const pairData = await pairRes.json().catch(() => ({}));
        if (!pairRes.ok || !pairData?.reservation) {
          setError(
            pairData?.message
              ? `${pairData.message} Check My connections to start a new pairing code.`
              : 'The connection was registered, but starting a pairing code failed. Check My connections to pair it.',
          );
          onCreated?.();
          return;
        }
        if (pairData.reservation.confirmNewDevice !== true) {
          // K3: confirmation is read again at exchange, and this answer says
          // it is off (or does not say). The code alone would then release the
          // token, so it is cancelled and never shown; step 3 is the manual path.
          const cancel = await authenticatedFetch(
            `${API_BASE}/connectors/${connectorPrincipalId}/pairing/${String(pairData.reservation.id)}`,
            { method: 'DELETE' },
          ).catch(() => null);
          setSwitchedOff({ cancelled: Boolean(cancel?.ok) });
          setStep(3);
          onCreated?.();
          return;
        }
        setPairingState({
          connectorPrincipalId,
          connectorName: name.trim(),
          slug,
          harness: template.harness.key,
          harnessLabel: template.label,
          platform: pairingPlatform?.platform ?? null,
          archiveFilename: pairingPlatform?.archiveFilename ?? null,
          archiveSha256: pairingPlatform?.archiveSha256 ?? null,
          sourceDigest: pairingPlatform?.sourceDigest ?? null,
          instanceKeyFingerprint: clientStatus?.instanceKeyFingerprint ?? null,
          trustRoot: pairingPlatform?.signerKind === 'publisher' || pairingPlatform?.signerKind === 'instance'
            ? pairingPlatform.signerKind : null,
          os: computerOs,
          unavailableReason,
          reservationId: String(pairData.reservation.id),
          pairingCode: String(pairData.reservation.pairingCode),
          expiresAt: String(pairData.reservation.expiresAt),
          scopes: filteredScopes,
          transport: template.transport,
        });
        setPairingConnected(false);
        setManualSecretShown(false);
        setStep(3);
        onCreated?.();
        return;
      }

      // Path B (token shown once): non-harness templates, "Set up by hand instead", or when no signed bundle is served.
      const response = await authenticatedFetch(`${API_BASE}/services`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug,
          name: name.trim(),
          description: template.registrationText,
          kind: 'connector',
          automationMarked,
          creationFlow: 'token',
          ...(descriptor ? { descriptor } : {}),
          ...(deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
          ...(!shareOsHostname ? { shareOsHostname: false } : {}),
          issueCredential: {
            scopes: filteredScopes,
            label: name.trim().slice(0, 128),
            transport: template.transport,
          },
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(connectionRefusalMessage(response.status, data, name.trim()));
        return;
      }
      if (!data?.onboarding) {
        setError(`The connection was registered but the board returned no setup pack. To recover, ${lostCredentialRecovery(scopes)}.`);
        onCreated?.();
        return;
      }
      setPack(data.onboarding as OnboardingPack);
      setManualReason(unavailableReason ?? 'by-hand');
      setStep(3);
      onCreated?.();
    } catch {
      setError(`Could not confirm whether the connection was created. Check My connections before trying again — if it is there, ${usesPairingPath ? 'start a pairing code there' : `its credential was shown only in the reply that was lost, so ${lostCredentialRecovery(scopes)}`}.`);
      onCreated?.();
    } finally {
      setSubmitting(false);
    }
  };

  const authoritySentence = harness
    ? harnessAuthoritySentence(narrowing ? chosenScopes.length : available.length)
    : narrowing
      ? chosenAuthoritySentence(chosenScopes.length, available.length, sessionHoldsRoot)
      : defaultAuthoritySentence(sessionHoldsRoot);

  return (
    <section className="conn-wizard" aria-labelledby="conn-wizard-heading">
      <header className="conn-wizard-head">
        <h2 id="conn-wizard-heading"><Plug aria-hidden="true" /> Connect your agent</h2>
        <p className="conn-wizard-step" aria-live="polite">Step {step} of 3</p>
      </header>

      {error && <div className="conn-error" role="alert">{error}</div>}

      {step === 1 && (
        <div className="conn-step">
          <h3 className="conn-step-title">What is it for?</h3>
          {/* A radiogroup, deliberately NOT a list: putting role="radiogroup"
              on a <ul> strips the implicit list role from the element, and its
              <li> children are then orphaned items with no owning list — which
              is exactly what the a11y suite caught. Divs carry the layout. */}
          <div className="conn-templates" role="radiogroup" aria-label="What the connection is for">
            {CONNECTION_TEMPLATES.map((candidate) => {
              const unavailable = Boolean(candidate.unavailableReason);
              const selected = template?.key === candidate.key;
              return (
                <div key={candidate.key} className="conn-template">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-disabled={unavailable || undefined}
                    disabled={unavailable}
                    className={selected ? 'conn-template-btn conn-template-btn--on' : 'conn-template-btn'}
                    onClick={() => selectTemplate(candidate)}
                  >
                    <span className="conn-template-label">{candidate.label}</span>
                    <span className="conn-template-blurb">{candidate.blurb}</span>
                    {unavailable
                      ? <span className="conn-template-note">{candidate.unavailableReason}</span>
                      : <span className="conn-template-note">Transport: {candidate.transport}</span>}
                  </button>
                </div>
              );
            })}
          </div>

          {harness && (
            <div className="conn-fieldset" data-testid="computer-os-picker">
              <h4 className="conn-field-label">Which computer is this for?</h4>
              <div className="conn-templates" role="radiogroup" aria-label="Which computer is this for?">
                {([
                  { key: 'windows', label: 'Windows' },
                  { key: 'macos', label: 'macOS' },
                  { key: 'linux', label: 'Linux' },
                ] as Array<{ key: PairingComputerOs; label: string }>).map((opt) => (
                  <div key={opt.key} className="conn-template">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={computerOs === opt.key}
                      className={computerOs === opt.key ? 'conn-template-btn conn-template-btn--on' : 'conn-template-btn'}
                      onClick={() => setComputerOs(opt.key)}
                    >
                      <span className="conn-template-label">{opt.label}</span>
                    </button>
                  </div>
                ))}
              </div>
              <div className="conn-actions">
                <button
                  id="conn-manual-setup"
                  type="button"
                  role="switch"
                  aria-checked={manualSetup}
                  className={manualSetup ? 'conn-scope conn-scope--on' : 'conn-scope'}
                  onClick={() => setManualSetup((prev) => !prev)}
                >
                  Set up by hand instead (show a one-time token)
                </button>
              </div>
              {fallbackNote && (
                <p className="conn-note" data-testid="pairing-fallback-note">{fallbackNote}</p>
              )}
            </div>
          )}

          <div className="conn-authority">
            <p className="conn-authority-line">
              <ShieldCheck size={16} aria-hidden="true" />
              <span>{authoritySentence}</span>
              {!narrowing && (
                <button type="button" className="conn-linkbtn" onClick={() => setNarrowing(true)}>
                  {SCOPE_DISCLOSURE_LABEL}
                </button>
              )}
            </p>
            {harness && (
              <p className="conn-note" data-testid="verifier-seat-hint">{VERIFIER_SEAT_HINT}</p>
            )}
            {delegationWarning && (
              <p className="conn-warn" role="status" data-testid="harness-delegation-warning">
                {delegationWarning}
              </p>
            )}
            {narrowing && (
              <ScopeNarrowing
                available={available}
                selected={chosenScopes}
                onChange={chooseScopes}
                idPrefix="conn-wizard-scope"
                // A harness template's menu IS its recommended set, so the
                // button would offer nothing; every other template keeps it.
                recommended={template && !harness ? recommendedScopesFor(template, available) : undefined}
                recommendedLabel={template && !harness ? `Use the recommended set for ${template.label}` : undefined}
              />
            )}
            {principalLoading && (
              <p className="conn-note"><Loader2 className="conn-spin" aria-hidden="true" /> Reading what you can do…</p>
            )}
          </div>

          <div className="conn-actions">
            {onClose && <Button variant="secondary" onClick={onClose}>Cancel</Button>}
            <Button
              onClick={() => setStep(2)}
              disabled={!template}
              icon={<ArrowRight size={16} />}
            >
              Next
            </Button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="conn-step">
          <h3 className="conn-step-title">Name it</h3>
          <p className="conn-note">
            A name you will recognise in a list — &ldquo;Laptop&rdquo;, &ldquo;CI runner&rdquo;.
          </p>
          <label className="conn-field" htmlFor="conn-name">
            <span className="conn-field-label">Name</span>
            <input
              id="conn-name"
              className="form-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={128}
              autoComplete="off"
            />
          </label>
          {name.trim().length > 0 && slugRefusal(slug) === 'shape' && (
            <p className="conn-warn" role="status">
              That name has no letters or digits the board can turn into an address. Add at least one.
            </p>
          )}
          {name.trim().length > 0 && slugRefusal(slug) === 'reserved' && (
            <p className="conn-warn" role="status">
              &ldquo;{slug}&rdquo; is a name the board keeps for itself. Pick another.
            </p>
          )}
          {nameIsUsable && (
            <p className="conn-note">Board address: <code className="conn-inline-code">{slug}</code></p>
          )}
          <label className="conn-field" htmlFor="conn-device-name">
            <span className="conn-field-label">Device name (optional)</span>
            <input
              id="conn-device-name"
              className="form-input"
              value={deviceName}
              onChange={(event) => setDeviceName(event.target.value)}
              placeholder="e.g. Work Laptop (defaults to OS hostname when connected)"
              maxLength={128}
              autoComplete="off"
            />
          </label>
          <p className="conn-note">
            Advisory display label shown on Sessions &amp; My connections — never used for permissions or identity. An explicit name always overrides OS hostname.
          </p>
          <label className="conn-check">
            <input
              type="checkbox"
              checked={shareOsHostname}
              onChange={(event) => setShareOsHostname(event.target.checked)}
            />
            <span>Allow connector to report OS hostname automatically</span>
          </label>
          <fieldset className="conn-fieldset">
            <legend className="conn-field-label">
              Does a person work through this Connector, or does it run unattended?
            </legend>
            <label className="conn-check">
              <input
                type="radio"
                name="conn-automation-mode"
                value="person"
                checked={!automationMarked}
                onChange={() => setAutomationChoice(false)}
              />
              <span>
                <strong>A person works through it</strong>
                {usesOnboardingCodePath ? ' (suggested for pairing)' : ''} — interactive session where a person oversees its turns.
              </span>
            </label>
            <label className="conn-check">
              <input
                type="radio"
                name="conn-automation-mode"
                value="automation"
                checked={automationMarked}
                onChange={() => setAutomationChoice(true)}
              />
              <span>
                <strong>It runs unattended (Automation Connector)</strong>
                {!usesOnboardingCodePath ? ' (suggested for token setup)' : ''} — runs automated jobs or background steps without a person driving each turn.
              </span>
            </label>
          </fieldset>
          <div className="conn-actions">
            <Button variant="secondary" onClick={() => setStep(1)} icon={<ArrowLeft size={16} />}>Back</Button>
            <Button onClick={create} disabled={!nameIsUsable || submitting}>
              {submitting ? 'Creating…' : 'Create connection'}
            </Button>
          </div>
        </div>
      )}

      {step === 3 && pairingState && (
        <div className="conn-step">
          <h3 className="conn-step-title">Set up {name.trim()}</h3>
          <p className="conn-path-line" data-testid="setup-path-line">
            {pairingState.platform
              ? AGENT_FIRST_HEADER
              : 'Agent-first setup: use your short-lived onboarding code or choose Technical details for manual setup.'}
          </p>
          <PairingSetupPane
            mode="wizard"
            data={pairingState}
            origin={activeBoardOrigin}
            onPairedChange={setPairingConnected}
            onSecretShown={setManualSecretShown}
          />
          <div className="conn-actions">
            <Button onClick={handleCloseRequest}>Done</Button>
          </div>
        </div>
      )}

      {step === 3 && switchedOff && (
        <div className="conn-step">
          <h3 className="conn-step-title">Set up {name.trim()}</h3>
          <p className="conn-path-line" data-testid="setup-path-line">
            {manualSetupHeader('confirmation-switched-off', computerOs)}
          </p>
          <p className="conn-warn" role="alert" data-testid="pairing-switched-off">
            {confirmationSwitchedOffNote(name.trim(), switchedOff.cancelled)}
          </p>
          <div className="conn-bootstrap">
            <SetupStep number={1} title="Make a one-time token" where={WHERE.makeToken(name.trim())} startHere />
            {setupPlaceFor(template, computerOs) === 'harness-windows' && activeBoardOrigin && installLineFor(template, `${activeBoardOrigin}/api`) ? (
              <>
                <SetupStep number={2} title="Run the install line in a terminal" where={WHERE.installLine}>
                  <pre className="conn-install-body" data-testid="install-line">
                    <code>{installLineFor(template, `${activeBoardOrigin}/api`)}</code>
                  </pre>
                </SetupStep>
                <SetupStep number={3} title="Give the installer its token" where={WHERE.installerToken}>
                  <p className="conn-bootstrap-hint">{INSTALLER_TOKEN_RULE}</p>
                </SetupStep>
              </>
            ) : (
              <SetupStep number={2} title="Set up the client" where={WHERE.manualClient} />
            )}
          </div>
          <div className="conn-actions">
            <Button onClick={handleCloseRequest}>Done</Button>
          </div>
        </div>
      )}

      {step === 3 && pack && (
        <div className="conn-step">
          <h3 className="conn-step-title">Set up {name.trim()}</h3>
          <p className="conn-path-line" data-testid="setup-path-line">
            {manualSetupHeader(manualReason ?? 'by-hand', computerOs)}
          </p>
          <BootstrapPane
            mcpConfig={pack.mcpConfig}
            cliEnv={pack.cliEnv}
            bootstrapLine={pack.bootstrapLine}
            bootstrapPrompt={pack.bootstrapPrompt}
            configurationGuidance={pack.configurationGuidance}
            installLine={installLineFor(template, pack.boardEndpoint)}
            installNote={installNoteFor(template)}
            boardEndpoint={pack.boardEndpoint}
            transport={template?.transport ?? 'any'}
            initialTab={template?.defaultTab}
            place={setupPlaceFor(template, computerOs)}
            carriesSecret
            recovery={lostCredentialRecovery(scopes)}
          />
          <div className="conn-actions">
            <Button onClick={handleCloseRequest}>Done</Button>
          </div>
        </div>
      )}

      {closeGuard === 'token' && (
        <ConfirmationModal
          title="Did you save the token before exiting?"
          message={ONE_TIME_TOKEN_CLOSE_WARNING}
          cancelLabel="Go back"
          confirmLabel="I saved it, close"
          onCancel={() => setCloseGuard(null)}
          onConfirm={() => {
            setCloseGuard(null);
            onClose?.();
          }}
        />
      )}

      {closeGuard === 'unpaired' && (
        <ConfirmationModal
          title="Your computer has not connected yet"
          message={(
            <>
              <p>{UNPAIRED_CLOSE_REMINDER}</p>
              <div className="conn-actions">
                <Button
                  variant="secondary"
                  size="compact"
                  disabled={discardingDraft}
                  onClick={() => { void discardUnpairedDraftAndClose(); }}
                >
                  {discardingDraft ? 'Discarding draft…' : 'Discard draft & close'}
                </Button>
              </div>
            </>
          )}
          cancelLabel="Stay here"
          confirmLabel="Close anyway"
          onCancel={() => { if (!discardingDraft) setCloseGuard(null); }}
          onConfirm={() => {
            if (discardingDraft) return;
            setCloseGuard(null);
            onClose?.();
          }}
        />
      )}
    </section>
  );
};
