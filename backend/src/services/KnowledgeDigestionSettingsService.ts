/**
 * KnowledgeDigestionSettingsService.ts — Deployment-wide document digestion settings
 * (ATT-B5, Attachments & Digestion design §6.1, §8, §10, §11; owner ruling E1259).
 *
 * Manages per-source document digestion configuration stored on the Service's
 * immutable versioned descriptor (`descriptor.knowledgeSource.write.document.digestion`),
 * enforcing E1259's explicit-consent invariants:
 *   - Local defaults: embeddings = 'text' ('embeddinggemma-2'), ocr.enabled = true
 *     (['eng', 'pol']), transcription = 'off' (caps 60/240 min).
 *   - No external provider is ever on by default.
 *   - Turning on any external provider requires:
 *       1. Administrator login session (never a bearer/Agent/CLI-act session).
 *       2. Explicit preview warnings shown before commit ("Text chunks and search
 *          queries will be sent to <provider>...").
 *       3. Single-use step-up consumed in the commit transaction, explicit egress
 *          allow rule name, and validated secret reference (NEVER inline secrets).
 *   - Every committed change writes an audit_events row with before/after settings
 *     and step-up evidence.
 */
import { pool } from '../db/connection';
import { auditService, type AuditActor } from './AuditService';
import { isBuiltInDefaultSlug } from './KnowledgeSourceRegistration';
import { knowledgeSourceService } from './KnowledgeSourceService';
import {
  ServiceRegistryError,
  serviceRegistry,
  type DescriptorVersion,
  type ServiceRecord,
} from './ServiceRegistry';
import { stepUpRequiredError, stepUpService, type StepUpError } from './StepUpService';
import {
  DESCRIPTOR_DIGESTION_EMBEDDINGS,
  DESCRIPTOR_DIGESTION_TRANSCRIPTION_MODES,
  DescriptorError,
  type DescriptorDigestionEmbeddingsMode,
  type DescriptorDigestionTranscriptionMode,
  type DescriptorDocumentLayout,
  type DescriptorKnowledgeWriteDocument,
  type ServiceDescriptor,
} from '../utils/serviceDescriptor';

export const KNOWLEDGE_DIGESTION_STEP_UP_ACTION = 'knowledge.source.digestion_settings' as const;
export const KNOWLEDGE_DIGESTION_AUDIT_ACTION = 'knowledge.digestion_settings.update' as const;

export const LOCAL_EMBEDDING_PROVIDER_NAME = 'embeddinggemma-2';
export const LOCAL_ASR_PROVIDER_NAME = 'speaches';
export const LOCAL_ASR_MODEL = 'faster-whisper-small';

const FORBIDDEN_SECRET_KEYS = new Set([
  'api_key', 'apikey', 'secret', 'secret_value', 'secretvalue',
  'password', 'token', 'authorization', 'cookie',
]);
const SECRET_REF_RE = /^(?:secret-ref:[A-Za-z0-9][A-Za-z0-9_./-]{0,244}|[A-Z][A-Z0-9_]{1,127})$/;
const EGRESS_RULE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const PROVIDER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.:/-]{0,127}$/;
const OCR_LANG_RE = /^[a-z]{2,8}(?:_[a-z]{2,8})?$/;

export class KnowledgeDigestionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = 'KnowledgeDigestionError';
  }
}

export interface DigestionEmbeddingsSettings {
  mode: DescriptorDigestionEmbeddingsMode;
  provider: 'local' | 'external';
  providerName: string;
  endpoint: string | null;
  egressRule: string | null;
  secretRef: string | null;
}

export interface DigestionOcrSettings {
  enabled: boolean;
  languages: string[];
}

export interface DigestionTranscriptionSettings {
  enabled: boolean;
  provider: DescriptorDigestionTranscriptionMode;
  providerName: string | null;
  model: string | null;
  endpoint: string | null;
  egressRule: string | null;
  secretRef: string | null;
  maxMinutesPerFile: number;
  maxMinutesPerDay: number;
}

export interface DigestionSettingsPayload {
  embeddings: DigestionEmbeddingsSettings;
  ocr: DigestionOcrSettings;
  transcription: DigestionTranscriptionSettings;
}

