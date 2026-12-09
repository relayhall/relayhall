/**
 * Dashboard note editor client over the existing governed note door (§3, §4, §5, ATT-B2):
 *
 *   POST /api/knowledge-writes/propose   validate, resolve target & audience, render bytes
 *   POST /api/knowledge-writes/preview   refresh live audience & preview digest
 *   POST /api/knowledge-writes/commit    commit the previewed proposal (Idempotency-Key)
 *
 * No second note writer exists: every write goes through the core relay to the
 * source Governor, which renders frontmatter and resolves the intersection audience.
 */
import { authenticatedFetch } from '../../utils/auth';
import {
  compartmentText,
  decodeWindow,
  type KnowledgeCompartment,
  type KnowledgeSource,
} from './knowledgeModel';
import { NOTE_TYPE_OPTIONS, type NoteTypeFilter } from './knowledgeNotes';

const API = import.meta.env.VITE_API_BASE_URL || '/api';

export type NoteDestinationKind = 'default' | 'shared' | 'project';
export type EditorNoteType = Exclude<NoteTypeFilter, 'all'>;

export interface NoteDestinationOption {
  value: NoteDestinationKind;
  label: string;
  hint: string;
}

export const NOTE_DESTINATION_OPTIONS: readonly NoteDestinationOption[] = [
  { value: 'default', label: 'Private save', hint: 'Saved to your personal compartment.' },
  { value: 'shared', label: 'Documentation', hint: 'Shared area (listed shared writers only).' },
  { value: 'project', label: 'Project', hint: 'Shared with this Project\u2019s readers.' },
];

export const EDITOR_NOTE_TYPE_OPTIONS = NOTE_TYPE_OPTIONS.filter(
  (option): option is typeof option & { value: EditorNoteType } => option.value !== 'all',
);

export const KNOWLEDGE_NOTE_MAX_TITLE_CHARS = 200;
export const KNOWLEDGE_NOTE_MAX_CONTENT_BYTES = 256 * 1024;
export const KNOWLEDGE_NOTE_MAX_TAGS = 16;
const TAG_PATTERN = /^[a-z0-9-]{1,32}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export interface WritableProject {
  id: string;
  name: string;
}

export interface NoteDraftInput {
  sourceId: string | null;
  destination: NoteDestinationKind;
  projectId: string;
  title: string;
  noteType: EditorNoteType;
  tagsText: string;
  content: string;
}

export interface NoteAudienceView {
  rule?: string;
  relayhall?: {
    compartment?: KnowledgeCompartment;
    readers?: { accounts?: unknown[]; groups?: number };
    owner_only?: boolean;
  };
  knowledge_fabric?: {
    class?: string;
    sentence?: string;
  };
  basis?: Record<string, unknown>;
  writers?: string;
  [key: string]: unknown;
}

export interface NoteProposalView {
  sourceId: string;
  auditRef: string;
  proposalId: string;
  previewDigest: string;
  expiresAt: string;
  expectedRevision: string;
  contentSha256: string;
  byteLength: number;
  renderedText: string;
  renderedBinary: boolean;
  compartment: KnowledgeCompartment;
  compartmentKind: string | null;
  audience: NoteAudienceView;
}

export interface NoteCommitReceipt {
  sourceId: string;
  auditRef: string;
  handle: string;
  noteId?: string;
  compartment: KnowledgeCompartment;
  sha256: string;
  committedAt: string;
}

export class NoteWriteRefusalError extends Error {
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
    this.name = 'NoteWriteRefusalError';
  }
}

/** External sources that may accept note writes (never the in-process board pseudo-source). */
export function writableNoteSourcesOf(sources: readonly KnowledgeSource[]): KnowledgeSource[] {
  const external = sources.filter((source) => !source.inProcess);
  const v2Dynamic = external.filter(
    (source) => source.protocol_version === 2 && source.compartment_mode === 'dynamic-opaque',
  );
  return v2Dynamic.length > 0 ? v2Dynamic : external;
}

export function parseNoteTags(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
}

