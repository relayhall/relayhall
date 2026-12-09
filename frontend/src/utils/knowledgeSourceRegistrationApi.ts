import { authenticatedFetch } from './auth';

/**
 * Two-way registration of a knowledge source, the core half (card 08792425,
 * member N6; the default-store design's choice C7). The board decides
 * everything: these calls carry no authority. The registration is a login-
 * session act for root or an administrator, with a single-use step-up bound to
 * (knowledge.source.register, the bundle's certificate fingerprint), checked
 * again on the server.
 */
const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';

export const KNOWLEDGE_SOURCE_REGISTER_STEP_UP_ACTION = 'knowledge.source.register';
/** "Replace endpoint certificate" (D1-d, E500): its step-up target is the NEW certificate's fingerprint. */
export const KNOWLEDGE_SOURCE_CERTIFICATE_REPLACE_STEP_UP_ACTION = 'knowledge.source.certificate_replace';
/** Deliberate-stop override of `409 LIFECYCLE_STATE_NOT_ACCEPTED` (PIN S2, Q2 A): bound to the lowercase Service UUID. */
export const LIFECYCLE_DELIBERATE_STOP_STEP_UP_ACTION = 'knowledge.source.lifecycle_deliberate_stop';
export const REGISTRATION_BUNDLE_SCHEMA = 'rh.knowledge-source.registration/1';
/** Format /2 (D1-d): format /1 plus the endpoint certificate PEM; the Service is pinned to it. */
export const REGISTRATION_BUNDLE_SCHEMA_V2 = 'rh.knowledge-source.registration/2';

export interface RegistrationState {
  schemaVersion: string;
  service: { id: string; slug: string; name: string; status: string; currentDescriptorVersion: number | null };
  endpoints: { query: string | null; get: string | null; write: string | null; allowedNetworks: string[] };
  fingerprint: { sha256: string; display: string; confirmation: 'checked' | 'typed'; confirmedBy: string; confirmedAt: string };
  /** How the board trusts the endpoint: its default store, or exactly one pinned certificate. */
  trust?: {
    mode: 'default' | 'pinned';
    certificate: {
      sha256: string; display: string; notBefore: string; notAfter: string; current: boolean;
      subject: string; subjectAltName: string | null; pem: string;
    } | null;
    replace: { method: 'POST'; path: string; stepUpAction: string; stepUpTarget: string } | null;
  };
  channel: {
    credentialReference: string | null;
    environmentVariable: string;
    resolves: boolean;
    dial: 'refused' | 'ready';
    refusal: string | null;
  };
  operatorSteps: Array<{ id: string; done: boolean; text: string }>;
  lifecycleExport: {
    configured: boolean;
    keyRecorded: boolean;
    pinMode?: 'state-digest' | 'revision' | null;
    currentServiceState?: string | null;
    acceptedServiceStates?: string[];
    acceptedStateCount?: number;
    lastGoodRenewalAt?: string | null;
    lastRefusalReason?: string | null;
    lastRefusalAt?: string | null;
    staleSinceAt?: string | null;
  };
  assertionKeysConfigured: boolean;
  grantsForApproval: {
    scope: string;
    targetType: string;
    change: { rules: Array<{ resourceType: string; selectorForm: string; selectorIds: string[]; verbs: string[] }> };
    decidedOn: string;
    direct?: { surface: string; granteeType: string; resourceType: string; resourceId: string; verb: string };
  };
}

/**
 * THE BUILT-IN DEFAULT KNOWLEDGE CONNECTOR (owner ruling E543): RelayBrain,
 * slug `relaybrain`, described by the core on both administrator reads
 * (`defaultConnector`), derived from what the core can see. A `hostOnly` step
 * is one only the RelayBrain host can observe: it is never ticked.
 */
export const DEFAULT_KNOWLEDGE_CONNECTOR_SLUG = 'relaybrain';
export const DEFAULT_CONNECTOR_HOST_ONLY_LABEL = 'confirm on the RelayBrain host';

export type DefaultConnectorStatus = 'available' | 'registered-pending-operator' | 'core-side-ready' | 'by-hand';

export interface DefaultConnectorStep {
  id: string;
  title: string;
  plane: 'host' | 'dashboard-or-cli';
  command: string;
  done: boolean;
  hostOnly: boolean;
  /** E1186: a plain line for a Service registered by hand before bundles; null otherwise. */
  note: string | null;
}

