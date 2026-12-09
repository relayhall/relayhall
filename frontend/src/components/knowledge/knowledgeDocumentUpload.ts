/**
 * Dashboard document upload client over the governed document door (ATT-B1, E1321 §4, §10):
 *
 *   PUT  /api/knowledge-writes/documents/propose         stream bytes + sha256 + target/taskId
 *   POST /api/knowledge-writes/preview                   refresh live audience & preview digest
 *   POST /api/knowledge-writes/commit                    commit the previewed proposal (Idempotency-Key)
 *   POST /api/knowledge-sources/:id/documents/status     honest digestion status after commit
 *
 * Writes never skip preview. Documentation (`shared`) admits listed shared writers only.
 */
import { authenticatedFetch } from '../../utils/auth';
import {
  compartmentText,
  type KnowledgeCompartment,
  type KnowledgeSource,
} from './knowledgeModel';
import {
  compartmentKindOf,
  formatAudienceLines,
  loadWritableProjects,
  type NoteAudienceView,
  type WritableProject,
} from './knowledgeNoteWrite';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type DocumentDestinationKind = 'default' | 'shared' | 'project';

export interface DocumentDestinationOption {
  value: DocumentDestinationKind;
  label: string;
  hint: string;
}

export const DOCUMENT_DESTINATION_OPTIONS: readonly DocumentDestinationOption[] = [
  { value: 'default', label: 'Private save', hint: 'Saved to your personal compartment.' },
  { value: 'shared', label: 'Documentation', hint: 'Shared area (listed shared writers only).' },
  { value: 'project', label: 'Project', hint: 'Shared with this Project\u2019s readers.' },
];

export const DEFAULT_DOCUMENT_MAX_BYTES = 16 * 1024 * 1024;

export interface TaskUploadContext {
  taskId: string;
  taskTitle: string;
  projectId: string | null;
  projectName?: string | null;
}

export interface DocumentProposalView {
  sourceId: string;
  auditRef: string;
  proposalId: string;
  previewDigest: string;
  expiresAt: string;
  expectedRevision: string;
  sha256: string;
  byteLength: number;
  mediaType: string;
  originalFilename: string | null;
  compartment: KnowledgeCompartment;
  compartmentKind: string | null;
  audience: NoteAudienceView;
  scanSummary: string;
  sampleText: string | null;
  notices: string[];
  taskWithoutProjectFallback: boolean;
}

export interface DocumentCommitReceipt {
  sourceId: string;
  auditRef: string;
  handle: string;
  noteId?: string;
  derivedHandle?: string;
  compartment: KnowledgeCompartment;
  sha256: string;
  byteLength: number;
  mediaType: string;
  originalFilename: string | null;
  digestionState: string;
  committedAt: string;
}

export interface DocumentStatusView {
  sourceId: string;
  handle: string;
  derivedHandle?: string;
  digestionState: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
  pageCount?: number | null;
  quarantined: boolean;
  quarantineReason?: string | null;
  reviewPaused: boolean;
}

export class DocumentUploadRefusalError extends Error {
  constructor(
    message: string,
    readonly details: {
      code?: string;
      field?: string;
      auditRef?: string;
      refusedBy?: string;
      status: number;
    },
  ) {
    super(message);
    this.name = 'DocumentUploadRefusalError';
  }
}

export function uploadableDocumentSourcesOf(sources: readonly KnowledgeSource[]): KnowledgeSource[] {
  return sources.filter((source) => !source.inProcess && Boolean(source.documents));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

export function inferDocumentMediaType(file: Pick<File, 'name' | 'type'>): string {
  const normalizedType = String(file.type || '').split(';')[0].trim().toLowerCase();
  if (normalizedType) return normalizedType;
  const ext = file.name.includes('.') ? file.name.split('.').pop()!.trim().toLowerCase() : '';
  return EXTENSION_MEDIA_TYPES[ext] || 'application/octet-stream';
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes, 0);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  if (globalThis.crypto?.subtle) {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // Non-secure contexts fall back to pure JS SHA-256.
    }
  }
  return sha256FallbackHex(bytes);
}