export interface DigestionSourceView {
  id: string;
  slug: string;
  name: string;
  description: string;
  builtInDefault: boolean;
  revision: string;
  descriptorVersion: number | null;
  layout: DescriptorDocumentLayout;
  allowedNetworks: string[];
  settings: DigestionSettingsPayload;
  badges: string[];
  warnings: string[];
  lastUpdatedAt: string | null;
  lastUpdatedBy: string | null;
}

export interface DigestionPreviewResult {
  serviceId: string;
  slug: string;
  name: string;
  revision: string;
  before: DigestionSettingsPayload;
  after: DigestionSettingsPayload;
  badges: string[];
  warnings: string[];
  externalProviders: {
    embeddings: boolean;
    transcription: boolean;
  };
  requiresStepUp: true;
}

export interface DigestionUpdateResult {
  service: ServiceRecord;
  descriptorVersion: DescriptorVersion;
  settings: DigestionSettingsPayload;
  badges: string[];
  warnings: string[];
  auditId: string;
}

interface ExternalAuditDetails {
  embeddingsEndpoint?: string | null;
  embeddingsEgressRule?: string | null;
  embeddingsSecretRef?: string | null;
  transcriptionEndpoint?: string | null;
  transcriptionEgressRule?: string | null;
  transcriptionSecretRef?: string | null;
}

function fail(status: number, code: string, message: string, field?: string): never {
  throw new KnowledgeDigestionError(status, code, message, field);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertNoInlineSecrets(value: unknown, prefix = ''): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoInlineSecrets(item, `${prefix}[${index}]`));
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) {
        fail(
          422,
          'DIGESTION_SECRET_VALUE_FORBIDDEN',
          `Inline credential field '${k}' is forbidden; supply a named secretRef only (E1259)`,
          prefix ? `${prefix}.${k}` : k,
        );
      }
      assertNoInlineSecrets(v, prefix ? `${prefix}.${k}` : k);
    }
    return;
  }
  if (typeof value === 'string' && value.startsWith('rh_')) {
    fail(
      422,
      'DIGESTION_SECRET_VALUE_FORBIDDEN',
      'Credential bearer strings may never be supplied in digestion settings; pass a named secretRef only (E1259)',
      prefix || undefined,
    );
  }
}

function validateHttpsEndpoint(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 512) {
    fail(422, 'DIGESTION_EXTERNAL_ACT_INCOMPLETE', `${field} must be a canonical https URL`, field);
  }
  const raw = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail(422, 'DIGESTION_EXTERNAL_ACT_INCOMPLETE', `${field} is not a valid URL`, field);
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail(
      422,
      'DIGESTION_EXTERNAL_ACT_INCOMPLETE',
      `${field} must be a canonical https URL without credentials, query parameters, or fragments`,
      field,
    );
  }
  return parsed.toString();
}

function validateProviderLabel(value: unknown, field: string): string {
  if (typeof value !== 'string' || !PROVIDER_NAME_RE.test(value.trim())) {
    fail(422, 'DIGESTION_INVALID_VALUE', `${field} must be a valid provider identifier`, field);
  }
  return value.trim();
}

function validateEgressRule(value: unknown, field: string): string {
  if (typeof value !== 'string' || !EGRESS_RULE_RE.test(value.trim())) {
    fail(
      422,
      'DIGESTION_EXTERNAL_ACT_INCOMPLETE',
      `Enabling an external provider requires an explicit egress allow rule in '${field}' (E1259)`,
      field,
    );
  }
  return value.trim();
}

function validateSecretRef(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SECRET_REF_RE.test(value.trim())) {
    fail(
      422,
      'DIGESTION_EXTERNAL_ACT_INCOMPLETE',
      `Enabling an external provider requires a secret reference ('secret-ref:...' or env reference) in '${field}', never a secret value (E1259)`,
      field,
    );
  }
  return value.trim();
}