/** E1186: a working knowledge Service registered by hand before registration bundles existed. */
export interface DefaultConnectorLegacySource {
  recognisedBy: 'slug' | 'legacy-name';
  serviceSlug: string;
  serviceName: string;
  working: boolean;
  lastGoodRenewalAt: string | null;
  lastReachedAt: string | null;
  summary: string;
}

export interface DefaultConnectorView {
  slug: string;
  name: string;
  pluginName: string;
  defaultProfile: string;
  credentialReference: string;
  status: DefaultConnectorStatus;
  serviceId: string | null;
  credentialEntryConflict: boolean;
  setupSteps: DefaultConnectorStep[];
  legacySource: DefaultConnectorLegacySource | null;
}

function parseLegacySource(raw: unknown): DefaultConnectorLegacySource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const legacy = raw as Record<string, unknown>;
  if (legacy.registeredBeforeBundles !== true) return null;
  return {
    recognisedBy: legacy.recognisedBy === 'legacy-name' ? 'legacy-name' : 'slug',
    serviceSlug: text(legacy.serviceSlug),
    serviceName: text(legacy.serviceName),
    working: legacy.working === true,
    lastGoodRenewalAt: typeof legacy.lastGoodRenewalAt === 'string' ? legacy.lastGoodRenewalAt : null,
    lastReachedAt: typeof legacy.lastReachedAt === 'string' ? legacy.lastReachedAt : null,
    summary: text(legacy.summary),
  };
}

const CONNECTOR_STATUSES: readonly DefaultConnectorStatus[] = ['available', 'registered-pending-operator', 'core-side-ready', 'by-hand'];
const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback);

/** The core's `defaultConnector`, read field by field; null when the answer carries none or an unknown status. */
export function parseDefaultConnector(raw: unknown): DefaultConnectorView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const view = raw as Record<string, unknown>;
  if (!CONNECTOR_STATUSES.includes(view.status as DefaultConnectorStatus)) return null;
  return {
    slug: text(view.slug, DEFAULT_KNOWLEDGE_CONNECTOR_SLUG),
    name: text(view.name, 'RelayBrain'),
    pluginName: text(view.pluginName, DEFAULT_KNOWLEDGE_CONNECTOR_SLUG),
    defaultProfile: text(view.defaultProfile, 'solo-compose'),
    credentialReference: text(view.credentialReference),
    status: view.status as DefaultConnectorStatus,
    serviceId: typeof view.serviceId === 'string' ? view.serviceId : null,
    credentialEntryConflict: view.credentialEntryConflict === true,
    setupSteps: Array.isArray(view.setupSteps) ? (view.setupSteps as Array<Record<string, unknown>>).map((step) => ({
      id: text(step?.id), title: text(step?.title), plane: step?.plane === 'host' ? 'host' : 'dashboard-or-cli',
      command: text(step?.command),
      // A host-only step is never shown done, whatever the answer says.
      done: step?.done === true && step?.hostOnly !== true,
      hostOnly: step?.hostOnly === true,
      note: typeof step?.note === 'string' && step.note.length > 0 ? step.note : null,
    })) : [],
    legacySource: parseLegacySource(view.legacySource),
  };
}

export interface ReturnBundle {
  schema: string;
  serviceId: string;
  audience: string;
  issuer: string;
  certificateSha256: string;
  credentialReference: string | null;
  assertionKeys: { keys: Array<Record<string, string>> };
  lifecycleKey: { kid: string; jwk: Record<string, string> } | null;
}

/** What the page reads from a pasted or uploaded bundle before anything is sent. */
export interface BundlePreview {
  bundle: Record<string, unknown>;
  name: string;
  endpoint: string;
  fingerprint: string;
  fingerprintDisplay: string;
  protocolVersion: unknown;
  /** Format /2: the bundle carries the endpoint certificate, and the board pins the Service to it. */
  pinned: boolean;
}

export class RegistrationRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
    public readonly stepUp?: { methods?: Array<'password' | 'sso'> },
    public readonly lifecycleStateDigest?: string | null,
  ) {
    super(message);
    this.name = 'RegistrationRequestError';
  }
}

/** The fingerprint as the board normalizes it: 64 lower-case hex digits, or null. */
export function normalizeFingerprint(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  const text = value.trim().replace(/^sha256\s*(fingerprint)?\s*[:=]\s*/i, '');
  const compact = /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){31}$/.test(text) ? text.replace(/:/g, '') : text;
  return /^[0-9a-fA-F]{64}$/.test(compact) ? compact.toLowerCase() : null;
}

