// KnowledgeEdgesExecutor.ts — backlinks and graph design v1 sections 3.4 and
// 3.7 (slice G3), on knowledge views design v5 section 2.3.
//
// The core relay of the EDGES read, `POST /knowledge-contents/edges`: which of
// the notes the caller ALREADY HOLDS link to which, for a graph drawn only
// from released notes. Input: up to 25 sealed handles the caller holds, all of
// one source, one descriptor version and one filter. The source gets their
// refs and answers the links among them that this reader may see (per reader,
// amendment v6 item j); the core answers each edge as the pair of handles the
// caller sent.
//
// ── NOTHING NEW IS RELEASED ──
//
// An edges answer names no note: it may only connect refs the caller sent. An
// edge to anything else, a self edge, a repeated edge or any extra field is a
// protocol error, and nothing of the answer is released. The core adds no
// count and no note of its own; a note the source cannot confirm for this
// reader simply has no edges (the answer may say `partial`).
//
// ── THE ORDER IS THE GET'S, AND SO IS THE REFUSAL ──
//
// unseal every handle (the caller's own input: a malformed, tampered or
// retired handle is named, and so are handles of two sources, versions or
// filters) → KnowledgeNotesRelay (the source row, the full §5.2 arm set, the
// compartment mode of the handles' PINNED version, the CURRENT descriptor's
// `notes.edges` flag, a fresh assertion, the dial). A source the caller cannot
// query and a source refusal are one answer, `refused`; `not_available_yet` is
// named. The handles' filter goes with the read (owner ruling E869).
import crypto from 'crypto';
import type { AuthRequest } from '../middleware/auth';
import { validateRetrieval, type RetrievalStatus } from './KnowledgeV2';
import { unsealKnowledgeHandle, KnowledgeHandleError, type KnowledgeHandlePayload } from './KnowledgeHandleSealer';
import { relayKnowledgeNotesEdges, type KnowledgeNotesRelayRefusal } from './KnowledgeNotesRelay';
import { KNOWLEDGE_HANDLE_REFUSALS, sameNoteFamily } from './KnowledgeNeighbourhoodExecutor';

/** At most 25 held notes per read: the source's release audit bound (design v1 section 6 keeps it). */
export const KNOWLEDGE_EDGES_MAX_HANDLES = 25;

export type KnowledgeEdgesRefusal =
  // the caller's own input
  | 'handle_malformed' | 'handle_tampered' | 'handle_key_retired' | 'handle_key_unknown'
  | 'handle_version_unsupported' | 'invalid_handles'
  // estate state, concealed as one; the source's declared surface, its state and its answer
  | KnowledgeNotesRelayRefusal;

export interface KnowledgeEdge {
  /** The handle the caller sent for the note the link is written in. */
  from: string;
  /** The handle the caller sent for the note the link points to. */
  to: string;
}
export interface KnowledgeEdgesAnswer {
  protocol_version: 2;
  status: 'edges';
  sourceId: string;
  edges: KnowledgeEdge[];
  retrieval: RetrievalStatus;
}
export type KnowledgeEdgesResult =
  | ({ ok: true } & KnowledgeEdgesAnswer)
  | { ok: false; refused: KnowledgeEdgesRefusal };

export interface KnowledgeEdgesInput {
  handles: unknown;
  auditRef?: string;
}

const refuse = (refused: KnowledgeEdgesRefusal): KnowledgeEdgesResult => ({ ok: false, refused });

