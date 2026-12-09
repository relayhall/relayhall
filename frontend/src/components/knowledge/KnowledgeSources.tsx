import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import { usePlugins } from '../../contexts/PluginContext';
import { formatDateTime } from '../../utils/dateFormat';
import { RequestChangeButton } from '../approvals/RequestChangeDialog';
import {
  ORIGIN_TEXT, countsText, hasRecordedActivity, loadSourceStatus, loadSourcesView, pluginSettingsLink, usableReasonText,
  type ClassFigures, type SourceRow, type SourceStatus, type SourcesView, type StatusResult,
} from './knowledgeSources';
import { honestBadgesFromDescriptor } from './knowledgeDigestion';
import { DEFAULT_CONNECTOR_HOST_ONLY_LABEL, type DefaultConnectorView } from '../../utils/knowledgeSourceRegistrationApi';
import './KnowledgeSources.css';

const when = (value: string) => formatDateTime(value, value);
const lastText = (figure: ClassFigures, days: number) => (figure.lastAt ? when(figure.lastAt) : `None in ${days} days`);
const list = (items: readonly string[], none: string) => (items.length ? items.join(', ') : none);

function compartmentsText(source: SourceRow): string {
  if (source.compartmentMode === 'dynamic-opaque') return 'Set per item by the source';
  return list(source.compartments, 'None declared');
}

function Reachability({ source }: { source: SourceRow }) {
  const [result, setResult] = useState<StatusResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setResult(null);
    void loadSourceStatus(source.id).then((value) => { if (live) setResult(value); });
    return () => { live = false; };
  }, [source.id, attempt]);
  // A plain block, not a labelled section: one landmark per card would repeat the
  // same name once for every source.
  return <div className="knowledge-reach">
    <h4>Reachability</h4>
    {result === null && <p role="status">Reading the core&apos;s record…</p>}
    {result?.ok === false && result.reason === 'unavailable' && <p>Reachability is not available for this source.</p>}
    {result?.ok === false && result.reason === 'failed' && <div role="alert" className="knowledge-reach-failed">
      <p>Reachability could not be read just now.</p>
      <Button variant="secondary" size="compact" ariaLabel={`Retry reachability of ${source.name}`} onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
    </div>}
    {result?.ok && <ReachabilityFigures status={result.status} />}
  </div>;
}

function ReachabilityFigures({ status }: { status: SourceStatus }) {
  const days = status.windowDays;
  const own = status.audience === 'own';
  return <>
    <p className="knowledge-reach-scope">{own
      ? `Your searches and reads of this source, and those of your own Connectors and Agents, last ${days} days.`
      : `Every search and read of this source, last ${days} days.`}</p>
    {!hasRecordedActivity(status) ? <p>No searches or reads of this source were recorded in the last {days} days.</p> : <dl className="knowledge-sources-facts">
      <dt>Reached</dt><dd>{countsText(status.reached)}</dd>
      <dt>Last success</dt><dd>{lastText(status.reached, days)}</dd>
      <dt>Source failures</dt><dd>{countsText(status.sourceFailure)}</dd>
      <dt>Last failure</dt><dd>{lastText(status.sourceFailure, days)}</dd>
      <dt>{own ? 'Refused for you' : 'Refused for the caller'}</dt>
      <dd>{countsText(status.refusedForCaller)}. The source declined the request; this is not counted as an outage.</dd>
    </dl>}
    {status.lifecyclePin?.configured && <dl className="knowledge-sources-facts" data-testid="knowledge-source-lifecycle-pin">
      <dt>Lifecycle pin</dt>
      <dd>{status.lifecyclePin.pinMode ?? 'configured'} ({status.lifecyclePin.acceptedStateCount} accepted)</dd>
      <dt>Current service state</dt>
      <dd>{status.lifecyclePin.currentServiceState ?? 'None'}</dd>
      <dt>Accepted service states</dt>
      <dd>{list(status.lifecyclePin.acceptedServiceStates, 'None')}</dd>
      <dt>Last lifecycle renewal</dt>
      <dd>{status.lifecyclePin.lastGoodRenewalAt ? when(status.lifecyclePin.lastGoodRenewalAt) : 'Never'}</dd>
      <dt>Last lifecycle refusal</dt>
      <dd>{status.lifecyclePin.lastRefusalReason
        ? `${status.lifecyclePin.lastRefusalReason}${status.lifecyclePin.lastRefusalAt ? ` (${when(status.lifecyclePin.lastRefusalAt)})` : ''}`
        : 'None'}</dd>
      <dt>Lifecycle stale since</dt>
      <dd>{status.lifecyclePin.staleSinceAt ? when(status.lifecyclePin.staleSinceAt) : 'None'}</dd>
    </dl>}
    <small className="knowledge-reach-note">{status.recordedBy}</small>
  </>;
}