export function defaultDigestionSettings(): DigestionSettingsPayload {
  return {
    embeddings: {
      mode: 'text',
      provider: 'local',
      providerName: LOCAL_EMBEDDING_PROVIDER_NAME,
      endpoint: null,
      egressRule: null,
      secretRef: null,
    },
    ocr: {
      enabled: true,
      languages: ['eng', 'pol'],
    },
    transcription: {
      enabled: false,
      provider: 'off',
      providerName: null,
      model: null,
      endpoint: null,
      egressRule: null,
      secretRef: null,
      maxMinutesPerFile: 60,
      maxMinutesPerDay: 240,
    },
  };
}

export function settingsFromDescriptor(
  digestion: DescriptorKnowledgeWriteDocument['digestion'],
  externalMeta?: ExternalAuditDetails,
): DigestionSettingsPayload {
  const defaults = defaultDigestionSettings();
  const embMode = digestion.embeddings ?? defaults.embeddings.mode;
  const embExternal = digestion.embeddingsExternal === true;
  const trMode = digestion.transcription ?? 'off';
  const trEnabled = trMode !== 'off';
  const trExternal = trMode === 'external' || digestion.transcriptionExternal === true;
  return {
    embeddings: {
      mode: embMode,
      provider: embExternal ? 'external' : 'local',
      providerName: embExternal
        ? (digestion.embeddingsProvider ?? 'external-provider')
        : LOCAL_EMBEDDING_PROVIDER_NAME,
      endpoint: embExternal ? (externalMeta?.embeddingsEndpoint ?? null) : null,
      egressRule: embExternal ? (externalMeta?.embeddingsEgressRule ?? null) : null,
      secretRef: embExternal ? (externalMeta?.embeddingsSecretRef ?? null) : null,
    },
    ocr: {
      enabled: digestion.ocr,
      languages: digestion.ocrLanguages?.length ? [...digestion.ocrLanguages] : [...defaults.ocr.languages],
    },
    transcription: {
      enabled: trEnabled,
      provider: trMode,
      providerName: trEnabled ? (digestion.transcriptionProvider ?? LOCAL_ASR_PROVIDER_NAME) : null,
      model: trEnabled ? (digestion.transcriptionModel ?? (trExternal ? null : LOCAL_ASR_MODEL)) : null,
      endpoint: trExternal ? (externalMeta?.transcriptionEndpoint ?? null) : null,
      egressRule: trExternal ? (externalMeta?.transcriptionEgressRule ?? null) : null,
      secretRef: trExternal ? (externalMeta?.transcriptionSecretRef ?? null) : null,
      maxMinutesPerFile: digestion.transcriptionMaxMinutesPerFile ?? defaults.transcription.maxMinutesPerFile,
      maxMinutesPerDay: digestion.transcriptionMaxMinutesPerDay ?? defaults.transcription.maxMinutesPerDay,
    },
  };
}

