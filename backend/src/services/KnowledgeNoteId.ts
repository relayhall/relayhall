// KnowledgeNoteId.ts — stable note id design v2 sections 3, 5 and 6 (slice N1).
//
// A `noteId` sits beside every CONTENT handle the core releases (never beside a
// cursor or a continuation), so a client can tell that two answers named the
// same note without the core handing out anything that addresses it. Every
// handle is sealed with a fresh nonce, so two handles of one note never compare
// equal; the id does.
//
// ── THE DERIVATION, PINNED ──
//
//   K_id   = HKDF-SHA256(ikm = the ACTIVE handle key, salt = empty,
//                        info = "relayhall/knowledge-note-id/v1", length = 32)
//   noteId = "nid1_" + base64url(first 16 bytes of
//            HMAC-SHA256(K_id, JSON.stringify([1, "note-id", principalId, s.toLowerCase(), r])))
//
// The raw handle key never keys the HMAC: the HKDF info label separates the id
// key from the AEAD use. `K_id` is derived once per keyset load (keyed by the
// key Buffer the sealer's keyset cache holds; a reload or a test reset yields a
// new Buffer and so a fresh derivation) and held in memory only. Nothing is
// stored: no table, no cache of ids, so a restart changes nothing and a key
// rotation moves every id once.
//
// ── WHO SHARES IDS ──
//
// The reader is the acting principal's id ONLY (`req.principal.id`). A request
// without a principal gets NO id on any handle of its answer: there is no
// fallback to `req.userId`, so legacy identity strings never form a shared id
// space. One note gives different ids to different principals, so two readers
// cannot compare what they can see.
//
// ── NEVER INPUT ──
//
// No route accepts an id. Its shape (`nid1_` + 22 base64url characters, 27 in
// all, no `.`) fails handle parsing as `handle_malformed` and cursor parsing as
// `invalid_cursor`, the same answers any other garbage gets.
import crypto from 'crypto';
import type { AuthRequest } from '../middleware/auth';
import { activeKnowledgeHandleKey } from './KnowledgeHandleSealer';

/** HKDF `info` of the id key: domain separation from the handle AEAD. */
export const KNOWLEDGE_NOTE_ID_INFO = 'relayhall/knowledge-note-id/v1';
/** HKDF output length of the id key, bytes. */
export const KNOWLEDGE_NOTE_ID_KEY_BYTES = 32;
/** How many HMAC bytes an id keeps (128 bits). */
export const KNOWLEDGE_NOTE_ID_BYTES = 16;
export const KNOWLEDGE_NOTE_ID_PREFIX = 'nid1_';
/** `nid1_` + 22 base64url characters: 27 characters, always. */
export const KNOWLEDGE_NOTE_ID_PATTERN = /^nid1_[A-Za-z0-9_-]{22}$/;
export const KNOWLEDGE_NOTE_ID_LENGTH = 27;

/** The id key for one handle key (pinned HKDF, empty salt). */
export function deriveKnowledgeNoteIdKey(handleKey: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync(
    'sha256', handleKey, Buffer.alloc(0), Buffer.from(KNOWLEDGE_NOTE_ID_INFO, 'utf8'), KNOWLEDGE_NOTE_ID_KEY_BYTES,
  ));
}

/** The id of one note for one reader, under one id key. */
export function computeKnowledgeNoteId(idKey: Buffer, principalId: string, sourceId: string, ref: string): string {
  const mac = crypto.createHmac('sha256', idKey)
    .update(JSON.stringify([1, 'note-id', principalId, sourceId.toLowerCase(), ref]), 'utf8')
    .digest();
  return `${KNOWLEDGE_NOTE_ID_PREFIX}${mac.subarray(0, KNOWLEDGE_NOTE_ID_BYTES).toString('base64url')}`;
}

const derived = new WeakMap<Buffer, Buffer>();

function activeNoteIdKey(): Buffer {
  const handleKey = activeKnowledgeHandleKey();
  let idKey = derived.get(handleKey);
  if (!idKey) {
    idKey = deriveKnowledgeNoteIdKey(handleKey);
    derived.set(handleKey, idKey);
  }
  return idKey;
}

/**
 * The reader ids are minted for: the acting principal's id, or null (no
 * principal on the request: no id on any handle of the answer).
 */
export function knowledgeNoteIdReader(req: AuthRequest): string | null {
  const id = req.principal?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** The id of a note for a reader under the active key; null when there is no reader. */
export function knowledgeNoteId(reader: string | null, sourceId: string, ref: string): string | null {
  if (reader === null) return null;
  return computeKnowledgeNoteId(activeNoteIdKey(), reader, sourceId, ref);
}

/** `{ [field]: id }` to spread beside a handle, or nothing when there is no reader. */
export function knowledgeNoteIdField<F extends string>(
  field: F, reader: string | null, sourceId: string, ref: string,
): Partial<Record<F, string>> {
  const id = knowledgeNoteId(reader, sourceId, ref);
  return (id === null ? {} : { [field]: id }) as Partial<Record<F, string>>;
}