export function encodeDocumentMetaHeader(meta: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(meta));
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function newDocumentCommitIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `doc-commit-${globalThis.crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `doc-commit-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function formatDigestionStatus(state: string, quarantineReason?: string | null): { label: string; detail: string } {
  const s = (state || '').trim();
  if (s === 'done') {
    return { label: 'Indexed', detail: 'Digestion finished and indexed for search.' };
  }
  if (s === 'queued' || s === 'pending' || s === 'processing') {
    return { label: 'Digestion in progress', detail: 'Stored safely. Text extraction and indexing are still running.' };
  }
  if (s === 'quarantined') {
    return {
      label: 'Quarantined',
      detail: quarantineReason
        ? `Stored paused (${quarantineReason}); not indexed until released.`
        : 'Stored paused by secret scan; not indexed until owner release.',
    };
  }
  if (s.startsWith('stored-only:')) {
    const reason = s.slice('stored-only:'.length) || 'unsupported format';
    return { label: `Stored, not searchable: ${reason}`, detail: 'Original file can be downloaded, but its text is not searchable.' };
  }
  if (s.startsWith('absent:')) {
    const reason = s.slice('absent:'.length) || 'not digested';
    return { label: `Not digested: ${reason}`, detail: 'Original file was saved without derived text.' };
  }
  return { label: s || 'Committed', detail: 'File committed to the knowledge source.' };
}

function extractScanSummary(result: Record<string, unknown>): string {
  const preview = (typeof result.preview === 'object' && result.preview !== null ? result.preview : {}) as Record<string, unknown>;
  const scan = (result.scan ?? preview.scan ?? result.malware ?? preview.malware) as unknown;
  if (typeof scan === 'string' && scan.trim()) return scan.trim();
  if (typeof scan === 'object' && scan !== null) {
    const rec = scan as Record<string, unknown>;
    if (typeof rec.summary === 'string' && rec.summary.trim()) return rec.summary.trim();
    if (typeof rec.status === 'string' && rec.status.trim()) {
      return rec.signatures_date ? `${rec.status} (signatures of ${String(rec.signatures_date)})` : rec.status;
    }
  }
  return 'malware: not scanned (structural validation + secret scan apply)';
}

function extractSampleText(result: Record<string, unknown>): string | null {
  const preview = (typeof result.preview === 'object' && result.preview !== null ? result.preview : {}) as Record<string, unknown>;
  for (const cand of [result.sample, preview.sample, result.sample_text, preview.sample_text, result.text_sample, preview.text_sample]) {
    if (typeof cand === 'string' && cand.trim()) return cand;
  }
  return null;
}

function extractNotices(result: Record<string, unknown>, taskWithoutProjectFallback: boolean): string[] {
  const notices: string[] = [];
  if (taskWithoutProjectFallback) {
    notices.push('This Task has no Project; the file lands in your personal compartment.');
  }
  const rawNotices = result.notices ?? result.warnings;
  if (Array.isArray(rawNotices)) {
    for (const entry of rawNotices) {
      if (typeof entry === 'string' && entry.trim()) notices.push(entry.trim());
    }
  }
  if (typeof result.external_provider_warning === 'string' && result.external_provider_warning.trim()) {
    notices.push(result.external_provider_warning.trim());
  }
  return notices;
}

function formatUploadRefusal(status: number, body: unknown): DocumentUploadRefusalError {
  const rec = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const code = typeof rec.code === 'string' ? rec.code : undefined;
  const field = typeof rec.field === 'string' ? rec.field : undefined;
  const auditRef = typeof rec.auditRef === 'string' ? rec.auditRef : undefined;
  const refusedBy = typeof rec.refusedBy === 'string' ? rec.refusedBy : undefined;

  if (status === 403 && code === 'FORBIDDEN') {
    return new DocumentUploadRefusalError('You do not have permission to upload documents (knowledge-documents:write required).', {
      code, field, auditRef, refusedBy, status,
    });
  }
  const serverMessage = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : null;
  const CODE_MESSAGES: Record<string, string> = {
    target_not_writable: 'You cannot write to that destination.',
    audience_exceeds_basis: 'The chosen destination is wider than your write basis allows.',
    target_mismatch: 'The upload destination does not match the selected context.',
    content_secret_suspect: 'The text file appears to contain a secret and was refused before storing.',
    media_type_unsupported: 'This file media type is not supported by the selected knowledge source.',
    media_mismatch: 'The file content bytes do not match the declared media type.',
    too_large: 'The file exceeds the knowledge source size limit.',
    active_content: 'The file contains active or executable content and was refused.',
    encrypted: 'Encrypted PDFs cannot be ingested and were refused.',
    structure_limit: 'The archive exceeds structural safety limits and was refused.',
    inspection_failed: 'The file failed pre-commit inspection and was refused.',
    preview_mismatch: 'The preview is out of date. Refresh the preview before committing.',
    proposal_expired: 'This upload proposal expired. Upload and preview again.',
    daily_cap: 'Your daily document upload limit has been reached.',
    staging_full: 'Upload staging is temporarily full. Try again shortly.',
    store_full: 'The knowledge store has reached its free-space floor.',
    forbidden: 'Uploads are not enabled for this Account on the selected knowledge source.',
    source_required: 'Select a knowledge source for this upload.',
    source_not_write_capable: 'The selected knowledge source does not accept document uploads.',
  };
  const message = (code && CODE_MESSAGES[code]) || serverMessage || 'The document upload was refused.';
  return new DocumentUploadRefusalError(message, { code, field, auditRef, refusedBy, status });
}

