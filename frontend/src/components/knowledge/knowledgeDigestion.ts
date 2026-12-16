/**
 * Client model & honest badge helpers for deployment digestion settings (ATT-B5, design §6.1 / §8).
 */
import { authenticatedFetch } from '../../utils/auth';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type DigestionEmbeddingsMode = 'off' | 'text' | 'multimodal';
export type DigestionOcrProvider = 'tesseract' | 'local' | 'external';
export type DigestionOcrMode = 'openai-vision' | 'ocr-json';
export type DigestionVisionProvider = 'off' | 'local' | 'external';
export type DigestionTranscriptionMode = 'off' | 'local' | 'external';

export interface DescriptorDigestionSummary {
  ocr: boolean;
  ocrProvider?: string;
  ocrLanguages?: string[];
  captions: boolean;
  visionProvider?: string;
  visionModel?: string;
  layout: 'docling' | 'text';
  embeddings?: DigestionEmbeddingsMode;
  embeddingsExternal?: boolean;
  embeddingsProvider?: string;
  transcription?: DigestionTranscriptionMode;
  transcriptionExternal?: boolean;
  transcriptionProvider?: string;
  transcriptionModel?: string;
  transcriptionMaxMinutesPerFile?: number;
  transcriptionMaxMinutesPerDay?: number;
}

export interface DigestionBadge {
  label: string;
  tone: 'neutral' | 'warning' | 'external';
}

export interface DigestionSettingsPayload {
  embeddings: {
    mode: DigestionEmbeddingsMode;
    provider: 'local' | 'external';
    providerName: string;
    endpoint: string | null;
    egressRule: string | null;
    secretRef: string | null;
  };
  ocr: {
    enabled: boolean;
    languages: string[];
    provider?: DigestionOcrProvider;
    mode?: DigestionOcrMode;
    providerName?: string | null;
    model?: string | null;
    endpoint?: string | null;
    egressRule?: string | null;
    secretRef?: string | null;
    maxPages?: number;
  };
  vision?: {
    enabled: boolean;
    provider: DigestionVisionProvider;
    providerName: string | null;
    model: string | null;
    endpoint: string | null;
    egressRule: string | null;
    secretRef: string | null;
    maxTokens: number;
  };
  transcription: {
    enabled: boolean;
    provider: DigestionTranscriptionMode;
    providerName: string | null;
    model: string | null;
    endpoint: string | null;
    egressRule: string | null;
    secretRef: string | null;
    maxMinutesPerFile: number;
    maxMinutesPerDay: number;
  };
}

export interface DigestionSourceView {
  id: string;
  slug: string;
  name: string;
  description: string;
  builtInDefault: boolean;
  revision: string;
  descriptorVersion: number | null;
  layout: 'docling' | 'text';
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
    ocr?: boolean;
    vision?: boolean;
    transcription: boolean;
  };
  requiresStepUp: true;
}

export function parseDescriptorDigestion(rawDocuments: unknown): DescriptorDigestionSummary | null {
  if (!rawDocuments || typeof rawDocuments !== 'object') return null;
  const d = (rawDocuments as Record<string, unknown>).digestion;
  if (!d || typeof d !== 'object') return null;
  const raw = d as Record<string, unknown>;
  const ocr = raw.ocr !== false;
  const captions = raw.captions === true;
  const layout = raw.layout === 'text' ? 'text' : 'docling';
  const embeddings = raw.embeddings === 'off' || raw.embeddings === 'text' || raw.embeddings === 'multimodal'
    ? raw.embeddings
    : undefined;
  const transcription = raw.transcription === 'off' || raw.transcription === 'local' || raw.transcription === 'external'
    ? raw.transcription
    : undefined;
  return {
    ocr,
    ...(typeof raw.ocrProvider === 'string' ? { ocrProvider: raw.ocrProvider } : {}),
    ...(Array.isArray(raw.ocrLanguages)
      ? { ocrLanguages: raw.ocrLanguages.filter((x): x is string => typeof x === 'string') }
      : {}),
    captions,
    ...(typeof raw.visionProvider === 'string' ? { visionProvider: raw.visionProvider } : {}),
    ...(typeof raw.visionModel === 'string' ? { visionModel: raw.visionModel } : {}),
    layout,
    ...(embeddings ? { embeddings } : {}),
    ...(typeof raw.embeddingsExternal === 'boolean' ? { embeddingsExternal: raw.embeddingsExternal } : {}),
    ...(typeof raw.embeddingsProvider === 'string' ? { embeddingsProvider: raw.embeddingsProvider } : {}),
    ...(transcription ? { transcription } : {}),
    ...(typeof raw.transcriptionExternal === 'boolean' ? { transcriptionExternal: raw.transcriptionExternal } : {}),
    ...(typeof raw.transcriptionProvider === 'string' ? { transcriptionProvider: raw.transcriptionProvider } : {}),
    ...(typeof raw.transcriptionModel === 'string' ? { transcriptionModel: raw.transcriptionModel } : {}),
    ...(typeof raw.transcriptionMaxMinutesPerFile === 'number'
      ? { transcriptionMaxMinutesPerFile: raw.transcriptionMaxMinutesPerFile }
      : {}),
    ...(typeof raw.transcriptionMaxMinutesPerDay === 'number'
      ? { transcriptionMaxMinutesPerDay: raw.transcriptionMaxMinutesPerDay }
      : {}),
  };
}