async function inner(
  req: AuthRequest,
  input: KnowledgeEdgesInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeEdgesResult> {
  // ── 1. THE CALLER'S OWN INPUT: 1..25 sealed handles of one source, version and filter ──
  if (!Array.isArray(input.handles) || input.handles.length === 0 || input.handles.length > KNOWLEDGE_EDGES_MAX_HANDLES) return refuse('invalid_handles');
  const handles: unknown[] = input.handles;
  const payloads: KnowledgeHandlePayload[] = [];
  for (const handle of handles) {
    try {
      payloads.push(unsealKnowledgeHandle(handle));
    } catch (e) {
      if (e instanceof KnowledgeHandleError && KNOWLEDGE_HANDLE_REFUSALS.has(e.code)) return refuse(e.code as KnowledgeEdgesRefusal);
      throw e;
    }
  }
  // A note lives only in a v2 dynamic-opaque source: a v1 handle addresses no note.
  if (payloads.some((p) => p.v !== 2 || !p.f)) return refuse('handle_version_unsupported');
  const first = payloads[0];
  if (payloads.some((p) => p.s !== first.s || p.dv !== first.dv || p.fh !== first.fh || !sameNoteFamily(first.r, p.r))) return refuse('invalid_handles');
  // One ref, the first handle the caller sent for it (two handles of one note are one note).
  const handleOf = new Map<string, string>();
  payloads.forEach((p, i) => { if (!handleOf.has(p.r)) handleOf.set(p.r, handles[i] as string); });
  const refs = [...handleOf.keys()];

  // ── 2. THE SOURCE, THE ARMS, THE PINNED MODE, THE DECLARED READ, THE DIAL ──
  const relayed = await relayKnowledgeNotesEdges(req, {
    sourceId: first.s, descriptorVersion: first.dv, body: { filter: first.f, refs },
    ...(input.auditRef ? { auditRef: input.auditRef } : {}),
  }, options);
  if (!relayed.ok) return refuse(relayed.refused);
  const answer = validateEdgesAnswer(relayed.answer, refs);
  if (!answer) {
    await relayed.audit('source_response_invalid');
    return refuse('source_protocol_error');
  }

  // ── 3. EACH EDGE AS THE CALLER'S OWN HANDLES ──
  await relayed.audit('ok');
  return {
    ok: true,
    protocol_version: 2,
    status: 'edges',
    sourceId: first.s,
    edges: answer.edges.map((edge) => ({ from: handleOf.get(edge.from) as string, to: handleOf.get(edge.to) as string })),
    retrieval: answer.retrieval,
  };
}

/**
 * FIELD-COMPLETE validation of the source's edges answer, before anything is
 * released: exactly {protocol_version: 2, status: 'edges', edges, retrieval};
 * each edge exactly {from, to}, both refs the core sent, never the same, never
 * repeated. Anything else names something the caller does not hold.
 */
export function validateEdgesAnswer(
  answer: Record<string, unknown>,
  sent: readonly string[],
): { edges: Array<{ from: string; to: string }>; retrieval: RetrievalStatus } | null {
  const keys = ['protocol_version', 'status', 'edges', 'retrieval'];
  if (Object.keys(answer).some((key) => !keys.includes(key))) return null;
  if (answer.protocol_version !== 2 || answer.status !== 'edges' || !Array.isArray(answer.edges)) return null;
  const retrieval = validateRetrieval(answer.retrieval);
  if (!retrieval) return null;
  const held = new Set(sent);
  if (answer.edges.length > held.size * (held.size - 1)) return null;
  const seen = new Set<string>();
  const edges: Array<{ from: string; to: string }> = [];
  for (const raw of answer.edges) {
    const edge = raw as Record<string, unknown>;
    if (!edge || typeof edge !== 'object' || Array.isArray(edge) || Object.keys(edge).some((key) => key !== 'from' && key !== 'to')) return null;
    if (typeof edge.from !== 'string' || typeof edge.to !== 'string' || !held.has(edge.from) || !held.has(edge.to) || edge.from === edge.to) return null;
    const key = JSON.stringify([edge.from, edge.to]);
    if (seen.has(key)) return null;
    seen.add(key);
    edges.push({ from: edge.from, to: edge.to });
  }
  return { edges, retrieval };
}

/** The REST, MCP and CLI shape: a v2 receipt, refusals presented as the get presents them. */
export async function executeKnowledgeEdges(
  req: AuthRequest, input: KnowledgeEdgesInput,
  options: { issuer: string; callerGroupIds?: readonly string[]; trustAnchors?: string | string[] },
): Promise<KnowledgeEdgesResult & { auditRef: string; code?: string }> {
  const auditRef = crypto.randomUUID();
  const outcome = await inner(req, { ...input, auditRef }, options);
  if (!outcome.ok) {
    return { ...outcome, auditRef, code: outcome.refused === 'not_authorized' || outcome.refused === 'source_refused' ? 'refused' : outcome.refused };
  }
  return { ...outcome, auditRef };
}
