// KnowledgeHandleSealer.ts — RH-KW1 candidate B (card `0b4b779b`).
//
// §8.1's AEAD-sealed content handles. A handle is
// `base64url(AEAD-seal(k_kid, payload)) + '.' + kid`, payload
// `{v:1, s, dv, c, r, iat}`.
//
// ── THE PROPERTIES, ALL DECLARED DECISIONS (§8.1) ──
//
//  confidential       the raw ref is SEALED, so a caller or a model cannot
//                     decode it — which is what §9's row-space claim and
//                     §7.7's ref-hashing rest on
//  source-bound       `s`; a handle for source A presented against B is
//                     refused at core BEFORE any dial
//  version-pinned     `dv`; the §6.1 compartment re-check runs against the
//                     MINTING descriptor version, so a later publish never
//                     invalidates outstanding handles wholesale
//  integrity-protected the AEAD tag; a tampered handle is refused
//  stateless          no core state at all: the key is process configuration,
//                     so a restart changes nothing (BD-2 asserts the DECISION,
//                     not key-file persistence)
//  NOT caller-bound,
//  NON-expiring       declared: a handle is an ADDRESS, not authority. Every
//                     get re-runs the full §5.2 arm set, so a handle held by
//                     the wrong caller — or by one revoked since it was
//                     minted — yields a REFUSAL. Binding the caller into the
//                     handle would make that refusal look like a decode
//                     failure and hide which control actually fired.
//
// ── KEYS ──
//
// The keyset lives in the environment and never on the board, on the shipped
// `utils/credentialCrypto.ts` pattern (AZ-S3 §7.2): a DB dump leaks nothing
// usable. Rotation is publish-new / retire-old with overlap; `kid` selects,
// and a handle under a RETIRED kid is refused with the named
// `handle_key_retired` rather than a generic decode failure, because the
// operator needs to tell "rotated" from "forged".
import crypto from 'crypto';
import { KnowledgeFilter, knowledgeFilterHash, validKnowledgeFilter, OPAQUE_COMPARTMENT_PATTERN } from './KnowledgeV2';

export const KNOWLEDGE_HANDLE_VERSION = 1;

/**
 * The token domains besides a handle: a get continuation, a note neighbourhood
 * page cursor (D-3), a note's outgoing links page cursor (knowledge views
 * design v5 section 2.3, slice S2), a note list page cursor (slice S4) and a
 * note's backlinks page cursor (backlinks and graph design v1 section 3.4,
 * slice G3).
 */
export type KnowledgeTokenDomain = 'continuation' | 'neighbourhood' | 'links' | 'list' | 'backlinks';
/** The native store's neighbourhood cursor: the last released node's depth and note ref (RelayBrain neighbourhood.py). */
export const NEIGHBOURHOOD_CURSOR_PATTERN = /^[12]:note\/[0-9a-f]{32}$/;
/**
 * Any source page cursor the core seals (knowledge views design v5 section 2.2,
 * amendment v6 item b): OPAQUE to the core, printable ASCII without a space,
 * at most 1024 characters. It is sealed and bound to its start handle, so it
 * never leaves the deployment raw and continues nothing but that note's read.
 */
export const SOURCE_CURSOR_PATTERN = /^[\x21-\x7e]{1,1024}$/;
/**
 * The note list's source cursor (knowledge views design v5 sections 2.2 and 12,
 * slice S4): OPAQUE to the core like every source cursor, printable ASCII
 * (the space included: RelayBrain's list cursor names the last considered
 * candidate's order key, a title among them), at most 2048 characters, the
 * longest cursor RelayBrain's list read accepts back. Sealed in domain 'list'
 * and bound to its source, descriptor version, filter, narrowing and caller.
 */
export const LIST_CURSOR_PATTERN = /^[\x20-\x7e]{1,2048}$/;
/** A list cursor's binding: sha-256 hex over the caller and the list's own narrowing (KnowledgeNotesListExecutor). */
const LIST_BINDING_PATTERN = /^[0-9a-f]{64}$/;
/**
 * The backlinks read's source cursor (backlinks and graph design v1 section
 * 3.3): the last CONSIDERED candidate source, OPAQUE to the core; printable
 * ASCII (the space included, as the list's), at most 2048 characters. Sealed in
 * domain 'backlinks' and bound to its start handle (source, descriptor version,
 * compartment, ref, filter) and to the caller (KnowledgeBacklinksExecutor).
 */
export const BACKLINKS_CURSOR_PATTERN = LIST_CURSOR_PATTERN;