/** The fingerprint as a person compares it with a console: upper-case colon-separated pairs. */
export function displayFingerprint(sha256: string): string {
  return (sha256.toUpperCase().match(/.{2}/g) ?? []).join(':');
}

/** Read a pasted bundle. Returns the preview, or a sentence saying what is wrong with it. */
export function previewBundle(text: string): { ok: true; preview: BundlePreview } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: 'The bundle is not valid JSON. Paste the whole bundle the installer printed.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'The bundle must be a JSON object.' };
  }
  const bundle = parsed as Record<string, unknown>;
  if (bundle.schema !== REGISTRATION_BUNDLE_SCHEMA && bundle.schema !== REGISTRATION_BUNDLE_SCHEMA_V2) {
    return { ok: false, message: `This is not a registration bundle (its schema must be ${REGISTRATION_BUNDLE_SCHEMA} or ${REGISTRATION_BUNDLE_SCHEMA_V2}).` };
  }
  const pinned = bundle.schema === REGISTRATION_BUNDLE_SCHEMA_V2;
  if (pinned && (typeof bundle.certificatePem !== 'string' || !bundle.certificatePem.includes('-----BEGIN CERTIFICATE-----'))) {
    return { ok: false, message: 'This version 2 bundle carries no endpoint certificate. Paste the whole bundle the installer printed.' };
  }
  const fingerprint = normalizeFingerprint(bundle.certificateSha256);
  if (!fingerprint) return { ok: false, message: 'The bundle carries no readable certificate fingerprint.' };
  const descriptor = bundle.descriptor as { knowledgeSource?: { protocol_version?: unknown } } | undefined;
  return {
    ok: true,
    preview: {
      bundle,
      name: typeof bundle.name === 'string' ? bundle.name : '',
      endpoint: typeof bundle.endpoint === 'string' ? bundle.endpoint : '',
      fingerprint,
      fingerprintDisplay: displayFingerprint(fingerprint),
      protocolVersion: descriptor?.knowledgeSource?.protocol_version,
      pinned,
    },
  };
}

async function answer(response: Response): Promise<any> {
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const rawDigest =
      typeof body?.lifecycleStateDigest === 'string'
        ? body.lifecycleStateDigest
        : typeof body?.details?.lifecycleStateDigest === 'string'
          ? body.details.lifecycleStateDigest
          : null;
    throw new RegistrationRequestError(
      response.status,
      typeof body?.code === 'string' ? body.code : `HTTP_${response.status}`,
      typeof body?.message === 'string' ? body.message : 'The board refused the request.',
      typeof body?.field === 'string' ? body.field : undefined,
      body?.stepUp && typeof body.stepUp === 'object' ? body.stepUp : undefined,
      rawDigest,
    );
  }
  return body;
}

export async function fetchRegistrations(): Promise<RegistrationState[]> {
  return (await fetchRegistrationsView()).registrations;
}

/** The registration list with the built-in default connector's description (E543). */
export async function fetchRegistrationsView(): Promise<{ registrations: RegistrationState[]; defaultConnector: DefaultConnectorView | null }> {
  const body = await answer(await authenticatedFetch(`${API_BASE}/knowledge-source-registrations`));
  return {
    registrations: Array.isArray(body?.registrations) ? body.registrations as RegistrationState[] : [],
    defaultConnector: parseDefaultConnector(body?.defaultConnector),
  };
}

export async function fetchReturnBundle(serviceId: string): Promise<ReturnBundle> {
  return await answer(await authenticatedFetch(`${API_BASE}/knowledge-source-registrations/${encodeURIComponent(serviceId)}/return-bundle`)) as ReturnBundle;
}