export function validateDigestionInput(raw: unknown): DigestionSettingsPayload {
  if (!isPlainObject(raw)) {
    fail(400, 'DIGESTION_INVALID_VALUE', 'Body must be a JSON object with embeddings, ocr, and transcription sections');
  }
  assertNoInlineSecrets(raw);

  const allowedTop = new Set(['embeddings', 'ocr', 'transcription', 'stepUpToken', 'allowUnacceptedLifecycleState', 'revision']);
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) {
      fail(400, 'UNKNOWN_FIELD', `Unknown field '${key}'`, key);
    }
  }

  const out = defaultDigestionSettings();

  if (raw.embeddings !== undefined) {
    if (!isPlainObject(raw.embeddings)) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'embeddings' must be an object", 'embeddings');
    }
    const emb = raw.embeddings;
    for (const key of Object.keys(emb)) {
      if (!['mode', 'provider', 'providerName', 'endpoint', 'egressRule', 'secretRef'].includes(key)) {
        fail(400, 'UNKNOWN_FIELD', `Unknown field 'embeddings.${key}'`, `embeddings.${key}`);
      }
    }
    const mode = emb.mode ?? out.embeddings.mode;
    if (typeof mode !== 'string' || !(DESCRIPTOR_DIGESTION_EMBEDDINGS as readonly string[]).includes(mode)) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'embeddings.mode' must be 'off', 'text', or 'multimodal'", 'embeddings.mode');
    }
    const provider = emb.provider ?? out.embeddings.provider;
    if (provider !== 'local' && provider !== 'external') {
      fail(422, 'DIGESTION_INVALID_VALUE', "'embeddings.provider' must be 'local' or 'external'", 'embeddings.provider');
    }
    if (provider === 'external') {
      if (mode === 'off') {
        fail(422, 'DIGESTION_EXTERNAL_ACT_INCOMPLETE', "Cannot enable an external embeddings provider while 'embeddings.mode' is 'off'", 'embeddings.mode');
      }
      out.embeddings = {
        mode: mode as DescriptorDigestionEmbeddingsMode,
        provider: 'external',
        providerName: validateProviderLabel(emb.providerName, 'embeddings.providerName'),
        endpoint: validateHttpsEndpoint(emb.endpoint, 'embeddings.endpoint'),
        egressRule: validateEgressRule(emb.egressRule, 'embeddings.egressRule'),
        secretRef: validateSecretRef(emb.secretRef, 'embeddings.secretRef'),
      };
    } else {
      out.embeddings = {
        mode: mode as DescriptorDigestionEmbeddingsMode,
        provider: 'local',
        providerName: emb.providerName !== undefined && emb.providerName !== null
          ? validateProviderLabel(emb.providerName, 'embeddings.providerName')
          : LOCAL_EMBEDDING_PROVIDER_NAME,
        endpoint: null,
        egressRule: null,
        secretRef: null,
      };
    }
  }

  if (raw.ocr !== undefined) {
    if (!isPlainObject(raw.ocr)) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'ocr' must be an object", 'ocr');
    }
    const ocr = raw.ocr;
    for (const key of Object.keys(ocr)) {
      if (!['enabled', 'languages'].includes(key)) {
        fail(400, 'UNKNOWN_FIELD', `Unknown field 'ocr.${key}'`, `ocr.${key}`);
      }
    }
    const enabled = ocr.enabled ?? out.ocr.enabled;
    if (typeof enabled !== 'boolean') {
      fail(422, 'DIGESTION_INVALID_VALUE', "'ocr.enabled' must be a boolean", 'ocr.enabled');
    }
    const rawLangs = ocr.languages ?? out.ocr.languages;
    if (!Array.isArray(rawLangs) || rawLangs.length < 1 || rawLangs.length > 16) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'ocr.languages' must contain between 1 and 16 language tags", 'ocr.languages');
    }
    const languages: string[] = [];
    for (const entry of rawLangs) {
      if (typeof entry !== 'string' || !OCR_LANG_RE.test(entry)) {
        fail(422, 'DIGESTION_INVALID_VALUE', "Each entry of 'ocr.languages' must be a lowercase ISO language tag", 'ocr.languages');
      }
      if (!languages.includes(entry)) languages.push(entry);
    }
    out.ocr = { enabled, languages };
  }

  if (raw.transcription !== undefined) {
    if (!isPlainObject(raw.transcription)) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'transcription' must be an object", 'transcription');
    }
    const tr = raw.transcription;
    for (const key of Object.keys(tr)) {
      if (!['enabled', 'provider', 'providerName', 'model', 'endpoint', 'egressRule', 'secretRef', 'maxMinutesPerFile', 'maxMinutesPerDay'].includes(key)) {
        fail(400, 'UNKNOWN_FIELD', `Unknown field 'transcription.${key}'`, `transcription.${key}`);
      }
    }
    const enabled = tr.enabled ?? out.transcription.enabled;
    if (typeof enabled !== 'boolean') {
      fail(422, 'DIGESTION_INVALID_VALUE', "'transcription.enabled' must be a boolean", 'transcription.enabled');
    }
    const provider = tr.provider ?? (enabled ? 'local' : 'off');
    if (typeof provider !== 'string' || !(DESCRIPTOR_DIGESTION_TRANSCRIPTION_MODES as readonly string[]).includes(provider)) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'transcription.provider' must be 'off', 'local', or 'external'", 'transcription.provider');
    }
    const maxFile = tr.maxMinutesPerFile ?? out.transcription.maxMinutesPerFile;
    const maxDay = tr.maxMinutesPerDay ?? out.transcription.maxMinutesPerDay;
    if (typeof maxFile !== 'number' || !Number.isInteger(maxFile) || maxFile < 1 || maxFile > 1440) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'transcription.maxMinutesPerFile' must be an integer in 1..1440", 'transcription.maxMinutesPerFile');
    }
    if (typeof maxDay !== 'number' || !Number.isInteger(maxDay) || maxDay < 1 || maxDay > 10080) {
      fail(422, 'DIGESTION_INVALID_VALUE', "'transcription.maxMinutesPerDay' must be an integer in 1..10080", 'transcription.maxMinutesPerDay');
    }
    if (!enabled || provider === 'off') {
      if (enabled && provider === 'off') {
        fail(422, 'DIGESTION_INVALID_VALUE', "'transcription.enabled: true' cannot specify provider 'off'", 'transcription.provider');
      }
      out.transcription = {
        enabled: false,
        provider: 'off',
        providerName: null,
        model: null,
        endpoint: null,
        egressRule: null,
        secretRef: null,
        maxMinutesPerFile: maxFile,
        maxMinutesPerDay: maxDay,
      };
    } else if (provider === 'external') {
      out.transcription = {
        enabled: true,
        provider: 'external',
        providerName: validateProviderLabel(tr.providerName, 'transcription.providerName'),
        model: validateProviderLabel(tr.model, 'transcription.model'),
        endpoint: validateHttpsEndpoint(tr.endpoint, 'transcription.endpoint'),
        egressRule: validateEgressRule(tr.egressRule, 'transcription.egressRule'),
        secretRef: validateSecretRef(tr.secretRef, 'transcription.secretRef'),
        maxMinutesPerFile: maxFile,
        maxMinutesPerDay: maxDay,
      };
    } else {
      out.transcription = {
        enabled: true,
        provider: 'local',
        providerName: tr.providerName !== undefined && tr.providerName !== null
          ? validateProviderLabel(tr.providerName, 'transcription.providerName')
          : LOCAL_ASR_PROVIDER_NAME,
        model: tr.model !== undefined && tr.model !== null
          ? validateProviderLabel(tr.model, 'transcription.model')
          : LOCAL_ASR_MODEL,
        endpoint: null,
        egressRule: null,
        secretRef: null,
        maxMinutesPerFile: maxFile,
        maxMinutesPerDay: maxDay,
      };
    }
  }

  return out;
}