export function validateNoteDraft(draft: NoteDraftInput): { ok: true; title: string; tags: string[]; content: string } | { ok: false; message: string } {
  const title = draft.title.trim();
  if ([...title].length < 1 || [...title].length > KNOWLEDGE_NOTE_MAX_TITLE_CHARS || CONTROL_CHARACTERS.test(title)) {
    return { ok: false, message: `Title must be 1\u2013${KNOWLEDGE_NOTE_MAX_TITLE_CHARS} characters on one line.` };
  }
  if (!draft.content.trim()) {
    return { ok: false, message: 'Write a note body before previewing.' };
  }
  if (draft.content.replace(/^\uFEFF/, '').startsWith('---')) {
    return { ok: false, message: 'Note body must not start with a --- frontmatter block; the source adds frontmatter.' };
  }
  if (new TextEncoder().encode(draft.content).byteLength > KNOWLEDGE_NOTE_MAX_CONTENT_BYTES) {
    return { ok: false, message: `Note body must be at most ${KNOWLEDGE_NOTE_MAX_CONTENT_BYTES} bytes of UTF-8.` };
  }
  const tags = parseNoteTags(draft.tagsText);
  if (tags.length > KNOWLEDGE_NOTE_MAX_TAGS) {
    return { ok: false, message: `Use at most ${KNOWLEDGE_NOTE_MAX_TAGS} tags.` };
  }
  const invalidTag = tags.find((tag) => !TAG_PATTERN.test(tag));
  if (invalidTag) {
    return { ok: false, message: `Invalid tag "${invalidTag}". Tags use 1\u201332 lowercase letters, digits or hyphens.` };
  }
  if (draft.destination === 'project' && !draft.projectId.trim()) {
    return { ok: false, message: 'Select a Project for this note.' };
  }
  return { ok: true, title, tags, content: draft.content };
}

export function targetPayloadFor(destination: NoteDestinationKind, projectId: string): 'default' | 'shared' | { projectId: string } {
  if (destination === 'shared') return 'shared';
  if (destination === 'project') return { projectId: projectId.trim() };
  return 'default';
}