export async function registerKnowledgeSource(input: {
  bundle: Record<string, unknown>;
  confirmedFingerprint: string;
  allowedNetworks: string[];
  stepUpToken: string;
  /** KA-4 part C: the request for a new source this registration answers. */
  fulfils?: string;
  /** The slug the Service gets; without it the core uses the bundle's. */
  slug?: string;
}): Promise<{ registration: RegistrationState; returnBundle: ReturnBundle | null; fulfils: { approvalId: string; closed: boolean; code?: string } | null }> {
  const body = await answer(await authenticatedFetch(`${API_BASE}/knowledge-source-registrations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bundle: input.bundle,
      confirmedFingerprint: input.confirmedFingerprint,
      confirmation: 'checked',
      ...(input.allowedNetworks.length > 0 ? { allowedNetworks: input.allowedNetworks } : {}),
      stepUpToken: input.stepUpToken,
      ...(input.fulfils ? { fulfils: input.fulfils } : {}),
      ...(input.slug ? { slug: input.slug } : {}),
    }),
  }));
  return {
    registration: body.registration as RegistrationState, returnBundle: (body.returnBundle ?? null) as ReturnBundle | null,
    fulfils: (body.fulfils ?? null) as { approvalId: string; closed: boolean; code?: string } | null,
  };
}

/**
 * "Replace endpoint certificate" of a pinned source (D1-d, owner ruling E500):
 * the new certificate PEM and the fingerprint the administrator read on the
 * installer's console, with a single-use step-up bound to
 * (knowledge.source.certificate_replace, that fingerprint). The board
 * recomputes the fingerprint from the PEM and refuses a mismatch.
 */
export async function replaceEndpointCertificate(serviceId: string, input: {
  certificatePem: string;
  confirmedFingerprint: string;
  /** The pinned certificate the page showed: the board refuses the act if the pin changed since. */
  expectedCurrentSha256: string | null;
  stepUpToken: string;
}): Promise<RegistrationState> {
  const body = await answer(await authenticatedFetch(
    `${API_BASE}/knowledge-source-registrations/${encodeURIComponent(serviceId)}/endpoint-certificate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        certificatePem: input.certificatePem,
        confirmedFingerprint: input.confirmedFingerprint,
        confirmation: 'typed',
        ...(input.expectedCurrentSha256 ? { expectedCurrentSha256: input.expectedCurrentSha256 } : {}),
        stepUpToken: input.stepUpToken,
      }),
    }));
  return body.registration as RegistrationState;
}

export interface DescriptorDiffEntry {
  address: string;
  kind: string;
  label: string;
  type: string | null;
  convention: 'model' | 'effort' | null;
  typeChanged?: true;
}

export interface DescriptorChangedEntry {
  address: string;
  kind: string;
  label: string;
  fields: Array<'label' | 'required' | 'availableWhen' | 'roles'>;
  from: Record<string, unknown>;
  to: Record<string, unknown>;
}

export interface DescriptorDiff {
  added: DescriptorDiffEntry[];
  withdrawn: DescriptorDiffEntry[];
  changed: DescriptorChangedEntry[];
}

export interface HolderCounts {
  taskRoles: number;
  projectDefaults: number;
  phaseDefaults: number;
  total: number;
}

export interface PublishImpact {
  countedOver: 'readable_holders';
  previousVersion: number | null;
  classes: Record<string, HolderCounts>;
  holders: HolderCounts;
  notComputed: string[];
}

export interface DescriptorPublishWarning {
  code: string;
  message: string;
  field: string;
  block?: string;
}

export interface ActiveServiceDescriptor {
  version: number;
  contentHash: string;
  descriptor: Record<string, unknown>;
  createdAt: string | null;
  warnings: DescriptorPublishWarning[];
}

export interface ServiceSummary {
  id: string;
  slug: string;
  name: string;
  kind: string;
  status: string;
  currentDescriptorVersion: number | null;
  revision: string;
}

export interface LifecycleWritePreviewResult {
  dryRun: boolean;
  revision: string;
  lifecycleStateDigest: string | null;
  lifecycleStateAccepted: boolean | null;
  previousVersion?: number | null;
  descriptorVersion?: {
    version: number;
    contentHash: string;
    descriptor?: Record<string, unknown>;
  };
  diff?: DescriptorDiff | null;
  impact?: PublishImpact | null;
  warnings?: DescriptorPublishWarning[];
}