function OwnerPlane({ source }: { source: SourceRow }) {
  const admin = source.admin;
  if (!admin) return null;
  const owner = admin.ownerPlane;
  const registration = admin.registration;
  return <>
    <div className="knowledge-sources-admin">
      <h4>Settings held by the core</h4>
      {!owner ? <p>The board&apos;s own source has no endpoint and no credential.</p> : <dl className="knowledge-sources-facts">
        <dt>Search endpoint</dt><dd>{owner.queryEndpoint ?? 'None'}</dd>
        <dt>Read endpoint</dt><dd>{owner.getEndpoint ?? 'None'}</dd>
        <dt>Write endpoint</dt><dd>{owner.writeEndpoint ?? 'None'}</dd>
        <dt>Credential reference</dt>
        <dd>{owner.credentialReference ?? 'None'}{owner.credentialReference ? (owner.credentialResolves
          ? ' (resolves in this core)' : ' (does not resolve in this core)') : ''}</dd>
        <dt>Claims mode</dt><dd>{owner.claimsMode}</dd>
        <dt>Subject mode</dt><dd>{owner.subjectMode}</dd>
        <dt>Relevant groups</dt><dd>{list(owner.relevantGroups, 'None')}</dd>
        <dt>Allowed networks</dt><dd>{list(owner.allowedNetworks, 'None')}</dd>
      </dl>}
      <p className="knowledge-sources-hint">Only the name of the credential is shown, never its value. These settings change in
        the core&apos;s owner-plane act; this page does not edit them.</p>
    </div>
    {registration && <div className="knowledge-sources-admin">
      <h4>Registration</h4>
      <dl className="knowledge-sources-facts">
        <dt>Certificate fingerprint</dt>
        {registration.trust?.mode === 'pinned'
          ? <dd>{registration.trust.certificate?.display ?? registration.fingerprint.display}. Pinned: the board trusts exactly this certificate at each connection.</dd>
          : <dd>{registration.fingerprint.display}. Checked by a person at registration, not at each connection.</dd>}
        <dt>Confirmed</dt>
        <dd>{registration.fingerprint.confirmation === 'typed' ? 'Typed in' : 'Compared on screen'}, {when(registration.fingerprint.confirmedAt)}
          {admin.confirmedByLabel ? `, by ${admin.confirmedByLabel}` : ''}</dd>
        <dt>Channel credential</dt><dd>{registration.channel.resolves ? 'Placed in this core' : 'Not placed in this core yet'}</dd>
        <dt>Lifecycle export</dt>
        <dd>{registration.lifecycleExport.configured ? 'Configured' : 'Not configured'}; {registration.lifecycleExport.keyRecorded
          ? 'signing key recorded' : 'no signing key recorded yet'}{registration.lifecycleExport.pinMode
          ? `; pin ${registration.lifecycleExport.pinMode} (${registration.lifecycleExport.acceptedStateCount ?? 0} accepted)` : ''}</dd>
        <dt>Operator steps</dt>
        <dd>{registration.operatorSteps.some((step) => !step.done)
          ? `${registration.operatorSteps.filter((step) => !step.done).length} outstanding` : 'None outstanding'}</dd>
      </dl>
    </div>}
  </>;
}

function SourceSettings({ source }: { source: SourceRow }) {
  const { plugins } = usePlugins();
  const link = pluginSettingsLink(source, plugins);
  if (link) return <p className="knowledge-sources-settings"><Link to={link.href}>Open {source.name} settings</Link></p>;
  return <p className="knowledge-sources-settings">Settings for this source are managed by the source&apos;s own installer.</p>;
}

/**
 * Owner ruling E622 (K-C8 option A): why the viewer may use this source, as
 * the core said it on `GET /knowledge-sources`, and the way to ask for more:
 * the existing knowledge.compartment change for this source, filed through the
 * existing Request-a-change dialog. Nothing here grants anything.
 */