export function newNoteCommitIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `note-commit-${globalThis.crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `note-commit-${hex}`;
}

export function formatAudienceLines(audience: NoteAudienceView): string[] {
  const lines: string[] = [];
  if (audience.knowledge_fabric?.sentence) {
    lines.push(audience.knowledge_fabric.sentence);
  }
  if (audience.relayhall) {
    if (audience.relayhall.owner_only === true) {
      lines.push('RelayHall readers: owner only.');
    } else if (audience.relayhall.readers) {
      const accounts = Array.isArray(audience.relayhall.readers.accounts) ? audience.relayhall.readers.accounts.length : 0;
      const groups = typeof audience.relayhall.readers.groups === 'number' ? audience.relayhall.readers.groups : 0;
      lines.push(`RelayHall readers: ${accounts} account(s), ${groups} group(s).`);
    }
  }
  if (typeof audience.rule === 'string' && audience.rule) {
    lines.push(`Policy rule: ${audience.rule}.`);
  }
  if (typeof audience.writers === 'string' && audience.writers) {
    lines.push(`Writers: ${audience.writers}.`);
  }
  if (lines.length === 0) {
    lines.push('Audience verified by the knowledge source.');
  }
  return lines;
}

export function compartmentKindOf(compartment: KnowledgeCompartment): string | null {
  if (typeof compartment === 'object' && compartment !== null && 'kind' in compartment) {
    const kind = (compartment as { kind?: unknown }).kind;
    return typeof kind === 'string' ? kind : null;
  }
  return null;
}

function formatWriteRefusal(status: number, body: unknown): NoteWriteRefusalError {
  const rec = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const code = typeof rec.code === 'string' ? rec.code : undefined;
  const field = typeof rec.field === 'string' ? rec.field : undefined;
  const auditRef = typeof rec.auditRef === 'string' ? rec.auditRef : undefined;
  const refusedBy = typeof rec.refusedBy === 'string' ? rec.refusedBy : undefined;

  if (status === 403 && code === 'FORBIDDEN') {
    return new NoteWriteRefusalError('You do not have permission to write notes (knowledge-contents:write required).', {
      code,
      field,
      auditRef,
      refusedBy,
      status,
    });
  }
  const serverMessage = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : null;
  const CODE_MESSAGES: Record<string, string> = {
    target_not_writable: 'You cannot write to that destination.',
    audience_exceeds_basis: 'The chosen destination is wider than your write basis allows.',
    content_secret_suspect: 'The note appears to contain a secret and was refused.',
    audience_changed: 'The audience changed since the proposal. Refresh the preview before committing.',
    preview_mismatch: 'The preview is out of date. Refresh the preview before committing.',
    proposal_expired: 'This proposal expired. Preview the note again to get a fresh proposal.',
    daily_cap: 'Your daily note-write limit has been reached.',
    source_required: 'Select a knowledge source for this note.',
    source_not_write_capable: 'The selected knowledge source does not accept note writes.',
    unavailable: 'The knowledge source is unavailable right now. Try again.',
  };
  const message = (code && CODE_MESSAGES[code]) || serverMessage || (status === 403 ? 'The note write was refused.' : 'Could not complete the note write. Try again.');
  return new NoteWriteRefusalError(message, { code, field, auditRef, refusedBy, status });
}

async function postJson(
  path: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === 'AbortError') throw caught;
    throw new NoteWriteRefusalError('The knowledge service is unreachable right now. Try again.', { status: 0, code: 'unavailable' });
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    throw new NoteWriteRefusalError('The knowledge service returned an unreadable answer. Try again.', { status: response.status, code: 'unavailable' });
  }
  if (!response.ok) {
    throw formatWriteRefusal(response.status, parsed);
  }
  return (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
}

function parseProposalResponse(data: Record<string, unknown>): NoteProposalView {
  const result = (data.result ?? {}) as Record<string, unknown>;
  const target = (result.target ?? {}) as Record<string, unknown>;
  const compartment = (target.compartment ?? '') as KnowledgeCompartment;
  const decoded = decodeWindow({
    content_base64: typeof result.content_base64 === 'string' ? result.content_base64 : '',
  });
  return {
    sourceId: String(data.source ?? ''),
    auditRef: String(data.auditRef ?? ''),
    proposalId: String(result.proposal_id ?? ''),
    previewDigest: String(result.preview_digest ?? ''),
    expiresAt: String(result.expires_at ?? ''),
    expectedRevision: String(result.expected_revision ?? 'absent'),
    contentSha256: String(result.content_sha256 ?? ''),
    byteLength: typeof result.byte_length === 'number' ? result.byte_length : 0,
    renderedText: decoded.text,
    renderedBinary: decoded.binary,
    compartment,
    compartmentKind: compartmentKindOf(compartment),
    audience: (typeof result.audience === 'object' && result.audience !== null ? result.audience : {}) as NoteAudienceView,
  };
}

export async function proposeNote(
  params: {
    sourceId: string | null;
    destination: NoteDestinationKind;
    projectId: string;
    title: string;
    noteType: EditorNoteType;
    tags: string[];
    content: string;
  },
  signal?: AbortSignal,
): Promise<NoteProposalView> {
  const body: Record<string, unknown> = {
    title: params.title,
    content: params.content,
    noteType: params.noteType,
    tags: params.tags,
    target: targetPayloadFor(params.destination, params.projectId),
    expectedRevision: 'absent',
    ...(params.sourceId ? { source: params.sourceId } : {}),
  };
  const data = await postJson('/knowledge-writes/propose', body, undefined, signal);
  return parseProposalResponse(data);
}

export async function previewNote(
  params: { proposalId: string; sourceId?: string | null },
  signal?: AbortSignal,
): Promise<NoteProposalView> {
  const body: Record<string, unknown> = {
    proposalId: params.proposalId,
    ...(params.sourceId ? { source: params.sourceId } : {}),
  };
  const data = await postJson('/knowledge-writes/preview', body, undefined, signal);
  return parseProposalResponse(data);
}

export async function commitNote(
  params: { proposalId: string; previewDigest: string; expectedRevision: string; sourceId?: string | null },
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<NoteCommitReceipt> {
  const body: Record<string, unknown> = {
    proposalId: params.proposalId,
    previewDigest: params.previewDigest,
    expectedRevision: params.expectedRevision,
    ...(params.sourceId ? { source: params.sourceId } : {}),
  };
  const data = await postJson('/knowledge-writes/commit', body, { 'Idempotency-Key': idempotencyKey }, signal);
  const result = (data.result ?? {}) as Record<string, unknown>;
  const compartment = (result.compartment ?? '') as KnowledgeCompartment;
  const noteId = typeof result.noteId === 'string' && result.noteId ? result.noteId : undefined;
  return {
    sourceId: String(data.source ?? params.sourceId ?? ''),
    auditRef: String(data.auditRef ?? ''),
    handle: String(result.handle ?? ''),
    ...(noteId ? { noteId } : {}),
    compartment,
    sha256: String(result.sha256 ?? ''),
    committedAt: String(result.committed_at ?? ''),
  };
}

export async function loadWritableProjects(signal?: AbortSignal): Promise<WritableProject[]> {
  let response: Response;
  try {
    response = await authenticatedFetch(`${API}/projects`, signal ? { signal } : {});
  } catch (caught) {
    if (caught instanceof DOMException && caught.name === 'AbortError') throw caught;
    throw new Error('Could not load Projects right now.');
  }
  if (!response.ok) {
    throw new Error('Could not load Projects right now.');
  }
  const data = (await response.json()) as { projects?: Array<{ id?: unknown; name?: unknown }> };
  const list = Array.isArray(data?.projects) ? data.projects : [];
  return list
    .filter((item): item is { id: string; name: string } => typeof item?.id === 'string' && typeof item?.name === 'string')
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function formatTargetDisplay(compartment: KnowledgeCompartment, kind: string | null): string {
  const label = compartmentText(compartment);
  if (kind === 'personal') return `Private save (${label})`;
  if (kind === 'base') return `Documentation (${label})`;
  if (kind === 'project') return `Project (${label})`;
  return label;
}