export async function fetchServiceRevision(serviceId: string): Promise<string> {
  const body = await answer(await authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(serviceId)}`));
  return typeof body?.service?.revision === 'string' ? body.service.revision : '';
}

export async function fetchPublishedServices(): Promise<ServiceSummary[]> {
  const body = await answer(await authenticatedFetch(`${API_BASE}/services?status=published`));
  const rows: unknown[] = Array.isArray(body?.services) ? body.services : [];
  return rows
    .filter((row: unknown): row is Record<string, unknown> => Boolean(row && typeof row === 'object'))
    .map((row: Record<string, unknown>) => ({
      id: text(row.id),
      slug: text(row.slug),
      name: text(row.name, text(row.slug)),
      kind: text(row.kind, 'connector'),
      status: text(row.status, 'published'),
      currentDescriptorVersion:
        typeof row.currentDescriptorVersion === 'number' ? row.currentDescriptorVersion : null,
      revision: text(row.revision),
    }))
    .filter((row: ServiceSummary) => row.id !== '');
}

export async function fetchCurrentDescriptor(serviceId: string): Promise<ActiveServiceDescriptor> {
  const body = await answer(
    await authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(serviceId)}/descriptor`),
  );
  const dv = (body?.descriptorVersion ?? {}) as Record<string, unknown>;
  const warningsRaw = Array.isArray(body?.warnings)
    ? body.warnings
    : Array.isArray(dv.warnings)
      ? dv.warnings
      : [];
  return {
    version: typeof dv.version === 'number' ? dv.version : 0,
    contentHash: text(dv.contentHash, text(dv.content_hash)),
    descriptor:
      dv.descriptor && typeof dv.descriptor === 'object' && !Array.isArray(dv.descriptor)
        ? (dv.descriptor as Record<string, unknown>)
        : {},
    createdAt: typeof dv.createdAt === 'string' ? dv.createdAt : null,
    warnings: warningsRaw as DescriptorPublishWarning[],
  };
}

export async function publishKnowledgeSourceDescriptor(
  serviceId: string,
  input: {
    descriptor: Record<string, unknown>;
    revision: string;
    dryRun?: boolean;
    allowUnacceptedLifecycleState?: boolean;
    stepUpToken?: string;
  },
): Promise<LifecycleWritePreviewResult> {
  const query = input.dryRun ? '?dryRun=true' : '';
  const body = await answer(
    await authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(serviceId)}/descriptor${query}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': input.revision,
      },
      body: JSON.stringify({
        descriptor: input.descriptor,
        ...(input.allowUnacceptedLifecycleState ? { allowUnacceptedLifecycleState: true } : {}),
        ...(input.stepUpToken ? { stepUpToken: input.stepUpToken } : {}),
      }),
    }),
  );
  const dv = body?.descriptorVersion && typeof body.descriptorVersion === 'object'
    ? (body.descriptorVersion as Record<string, unknown>)
    : null;
  return {
    dryRun: body?.dryRun === true,
    revision: typeof body?.service?.revision === 'string' ? body.service.revision : input.revision,
    lifecycleStateDigest: typeof body?.lifecycleStateDigest === 'string' ? body.lifecycleStateDigest : null,
    lifecycleStateAccepted: typeof body?.lifecycleStateAccepted === 'boolean' ? body.lifecycleStateAccepted : null,
    previousVersion: typeof body?.previousVersion === 'number' ? body.previousVersion : null,
    descriptorVersion: dv && typeof dv.version === 'number'
      ? {
          version: dv.version,
          contentHash: text(dv.contentHash, text(dv.content_hash)),
          ...(dv.descriptor && typeof dv.descriptor === 'object'
            ? { descriptor: dv.descriptor as Record<string, unknown> }
            : {}),
        }
      : undefined,
    diff: body?.diff && typeof body.diff === 'object' ? (body.diff as DescriptorDiff) : null,
    impact: body?.impact && typeof body.impact === 'object' ? (body.impact as PublishImpact) : null,
    warnings: Array.isArray(body?.warnings) ? (body.warnings as DescriptorPublishWarning[]) : [],
  };
}

export async function updateKnowledgeSourceOwnerPlane(
  serviceId: string,
  input: {
    changes: Record<string, unknown>;
    revision: string;
    dryRun?: boolean;
    allowUnacceptedLifecycleState?: boolean;
    stepUpToken?: string;
  },
): Promise<LifecycleWritePreviewResult> {
  const query = input.dryRun ? '?dryRun=true' : '';
  const body = await answer(
    await authenticatedFetch(`${API_BASE}/services/${encodeURIComponent(serviceId)}/owner-plane${query}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'If-Match': input.revision,
      },
      body: JSON.stringify({
        ...input.changes,
        ...(input.allowUnacceptedLifecycleState ? { allowUnacceptedLifecycleState: true } : {}),
        ...(input.stepUpToken ? { stepUpToken: input.stepUpToken } : {}),
      }),
    }),
  );
  return {
    dryRun: body?.dryRun === true,
    revision: typeof body?.service?.revision === 'string' ? body.service.revision : input.revision,
    lifecycleStateDigest: typeof body?.lifecycleStateDigest === 'string' ? body.lifecycleStateDigest : null,
    lifecycleStateAccepted: typeof body?.lifecycleStateAccepted === 'boolean' ? body.lifecycleStateAccepted : null,
  };
}