/**
 * The page counter of a sealed page cursor (stable note id design v2 Q4 D, with
 * check notes R1 and R2, slice N1). Every cursor in the domains 'neighbourhood',
 * 'links', 'list' and 'backlinks' carries `p`, the index of the page it reads
 * (the first page, read without a cursor, is page 0). A cursor whose page is
 * at or past this cap is refused with the named `cursor_limit`, alike for every
 * note and every caller, so a source that keeps handing out cursors stops at a
 * bound on every plane. A cursor without `p` (minted before this slice, or by
 * an older core across a rollback) counts as page 0: only a cursor this core
 * sealed can lack it, and the count is bounded from there on.
 *
 * The number is UNMEASURED: it must sit above the longest real list (a hub's
 * backlinks, a large note list), which was not read for this slice. Starting
 * value from the design: 1000 pages.
 */
export const KNOWLEDGE_CURSOR_PAGE_CAP = 1000;
/** The page domains that carry a page counter. */
export type KnowledgePageDomain = 'neighbourhood' | 'links' | 'list' | 'backlinks';
const PAGE_DOMAINS: ReadonlySet<string> = new Set(['neighbourhood', 'links', 'list', 'backlinks']);

/** The page a sealed cursor reads: its counter, or 0 when it carries none (R1). */
export function knowledgeCursorPage(cursor: KnowledgeHandlePayload | undefined): number {
  return cursor?.p ?? 0;
}

/** Whether a cursor's page is past the cap (Q4 D): the read is refused as `cursor_limit` before anything is dialled. */
export function knowledgeCursorPastCap(cursor: KnowledgeHandlePayload | undefined): boolean {
  return cursor !== undefined && knowledgeCursorPage(cursor) >= KNOWLEDGE_CURSOR_PAGE_CAP;
}

/** The counter of the next cursor: one past the page just read. */
export function knowledgeNextCursorPage(cursor: KnowledgeHandlePayload | undefined): number {
  return knowledgeCursorPage(cursor) + 1;
}

export class KnowledgeHandleError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'KnowledgeHandleError';
  }
}

export interface KnowledgeHandlePayload {
  /** Schema version. A handle minted under another version is refused. */
  v: number;
  /** Source (Service) id the handle addresses. */
  s: string;
  /** Descriptor version the compartment was declared in. */
  dv: number;
  /** The declared compartment this content sits in. */
  c: string;
  /** The source's own opaque ref. Sealed; never emitted raw (§7.6). */
  r: string;
  /** Mint time, seconds. Diagnostic only — a handle does not expire. */
  iat: number;
  f?: KnowledgeFilter;
  fh?: string;
  domain?: KnowledgeTokenDomain;
  h?: string;
  next?: number;
  /** Domains 'neighbourhood', 'links', 'list' and 'backlinks' only: the source's page cursor (notes design v1.2 §6), sealed so no raw ref leaves. */
  a?: string;
  /**
   * Domain 'list': the binding of the list cursor, sha-256 hex over the
   * caller and the list's narrowing (compartment, category, type, order). A
   * list cursor addresses no note, so its `c` and `r` are empty.
   * Domain 'backlinks': sha-256 hex over the caller the cursor was minted for.
   */
  b?: string;
  /**
   * Domains 'neighbourhood', 'links', 'list' and 'backlinks' (slice N1): the
   * index of the page this cursor reads, a safe integer of at least 1. Absent
   * on a cursor sealed before slice N1, which then counts as page 0.
   */
  p?: number;
}

interface HandleKeyset {
  keys: Map<string, Buffer>;
  retired: Set<string>;
  activeKeyId: string;
}

let cached: HandleKeyset | null = null;

/** Test hook: drop the cached keyset (the environment changed). */
export function resetKnowledgeHandleKeysetCache(): void {
  cached = null;
}

export function knowledgeHandleKeysetConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS && env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY);
}