function parseDocumentProposal(
  data: Record<string, unknown>,
  fallbackSourceId: string | null,
  fallbackMeta: { mediaType: string; originalFilename: string | null; sha256: string; byteLength: number; taskWithoutProjectFallback: boolean },
): DocumentProposalView {
  const res = (typeof data.result === 'object' && data.result !== null ? data.result : {}) as Record<string, unknown>;
  const target = (typeof res.target === 'object' && res.target !== null ? res.target : {}) as Record<string, unknown>;
  const compartment = (target.compartment ?? res.compartment ?? '') as KnowledgeCompartment;
  const sha = String(res.sha256 ?? res.content_sha256 ?? fallbackMeta.sha256);
  const byteLength = Number(res.byte_length ?? fallbackMeta.byteLength);
  const mediaType = String(res.media_type ?? fallbackMeta.mediaType);
  const originalFilename = typeof res.original_filename === 'string'
    ? res.original_filename
    : fallbackMeta.originalFilename;

  return {
    sourceId: String(data.source || fallbackSourceId || ''),
    auditRef: String(data.auditRef || ''),
    proposalId: String(res.proposal_id || ''),
    previewDigest: String(res.preview_digest || ''),
    expiresAt: String(res.expires_at || ''),
    expectedRevision: String(res.expected_revision || 'absent'),
    sha256: sha,
    byteLength,
    mediaType,
    originalFilename,
    compartment,
    compartmentKind: compartmentKindOf(compartment),
    audience: (typeof res.audience === 'object' && res.audience !== null ? res.audience : {}) as NoteAudienceView,
    scanSummary: extractScanSummary(res),
    sampleText: extractSampleText(res),
    notices: extractNotices(res, fallbackMeta.taskWithoutProjectFallback),
    taskWithoutProjectFallback: fallbackMeta.taskWithoutProjectFallback,
  };
}

export async function loadDocumentSharedWriterStatus(
  sourceId: string | null,
  signal?: AbortSignal,
): Promise<boolean> {
  const qs = sourceId ? `?source=${encodeURIComponent(sourceId)}` : '';
  const response = await authenticatedFetch(`${API}/knowledge-shared-writers${qs}`, { signal });
  if (!response.ok) return false;
  const data = (await response.json()) as { youCanWrite?: unknown };
  return data.youCanWrite === true;
}

export { loadWritableProjects, formatAudienceLines, type WritableProject };

export async function proposeDocumentUpload(input: {
  sourceId: string | null;
  file: File;
  destination: DocumentDestinationKind;
  projectId: string;
  taskContext?: TaskUploadContext | null;
  maxBytes?: number;
  mediaConfig?: { maxBytes: number; mediaTypes: string[] } | null;
  signal?: AbortSignal;
}): Promise<DocumentProposalView> {
  const docMaxBytes = input.maxBytes ?? DEFAULT_DOCUMENT_MAX_BYTES;
  const mediaType = inferDocumentMediaType(input.file);
  const supportsLargeMedia = Boolean(
    input.mediaConfig
    && input.mediaConfig.mediaTypes.includes(mediaType)
    && input.file.size > docMaxBytes,
  );
  const effectiveMaxBytes = supportsLargeMedia ? input.mediaConfig!.maxBytes : docMaxBytes;
  if (input.file.size < 1) {
    throw new DocumentUploadRefusalError('Select a non-empty file to upload.', { status: 400, code: 'content_invalid' });
  }
  if (input.file.size > effectiveMaxBytes) {
    throw new DocumentUploadRefusalError(`File exceeds the ${formatBytes(effectiveMaxBytes)} source limit.`, { status: 413, code: 'too_large' });
  }
  const bytes = typeof input.file.arrayBuffer === 'function'
    ? new Uint8Array(await input.file.arrayBuffer())
    : await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error || new Error('Could not read the selected file.'));
      reader.readAsArrayBuffer(input.file);
    });
  if (bytes.byteLength < 1) {
    throw new DocumentUploadRefusalError('Select a non-empty file to upload.', { status: 400, code: 'content_invalid' });
  }
  const sha256 = await sha256HexBytes(bytes);
  const target: unknown = input.taskContext
    ? 'default'
    : input.destination === 'shared'
      ? 'shared'
      : input.destination === 'project'
        ? { projectId: input.projectId.trim() }
        : 'default';

  const meta: Record<string, unknown> = {
    media_type: mediaType,
    target,
    ...(input.file.name ? { original_filename: input.file.name } : {}),
    ...(input.sourceId ? { source: input.sourceId } : {}),
    ...(input.taskContext ? { taskId: input.taskContext.taskId } : {}),
  };

  const proposePath = supportsLargeMedia ? '/knowledge-writes/media/propose' : '/knowledge-writes/documents/propose';
  const response = await authenticatedFetch(`${API}${proposePath}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-RH-Document-Sha256': sha256,
      'X-RH-Document-Meta': encodeDocumentMetaHeader(meta),
    },
    body: bytes.slice().buffer,
    signal: input.signal,
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  if (!response.ok || data.success === false) {
    throw formatUploadRefusal(response.status, data);
  }
  return parseDocumentProposal(data, input.sourceId, {
    mediaType,
    originalFilename: input.file.name || null,
    sha256,
    byteLength: bytes.byteLength,
    taskWithoutProjectFallback: Boolean(input.taskContext && !input.taskContext.projectId),
  });
}

export async function previewDocumentUpload(input: {
  sourceId: string | null;
  proposal: DocumentProposalView;
  signal?: AbortSignal;
}): Promise<DocumentProposalView> {
  const response = await authenticatedFetch(`${API}/knowledge-writes/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'document',
      proposalId: input.proposal.proposalId,
      ...(input.sourceId ? { source: input.sourceId } : {}),
    }),
    signal: input.signal,
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  if (!response.ok || data.success === false) {
    throw formatUploadRefusal(response.status, data);
  }
  return parseDocumentProposal(data, input.sourceId, {
    mediaType: input.proposal.mediaType,
    originalFilename: input.proposal.originalFilename,
    sha256: input.proposal.sha256,
    byteLength: input.proposal.byteLength,
    taskWithoutProjectFallback: input.proposal.taskWithoutProjectFallback,
  });
}