function UsableBecause({ source }: { source: SourceRow }) {
  const reasons = source.usableBecause ?? [];
  return <div className="knowledge-usable">
    <h4>Why you can use it</h4>
    {reasons.length === 0 ? <p>The core did not state a reason.</p> : <ul className="knowledge-usable-reasons">
      {reasons.map((reason, index) => <li key={`${reason.basis}-${index}`}>{usableReasonText(reason, when)}</li>)}
    </ul>}
    <RequestChangeButton target={{ kind: 'knowledge', sources: [{ id: source.id, name: source.name }] }}
      intro="Missing a Project's notes here?" label="Request access" ariaLabel={`Request access to ${source.name}`} />
  </div>;
}

/** The badge of a registered built-in default connector: how it was registered (E543). */
function builtInDefaultBadge(source: SourceRow): string | null {
  if (!source.admin?.builtInDefault) return null;
  return `Built-in default connector · ${source.admin.origin === 'services' ? 'Registered through Services' : 'Registered by hand'}`;
}

function SourceCard({ source }: { source: SourceRow }) {
  const headingId = `knowledge-source-card-${source.id}`;
  const badge = builtInDefaultBadge(source);
  const digestionBadges = source.digestion ? honestBadgesFromDescriptor(source.digestion) : [];
  return <li className="knowledge-sources-card">
    <h3 id={headingId}>{source.name}</h3>
    {badge && <p className="knowledge-default-badge">{badge}</p>}
    {source.slug && <p className="knowledge-sources-slug">{source.slug}</p>}
    {source.description && <p className="knowledge-sources-description">{source.description}</p>}
    <dl className="knowledge-sources-facts">
      <dt>Kind</dt><dd>{source.inProcess ? "The board's own source" : 'A knowledge Service'}</dd>
      {source.admin && <><dt>Registration</dt><dd>{ORIGIN_TEXT[source.admin.origin]}</dd></>}
      <dt>Protocol</dt><dd>Version {source.protocolVersion}</dd>
      <dt>Categories</dt><dd>{list(source.categories, 'None declared')}</dd>
      <dt>Compartments</dt><dd>{compartmentsText(source)}</dd>
      {digestionBadges.length > 0 && <>
        <dt>Digestion</dt>
        <dd className="knowledge-digestion-badges" data-testid={`digestion-badges-${source.id}`}>
          {digestionBadges.map((b) => (
            <span key={b.label} className={`knowledge-digestion-badge knowledge-digestion-badge--${b.tone}`}>
              {b.label}
            </span>
          ))}
        </dd>
      </>}
    </dl>
    {!source.admin && <UsableBecause source={source} />}
    <Reachability source={source} />
    <OwnerPlane source={source} />
    {source.admin && !source.inProcess && source.digestion && (
      <p className="knowledge-sources-settings">
        <Link to={`/admin/digestion?source=${encodeURIComponent(source.id)}`}>
          Configure digestion settings
        </Link>
      </p>
    )}
    <SourceSettings source={source} />
  </li>;
}