/** Honest user-visible digestion badges (§6.1). */
export function honestBadgesFromDescriptor(digestion: DescriptorDigestionSummary): DigestionBadge[] {
  const badges: DigestionBadge[] = [];
  const emb = digestion.embeddings ?? 'text';
  if (emb === 'off') {
    badges.push({ label: 'word search only', tone: 'warning' });
  } else if (digestion.embeddingsExternal === true && digestion.embeddingsProvider) {
    badges.push({ label: `sent to ${digestion.embeddingsProvider}`, tone: 'external' });
  } else if (emb === 'multimodal') {
    badges.push({ label: 'multimodal search (local)', tone: 'neutral' });
  } else {
    badges.push({ label: 'text search (local)', tone: 'neutral' });
  }

  const tr = digestion.transcription ?? 'off';
  if (tr === 'off') {
    badges.push({ label: 'not transcribed (off)', tone: 'neutral' });
  } else if (digestion.transcriptionExternal === true && digestion.transcriptionProvider) {
    badges.push({ label: `sent to ${digestion.transcriptionProvider}`, tone: 'external' });
  } else {
    badges.push({
      label: digestion.transcriptionProvider ? `transcribed (${digestion.transcriptionProvider})` : 'transcribed (local)',
      tone: 'neutral',
    });
  }

  if (!digestion.ocr) {
    badges.push({ label: 'OCR off', tone: 'warning' });
  } else if (digestion.ocrProvider && digestion.ocrLanguages?.length) {
    badges.push({
      label: `OCR (${digestion.ocrProvider}: ${digestion.ocrLanguages.join(', ')})`,
      tone: 'neutral',
    });
  } else if (digestion.ocrProvider) {
    badges.push({ label: `OCR (${digestion.ocrProvider})`, tone: 'neutral' });
  } else if (digestion.ocrLanguages?.length) {
    badges.push({ label: `OCR (${digestion.ocrLanguages.join(', ')})`, tone: 'neutral' });
  } else {
    badges.push({ label: 'OCR on', tone: 'neutral' });
  }

  if (digestion.captions) {
    if (digestion.visionProvider && digestion.visionModel) {
      badges.push({
        label: `captions (${digestion.visionProvider}: ${digestion.visionModel})`,
        tone: 'neutral',
      });
    } else if (digestion.visionProvider) {
      badges.push({ label: `captions (${digestion.visionProvider})`, tone: 'neutral' });
    } else {
      badges.push({ label: 'image captions on', tone: 'neutral' });
    }
  }
  return badges;
}

export async function loadDigestionSources(signal?: AbortSignal): Promise<DigestionSourceView[]> {
  const res = await authenticatedFetch(`${API}/knowledge-digestion-settings`, { signal });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error((body && typeof body.message === 'string' && body.message) || 'Failed to load digestion settings');
  }
  return Array.isArray(body?.sources) ? (body.sources as DigestionSourceView[]) : [];
}

export async function previewDigestionSettings(
  sourceId: string,
  payload: Record<string, unknown>,
): Promise<DigestionPreviewResult> {
  const res = await authenticatedFetch(`${API}/knowledge-digestion-settings/${encodeURIComponent(sourceId)}/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error((body && typeof body.message === 'string' && body.message) || 'Preview refused');
  }
  return body as DigestionPreviewResult;
}

export async function sendDigestionSettingsUpdate(
  sourceId: string,
  payload: Record<string, unknown>,
  revision: string,
  stepUpToken: string,
): Promise<Response> {
  return authenticatedFetch(`${API}/knowledge-digestion-settings/${encodeURIComponent(sourceId)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'If-Match': revision,
    },
    body: JSON.stringify({
      ...payload,
      ...(stepUpToken ? { stepUpToken } : {}),
    }),
  });
}
