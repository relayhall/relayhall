import React, { useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Copy, Download, Square, Upload } from 'lucide-react';
import { Button } from '../Button';
import { OpenInAccessMapLink } from '../accessMap/OpenInAccessMapLink';
import { StepUpDialog } from '../access/StepUpDialog';
import {
  DEFAULT_CONNECTOR_HOST_ONLY_LABEL, DEFAULT_KNOWLEDGE_CONNECTOR_SLUG,
  KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION, KNOWLEDGE_SOURCE_REGISTER_STEP_UP_ACTION,
  LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION, RegistrationRequestError,
  fetchRegistrationsView, fetchReturnBundle, fetchServiceRevision, normalizeFingerprint, previewBundle,
  publishKnowledgeSourceDescriptor, registerKnowledgeSource, replaceEndpointCertificate, updateKnowledgeSourceOwnerPlane,
  type BundlePreview, type DefaultConnectorStatus, type DefaultConnectorView, type LifecycleWritePreviewResult,
  type RegistrationState, type ReturnBundle,
} from '../../utils/knowledgeSourceRegistrationApi';
import { PublishDescriptorDialog } from './PublishDescriptorDialog';
import './KnowledgeSourceRegistrationPanel.css';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The step-up the registration is waiting on, and the act it unlocks. */
interface PendingStepUp { fingerprint: string; description: string; advertised?: Array<'password' | 'sso'> }

/** A refusal in words: the code the board named and its own sentence. */
function refusalText(error: unknown): string {
  if (error instanceof RegistrationRequestError) return `Refused (${error.code}): ${error.message}`;
  return 'The request could not be sent. Try again.';
}