export function loadKnowledgeHandleKeyset(env: NodeJS.ProcessEnv = process.env): HandleKeyset {
  const raw = env.RELAYHALL_KNOWLEDGE_HANDLE_KEYS;
  const activeKeyId = env.RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY || '';
  if (!raw || !activeKeyId) {
    throw new KnowledgeHandleError(
      'KNOWLEDGE_HANDLE_KEYSET_MISSING',
      'RELAYHALL_KNOWLEDGE_HANDLE_KEYS and RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY must be set (design 94747de9 §8.1)',
    );
  }
  let parsed: Record<string, string>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeHandleError('KNOWLEDGE_HANDLE_KEYSET_INVALID', 'RELAYHALL_KNOWLEDGE_HANDLE_KEYS is not valid JSON');
  }
  const keys = new Map<string, Buffer>();
  for (const [keyId, value] of Object.entries(parsed)) {
    const key = Buffer.from(String(value), 'base64');
    if (key.length !== 32) {
      throw new KnowledgeHandleError('KNOWLEDGE_HANDLE_KEYSET_INVALID', `keyset entry '${keyId}' is not 32 bytes`);
    }
    keys.set(keyId, key);
  }
  // A RETIRED key stays in the keyset: an outstanding handle under it must be
  // refused by NAME, and a key that is simply absent cannot be told from a
  // forged `kid`.
  const retired = new Set(
    (env.RELAYHALL_KNOWLEDGE_HANDLE_RETIRED_KEYS || '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
  if (!keys.has(activeKeyId)) {
    throw new KnowledgeHandleError('KNOWLEDGE_HANDLE_KEYSET_INVALID', 'RELAYHALL_KNOWLEDGE_HANDLE_ACTIVE_KEY names no keyset entry');
  }
  if (retired.has(activeKeyId)) {
    throw new KnowledgeHandleError('KNOWLEDGE_HANDLE_KEYSET_INVALID', 'the active handle key may not also be retired');
  }
  return { keys, retired, activeKeyId };
}

function keyset(): HandleKeyset {
  if (!cached) cached = loadKnowledgeHandleKeyset();
  return cached;
}

/**
 * The ACTIVE handle key, for one use only: the input keying material of the
 * note id key (KnowledgeNoteId, stable note id design v2 section 3), which
 * HKDF derives from it under its own label. It never keys anything else
 * outside this module. The same Buffer is returned until the keyset cache is
 * dropped, so the derivation runs once per keyset load.
 */
export function activeKnowledgeHandleKey(): Buffer {
  const { keys, activeKeyId } = keyset();
  return keys.get(activeKeyId) as Buffer;
}

/** `kid` is carried OUTSIDE the ciphertext, so it is authenticated as AAD. */
export function sealKnowledgeHandle(payload: Omit<KnowledgeHandlePayload, 'v' | 'iat'>): string {
  const { keys, activeKeyId } = keyset();
  const key = keys.get(activeKeyId) as Buffer;
  const full: KnowledgeHandlePayload = {
    v: payload.f ? 2 : KNOWLEDGE_HANDLE_VERSION,
    ...(payload.f ? { f: payload.f, fh: knowledgeFilterHash(payload.f) } : {}),
    ...(payload.domain === 'continuation' ? { domain: payload.domain, h: payload.h, next: payload.next } : {}),
    ...(payload.domain === 'neighbourhood' || payload.domain === 'links' ? { domain: payload.domain, a: payload.a } : {}),
    ...(payload.domain === 'list' || payload.domain === 'backlinks' ? { domain: payload.domain, a: payload.a, b: payload.b } : {}),
    ...(payload.domain !== undefined && PAGE_DOMAINS.has(payload.domain) && payload.p !== undefined ? { p: payload.p } : {}),
    s: payload.s,
    dv: payload.dv,
    c: payload.c,
    r: payload.r,
    iat: Math.floor(Date.now() / 1000),
  };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(activeKeyId, 'utf8'));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(full), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${Buffer.concat([iv, tag, sealed]).toString('base64url')}.${activeKeyId}`;
}

/**
 * Unseal and verify. Every failure is a NAMED code, because the operator has
 * to be able to tell a rotated key from a forged handle from a wrong version.
 */
export function unsealKnowledgeHandle(handle: unknown, domain?: KnowledgeTokenDomain): KnowledgeHandlePayload {
  if (typeof handle !== 'string' || handle.length === 0 || handle.length > 8192) {
    throw new KnowledgeHandleError('handle_malformed', 'handle must be a non-empty string');
  }
  const split = handle.lastIndexOf('.');
  if (split <= 0 || split === handle.length - 1) {
    throw new KnowledgeHandleError('handle_malformed', 'handle must be <sealed>.<kid>');
  }
  const kid = handle.slice(split + 1);
  const { keys, retired } = keyset();
  // A RETIRED key is still in the keyset, and the retirement check is
  // deliberately NOT made here (round-2 finding R2-F1). Answering
  // `handle_key_retired` to an unauthenticated blob would give a FORGERY that
  // merely names a retired `kid` the same answer as an authentic rotated
  // handle — which destroys the one distinction that token exists to draw.
  // Authenticate first; the retirement is decided below, on a handle this
  // deployment provably sealed.
  const key = keys.get(kid);
  if (!key) {
    throw new KnowledgeHandleError('handle_key_unknown', 'handle names no known key');
  }
  let raw: Buffer;
  try {
    raw = Buffer.from(handle.slice(0, split), 'base64url');
  } catch {
    throw new KnowledgeHandleError('handle_malformed', 'handle body is not base64url');
  }
  if (raw.length < 12 + 16 + 1) {
    throw new KnowledgeHandleError('handle_malformed', 'handle body is too short');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(kid, 'utf8'));
  decipher.setAuthTag(raw.subarray(12, 28));
  let plaintext: string;
  try {
    plaintext = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    // The AEAD tag failed: the handle was tampered with, or sealed under a
    // different key with the same id. Either way it is not ours.
    throw new KnowledgeHandleError('handle_tampered', 'handle failed authentication');
  }
  // AUTHENTICATED from here on: the AEAD tag verified, so this handle was
  // sealed by this deployment under this key. Only now is "retired" a
  // statement about OUR key rather than about a string an attacker chose.
  if (retired.has(kid)) {
    throw new KnowledgeHandleError('handle_key_retired', `handle key '${kid}' is retired (design 94747de9 §8.1)`);
  }
  let parsed: KnowledgeHandlePayload;
  try {
    parsed = JSON.parse(plaintext) as KnowledgeHandlePayload;
  } catch {
    throw new KnowledgeHandleError('handle_tampered', 'handle payload is not JSON');
  }
  if (parsed.v !== KNOWLEDGE_HANDLE_VERSION && parsed.v !== 2) {
    throw new KnowledgeHandleError('handle_version_unsupported', `handle version ${String(parsed.v)} is not supported`);
  }
  if (typeof parsed.s !== 'string' || typeof parsed.c !== 'string'
    || typeof parsed.r !== 'string' || typeof parsed.dv !== 'number') {
    throw new KnowledgeHandleError('handle_tampered', 'handle payload is not the §8.1 shape');
  }
  if (parsed.domain !== domain) throw new KnowledgeHandleError('handle_tampered', 'wrong token domain');
  // The page counter (slice N1): absent (an older cursor, page 0) or a safe integer of at least 1, in a page domain only.
  if (parsed.p !== undefined && (domain === undefined || !PAGE_DOMAINS.has(domain) || !Number.isSafeInteger(parsed.p) || parsed.p < 1)) {
    throw new KnowledgeHandleError('handle_tampered', 'invalid page counter');
  }
  if (domain === 'list') {
    // A list cursor addresses no note: a v2 filter, an empty compartment and ref, its own binding and source cursor.
    if (parsed.v !== 2 || !validKnowledgeFilter(parsed.f) || parsed.fh !== knowledgeFilterHash(parsed.f) || parsed.c !== '' || parsed.r !== ''
      || typeof parsed.b !== 'string' || !LIST_BINDING_PATTERN.test(parsed.b)
      || typeof parsed.a !== 'string' || !LIST_CURSOR_PATTERN.test(parsed.a)) throw new KnowledgeHandleError('handle_tampered', 'invalid list cursor');
    return parsed;
  }
  if (parsed.v === 2 && (!validKnowledgeFilter(parsed.f) || parsed.fh !== knowledgeFilterHash(parsed.f) || !OPAQUE_COMPARTMENT_PATTERN.test(parsed.c))) throw new KnowledgeHandleError('handle_tampered', 'invalid v2 address');
  if ((domain === 'neighbourhood' || domain === 'links') && (typeof parsed.a !== 'string' || !SOURCE_CURSOR_PATTERN.test(parsed.a))) throw new KnowledgeHandleError('handle_tampered', `invalid ${domain} cursor`);
  // A backlinks cursor (slice G3) addresses its start note like a links cursor, and carries its caller binding.
  if (domain === 'backlinks' && (parsed.v !== 2 || typeof parsed.a !== 'string' || !BACKLINKS_CURSOR_PATTERN.test(parsed.a)
    || typeof parsed.b !== 'string' || !LIST_BINDING_PATTERN.test(parsed.b))) throw new KnowledgeHandleError('handle_tampered', 'invalid backlinks cursor');
  if (domain === 'continuation' && (typeof parsed.h !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.h) || !Number.isSafeInteger(parsed.next) || (parsed.next ?? 0) <= 0)) throw new KnowledgeHandleError('handle_tampered', 'invalid continuation');
  return parsed;
}

/** The `kid` a handle names, without unsealing it. Diagnostics only. */
export function knowledgeHandleKid(handle: string): string | null {
  const split = handle.lastIndexOf('.');
  return split > 0 && split < handle.length - 1 ? handle.slice(split + 1) : null;
}