export function previewDigestionWarnings(settings: DigestionSettingsPayload): string[] {
  const warnings: string[] = [];
  if (settings.embeddings.mode === 'off') {
    warnings.push('Embeddings are off: uploads are indexed for word search only.');
  } else if (settings.embeddings.provider === 'external') {
    const scope = settings.embeddings.mode === 'multimodal' ? 'Text chunks, images, and audio' : 'Text chunks';
    warnings.push(
      `${scope} and search queries will be sent to ${settings.embeddings.providerName} for embedding. RelayBrain cannot erase provider copies.`,
    );
  }
  if (!settings.transcription.enabled || settings.transcription.provider === 'off') {
    warnings.push('Transcription is off: uploaded audio and video files are not transcribed.');
  } else if (settings.transcription.provider === 'external') {
    warnings.push(
      `Audio tracks will be sent to ${settings.transcription.providerName} (${settings.transcription.model}) for transcription. RelayBrain cannot erase provider copies.`,
    );
  }
  return warnings;
}

export function honestDigestionBadges(settings: DigestionSettingsPayload): string[] {
  const badges: string[] = [];
  if (settings.embeddings.mode === 'off') {
    badges.push('word search only');
  } else if (settings.embeddings.provider === 'external') {
    badges.push(`sent to ${settings.embeddings.providerName}`);
  } else if (settings.embeddings.mode === 'multimodal') {
    badges.push('multimodal search (local)');
  } else {
    badges.push('text search (local)');
  }

  if (!settings.transcription.enabled || settings.transcription.provider === 'off') {
    badges.push('not transcribed (off)');
  } else if (settings.transcription.provider === 'external') {
    badges.push(`sent to ${settings.transcription.providerName}`);
  } else {
    badges.push(`transcribed (${settings.transcription.providerName ?? LOCAL_ASR_PROVIDER_NAME})`);
  }

  if (!settings.ocr.enabled) {
    badges.push('OCR off');
  }
  return badges;
}