/** Offer the return bundle as a file the browser saves. */
function downloadJson(name: string, value: unknown): void {
  const blob = new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/**
 * ONE REGISTERED SOURCE: its state, honestly. The fingerprint as it was
 * confirmed, what a search of it answers now, the operator's step by NAME
 * (never a value), the return bundle to hand back to the installer, and the
 * grant its readers need, made on Access grants (a root-only route: "An
 * operator cannot make it there" is about that route). The page offers no
 * change request for that grant. On the board a grant.rows read filing for a
 * knowledge source is refused ALREADY_HELD for root (the source is already in
 * her set), while an operator without a covering selector can file it and it
 * is pending (knowledgeSourceRegistrationLive pins both answers).
 */
/** A date as the page shows it: minutes, UTC. */
function utcMinute(value: string): string {
  return `${new Date(value).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * "REPLACE ENDPOINT CERTIFICATE" (D1-d, owner ruling E500), for a PINNED source
 * only. The administrator pastes the new certificate the installer staged and
 * types the fingerprint the installer's console shows, then confirms it is
 * them (a single-use step-up bound to that fingerprint). The board recomputes
 * the fingerprint from the certificate and refuses a mismatch; until the act
 * is approved the board keeps trusting the old certificate, so the gateway
 * reloads only after it.
 */
function ReplaceCertificateForm({ state, onReplaced, onMessage }: {
  state: RegistrationState;
  onReplaced: () => Promise<void>;
  onMessage: (text: string, kind: 'status' | 'alert') => void;
}) {
  const idBase = useId();
  const [open, setOpen] = useState(false);
  const [pem, setPem] = useState('');
  const [typed, setTyped] = useState('');
  const [stepUp, setStepUp] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fingerprint = normalizeFingerprint(typed);
  const ready = pem.includes('-----BEGIN CERTIFICATE-----') && fingerprint !== null;

  const replace = (token: string, target: string) => {
    setStepUp(null);
    void (async () => {
      setBusy(true);
      try {
        await replaceEndpointCertificate(state.service.id, {
          certificatePem: pem, confirmedFingerprint: target, expectedCurrentSha256: state.trust?.certificate?.sha256 ?? null, stepUpToken: token,
        });
        setPem('');
        setTyped('');
        setOpen(false);
        await onReplaced();
        onMessage(`The board now trusts the new certificate of ${state.service.name}. Reload the gateway so it presents it.`, 'status');
      } catch (error) {
        onMessage(refusalText(error), 'alert');
      } finally {
        setBusy(false);
      }
    })();
  };

  if (!open) {
    return <div className="ksr-actions">
      <Button size="compact" variant="secondary" onClick={() => setOpen(true)}>Replace endpoint certificate</Button>
    </div>;
  }
  return <><form className="ksr-form" aria-label={`Replace the endpoint certificate of ${state.service.name}`} onSubmit={(event) => {
    event.preventDefault();
    if (!ready || busy || fingerprint === null) return;
    setStepUp(fingerprint);
  }}>
    <h5 className="ksr-subheading">Replace endpoint certificate</h5>
    <p className="ksr-note">Stage the new certificate on the source first, then paste it here. The board keeps trusting the current certificate until you confirm; reload the gateway after that.</p>
    <div className="form-group">
      <label htmlFor={`${idBase}-pem`}>New certificate <span className="ksr-hint">the PEM the installer staged</span></label>
      <textarea id={`${idBase}-pem`} className="form-input ksr-bundle" value={pem} spellCheck={false} onChange={(event) => setPem(event.target.value)} />
    </div>
    <div className="form-group">
      <label htmlFor={`${idBase}-fingerprint`}>Its fingerprint (sha256) <span className="ksr-hint">type it from the installer console</span></label>
      <input id={`${idBase}-fingerprint`} className="form-input ksr-mono" type="text" value={typed} onChange={(event) => setTyped(event.target.value)} />
    </div>
    {typed.trim().length > 0 && fingerprint === null && <p role="alert">That is not a sha256 fingerprint: 64 hex digits, optionally in colon-separated pairs.</p>}
    <div className="ksr-actions">
      <Button type="submit" size="compact" variant="primary" disabled={!ready || busy}>{busy ? 'Replacing…' : 'Replace certificate'}</Button>
      <Button size="compact" variant="secondary" onClick={() => { setOpen(false); setPem(''); setTyped(''); }}>Cancel</Button>
    </div>
  </form>
    {stepUp && <StepUpDialog action={KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION} targetId={stepUp}
      description={`Replace the endpoint certificate of ${state.service.name} with the certificate whose fingerprint you typed.`}
      onToken={(token) => replace(token, stepUp)} onCancel={() => setStepUp(null)} />}
  </>;
}

/**
 * PIN S2 (Option E #3, Q2 A): dry-run digest preview (`?dryRun=true`) and
 * signed-in human deliberate-stop override (step-up bound to the Service id)
 * for descriptor publish and owner-plane updates on a registered source.
 */
function LifecycleStateUpdateForm({ state, onUpdated, onMessage }: {
  state: RegistrationState;
  onUpdated: () => Promise<void>;
  onMessage: (text: string, kind: 'status' | 'alert') => void;
}) {
  const idBase = useId();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<'descriptor' | 'owner-plane'>('descriptor');
  const [jsonText, setJsonText] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewResult, setPreviewResult] = useState<LifecycleWritePreviewResult | null>(null);
  const [refusedDigest, setRefusedDigest] = useState<string | null>(null);
  const [overrideConfirmed, setOverrideConfirmed] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);

  const parsedPayload = (() => {
    if (jsonText.trim().length === 0) return null;
    try {
      const val = JSON.parse(jsonText);
      return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  })();

  const runMutation = async (opts: { dryRun: boolean; allowOverride?: boolean; stepUpToken?: string }) => {
    if (!parsedPayload) return;
    setBusy(true);
    if (!opts.allowOverride) setRefusedDigest(null);
    try {
      const revision = await fetchServiceRevision(state.service.id);
      const outcome = kind === 'descriptor'
        ? await publishKnowledgeSourceDescriptor(state.service.id, {
            descriptor: parsedPayload,
            revision,
            dryRun: opts.dryRun,
            allowUnacceptedLifecycleState: opts.allowOverride,
            stepUpToken: opts.stepUpToken,
          })
        : await updateKnowledgeSourceOwnerPlane(state.service.id, {
            changes: parsedPayload,
            revision,
            dryRun: opts.dryRun,
            allowUnacceptedLifecycleState: opts.allowOverride,
            stepUpToken: opts.stepUpToken,
          });
      if (opts.dryRun) {
        setPreviewResult(outcome);
        onMessage(
          `Dry-run preview computed: ${outcome.lifecycleStateDigest ?? 'no digest'}. Compare it with scripts/lifecycle-state-digest.py on the host.`,
          'status',
        );
      } else {
        setPreviewResult(null);
        setRefusedDigest(null);
        setOverrideConfirmed(false);
        setJsonText('');
        setOpen(false);
        await onUpdated();
        onMessage(
          kind === 'descriptor'
            ? `Published the new descriptor version for ${state.service.name}.`
            : `Updated the owner-plane configuration for ${state.service.name}.`,
          'status',
        );
      }
    } catch (error) {
      if (error instanceof RegistrationRequestError && error.code === 'LIFECYCLE_STATE_NOT_ACCEPTED') {
        setRefusedDigest(error.lifecycleStateDigest ?? null);
      }
      onMessage(refusalText(error), 'alert');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return <div className="ksr-actions">
      <Button size="compact" variant="secondary" onClick={() => setOpen(true)}>
        Preview or update descriptor / owner plane
      </Button>
    </div>;
  }

  return <>
    <form className="ksr-form" aria-label={`Preview or update lifecycle-pinned state of ${state.service.name}`} onSubmit={(event) => {
      event.preventDefault();
      void runMutation({ dryRun: true });
    }}>
      <h5 className="ksr-subheading">Preview or update descriptor / owner plane</h5>
      <p className="ksr-note">Compute the state digest on the host with <span className="ksr-mono">scripts/lifecycle-state-digest.py</span>, then cross-check with Dry-run preview before applying.</p>
      <div className="form-group">
        <label htmlFor={`${idBase}-kind`}>Update kind</label>
        <select id={`${idBase}-kind`} className="form-input" value={kind} onChange={(event) => {
          setKind(event.target.value === 'owner-plane' ? 'owner-plane' : 'descriptor');
          setPreviewResult(null);
          setRefusedDigest(null);
          setOverrideConfirmed(false);
        }}>
          <option value="descriptor">Descriptor publish (PUT /services/:id/descriptor)</option>
          <option value="owner-plane">Owner-plane update (PATCH /services/:id/owner-plane)</option>
        </select>
      </div>
      <div className="form-group">
        <label htmlFor={`${idBase}-payload`}>
          {kind === 'descriptor' ? 'Descriptor JSON' : 'Owner-plane fields JSON'} <span className="ksr-hint">JSON object</span>
        </label>
        <textarea id={`${idBase}-payload`} className="form-input ksr-bundle" value={jsonText} spellCheck={false}
          onChange={(event) => { setJsonText(event.target.value); setPreviewResult(null); setRefusedDigest(null); }} />
      </div>
      {jsonText.trim().length > 0 && !parsedPayload && <p role="alert">Provide a valid JSON object.</p>}
      {previewResult && <dl className="ksr-facts" data-testid="ksr-dryrun-preview">
        <div><dt>Would-be state digest</dt><dd className="ksr-mono">{previewResult.lifecycleStateDigest ?? 'none'}</dd></div>
        <div>
          <dt>Accepted by live pin</dt>
          <dd>
            {previewResult.lifecycleStateAccepted === true
              ? 'Yes — accepted by the host lifecycle exporter'
              : previewResult.lifecycleStateAccepted === false
                ? 'No — stage this digest in acceptedServiceStates on the host before applying'
                : 'Unpinned or exporter pin state not active'}
          </dd>
        </div>
      </dl>}
      {refusedDigest !== null && <div className="ksr-preview">
        <p role="alert" className="ksr-default-warning">
          State <span className="ksr-mono">{refusedDigest}</span> is not in <span className="ksr-mono">acceptedServiceStates</span>. Stage the host-computed digest first, or confirm a deliberate stop below.
        </p>
        <label className="ksr-confirm">
          <input type="checkbox" checked={overrideConfirmed} onChange={(event) => setOverrideConfirmed(event.target.checked)} />
          Deliberate stop: apply this unaccepted state anyway and stop lifecycle snapshot renewals until the host configuration is updated.
        </label>
      </div>}
      <div className="ksr-actions">
        <Button type="submit" size="compact" variant="secondary" disabled={!parsedPayload || busy}>
          {busy ? 'Checking…' : 'Preview digest (dry run)'}
        </Button>
        <Button size="compact" variant="primary" disabled={!parsedPayload || busy}
          onClick={() => void runMutation({ dryRun: false })}>
          Apply update
        </Button>
        {refusedDigest !== null && <Button size="compact" variant="secondary" disabled={!parsedPayload || !overrideConfirmed || busy}
          onClick={() => setStepUpOpen(true)}>
          Override pin with step-up
        </Button>}
        <Button size="compact" variant="secondary" onClick={() => {
          setOpen(false);
          setJsonText('');
          setPreviewResult(null);
          setRefusedDigest(null);
          setOverrideConfirmed(false);
        }}>
          Cancel
        </Button>
      </div>
    </form>
    {stepUpOpen && <StepUpDialog
      action={LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION}
      targetId={state.service.id.toLowerCase()}
      description={`Override the lifecycle state pin on ${state.service.name} (${refusedDigest ?? 'unaccepted state'}) as a deliberate stop.`}
      onToken={(token) => {
        setStepUpOpen(false);
        void runMutation({ dryRun: false, allowOverride: true, stepUpToken: token });
      }}
      onCancel={() => setStepUpOpen(false)}
    />}
  </>;
}

function RegistrationCard({ state, onMessage, onChanged }: {
  state: RegistrationState;
  onMessage: (text: string, kind: 'status' | 'alert') => void;
  onChanged: () => Promise<void>;
}) {
  const headingId = useId();
  const [bundle, setBundle] = useState<ReturnBundle | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const waiting = !state.channel.resolves;
  const pinned = state.trust?.mode === 'pinned';
  const pin = state.trust?.certificate ?? null;

  const withBundle = async (act: (value: ReturnBundle) => Promise<void> | void) => {
    try {
      const value = bundle ?? await fetchReturnBundle(state.service.id);
      setBundle(value);
      await act(value);
    } catch (error) {
      onMessage(refusalText(error), 'alert');
    }
  };

  return <article className="ksr-card" aria-labelledby={headingId}>
    <div className="ksr-card-header">
      <h4 id={headingId} className="ksr-card-title">{state.service.name}</h4>
      <OpenInAccessMapLink nodeId={`service:${state.service.id}`} ariaLabel={`Open in Access map: ${state.service.name}`} />
    </div>
    <dl className="ksr-facts">
      <div><dt>Service id</dt><dd className="ksr-mono">{state.service.id}</dd></div>
      <div><dt>Endpoint</dt><dd className="ksr-mono">{state.endpoints.query ?? 'none'}</dd></div>
      {state.endpoints.allowedNetworks.length > 0 && <div><dt>Allowed networks</dt><dd className="ksr-mono">{state.endpoints.allowedNetworks.join(', ')}</dd></div>}
      <div><dt>Certificate fingerprint (sha256)</dt><dd className="ksr-mono">{state.fingerprint.display}</dd></div>
      <div><dt>Fingerprint confirmed</dt><dd>{state.fingerprint.confirmation === 'checked' ? 'Checked against the installer console' : 'Typed from the installer console'} on {utcMinute(state.fingerprint.confirmedAt)}</dd></div>
      <div><dt>Channel credential reference</dt><dd className="ksr-mono">{state.channel.credentialReference ?? 'none'}</dd></div>
      <div><dt>Endpoint trust</dt><dd>{pinned ? 'Pinned to one certificate' : 'Default trust store'}</dd></div>
      {pinned && pin && <>
        <div><dt>Pinned certificate (sha256)</dt><dd className="ksr-mono">{pin.display}</dd></div>
        <div><dt>Pinned certificate valid</dt><dd>{utcMinute(pin.notBefore)} to {utcMinute(pin.notAfter)}{pin.current ? '' : ' (not valid now: every search of this source is refused)'}</dd></div>
      </>}
      {state.lifecycleExport.configured && state.lifecycleExport.pinMode && <>
        <div><dt>Lifecycle pin mode</dt><dd>{state.lifecycleExport.pinMode} ({state.lifecycleExport.acceptedStateCount ?? 0} accepted)</dd></div>
        <div><dt>Current service state</dt><dd className="ksr-mono">{state.lifecycleExport.currentServiceState ?? 'none'}</dd></div>
        <div><dt>Accepted service states</dt><dd className="ksr-mono">{state.lifecycleExport.acceptedServiceStates?.length ? state.lifecycleExport.acceptedServiceStates.join(', ') : 'none'}</dd></div>
        <div><dt>Last lifecycle renewal</dt><dd>{state.lifecycleExport.lastGoodRenewalAt ? utcMinute(state.lifecycleExport.lastGoodRenewalAt) : 'never'}</dd></div>
        <div><dt>Last lifecycle refusal</dt><dd>{state.lifecycleExport.lastRefusalReason ? `${state.lifecycleExport.lastRefusalReason}${state.lifecycleExport.lastRefusalAt ? ` on ${utcMinute(state.lifecycleExport.lastRefusalAt)}` : ''}` : 'none'}</dd></div>
        <div><dt>Lifecycle stale since</dt><dd>{state.lifecycleExport.staleSinceAt ? utcMinute(state.lifecycleExport.staleSinceAt) : 'none'}</dd></div>
      </>}
    </dl>
    {pinned
      ? <p className="ksr-note">The board trusts exactly this one certificate for this source: no certificate authority, and no other certificate with the same name. It changes only when an administrator replaces it below.</p>
      : <p className="ksr-note">The fingerprint was checked when the bundle was uploaded. The board does not pin it: it reaches this source only through a certificate its default trust store accepts.</p>}

    <section className="ksr-state" aria-label={`Connection state of ${state.service.name}`}>
      {waiting ? <>
        <p className="ksr-state-line"><strong>Waiting for the operator.</strong> Until the step below is done, every search of this source answers <span className="ksr-mono">{state.channel.refusal}</span>.</p>
        <ol className="ksr-steps">
          {state.operatorSteps.map((step) => <li key={step.id}>{step.text}</li>)}
        </ol>
      </> : <>
        <p className="ksr-state-line"><strong>Channel credential in place.</strong> The board finds an entry named <span className="ksr-mono">{state.channel.credentialReference}</span> in its environment, so it now tries this source when someone searches.</p>
        {!pinned && <p className="ksr-note">That is not yet a successful connection. The board trusts only its default certificate store, so the source&apos;s certificate must chain to a public certificate authority for the endpoint&apos;s name. A self-signed or private-authority certificate still fails every search with <span className="ksr-mono">unavailable:transport</span>.</p>}
      </>}
      {!state.lifecycleExport.configured && <p className="ksr-note">The lifecycle exporter is not signing snapshots for this Service yet, so the return bundle carries no lifecycle key. Configure it for this Service id and download the return bundle again.</p>}
    </section>

    <div className="ksr-actions">
      <Button size="compact" variant="secondary" icon={<Download size={16} aria-hidden="true" />}
        onClick={() => void withBundle((value) => { downloadJson(`return-bundle-${state.service.slug}.json`, value); onMessage('Return bundle downloaded. Import it with the installer.', 'status'); })}>
        Download the return bundle
      </Button>
      <Button size="compact" variant="secondary" icon={<Copy size={16} aria-hidden="true" />}
        onClick={() => void withBundle(async (value) => {
          if (!navigator.clipboard) { onMessage('This browser cannot copy here. Use Download instead.', 'alert'); return; }
          await navigator.clipboard.writeText(JSON.stringify(value, null, 2));
          onMessage('Return bundle copied. It holds public keys and ids only.', 'status');
        })}>
        Copy the return bundle
      </Button>
      <Button size="compact" variant="primary" onClick={() => setPublishOpen(true)}>
        {state.service.currentDescriptorVersion !== null
          ? `Publish new descriptor (currently v${state.service.currentDescriptorVersion})`
          : 'Publish new descriptor'}
      </Button>
    </div>

    {pinned && <ReplaceCertificateForm state={state} onReplaced={onChanged} onMessage={onMessage} />}
    <LifecycleStateUpdateForm state={state} onUpdated={onChanged} onMessage={onMessage} />
    {publishOpen && (
      <PublishDescriptorDialog
        serviceId={state.service.id}
        serviceName={state.service.name}
        serviceSlug={state.service.slug}
        currentVersion={state.service.currentDescriptorVersion ?? null}
        onPublished={() => { void onChanged(); }}
        onClose={() => setPublishOpen(false)}
      />
    )}

    <section className="ksr-grants" aria-label={`Grants for ${state.service.name}`}>
      <p className="ksr-note">Each person who searches this source needs <span className="ksr-mono">{state.grantsForApproval.scope}</span> and a read grant on this Service. Root, or an admin or orchestrator signed in to the dashboard, makes the grant on <Link to="/admin/access">Access grants</Link> (resource type service, this Service id, verb read). An operator cannot make it there.</p>
    </section>
  </article>;
}

/** The status pill of the built-in default connector, in words. */
const DEFAULT_CONNECTOR_STATUS_TEXT: Record<DefaultConnectorStatus, string> = {
  available: 'Available to set up',
  'registered-pending-operator': 'Registered — operator steps pending',
  'core-side-ready': 'Core side ready',
  'by-hand': 'Registered by hand',
};

/**
 * THE BUILT-IN DEFAULT KNOWLEDGE CONNECTOR BANNER (owner ruling E543, design
 * amendment F14-DKC-2): RelayBrain's status as the core sees it and its
 * six-step checklist. A step the core can see is ticked when done; a step only
 * the RelayBrain host can observe is never ticked and says so. While it is
 * available, "Use RelayBrain defaults" fills in the slug, and nothing else:
 * the bundle, the allowed network, the fingerprint and the step-up stay the
 * administrator's.
 */
function DefaultConnectorBanner({ connector, offerDefaults, onUseDefaults }: {
  connector: DefaultConnectorView;
  offerDefaults: boolean;
  onUseDefaults: () => void;
}) {
  return <section className="ksr-default" data-testid="ksr-default-connector-banner"
    aria-label={`Default knowledge connector: ${connector.name}`}>
    <h3 className="ksr-subheading">Default knowledge connector — {connector.name} ({connector.slug})</h3>
    <p className="ksr-default-pill">{connector.legacySource?.working ? 'Registered by hand — working' : DEFAULT_CONNECTOR_STATUS_TEXT[connector.status]}</p>
    {connector.legacySource && <p className="ksr-default-legacy" data-testid="ksr-default-legacy">{connector.legacySource.summary}</p>}
    {connector.credentialEntryConflict && <p role="alert" className="ksr-default-warning">An entry named <span className="ksr-mono">{connector.credentialReference}</span> is
      already in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS. Registration will refuse until it is removed; place the bearer only after registration.</p>}
    <ol className="ksr-default-steps">
      {connector.setupSteps.map((step) => <li key={step.id} data-step={step.hostOnly ? 'host-only' : step.done ? 'done' : 'to-do'}>
        {!step.hostOnly && <span className="ksr-default-mark" aria-hidden="true">{step.done ? <Check size={16} /> : <Square size={16} />}</span>}
        {step.title}{step.hostOnly ? ` (${DEFAULT_CONNECTOR_HOST_ONLY_LABEL})` : step.done ? ' (done)' : ' (to do)'}
        : <span className="ksr-mono">{step.command}</span>
        {step.note && <span className="ksr-default-note">{step.note}</span>}
      </li>)}
    </ol>
    {offerDefaults && <div className="ksr-actions">
      <Button size="compact" variant="secondary" onClick={onUseDefaults}>Use {connector.name} defaults (slug: {connector.slug})</Button>
    </div>}
  </section>;
}

/**
 * ADMINISTRATION > SERVICES: REGISTER A KNOWLEDGE SOURCE (card 08792425, member N6;
 * the default-store design's choice C7, "two-way registration, no new
 * credential type").
 *
 * The board decides who sees it: the panel asks `GET
 * /knowledge-source-registrations`, and a session the board refuses (anything
 * but root or an administrator login session) is told so and offered nothing.
 * An administrator pastes or uploads the installer's bundle, compares the
 * fingerprint with the installer's console and ticks that it matches, then
 * confirms it is them (a single-use step-up bound to the fingerprint). The
 * board checks all of it again.
 */
export const KnowledgeSourceRegistrationPanel: React.FC = () => {
  const idBase = useId();
  const [registrations, setRegistrations] = useState<RegistrationState[] | null>(null);
  const [connector, setConnector] = useState<DefaultConnectorView | null>(null);
  // E543: `?connector=relaybrain` (the Sources tab's set-up link) fills in the default connector's slug.
  const connectorAsked = (() => {
    try { return new URLSearchParams(window.location.search).get('connector') === DEFAULT_KNOWLEDGE_CONNECTOR_SLUG; } catch { return false; }
  })();
  const [slug, setSlug] = useState(() => (connectorAsked ? DEFAULT_KNOWLEDGE_CONNECTOR_SLUG : ''));
  const [refused, setRefused] = useState(false);
  const [text, setText] = useState('');
  const [networks, setNetworks] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [stepUp, setStepUp] = useState<PendingStepUp | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  // KA-4 part C: the request for a new source this registration answers,
  // prefilled from the approvals drawer's "Register this source" link.
  const [fulfils, setFulfils] = useState(() => {
    try { return new URLSearchParams(window.location.search).get('fulfils') ?? ''; } catch { return ''; }
  });
  const fulfilsId = fulfils.trim();
  const fulfilsOk = fulfilsId === '' || UUID_PATTERN.test(fulfilsId);

  const load = useCallback(async () => {
    try {
      const view = await fetchRegistrationsView();
      setRegistrations(view.registrations);
      setConnector(view.defaultConnector);
    } catch (error) {
      if (error instanceof RegistrationRequestError && (error.status === 401 || error.status === 403)) { setRefused(true); return; }
      setRegistrations([]);
      setMessage({ kind: 'alert', text: 'The registered knowledge sources could not be loaded.' });
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const preview = text.trim().length > 0 ? previewBundle(text) : null;
  const ready: BundlePreview | null = preview && preview.ok ? preview.preview : null;
  // A fingerprint change is a different certificate: the tick never carries over.
  useEffect(() => { setConfirmed(false); }, [ready?.fingerprint]);
  const allowedNetworks = networks.split(/[\s,]+/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    setText(await file.text());
  };

  const register = (token: string, bundle: BundlePreview) => {
    setStepUp(null);
    void (async () => {
      setBusy(true);
      setMessage(null);
      try {
        const done = await registerKnowledgeSource({
          bundle: bundle.bundle, confirmedFingerprint: bundle.fingerprint, allowedNetworks, stepUpToken: token,
          ...(fulfilsId ? { fulfils: fulfilsId } : {}),
          ...(slug.trim() ? { slug: slug.trim() } : {}),
        });
        setText('');
        setNetworks('');
        setSlug('');
        setConfirmed(false);
        setFulfils('');
        await load();
        const answered = done.fulfils === null ? ''
          : done.fulfils.closed ? ' The request for a new source it answers is now fulfilled.'
            : ` The cited request was not closed (${done.fulfils.code ?? 'refused'}).`;
        setMessage({ kind: 'status', text: `${done.registration.service.name} is registered.${answered} Hand the return bundle to the installer, then do the operator step shown below.` });
      } catch (error) {
        setMessage({ kind: 'alert', text: refusalText(error) });
      } finally {
        setBusy(false);
      }
    })();
  };

  if (refused) {
    return <section className="ksr-panel" aria-label="Knowledge sources">
      <h2 className="ksr-heading">Knowledge sources</h2>
      <p className="ksr-note">Registering a knowledge source is for root or an administrator, signed in to the dashboard.</p>
    </section>;
  }
  if (registrations === null) return <p role="status">Loading the knowledge sources…</p>;

  return <section className="ksr-panel" aria-label="Knowledge sources">
    <h2 className="ksr-heading">Knowledge sources</h2>
    <p className="ksr-note">Register a knowledge source from the bundle its installer printed. The board creates the Service, records its endpoint and the fingerprint you confirm, and gives you a return bundle for the installer. Nothing secret passes through this page.</p>
    {message && <p role={message.kind} className="ksr-message">{message.text}</p>}
    {connector && <DefaultConnectorBanner connector={connector}
      offerDefaults={connector.status === 'available' || connectorAsked}
      onUseDefaults={() => setSlug(connector.slug)} />}

    <form className="ksr-form" onSubmit={(event) => {
      event.preventDefault();
      if (!ready || !confirmed || busy || !fulfilsOk) return;
      setStepUp({ fingerprint: ready.fingerprint, description: `Register the knowledge source ${ready.name || ready.endpoint} at ${ready.endpoint}, whose certificate fingerprint you confirmed.` });
    }}>
      <h3 className="ksr-subheading">Register a knowledge source</h3>
      <div className="form-group">
        <label htmlFor={`${idBase}-bundle`}>Registration bundle <span className="ksr-hint">paste the JSON the installer printed</span></label>
        <textarea id={`${idBase}-bundle`} className="form-input ksr-bundle" value={text} spellCheck={false}
          onChange={(event) => setText(event.target.value)} />
      </div>
      <div className="form-group">
        <label htmlFor={`${idBase}-file`}>Or upload the bundle file</label>
        <span className="ksr-file">
          <Upload size={16} aria-hidden="true" />
          <input id={`${idBase}-file`} type="file" accept="application/json,.json"
            onChange={(event) => void readFile(event.target.files?.[0])} />
        </span>
      </div>
      {preview && !preview.ok && <p role="alert">{preview.message}</p>}
      {ready && <div className="ksr-preview">
        <dl className="ksr-facts">
          <div><dt>Name</dt><dd>{ready.name || 'none'}</dd></div>
          <div><dt>Endpoint</dt><dd className="ksr-mono">{ready.endpoint || 'none'}</dd></div>
          <div><dt>Descriptor</dt><dd>{ready.protocolVersion === 2 ? 'knowledge protocol version 2' : 'not a version 2 knowledge descriptor; the board will refuse it'}</dd></div>
          <div><dt>Certificate fingerprint (sha256)</dt><dd className="ksr-mono ksr-fingerprint">{ready.fingerprintDisplay}</dd></div>
          <div><dt>Endpoint trust</dt><dd>{ready.pinned ? 'The bundle carries the endpoint certificate: the board will trust exactly that certificate, and checks that its fingerprint is this one' : 'The default trust store'}</dd></div>
        </dl>
        <div className="form-group">
          <label htmlFor={`${idBase}-slug`}>Slug <span className="ksr-hint">optional: without it the board uses the bundle&apos;s slug</span></label>
          <input id={`${idBase}-slug`} className="form-input ksr-mono" type="text" value={slug} spellCheck={false} onChange={(event) => setSlug(event.target.value)} />
        </div>
        <div className="form-group">
          <label htmlFor={`${idBase}-networks`}>Allowed networks <span className="ksr-hint">only for a private endpoint address: CIDRs, separated by commas</span></label>
          <input id={`${idBase}-networks`} className="form-input" type="text" value={networks} onChange={(event) => setNetworks(event.target.value)} />
        </div>
        <div className="form-group">
          <label htmlFor={`${idBase}-fulfils`}>Answers request <span className="ksr-hint">optional: the id of a request for a new source this registration fulfils</span></label>
          <input id={`${idBase}-fulfils`} className="form-input ksr-mono" type="text" value={fulfils} spellCheck={false}
            aria-invalid={fulfilsOk ? undefined : true} onChange={(event) => setFulfils(event.target.value)} />
          {!fulfilsOk && <p role="alert">A request id is a full UUID.</p>}
        </div>
        <label className="ksr-confirm">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          I compared this fingerprint with the one the installer printed on its console, and they match.
        </label>
        <div className="ksr-actions">
          <Button type="submit" size="compact" variant="primary" disabled={!confirmed || busy || !fulfilsOk}>
            {busy ? 'Registering…' : 'Register'}
          </Button>
        </div>
      </div>}
    </form>

    <h3 className="ksr-subheading">Registered knowledge sources</h3>
    {registrations.length === 0
      ? <p className="ksr-note">No knowledge source has been registered from a bundle yet.{connector?.legacySource
        ? ` ${connector.legacySource.serviceName} (${connector.legacySource.serviceSlug}) was registered by hand before registration bundles existed; its state is shown under the default knowledge connector above.`
        : ''}</p>
      : <div className="ksr-list">{registrations.map((state) => <RegistrationCard key={state.service.id} state={state}
        onMessage={(value, kind) => setMessage({ kind, text: value })} onChanged={load} />)}</div>}

    {stepUp && ready && <StepUpDialog action={KNOWLEDGE_SOURCE_REGISTER_STEP_UP_ACTION} targetId={stepUp.fingerprint}
      description={stepUp.description} advertisedMethods={stepUp.advertised}
      onToken={(token) => register(token, ready)} onCancel={() => setStepUp(null)} />}
  </section>;
};
