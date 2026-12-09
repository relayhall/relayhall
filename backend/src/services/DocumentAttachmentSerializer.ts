// DocumentAttachmentSerializer.ts — ATT-B3 (9b30eb36, DD-5 §4-5).
//
// ONE central serializer and linker gate for every Knowledge Document reference
// in the core (Task References of kind 'knowledge-document' and Project
// Resources of kind 'document').
//
// Core DB rows store ZERO content-derived columns (no filename, no sha256, no
// mediaType, no file path) and never expose the raw internal ref. Every read
// runs `executeKnowledgeDocumentStatusForPayload` for the reader at hand:
//   - when admitted and live: returns a freshly sealed handle for that reader +
//     live name, mediaType, and byteLength;
//   - when denied, retired, or erased: returns the fixed `'a file you cannot open'`
//     presentation — byte-identical across all three unavailable states.

import type { AuthRequest } from '../middleware/auth';
import { callerGroupIds, knowledgeAssertionIssuer } from './KnowledgeChannelContext';
import { executeKnowledgeDocumentStatusForPayload } from './KnowledgeDocumentStatusExecutor';
import {
  KnowledgeHandleError,
  sealKnowledgeHandle,
  unsealKnowledgeHandle,
  type KnowledgeHandlePayload,
} from './KnowledgeHandleSealer';
import { normalizeKnowledgeFilter } from './KnowledgeV2';

export const UNAVAILABLE_DOCUMENT_MESSAGE = 'a file you cannot open' as const;
export const FALLBACK_DOCUMENT_NAME = 'Untitled document' as const;

const DOCUMENT_REF_PATTERN = /^[\x21-\x7E]{1,512}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ServerDocumentAddress {
  sourceId: string;
  descriptorVersion: number;
  compartmentId: string;
  ref: string;
}

export type DocumentAttachmentPresentation =
  | {
    status: 'readable';
    handle: string;
    sourceId: string;
    name: string;
    mediaType: string;
    byteLength: number;
  }
  | {
    status: 'unavailable';
    message: typeof UNAVAILABLE_DOCUMENT_MESSAGE;
  };

export const UNAVAILABLE_DOCUMENT_PRESENTATION: DocumentAttachmentPresentation = Object.freeze({
  status: 'unavailable',
  message: UNAVAILABLE_DOCUMENT_MESSAGE,
});

function sanitizeDisplayFilename(raw: string | undefined): string {
  if (typeof raw !== 'string') return FALLBACK_DOCUMENT_NAME;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!cleaned) return FALLBACK_DOCUMENT_NAME;
  return cleaned.slice(0, 255);
}

/**
 * Resolve & serialize ONE server-side document address for the calling request.
 * Uses the exact same read-arm + RelayBrain status check across unreadable,
 * retired, and erased states, returning byte-identical UNAVAILABLE_DOCUMENT_PRESENTATION
 * whenever the document cannot be opened by THIS reader.
 */
export async function serializeDocumentAttachmentForReader(
  req: AuthRequest | null | undefined,
  addr: ServerDocumentAddress | null | undefined,
): Promise<DocumentAttachmentPresentation> {
  if (!req || !req.principal?.id || !addr) {
    return UNAVAILABLE_DOCUMENT_PRESENTATION;
  }
  if (!UUID.test(addr.sourceId)
    || !Number.isInteger(addr.descriptorVersion) || addr.descriptorVersion < 1
    || typeof addr.compartmentId !== 'string' || !addr.compartmentId
    || typeof addr.ref !== 'string' || !DOCUMENT_REF_PATTERN.test(addr.ref)) {
    return UNAVAILABLE_DOCUMENT_PRESENTATION;
  }

  const filter = normalizeKnowledgeFilter(['code', 'data', 'docs']);
  const payload: KnowledgeHandlePayload = {
    v: 2,
    s: addr.sourceId.toLowerCase(),
    dv: addr.descriptorVersion,
    c: addr.compartmentId,
    r: addr.ref,
    f: filter,
    iat: Math.floor(Date.now() / 1000),
  };

  try {
    const groups = await callerGroupIds(req);
    const outcome = await executeKnowledgeDocumentStatusForPayload(req, payload, {
      issuer: knowledgeAssertionIssuer(req),
      callerGroupIds: groups,
    });
    if (!outcome.ok) {
      return UNAVAILABLE_DOCUMENT_PRESENTATION;
    }
    const sealed = sealKnowledgeHandle({
      s: payload.s,
      dv: payload.dv,
      c: payload.c,
      r: payload.r,
      f: filter,
    });
    return {
      status: 'readable',
      handle: sealed,
      sourceId: payload.s,
      name: sanitizeDisplayFilename(outcome.original_filename),
      mediaType: outcome.media_type ?? 'application/octet-stream',
      byteLength: typeof outcome.byte_length === 'number' ? outcome.byte_length : 0,
    };
  } catch {
    return UNAVAILABLE_DOCUMENT_PRESENTATION;
  }
}

export class DocumentLinkForbiddenError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
  ) {
    super(message);
    this.name = 'DocumentLinkForbiddenError';
  }
}

/**
 * Linker authorization check (DD-5 §4): unseal the caller-supplied handle,
 * verify the caller can currently `get` / read the live document in RelayBrain,
 * and return both the server-side address to store and the initial presentation.
 * Refuses with concealed 404 before any core row is written if unreadable/absent.
 */
export async function verifyDocumentReadableForLink(
  req: AuthRequest | null | undefined,
  handle: unknown,
  field = 'handle',
): Promise<{
  address: ServerDocumentAddress;
  presentation: Extract<DocumentAttachmentPresentation, { status: 'readable' }>;
}> {
  if (typeof handle !== 'string' || handle.trim().length === 0) {
    throw new DocumentLinkForbiddenError(400, 'INVALID_DOCUMENT_HANDLE', 'handle is required', field);
  }
  let payload: KnowledgeHandlePayload;
  try {
    payload = unsealKnowledgeHandle(handle.trim());
  } catch (e) {
    if (e instanceof KnowledgeHandleError) {
      throw new DocumentLinkForbiddenError(400, 'INVALID_DOCUMENT_HANDLE', 'handle is not a valid sealed document handle', field);
    }
    throw e;
  }
  if (payload.v !== 2 || !payload.f || !(payload.r.startsWith('doc/') || payload.r.startsWith('documents/'))) {
    throw new DocumentLinkForbiddenError(400, 'INVALID_DOCUMENT_HANDLE', 'handle must address a document', field);
  }

  const address: ServerDocumentAddress = {
    sourceId: payload.s,
    descriptorVersion: payload.dv,
    compartmentId: payload.c,
    ref: payload.r,
  };
  const presentation = await serializeDocumentAttachmentForReader(req, address);
  if (presentation.status !== 'readable') {
    throw new DocumentLinkForbiddenError(404, 'DOCUMENT_NOT_FOUND', 'Knowledge document not found', field);
  }
  return { address, presentation };
}