export function descriptorDigestionFromSettings(
  settings: DigestionSettingsPayload,
  layout: DescriptorDocumentLayout,
): DescriptorKnowledgeWriteDocument['digestion'] {
  const out: DescriptorKnowledgeWriteDocument['digestion'] = {
    ocr: settings.ocr.enabled,
    ocrLanguages: [...settings.ocr.languages],
    captions: false,
    layout,
    embeddings: settings.embeddings.mode,
    embeddingsExternal: settings.embeddings.provider === 'external',
    transcription: settings.transcription.enabled ? settings.transcription.provider : 'off',
    transcriptionExternal: settings.transcription.enabled && settings.transcription.provider === 'external',
    transcriptionMaxMinutesPerFile: settings.transcription.maxMinutesPerFile,
    transcriptionMaxMinutesPerDay: settings.transcription.maxMinutesPerDay,
  };
  if (settings.embeddings.mode !== 'off') {
    out.embeddingsProvider = settings.embeddings.provider === 'external'
      ? settings.embeddings.providerName
      : 'local';
  }
  if (settings.transcription.enabled && settings.transcription.providerName) {
    out.transcriptionProvider = settings.transcription.providerName;
  }
  if (settings.transcription.enabled && settings.transcription.model) {
    out.transcriptionModel = settings.transcription.model;
  }
  return out;
}

async function latestExternalAuditMap(serviceIds: string[]): Promise<Map<string, {
  external: ExternalAuditDetails;
  occurredAt: string | null;
  actorHandle: string | null;
}>> {
  const map = new Map<string, { external: ExternalAuditDetails; occurredAt: string | null; actorHandle: string | null }>();
  if (serviceIds.length === 0) return map;
  const result = await pool.query(
    `SELECT DISTINCT ON (resource_id) resource_id, metadata, occurred_at, actor_handle
       FROM audit_events
      WHERE action = $1 AND outcome = 'success' AND resource_type = 'service' AND resource_id = ANY($2::text[])
      ORDER BY resource_id, occurred_at DESC`,
    [KNOWLEDGE_DIGESTION_AUDIT_ACTION, serviceIds],
  );
  for (const row of result.rows) {
    const ext = row.metadata?.externalProviders ?? {};
    map.set(String(row.resource_id).toLowerCase(), {
      external: {
        embeddingsEndpoint: typeof ext.embeddingsEndpoint === 'string' ? ext.embeddingsEndpoint : null,
        embeddingsEgressRule: typeof ext.embeddingsEgressRule === 'string' ? ext.embeddingsEgressRule : null,
        embeddingsSecretRef: typeof ext.embeddingsSecretRef === 'string' ? ext.embeddingsSecretRef : null,
        transcriptionEndpoint: typeof ext.transcriptionEndpoint === 'string' ? ext.transcriptionEndpoint : null,
        transcriptionEgressRule: typeof ext.transcriptionEgressRule === 'string' ? ext.transcriptionEgressRule : null,
        transcriptionSecretRef: typeof ext.transcriptionSecretRef === 'string' ? ext.transcriptionSecretRef : null,
      },
      occurredAt: row.occurred_at ? new Date(row.occurred_at).toISOString() : null,
      actorHandle: typeof row.actor_handle === 'string' ? row.actor_handle : null,
    });
  }
  return map;
}