/** One command of the checklist, with a button that copies it. */
function CopyableCommand({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="knowledge-default-command">
    <code>{command}</code>
    <Button variant="secondary" size="compact" ariaLabel={`Copy the command of step: ${label}`} onClick={() => {
      if (!navigator.clipboard) return;
      void navigator.clipboard.writeText(command).then(() => setCopied(true), () => setCopied(false));
    }}>{copied ? 'Copied' : 'Copy'}</Button>
  </div>;
}

/**
 * THE BUILT-IN DEFAULT KNOWLEDGE CONNECTOR, NOT YET REGISTERED (owner ruling
 * E543, design amendment F14-DKC-2). RelayBrain is this core's default
 * knowledge connector; until a Service with the slug `relaybrain` exists the
 * tab shows this card after the board's own source: the six set-up steps the
 * core describes, the steps only the RelayBrain host can observe marked so,
 * and the way to Administration, Services with the slug filled in. Nothing here
 * registers, trusts or dials anything.
 */
function DefaultConnectorCard({ connector }: { connector: DefaultConnectorView }) {
  const { plugins } = usePlugins();
  const link = pluginSettingsLink({ slug: connector.slug }, plugins);
  return <li className="knowledge-sources-card knowledge-default-card" data-testid="default-connector-card">
    <h3 id="knowledge-default-connector-heading">{connector.name} — Built-in default knowledge connector</h3>
    <p className="knowledge-default-badge">Built-in default connector · Available (Solo-Compose)</p>
    <p className="knowledge-sources-description">{connector.name} is this core&apos;s built-in default knowledge connector (slug {connector.slug},
      profile {connector.defaultProfile}, standalone plugin {connector.pluginName}). The core dials it only after its installer&apos;s two clock
      soaks and after an administrator registers its bundle, confirming the certificate fingerprint.</p>
    {connector.credentialEntryConflict && <p role="alert" className="knowledge-default-warning">An entry named {connector.credentialReference} is
      already in RELAYHALL_KNOWLEDGE_SOURCE_CREDENTIALS. Registration will refuse until it is removed; place the bearer only after registration.</p>}
    <h4>Set-up steps</h4>
    <ol className="knowledge-default-steps">
      {connector.setupSteps.map((step) => <li key={step.id}>
        <p className="knowledge-default-step-title">{step.title}{step.hostOnly
          ? <span className="knowledge-default-hostonly"> ({DEFAULT_CONNECTOR_HOST_ONLY_LABEL})</span>
          : step.done ? ' (done)' : ''}</p>
        <CopyableCommand command={step.command} label={step.title} />
      </li>)}
    </ol>
    <p className="knowledge-sources-settings"><Link to={`/admin/services?connector=${encodeURIComponent(connector.slug)}`}>Set up {connector.name} in Administration → Services</Link></p>
    {link && <p className="knowledge-sources-settings"><Link to={link.href}>Open {connector.name} settings</Link></p>}
  </li>;
}

/** The cards in order: the board's own source first, then the default connector's card while it is available, then the rest. */
function sourceCards(view: SourcesView) {
  const connector = view.mode === 'administrator' && view.defaultConnector?.status === 'available' ? view.defaultConnector : null;
  const cards = view.sources.map((source) => <SourceCard key={source.id} source={source} />);
  if (!connector) return cards;
  const board = view.sources.findIndex((source) => source.inProcess);
  cards.splice(board + 1, 0, <DefaultConnectorCard key="default-connector" connector={connector} />);
  return cards;
}

/**
 * THE SOURCES TAB (card 1fd5de08, F14 line 3, slice F14-3a; design ratified as
 * E497, sections 3.0 and 3.1).
 *
 * Every knowledge source the viewer may see, with how it was registered (for
 * administrators), whether the core could reach it lately (from the core's own
 * record of searches and reads, aggregates only), and, for administrators, the
 * settings the core holds for it. Registration of a new source stays in
 * Administration > Services; nothing here writes. A viewer may ask for a new source
 * (KA-4 part C, owner ruling E622): a request in words, which an
 * administrator answers by registering the source citing it.
 */
export function KnowledgeSources() {
  const [view, setView] = useState<SourcesView | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setView(null);
    setFailed(false);
    loadSourcesView().then((value) => { if (live) setView(value); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [attempt]);
  return <section className="knowledge-sources" aria-labelledby="knowledge-sources-heading">
    <h2 id="knowledge-sources-heading">{view?.mode === 'viewer' ? 'Sources I can use' : 'Sources'}</h2>
    <p className="knowledge-sources-intro">{view?.mode === 'administrator'
      ? 'Every knowledge source in this core, however it was registered, with the settings the core holds for it.'
      : 'The knowledge sources you may search, why you can use each one, and your own searches of it.'}</p>
    {view?.mode === 'administrator' && <p className="knowledge-sources-register">
      <Link to="/admin/services">Register a new source in Administration, Services</Link></p>}
    {view === null && !failed && <p role="status">Loading sources…</p>}
    {failed && <div role="alert" className="knowledge-sources-error">
      <p>The sources could not be listed just now.</p>
      <Button variant="secondary" size="compact" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
    </div>}
    {view && view.sources.length === 0 && !(view.mode === 'administrator' && view.defaultConnector?.status === 'available') && <div className="knowledge-usable-empty">
      <p>No knowledge sources are available to you.</p>
      {view.mode === 'viewer' && <RequestChangeButton target={{ kind: 'knowledge', sources: [] }}
        intro="Ask for read access to a knowledge Service:" label="Request access" />}
    </div>}
    {view && (view.sources.length > 0 || (view.mode === 'administrator' && view.defaultConnector?.status === 'available'))
      && <ul className="knowledge-sources-list">{sourceCards(view)}</ul>}
    {view?.mode === 'viewer' && <div className="knowledge-usable-empty">
      <RequestChangeButton target={{ kind: 'new-source' }} intro="Need a source that is not listed?" label="Request a new source" />
    </div>}
  </section>;
}