export async function commitDocumentUpload(
  proposal: DocumentProposalView,
  idempotencyKey: string,
): Promise<DocumentCommitReceipt> {
  const response = await authenticatedFetch(`${API}/knowledge-writes/commit`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({
      kind: 'document',
      proposalId: proposal.proposalId,
      previewDigest: proposal.previewDigest,
      expectedRevision: proposal.expectedRevision,
      ...(proposal.sourceId ? { source: proposal.sourceId } : {}),
    }),
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  if (!response.ok || data.success === false) {
    throw formatUploadRefusal(response.status, data);
  }
  const res = (typeof data.result === 'object' && data.result !== null ? data.result : {}) as Record<string, unknown>;
  return {
    sourceId: String(data.source || proposal.sourceId || ''),
    auditRef: String(data.auditRef || ''),
    handle: String(res.handle || ''),
    ...(typeof res.noteId === 'string' ? { noteId: res.noteId } : {}),
    ...(typeof res.derivedHandle === 'string' ? { derivedHandle: res.derivedHandle } : {}),
    compartment: (res.compartment ?? proposal.compartment) as KnowledgeCompartment,
    sha256: String(res.sha256 ?? proposal.sha256),
    byteLength: Number(res.byte_length ?? proposal.byteLength),
    mediaType: String(res.media_type ?? proposal.mediaType),
    originalFilename: proposal.originalFilename,
    digestionState: String(res.digestion_state ?? res.digestion_status ?? 'queued'),
    committedAt: String(res.committed_at || new Date().toISOString()),
  };
}

export async function fetchDocumentStatus(input: {
  sourceId: string;
  handle: string;
  signal?: AbortSignal;
}): Promise<DocumentStatusView> {
  const response = await authenticatedFetch(
    `${API}/knowledge-sources/${encodeURIComponent(input.sourceId)}/documents/status`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handle: input.handle }),
      signal: input.signal,
    },
  );
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    data = {};
  }
  if (!response.ok || data.success === false) {
    throw formatUploadRefusal(response.status, data);
  }
  return {
    sourceId: String(data.sourceId || input.sourceId),
    handle: String(data.handle || input.handle),
    ...(typeof data.derivedHandle === 'string' ? { derivedHandle: data.derivedHandle } : {}),
    digestionState: String(data.digestion_state || 'queued'),
    mediaType: String(data.media_type || ''),
    byteLength: Number(data.byte_length || 0),
    sha256: String(data.sha256 || ''),
    pageCount: typeof data.page_count === 'number' ? data.page_count : null,
    quarantined: data.quarantined === true,
    quarantineReason: typeof data.quarantine_reason === 'string' ? data.quarantine_reason : null,
    reviewPaused: data.review_paused === true,
  };
}

export function formatDocumentTargetDisplay(compartment: KnowledgeCompartment, kind: string | null): string {
  const label = compartmentText(compartment);
  if (kind === 'personal') return `Personal compartment (${label})`;
  if (kind === 'base' || kind === 'public') return `Documentation (${label})`;
  if (kind === 'project') return `Project (${label})`;
  return label;
}