async function loadDocumentCapableSource(idOrSlug: string): Promise<{
  service: ServiceRecord;
  descriptor: ServiceDescriptor;
  documentBlock: DescriptorKnowledgeWriteDocument;
}> {
  let service: ServiceRecord;
  try {
    service = await serviceRegistry.getByIdOrSlug(idOrSlug);
  } catch (e) {
    if (e instanceof ServiceRegistryError && e.status === 404) {
      fail(404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'No such knowledge source');
    }
    throw e;
  }
  if (service.retiredAt !== null || service.status === 'retired') {
    fail(404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'No such knowledge source');
  }
  const version = await serviceRegistry.getCurrentDescriptor(service.id);
  const writeBlock = version.descriptor.knowledgeSource?.write;
  if (!writeBlock || !(writeBlock.kinds as readonly string[]).includes('document') || !writeBlock.document) {
    fail(404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'No such document-capable knowledge source');
  }
  return { service, descriptor: version.descriptor, documentBlock: writeBlock.document };
}

export class KnowledgeDigestionSettingsService {
  async listSources(): Promise<DigestionSourceView[]> {
    const capable = await knowledgeSourceService.listKnowledgeCapableSources();
    const docSources = capable.filter((s) => !s.inProcess && Boolean(s.documents));
    if (docSources.length === 0) return [];
    const auditMap = await latestExternalAuditMap(docSources.map((s) => s.id.toLowerCase()));
    const views: DigestionSourceView[] = [];
    for (const s of docSources) {
      let service: ServiceRecord;
      try {
        service = await serviceRegistry.getByIdOrSlug(s.id);
      } catch (e) {
        if (e instanceof ServiceRegistryError && e.status === 404) continue;
        throw e;
      }
      const auditInfo = auditMap.get(s.id.toLowerCase());
      const doc = s.documents!;
      const settings = settingsFromDescriptor(doc.digestion, auditInfo?.external);
      views.push({
        id: s.id,
        slug: s.slug,
        name: s.name,
        description: s.description,
        builtInDefault: isBuiltInDefaultSlug(s.slug),
        revision: service.revision,
        descriptorVersion: service.currentDescriptorVersion,
        layout: doc.digestion.layout,
        allowedNetworks: service.knowledgeAllowedNetworks,
        settings,
        badges: honestDigestionBadges(settings),
        warnings: previewDigestionWarnings(settings),
        lastUpdatedAt: auditInfo?.occurredAt ?? null,
        lastUpdatedBy: auditInfo?.actorHandle ?? null,
      });
    }
    return views;
  }

  async preview(serviceId: string, rawBody: unknown): Promise<DigestionPreviewResult> {
    const { service, documentBlock } = await loadDocumentCapableSource(serviceId);
    const auditMap = await latestExternalAuditMap([service.id.toLowerCase()]);
    const before = settingsFromDescriptor(documentBlock.digestion, auditMap.get(service.id.toLowerCase())?.external);
    const after = validateDigestionInput(rawBody);
    return {
      serviceId: service.id,
      slug: service.slug,
      name: service.name,
      revision: service.revision,
      before,
      after,
      badges: honestDigestionBadges(after),
      warnings: previewDigestionWarnings(after),
      externalProviders: {
        embeddings: after.embeddings.provider === 'external',
        transcription: after.transcription.enabled && after.transcription.provider === 'external',
      },
      requiresStepUp: true,
    };
  }

  async update(
    serviceId: string,
    rawBody: unknown,
    opts: {
      principalId: string;
      actor: AuditActor;
      revision?: string;
      stepUpToken?: unknown;
      allowUnacceptedLifecycleState?: boolean;
    },
  ): Promise<DigestionUpdateResult> {
    const { service, descriptor, documentBlock } = await loadDocumentCapableSource(serviceId);
    const auditMap = await latestExternalAuditMap([service.id.toLowerCase()]);
    const before = settingsFromDescriptor(documentBlock.digestion, auditMap.get(service.id.toLowerCase())?.external);
    const after = validateDigestionInput(rawBody);

    const nextDigestion = descriptorDigestionFromSettings(after, documentBlock.digestion.layout);
    const warnings = previewDigestionWarnings(after);
    const badges = honestDigestionBadges(after);

    const nextDescriptor: ServiceDescriptor = {
      ...descriptor,
      knowledgeSource: {
        ...descriptor.knowledgeSource!,
        write: {
          ...descriptor.knowledgeSource!.write!,
          kinds: ['note', 'document'],
          document: {
            ...documentBlock,
            digestion: nextDigestion,
          },
        },
      },
    };

    if (JSON.stringify(before) === JSON.stringify(after)) {
      fail(409, 'DIGESTION_UNCHANGED', 'Proposed digestion settings are identical to the current configuration');
    }

    if (typeof opts.stepUpToken !== 'string' || opts.stepUpToken.trim().length === 0) {
      throw await stepUpRequiredError(
        opts.principalId,
        KNOWLEDGE_DIGESTION_STEP_UP_ACTION,
        service.id.toLowerCase(),
        'Updating deployment digestion settings requires a live single-use step-up confirmation',
      );
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const consumedStepUp = await stepUpService.consume(client, {
        token: opts.stepUpToken,
        principalId: opts.principalId,
        action: KNOWLEDGE_DIGESTION_STEP_UP_ACTION,
        targetId: service.id.toLowerCase(),
        authMethod: opts.actor.authMethod,
      });

      let publication;
      try {
        publication = await serviceRegistry.publishDescriptor(
          service.id,
          nextDescriptor,
          opts.revision ?? service.revision,
          opts.principalId,
          {
            transaction: client,
            allowDeliberateStop: Boolean(opts.allowUnacceptedLifecycleState),
          },
        );
      } catch (e) {
        if (e instanceof ServiceRegistryError && e.code === 'DESCRIPTOR_UNCHANGED') {
          fail(409, 'DIGESTION_UNCHANGED', 'Proposed digestion settings are identical to the current descriptor');
        }
        if (e instanceof DescriptorError || e instanceof ServiceRegistryError) {
          throw e;
        }
        throw e;
      }

      const auditEvent = await auditService.record({
        action: KNOWLEDGE_DIGESTION_AUDIT_ACTION,
        actor: opts.actor,
        resourceType: 'service',
        resourceId: service.id,
        metadata: {
          slug: service.slug,
          descriptorVersion: publication.descriptorVersion.version,
          stepUpTokenId: consumedStepUp.tokenId,
          stepUpMethod: consumedStepUp.method,
          before: {
            embeddingsMode: before.embeddings.mode,
            embeddingsProvider: before.embeddings.provider,
            embeddingsProviderName: before.embeddings.providerName,
            ocrEnabled: before.ocr.enabled,
            ocrLanguages: before.ocr.languages,
            transcriptionEnabled: before.transcription.enabled,
            transcriptionProvider: before.transcription.provider,
            transcriptionProviderName: before.transcription.providerName,
            transcriptionModel: before.transcription.model,
            transcriptionMaxMinutesPerFile: before.transcription.maxMinutesPerFile,
            transcriptionMaxMinutesPerDay: before.transcription.maxMinutesPerDay,
          },
          after: {
            embeddingsMode: after.embeddings.mode,
            embeddingsProvider: after.embeddings.provider,
            embeddingsProviderName: after.embeddings.providerName,
            ocrEnabled: after.ocr.enabled,
            ocrLanguages: after.ocr.languages,
            transcriptionEnabled: after.transcription.enabled,
            transcriptionProvider: after.transcription.provider,
            transcriptionProviderName: after.transcription.providerName,
            transcriptionModel: after.transcription.model,
            transcriptionMaxMinutesPerFile: after.transcription.maxMinutesPerFile,
            transcriptionMaxMinutesPerDay: after.transcription.maxMinutesPerDay,
          },
          externalProviders: {
            embeddingsEndpoint: after.embeddings.endpoint,
            embeddingsEgressRule: after.embeddings.egressRule,
            embeddingsSecretRef: after.embeddings.secretRef,
            transcriptionEndpoint: after.transcription.endpoint,
            transcriptionEgressRule: after.transcription.egressRule,
            transcriptionSecretRef: after.transcription.secretRef,
          },
        },
      }, client);

      await client.query('COMMIT');
      return {
        service: publication.service,
        descriptorVersion: publication.descriptorVersion,
        settings: after,
        badges,
        warnings,
        auditId: auditEvent.id,
      };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}

export const knowledgeDigestionSettingsService = new KnowledgeDigestionSettingsService();

export type DigestionCaughtError = KnowledgeDigestionError | StepUpError | DescriptorError | ServiceRegistryError;
