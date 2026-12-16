/**
 * KnowledgeFanoutExecutor.ts — RH-KW1 candidate C (card `0b4b779b`).
 *
 * §5.5's fan-out set and §7's merged response: the search leg of the
 * knowledge plane, and the only place a knowledge query becomes outbound
 * traffic.
 *
 * ── THE FAN-OUT PREDICATE, LIMB BY LIMB (§5.5) ──
 *
 * "A source is consulted iff ALL hold: (a) knowledge-configured; (b) visible
 * to the caller under the shared predicate; (c) inside the caller's
 * `knowledge-contents:read` selector; (d) declared `classes[].content`
 * intersects the request's `kinds` (`mixed` matches all); AND (e) not
 * excluded by the request's optional `sources[]` narrowing."
 *
 * Each limb below is a REAL conjunct evaluated at its own named point, in
 * that order, and the two DIFFERENT dispositions are kept apart exactly as
 * the design keeps them apart:
 *
 *   • (a), (b), (c) and (e) — UNDISCLOSED ABSOLUTELY. "never dialed, never in
 *     coverage, ids naming them in `sources[]` silently ignored
 *     (byte-identical to unknown ids; gateway 404-conceal parity)". A caller
 *     cannot tell a source it may not see from a source that does not exist,
 *     which is acceptance item 10's oracle-resistance clause.
 *   • (d) — NAMED IN `coverage.skipped` with reason `kinds`. The source is
 *     already disclosed to this caller by (a)–(c), so saying "your query
 *     asked for kinds this source does not carry" discloses nothing new, and
 *     hiding it would make coverage dishonest.
 *
 * ── `consulted` IS THE FINAL SET, NOT THE SELECTED SET (review R1-4) ──
 *
 * "`consulted` = the FINAL set that survived the §5.2 signing-time
 * re-evaluation (for `none`-mode and board sources, selection and finality
 * coincide) — a candidate whose arm fails between selection and signing is
 * silently absent, identical to never-selected."
 *
 * So an `asserted` source whose arm set turns false in the milliseconds
 * between selection and signing is dropped from the record ENTIRELY: not
 * `refusedByPolicy`, not `skipped`, absent. Acceptance item 8's last clause
 * drills exactly that, and the drop is byte-identical to a source the caller
 * never had.
 *
 * The FINAL set is therefore decided at ONE moment — ADMISSION, below — and
 * that moment is before any budget, worker or record exists. The owner default
 * on Q-S3 states the rule this file is built around: ONE SIGNING PER ASSERTED
 * SOURCE ADMITTED TO THE FINAL SET; a source's arm evaluation and its signer
 * result are both established before the count is frozen, and nothing is
 * re-evaluated after. There is no second membership decision anywhere below.
 *
 * ── WHAT NEVER GOES ON THE WIRE ──
 *
 * `kinds` is a CORE routing arm and is NOT sent (§5.5, §7.2). The caller's
 * credential never leaves core (§5.4). A v1 source receives `{ q, limit,
 * assertion? }`; a v2 source `{ q, limit, protocol_version: 2, filter,
 * budget_ms, include_superseded?, assertion? }`, where `filter` is the
 * normalized category filter, `budget_ms` the time core waits for it (card
 * 3e0ae06e) and `include_superseded` the caller's opt-in to older versions
 * (selector amendment v1.4, search ratings; sent only when true). Nothing else —
 * not `includeArchive`, no other source's anything, no foreign refs, no group
 * ids beyond the §5.3 minimization the signer applies.
 */
import type { AuthRequest } from '../middleware/auth';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { filterAuthorizedResources, actorFromRequest } from '../middleware/sharedAuthorization';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { ROOT_SCOPE } from '../utils/scopeMap';
import {
  KNOWLEDGE_CONTENT_KINDS,
  type KnowledgeContentKind,
  type ServiceDescriptor,
} from '../utils/serviceDescriptor';
import { isKnowledgeCapable } from './KnowledgeSourcePolicy';
import type { AuthorizationActor } from './AuthorizationService';
import { loadAdmittedKnowledgeCandidates } from './KnowledgeCandidateAdmission';
import {
  evaluateKnowledgeArms,
  isBoardSource,
  type KnowledgeSourceArmRow,
} from './KnowledgeArmEvaluator';
import { projectCompartmentAdmits } from './KnowledgeProjectNarrowing';
import { projectCoveredSourcesWithProjects } from './KnowledgeProjectAccess';
import { signKnowledgeAssertion } from './KnowledgeAssertionSigner';
import { dialKnowledgeSource } from './KnowledgeDialClient';
import { dialTrustFor, type EndpointTrustRow } from './KnowledgeEndpointTrust';
import { resolveChannelCredential, channelAuthDialOptions } from './KnowledgeChannelAuth';
import { sealKnowledgeHandle } from './KnowledgeHandleSealer';
import { knowledgeNoteIdField, knowledgeNoteIdReader } from './KnowledgeNoteId';
import {
  KnowledgeCoverageBuilder,
  type KnowledgeCoverage,
} from './KnowledgeCoverage';
import {
  validateSourceResults,
  KNOWLEDGE_RESPONSE_MAX_BYTES,
  type ValidatedKnowledgeResult,
  type KnowledgeExplain,
  type KnowledgeAuthorityClass,
  type KnowledgeMatch,
  type KnowledgeReading,
} from './KnowledgeResultValidator';
import { searchBoard, BOARD_COMPARTMENTS } from './KnowledgeBoardAdapter';
import {
  recordKnowledgeSearch,
  newKnowledgeAuditRef,
  type KnowledgeFanoutAuditEntry,
  type KnowledgeLegDiagnostic,
} from './KnowledgeAuditService';
import {
  KNOWLEDGE_LEDGER_MAX_MS,
  KNOWLEDGE_FANOUT_CONCURRENCY as FANOUT_CONCURRENCY,
  knowledgeSourceBudgetMs,
} from './KnowledgeDeadline';
import { KnowledgeRequestClock } from './KnowledgeRequestClock';

/** §7.1's request bounds, restated as the constants the route validates with. */
export const KNOWLEDGE_QUERY_MAX_LENGTH = 1024;
export const KNOWLEDGE_SOURCES_NARROWING_CAP = 16;
export const KNOWLEDGE_LIMIT_PER_SOURCE_MIN = 1;
export const KNOWLEDGE_LIMIT_PER_SOURCE_MAX = 25;
export const KNOWLEDGE_LIMIT_PER_SOURCE_DEFAULT = 8;
export const KNOWLEDGE_TIMEOUT_MS_MIN = 500;
export const KNOWLEDGE_TIMEOUT_MS_MAX = 8000;
/**
 * Card 3e0ae06e: the default is the maximum. A store's first search for a text
 * it has never searched takes about 6 s, so a 3000 default answered every such
 * search `partial`/`deadline` with no rows for a caller that sent no
 * `timeoutMs` (the MCP tool forwards none). A caller that prefers a sooner,
 * possibly partial answer sends a smaller one.
 */
export const KNOWLEDGE_TIMEOUT_MS_DEFAULT = KNOWLEDGE_TIMEOUT_MS_MAX;
// §7.1's whole-request deadline lives in its own module, so a control can
// watch which COUNT the executor computes it from — see KnowledgeDeadline.ts.
export {
  KNOWLEDGE_WHOLE_REQUEST_MAX_MS,
  KNOWLEDGE_ADMISSION_MAX_MS,
  KNOWLEDGE_LEDGER_MAX_MS,
  KNOWLEDGE_CANDIDATE_ROWS_MAX,
  KNOWLEDGE_FANOUT_CONCURRENCY,
} from './KnowledgeDeadline';

/**
 * §7.4's fixed order. "for a default all-kinds request the order is `code`,
 * `docs`, `data`, `mixed` then source-slug lexical" — and declaring `mixed`
 * cannot buy position, which is why `mixed` sorts LAST rather than matching
 * whichever bucket would rank it highest.
 */
const DEFAULT_KIND_PRIORITY: readonly KnowledgeContentKind[] = ['code', 'docs', 'data', 'mixed'];

/**
 * §7.4's config seat, read at call time so a deployment can reorder without a
 * code change. An entry that is not a ratified kind is ignored; kinds the
 * seat omits keep their default relative order after the ones it names.
 */
export function kindPriority(env: NodeJS.ProcessEnv = process.env): readonly KnowledgeContentKind[] {
  const raw = env.RELAYHALL_KNOWLEDGE_KIND_PRIORITY;
  if (!raw) return DEFAULT_KIND_PRIORITY;
  const named = raw.split(',').map((value) => value.trim())
    .filter((value): value is KnowledgeContentKind =>
      (KNOWLEDGE_CONTENT_KINDS as readonly string[]).includes(value));
  return [...named, ...DEFAULT_KIND_PRIORITY.filter((kind) => !named.includes(kind))];
}

import { normalizeKnowledgeFilter, validateRetrieval, KnowledgeSelectorError, KnowledgeCompartment, scopedSourceCategories, type KnowledgeFilter, DEADLINE_FIRED, type DeadlineFired } from './KnowledgeV2';

/**
 * CodeMap v2 (CQ4, Q3 option A; selector amendment v1.7): the token a caller
 * puts in `sources[]` to opt in to code symbols. Unified search excludes the
 * CodeMap unless it is present.
 */
export const KNOWLEDGE_CODEMAP_SOURCE_TOKEN = 'codemap' as const;
/** The category a CodeMap-capable source declares (descriptor categories) and its CodeMap hits carry. */
export const KNOWLEDGE_CODEMAP_CATEGORY = 'relaybrain:codemap' as const;

/** What the `"codemap"` token asked for: `only` when it stood alone (no Service id). */
export interface KnowledgeCodemapSelection { include: true; only: boolean }

/**
 * Split a deduplicated `sources[]` into the Service ids the executor narrows
 * by and the CodeMap opt-in. `["codemap"]` alone narrows by nothing and asks
 * every readable CodeMap-capable Service for code only; `["codemap", <id>...]`
 * narrows to those Services and asks them for prose and code; no token leaves
 * `sources` exactly as given.
 */
export function splitCodemapSources(named: readonly string[]): { sources: string[] | undefined; codemap: KnowledgeCodemapSelection | undefined } {
  const ids = named.filter((id) => id !== KNOWLEDGE_CODEMAP_SOURCE_TOKEN);
  if (ids.length === named.length) return { sources: [...named], codemap: undefined };
  return { sources: ids.length === 0 ? undefined : ids, codemap: { include: true, only: ids.length === 0 } };
}

export interface KnowledgeQueryRequest {
  protocol_version?: 2;
  categories?: readonly string[];
  q: string;
  kinds: readonly KnowledgeContentKind[];
  /** §7.1's narrowing-only `sources[]`, already deduplicated and capped. */
  sources?: readonly string[];
  /** CodeMap v2: the `"codemap"` opt-in, already stripped out of `sources`. Absent = prose only. */
  codemap?: KnowledgeCodemapSelection;
  limitPerSource: number;
  timeoutMs: number;
  /**
   * Card 40e0e542 (selector amendment v1.2): the caller opts in to the archive
   * categories sources declare. Absent or false is the DEFAULT SCOPE, current
   * knowledge. It is converted into each source's `filter.categories` by
   * `scopedSourceCategories` and is never sent to a source.
   */
  includeArchive?: boolean;
  /**
   * Selector amendment v1.4 (search ratings): the caller asks for the older
   * versions a source hides by default. Sent to a v2 source as
   * `include_superseded: true`; it narrows nothing and grants nothing.
   */
  includeSuperseded?: boolean;
}

export interface KnowledgeGroup {
  sourceId: string;
  sourceSlug: string;
  /** Query reading (selector amendment v1.5): how the source's rules read the question. */
  reading?: KnowledgeReading;
  results: KnowledgeEmittedResult[];
}

/**
 * A result as it LEAVES core: `ref` and `parentRef` replaced by sealed
 * handles (§7.6 — "never emitted raw, only inside a SEALED handle").
 */
export interface KnowledgeEmittedResult {
  handle: string;
  title: string;
  snippet: string;
  contentKind: KnowledgeContentKind;
  compartment: string | KnowledgeCompartment;
  category?: string;
  score: number;
  updatedAt?: string;
  parentHandle?: string;
  original?: string;
  /**
   * Stable note id design v2 (slice N1): one id beside each content handle,
   * named after it, the same for one reader and one note; absent when the
   * request has no principal. Never an input.
   */
  noteId?: string;
  parentNoteId?: string;
  originalNoteId?: string;
  /** Search ratings (selector amendment v1.4): additive, `score` unchanged. */
  explain?: KnowledgeExplain;
  authorityClass?: KnowledgeAuthorityClass;
  /** A newer version exists; `by` is its sealed handle, present only when the caller may read it. */
  superseded?: { by?: string; byNoteId?: string };
  /** Honest match numbers and rule notes (selector amendment v1.5): additive, `score` unchanged. */
  match?: KnowledgeMatch;
}

export interface KnowledgeQueryResponse {
  protocol_version?: 2;
  coverage: KnowledgeCoverage;
  groups: KnowledgeGroup[];
  auditRef: string;
}

export interface KnowledgeQueryOptions {
  /** §5.2 `iss`, derived from the deployment's own board endpoint. */
  issuer: string;
  callerGroupIds?: readonly string[];
  /** TEST-ONLY (owner decision D7(a)); forwarded to the dial client's guard. */
  trustAnchors?: string | string[];
}

interface SourceRow extends KnowledgeSourceArmRow, EndpointTrustRow {
  name: string;
  knowledge_get_endpoint: string | null;
  knowledge_allowed_networks: string[] | null;
  knowledge_core_credential_ref: string | null;
  current_descriptor_version: number | null;
}

interface SelectedSource {
  row: SourceRow;
  classes: KnowledgeContentKind[];
  compartments: string[];
  descriptorVersion: number;
  protocolVersion?: 2;
  categories?: string[];
  /** Card 40e0e542: the declared archive categories (a subset of `categories`). */
  archiveCategories?: string[];
  /**
   * Card 40e0e542: the categories THIS source is asked to search, decided once
   * at selection: the wire filter, the sealed handles and the result check all
   * read this, never the raw request. `undefined` = no category filter.
   */
  searchCategories?: string[];
}

/**
 * A source ADMITTED to the final set: it holds everything it needs to be
 * dialed, and nothing about its membership is decided again.
 *
 * The owner default on Q-S3 is what this type is for. An `asserted` source is
 * admitted only after its §5.2 arm evaluation AND the one signing that
 * evaluation buys have both succeeded, so `assertion` is present for exactly
 * the asserted members and a leg has no reason to reach for the signer.
 */
interface AdmittedSource {
  readonly source: SelectedSource;
  /** Present iff the source is `asserted`. Signed ONCE, at admission. */
  readonly assertion?: string;
}

/** The per-source result of one leg, before it becomes coverage. */
type LegOutcome =
  | { kind: 'absent' }
  | { kind: 'answered'; partialReasons?: string[]; deadlineFired?: DeadlineFired; reading?: KnowledgeReading; results: ValidatedKnowledgeResult[]; invalid: boolean; truncated: boolean; assertionJti?: string; elapsedMs?: number; budgetMs?: number }
  | { kind: 'timedOut'; elapsedMs?: number; budgetMs?: number }
  | {
    kind: 'unavailable';
    reason: 'transport' | 'rate-limited' | 'request-refused';
    retryAfterSeconds?: number;
    httpStatus?: number;
    refusalCode?: string;
    elapsedMs?: number;
    budgetMs?: number;
  }
  | { kind: 'refusedBySource'; elapsedMs?: number; budgetMs?: number }
  | { kind: 'refusedByPolicy'; elapsedMs?: number; budgetMs?: number };

/** The `jti` of an assertion core just minted, for the audit row only. */
function assertionJti(compact: string): string | undefined {
  const segments = compact.split('.');
  if (segments.length !== 3) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8')) as { jti?: unknown };
    return typeof claims.jti === 'string' ? claims.jti : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run one knowledge query.
 *
 * The shape of this function is the acceptance shape: selection first and
 * whole, then the legs, then the coverage record, then the groups, then the
 * audit row. Nothing dials before selection is complete, and nothing is
 * rendered before coverage is built.
 */
export async function executeKnowledgeQuery(
  req: AuthRequest,
  request: KnowledgeQueryRequest,
  options: KnowledgeQueryOptions,
): Promise<KnowledgeQueryResponse> {
  // ── THE REQUEST'S CLOCK, CREATED ONCE, AND THE ONLY WAY THIS FILE WAITS ──
  //
  // Five review rounds found one defect at five coordinates because three
  // ad-hoc clocks each bounded one phase and nothing owned the request. The
  // dispatcher's ruling on `0ee4c4a5` (option (a)) is that the class ends only
  // when the clock has an OWNER: EVERY blocking await below — the selection
  // queries, each admission's arm evaluation and signing, the board leg, every
  // dial, the §7.7 ledger write — is raced through this object, so no leg can
  // outlive the request. `KnowledgeRequestClock.ts` carries the reasoning and
  // `KnowledgeDeadline.ts` the constants; the fan-out suite carries a census
  // that reads this file and fails on any awaited expression not in its frozen
  // set, which is what makes "nothing escapes the clock" checkable rather than
  // re-argued.
  const clock = new KnowledgeRequestClock();
  const actor = req.authorizationActor ?? actorFromRequest(req);
  const coverage = new KnowledgeCoverageBuilder({ archiveIncluded: request.includeArchive === true });
  // Stable note id design v2 (slice N1): ids are minted for the acting principal only.
  const noteIdReader = knowledgeNoteIdReader(req);

  // ── LIMB (a) — knowledge-configured, decided by the ONE predicate ──
  //
  // Core's own questions about its own estate are bounded by PHASE 1's ceiling
  // and, unlike a source's failure, a failure here ENDS the request (§7.5 is
  // about a source failing, not about core being unable to decide who may be
  // asked). Round-5 finding F2 was exactly a PostgreSQL call with no deadline
  // on it, and these three are PostgreSQL calls.
  const rows = await clock.mustSettle(
    loadCandidateRows(req, actor), clock.admissionRemainingMs(), 'candidate load',
  );
  const capable: SelectedSource[] = [];
  for (const row of rows) {
    const block = row.descriptor?.knowledgeSource ?? null;
    if (!isKnowledgeCapable(
      { slug: row.slug, knowledgeQueryEndpoint: row.knowledge_query_endpoint },
      block,
    )) continue;
    capable.push({
      row,
      classes: (block?.classes ?? []).map((entry) => entry.content),
      compartments: block?.compartments ?? [...BOARD_COMPARTMENTS],
      descriptorVersion: row.current_descriptor_version ?? 1,
      ...(block?.protocol_version === 2 ? {
        protocolVersion: 2 as const,
        categories: block.categories,
        ...(block.archiveCategories?.length ? { archiveCategories: block.archiveCategories } : {}),
      } : {}),
    });
  }

  // ── LIMB (b) — source visibility under the SHARED predicate ──
  const visible = new Set((await clock.mustSettle(
    filterAuthorizedResources(
      req,
      'read',
      capable,
      (source) => ({ type: 'service', id: source.row.id }),
    ),
    clock.admissionRemainingMs(),
    'source visibility',
  )).map((source) => source.row.id));

  // ── LIMB (c) — the A21 selector, for every caller but `root` ──
  //
  // Identical to `GET /knowledge-sources` (candidate A, terminal finding P2):
  // `root` is the A12.1 global sentinel and skips the selector; no ROLE is
  // exempt, administrators included.
  const holdsRoot = (actor.scopes ?? []).includes(ROOT_SCOPE);
  const projectOnlyCovered = new Set<string>();
  const covered = holdsRoot
    ? visible
    : await clock.mustSettle(
      authorizationRepository.selectorCoveredIds(actor, 'service', [...visible]).then((serviceCovered) => {
        const uncovered = [...visible].filter((id) => !serviceCovered.has(id));
        if (uncovered.length === 0) return serviceCovered;
        return authorizationRepository
          .selectorCoveredIds(actor, 'service', uncovered, 'read', undefined, { projectArm: true })
          .then((withProject) => {
            const merged = new Set<string>(serviceCovered);
            for (const id of withProject) {
              if (!serviceCovered.has(id)) {
                merged.add(id);
                projectOnlyCovered.add(id);
              }
            }
            return merged;
          });
      }),
      clock.admissionRemainingMs(),
      'selector coverage',
    );

  // ── S0a (card 029705b4) — the Projects each Project-only source's coverage matched ──
  //
  // Read once, here, under the admission phase like the other selection
  // queries, so the allow-list below is a pure function of the answer. With no
  // Project-only source the predicate answers an empty map without a query.
  const projectMatches = await clock.mustSettle(
    projectCoveredSourcesWithProjects(actor, [...projectOnlyCovered]).then((answer) => new Map(
      [...answer].map(([sourceId, projects]) => [sourceId, new Set(projects.map((project) => project.id.toLowerCase())) as ReadonlySet<string>]),
    )),
    clock.admissionRemainingMs(),
    'project coverage',
  );

  // ── LIMB (e) — the `sources[]` NARROWING, applied before (d) ──
  //
  // "narrowing-only, deduplicated, cap 16, out-of-set ids silently ignored".
  // Applied here, after (a)–(c), so an id naming a source the caller cannot
  // see behaves EXACTLY like an id naming nothing at all: both narrow the set
  // to the same thing and neither is reported.
  // PRESENCE, not length (round-1 finding P2). `sources` omitted means "every
  // source I may query"; `sources: []` means "these ones", of which there are
  // none. Reading an empty array as omission fanned the query out to the whole
  // set — the opposite of what a narrowing-only field can ever mean, and it
  // put the caller's text on wires the caller did not name.
  const narrowing = request.sources === undefined
    ? null
    : new Set(request.sources.map(String));

  const selected: SelectedSource[] = [];
  for (const source of capable) {
    if (!visible.has(source.row.id) || !covered.has(source.row.id)) continue;
    if (narrowing && !narrowing.has(source.row.id)) continue;

    // ── LIMB (d) — the class arm. Named in `skipped`, never concealed ──
    //
    // "`mixed` matches all": a source declaring `mixed` intersects every
    // request, which is why the check is on the SOURCE's side of the
    // intersection rather than a plain set membership.
    const intersects = source.classes.some((declared) =>
      declared === 'mixed' || request.kinds.includes(declared));
    if (!intersects) {
      coverage.markSkipped(source.row.id);
      continue;
    }
    if (source.protocolVersion === 2 && request.protocol_version !== 2) { coverage.markSkipped(source.row.id, 'unsupported-selector', 'protocol'); continue; }
    if (request.categories !== undefined && source.protocolVersion !== 2) { coverage.markSkipped(source.row.id, 'unsupported-selector', 'categories'); continue; }
    // ── THE DEFAULT SCOPE (card 40e0e542, owner ruling E127 (5)) ──
    //
    // The categories this source is asked to search: the request's, minus the
    // archive the source declares unless the caller opted in. Decided HERE,
    // once, so the wire filter, the sealed handles and the result check all
    // carry the same narrowed set. A source left with nothing current to
    // search is skipped with the existing reason `categories`.
    const scoped = source.protocolVersion === 2
      ? scopedSourceCategories({
        requested: request.categories,
        declared: source.categories,
        archive: source.archiveCategories,
        includeArchive: request.includeArchive === true,
      })
      : undefined;
    // ── THE CODEMAP OPT-IN (CodeMap v2 CQ4, Q3 A; build note R2-N1) ──
    // Without the token the CodeMap category is removed from what any source
    // is asked to search, so the sealed-handle category check and the source's
    // own include_codemap gate agree. With it, the category stays (the code
    // hits carry it); alone, ONLY that category is asked of the Services that
    // declare it, and a Service that does not is not CodeMap-capable.
    const declaresCodemap = Boolean(source.categories?.includes(KNOWLEDGE_CODEMAP_CATEGORY));
    if (request.codemap?.only && !declaresCodemap) { coverage.markSkipped(source.row.id, 'categories'); continue; }
    let searchCategories = scoped;
    if (source.protocolVersion === 2) {
      if (request.codemap?.only) {
        searchCategories = [KNOWLEDGE_CODEMAP_CATEGORY];
      } else if (request.codemap) {
        // With the opt-in and a narrowed set, the CodeMap category joins it (unless the caller named categories without it).
        if (scoped !== undefined && declaresCodemap && !scoped.includes(KNOWLEDGE_CODEMAP_CATEGORY)
          && (request.categories === undefined || request.categories.includes(KNOWLEDGE_CODEMAP_CATEGORY))) {
          searchCategories = [...scoped, KNOWLEDGE_CODEMAP_CATEGORY];
        }
      } else if (declaresCodemap) {
        // No opt-in: every category the source declares except the CodeMap one (an absent filter would admit it).
        searchCategories = (scoped ?? source.categories ?? []).filter((category) => category !== KNOWLEDGE_CODEMAP_CATEGORY);
      }
    }
    if (searchCategories !== undefined && !source.categories?.some(c => searchCategories.includes(c))) { coverage.markSkipped(source.row.id, 'categories'); continue; }
    selected.push(searchCategories === undefined ? source : { ...source, searchCategories });
  }

  if (request.categories !== undefined) {
    const vocabulary = new Set(capable.filter(s => visible.has(s.row.id) && covered.has(s.row.id) && (!narrowing || narrowing.has(s.row.id))).flatMap(s => s.categories ?? []));
    if (request.categories.some(c => !vocabulary.has(c))) throw new KnowledgeSelectorError('INVALID_SELECTOR');
  }
  if (request.protocol_version === 2 && selected.length > 16) {
    // Refuse before admission/signing; the audit contains no source ids/counts.
    const auditRef = await writeSearchAudit(req, request, clock, []);
    throw new KnowledgeSelectorError('SOURCE_SELECTION_TOO_BROAD', 422, auditRef);
  }

  // ── PHASE 1: ADMISSION — the evaluation AND the signing, before the count ──
  //
  // §5.5: "`consulted` = the FINAL set that survived the §5.2 signing-time
  // re-evaluation … a candidate whose arm fails between selection and signing
  // is silently absent, identical to never-selected."
  //
  // THREE ROUNDS MADE THIS SHAPE:
  //   • round-1 P1 — the deadline was computed from `selected`, so a source
  //     nobody was told about changed how much time the others had, and a slow
  //     survivor came back `answered` in one run and `timedOut` in the
  //     byte-identical run without them.
  //   • round 2 — PREPARE signed what PREPARE had evaluated, and an evaluation
  //     carried across a wave boundary is older than
  //     `ARM_EVALUATION_MAX_AGE_SECONDS` by the time it reaches the signer.
  //   • terminal P2 — the two repairs together STILL left a membership
  //     decision after the count was frozen: a source could pass PREPARE, fail
  //     its signing-time evaluation, and have already sized the deadline and
  //     occupied a worker while being absent from coverage, groups and audit.
  //
  // OWNER DEFAULT ON Q-S3 (dispatcher 2026-09-05, acceptance item 13's
  // observable): ONE SIGNING PER ASSERTED SOURCE ADMITTED TO THE FINAL SET.
  // Each asserted source's arm evaluation AND its signer result are
  // established HERE, before anything is frozen, and nothing is re-evaluated
  // afterwards. A source whose arms are false, whose evaluation cannot be
  // completed, or whom the signer refuses is EXCLUDED — no coverage, no group,
  // no audit line, indistinguishable from never-selected (§5.5). Membership is
  // decided once, in one place, before the budget exists; what a leg carries is
  // what admission signed.
  //
  // §7.5's "a failed source never fails the whole query" is STRUCTURAL here:
  // `runBounded` settles every item instead of propagating the first
  // rejection, so one source's evaluator or signer throwing is one source's
  // exclusion and never the request's end (terminal finding P1).
  //
  // ADMISSION IS BOUNDED (round-4 finding F1). Moving the evaluation and the
  // signing ahead of the count moved them out from under the only clock the
  // fan-out had, and an evaluator or signer that never settles kept the whole
  // query pending — "starting a clock does not enforce a deadline". Each
  // source's admission now gets §7.1's per-source budget, floored at what is
  // left of the absolute ceiling, so the phase terminates whatever happens
  // below it. A source that does not settle inside its budget is EXCLUDED, on
  // the same terms as one whose arms are false: core did not establish its
  // authority.
  // ADMISSION STOPS DEQUEUING AT ITS CEILING (round-5 finding F1). The
  // previous repair gave each source a budget floored at what was left of the
  // ceiling, which bounds one source and not the PHASE: past the ceiling every
  // remaining candidate was still launched with a 1 ms timer, so the phase grew
  // with the candidate count and 4 000 hung admissions ran 21 493 ms against a
  // 20 000 ms ceiling. The bound is now at the QUEUE: once the ceiling is
  // reached the workers stop dequeuing, whatever is left of the list. A
  // candidate the phase never reached is not admitted, and §5.5 makes that
  // indistinguishable from never-selected — the fail-closed direction, and the
  // reason this is a cardinality-INDEPENDENT bound rather than a smaller one.
  // Card 593eb779: keep the fast in-process Board pseudo-source ahead of remote
  // dials in admission/leg queueing so 4+ slow alphabetical remote sources never
  // push the Board past phase-1/wave-1 limits (groups.sort still orders output).
  selected.sort((left, right) => Number(isBoardSource(right.row.slug)) - Number(isBoardSource(left.row.slug)));

  const admissions = await runBounded(
    selected,
    FANOUT_CONCURRENCY,
    (source) => admit(req, source, options, clock, request.timeoutMs),
    () => !clock.admissionOpen(),
  );
  const admitted: AdmittedSource[] = [];
  for (const admission of admissions) {
    // NEVER DEQUEUED: the ceiling arrived first. No log — there is nothing to
    // report about a candidate core never asked about — and no bucket.
    if (admission === undefined) continue;
    if (!admission.ok) {
      // ONE source's admission failed. Logged secret-safely for the operator
      // and invisible to the caller: core could not establish this source's
      // authority, and §5.5 gives that state silence rather than a bucket.
      logCaughtFailure('admit knowledge source', admission.error);
      continue;
    }
    if (admission.value) admitted.push(admission.value);
  }

  // ── PHASE 2: THE LEGS ──
  //
  // The whole-request deadline is §7.1's: `min(20000, timeoutMs ×
  // ceil(N/concurrency))`, where N is the FINAL count — so it cannot carry
  // information about a source the caller was never told about.
  //
  // WHY THIS CLOCK STARTS HERE AND NOT AT `fanoutStartedAt`. Round-1 finding
  // P1 is not only about which number is passed to the formula; its reason is
  // that "a source nobody was told about changed how much time the others had
  // — and a slow survivor came back `answered` in one run and `timedOut` in
  // the byte-identical run without them". A budget measured from the start of
  // the fan-out spends itself on ADMISSION, and a concealed candidate that is
  // slow to evaluate would take that time out of an admitted source's leg —
  // the same observable difference, bought back by a different route. So the
  // legs get their whole budget, and the phase before them is bounded on its
  // own terms above. Total latency is therefore bounded by the admission
  // ceiling plus this deadline, and both are bounded.
  clock.openLegs(admitted.length, request.timeoutMs);

  const groups: KnowledgeGroup[] = [];
  const audit: KnowledgeFanoutAuditEntry[] = [];
  const diagnostics: KnowledgeLegDiagnostic[] = [];
  const settledLegs = await runBounded(admitted, FANOUT_CONCURRENCY, async (entry) => ({
    source: entry.source,
    outcome: await runLeg(req, entry, request, options, clock),
  }));
  const legs = settledLegs.map((settled, index) => {
    if (settled === undefined) {
      // Unreachable while the legs pass no stop predicate — and they do not,
      // because coverage is a PARTITION over the final set (§7.5, item 9) and
      // dropping an admitted source would break it. §7.1 already names the
      // answer for a member the fan-out did not finish, so this branch returns
      // it rather than casting the possibility away.
      return { source: admitted[index].source, outcome: { kind: 'timedOut' } as LegOutcome };
    }
    if (settled.ok) return settled.value;
    // An unexpected failure INSIDE an admitted source's leg. This source is in
    // the final set — the caller is already told it exists — so it is NAMED in
    // item 8's bucket for a call core could not complete, never concealed.
    logCaughtFailure('knowledge fan-out leg', settled.error);
    return {
      source: admitted[index].source,
      outcome: { kind: 'unavailable', reason: 'transport' } as LegOutcome,
    };
  });

  let emittedBytes = 0;
  for (const { source, outcome } of legs) {
    const id = source.row.id;
    if (outcome.kind === 'absent') {
      // review R1-4: silently absent, identical to never-selected. No coverage
      // entry, no group, and no audit line either — an audit line would be a
      // record of a source the caller was never told about.
      continue;
    }
    if (outcome.kind === 'answered') {
      coverage.record(id, 'answered');
      markSearched(coverage, source);
      if (outcome.truncated) coverage.markTruncated(id);
      if (outcome.invalid) coverage.markInvalid(id);
      if (outcome.partialReasons?.length) coverage.markPartial(id, outcome.partialReasons, outcome.deadlineFired);
      const hasDocsClass = source.classes.some((k) => k === 'docs' || k === 'mixed');
      const canSealDocOriginal = source.protocolVersion === 2
        && (source.categories ?? []).includes('relaybrain:document')
        && hasDocsClass;
      const canSealAttachmentOriginal = source.protocolVersion === 2
        && (source.categories ?? []).includes('kf:attachment')
        && hasDocsClass;
      let groupReading = outcome.reading;
      if (request.protocol_version === 2 && groupReading) {
        const readingBytes = Buffer.byteLength(JSON.stringify(groupReading));
        if (emittedBytes + readingBytes > 900 * 1024) { coverage.markTruncated(id); groupReading = undefined; }
        else { emittedBytes += readingBytes; }
      }
      // S0a (card 029705b4): the Project-coverage ALLOW-LIST, for relayed sources only. A
      // Project-only caller keeps a result only when the source placed it in a matched
      // Project's compartment; no category decides, and a result with no placement is
      // dropped. The board's own source is exempt: every board object was already
      // authorised per object by the shared predicate (KnowledgeBoardAdapter).
      const safeResults = projectOnlyCovered.has(id) && !isBoardSource(source.row.slug)
        ? narrowProjectOnlyResults(outcome.results, projectMatches.get(id) ?? NO_MATCHED_PROJECTS)
        : outcome.results;
      const emitted = safeResults.map((result) => emit(result, id, source.descriptorVersion, source.protocolVersion === 2 ? normalizeKnowledgeFilter(request.kinds, source.searchCategories) : undefined, canSealDocOriginal, noteIdReader, canSealAttachmentOriginal));
      const bounded = emitted.filter(result => {
        if (request.protocol_version !== 2) return true;
        const bytes = Buffer.byteLength(JSON.stringify(result));
        if (emittedBytes + bytes > 900 * 1024) { coverage.markTruncated(id); return false; }
        emittedBytes += bytes; return true;
      });
      groups.push({
        sourceId: id,
        sourceSlug: source.row.slug,
        ...(groupReading ? { reading: groupReading } : {}),
        results: bounded,
      });
      audit.push({
        sourceId: id,
        sourceSlug: source.row.slug,
        outcome: 'answered',
        resultCount: safeResults.length,
        ...(outcome.assertionJti ? { assertionJti: outcome.assertionJti } : {}),
        ...(outcome.invalid ? { invalidResults: true } : {}),
        ...(outcome.truncated ? { truncatedResults: true } : {}),
      });
      diagnostics.push({
        sourceId: id,
        sourceSlug: source.row.slug,
        outcome: outcome.partialReasons?.length ? 'partial' : 'answered',
        resultCount: safeResults.length,
        ...(outcome.elapsedMs !== undefined ? { elapsedMs: outcome.elapsedMs } : {}),
        ...(outcome.budgetMs !== undefined ? { budgetMs: outcome.budgetMs } : {}),
        ...(outcome.partialReasons?.length ? { partialReasons: outcome.partialReasons } : {}),
        ...(outcome.deadlineFired ? { deadlineFired: outcome.deadlineFired } : {}),
      });
      continue;
    }
    if (outcome.kind === 'unavailable') {
      coverage.recordUnavailable(id, outcome.reason, outcome.retryAfterSeconds, {
        ...(outcome.httpStatus !== undefined ? { httpStatus: outcome.httpStatus } : {}),
        ...(outcome.refusalCode !== undefined ? { refusalCode: outcome.refusalCode } : {}),
      });
    } else {
      coverage.record(id, outcome.kind);
    }
    markSearched(coverage, source);
    audit.push({ sourceId: id, sourceSlug: source.row.slug, outcome: outcome.kind });
    diagnostics.push({
      sourceId: id,
      sourceSlug: source.row.slug,
      outcome: outcome.kind,
      ...(outcome.elapsedMs !== undefined ? { elapsedMs: outcome.elapsedMs } : {}),
      ...(outcome.budgetMs !== undefined ? { budgetMs: outcome.budgetMs } : {}),
    });
  }

  // §5.5's (d) skips are audited too: they were disclosed to the caller, so
  // the forensic record carries what the caller saw.
  for (const source of capable) {
    if (!visible.has(source.row.id) || !covered.has(source.row.id)) continue;
    if (narrowing && !narrowing.has(source.row.id)) continue;
    if (selected.some((entry) => entry.row.id === source.row.id)) continue;
    // Only (d)-skipped sources reach here: an absent-at-preparation source is
    // in `selected` and is therefore skipped by the line above, which is what
    // keeps it out of the audit record too.
    audit.push({ sourceId: source.row.id, sourceSlug: source.row.slug, outcome: 'skipped' });
  }

  const priority = kindPriority();
  groups.sort((left, right) => {
    const rank = (group: KnowledgeGroup): number => {
      const source = selected.find((entry) => entry.row.id === group.sourceId);
      const ranks = (source?.classes ?? []).map((kind) => priority.indexOf(kind))
        .filter((index) => index >= 0);
      return ranks.length === 0 ? priority.length : Math.min(...ranks);
    };
    const difference = rank(left) - rank(right);
    return difference !== 0 ? difference : left.sourceSlug.localeCompare(right.sourceSlug);
  });

  // ── P4: §7.2's WHOLE-RESPONSE byte budget, enforced ONCE ──
  //
  // It used to be enforced per source inside the validator, which meant N
  // sources bought N budgets: eleven sources returned 299,663 bytes against a
  // declared 262,144. The budget is a property of the RESPONSE, so it is
  // applied here, over the merged groups, in the order §7.4 already fixed —
  // and a source whose results are cut for volume is named in
  // `truncatedResults`, exactly as an over-limit drop is.
  //
  // Coverage is not charged against it: §7.3 makes the honesty record the
  // thing that must survive truncation, so it is reserved rather than
  // budgeted.
  //
  // MEASURED, not estimated. An earlier version summed the serialized size of
  // each result and then of each group's envelope, and was still 175 bytes
  // over on an eleven-group response: the separators and brackets JSON adds
  // between elements belong to the response too. So the budget is enforced
  // against the ACTUAL serialization, and results are dropped from the end
  // until the emitted bytes fit. Ordering is §7.4's, so what a budget drops
  // is always the lowest-priority material.
  const overBudget = (): boolean =>
    Buffer.byteLength(JSON.stringify(groups), 'utf8') > KNOWLEDGE_RESPONSE_MAX_BYTES;
  for (let index = groups.length - 1; index >= 0 && overBudget(); index -= 1) {
    const group = groups[index];
    while (group.results.length > 0 && overBudget()) {
      group.results.pop();
      coverage.markTruncated(group.sourceId);
    }
    if (group.reading && overBudget()) {
      delete group.reading;
      coverage.markTruncated(group.sourceId);
    }
  }

  const auditRef = await writeSearchAudit(req, request, clock, audit, diagnostics);

  // §7.3's ordering, made structural: coverage is the first key of the object
  // literal, so a serializer that truncates by bytes truncates groups.
  return { coverage: coverage.build(), groups, auditRef, ...(request.protocol_version === 2 ? { protocol_version: 2 as const } : {}) };
}

/**
 * Card 40e0e542: name, for one CONSULTED source, the categories it was asked
 * to search — `all` when no category filter was sent (a v1 source, or a v2
 * source with neither a requested nor an archive-narrowed set), else the
 * filter's categories that this source declares. The builder refuses an
 * archive category here when the answer says the archive was excluded.
 */
function markSearched(coverage: KnowledgeCoverageBuilder, source: SelectedSource): void {
  const declared = source.categories ?? [];
  coverage.markSearchedCategories(
    source.row.id,
    source.searchCategories === undefined ? 'all' : source.searchCategories.filter((category) => declared.includes(category)),
    source.archiveCategories ?? [],
  );
}

async function writeSearchAudit(
  req: AuthRequest,
  request: KnowledgeQueryRequest,
  clock: KnowledgeRequestClock,
  fanout: readonly KnowledgeFanoutAuditEntry[],
  diagnostics: readonly KnowledgeLegDiagnostic[] = [],
): Promise<string> {
  // §7.7's ledger write, through the clock like everything else. The ref is
  // minted HERE so that the response carries the same identifier whatever the
  // write does: a write that does not settle is treated exactly like the write
  // that fails, which this feature already logs rather than raising (the audit
  // service's own header states that trade and §7.7 ratifies it). The
  // alternative — a hang treated more harshly than a failure — would be an
  // inconsistency, not a safeguard.
  const auditRef = newKnowledgeAuditRef();
  const ledger = await clock.race(
    recordKnowledgeSearch(req, {
      auditRef,
      queryText: request.q,
      kinds: request.kinds,
      // Card 40e0e542 (rider): every entry carries the caller's archive opt-in,
      // so the ledger says which scope each search asked for. There is no
      // per-search column for it; see `KnowledgeFanoutAuditEntry`.
      fanout: fanout.map((entry) => ({ ...entry, archiveIncluded: request.includeArchive === true })),
      diagnostics,
    }),
    KNOWLEDGE_LEDGER_MAX_MS,
  );
  if (ledger.kind !== 'settled') {
    logCaughtFailure(
      'record knowledge search audit',
      ledger.kind === 'failed'
        ? ledger.error
        : new Error('the search ledger write did not settle inside its budget'),
    );
  }

  return auditRef;
}

/**
 * The candidate rows, bounded exactly as candidate A's list bounds them — and
 * CAPPED.
 *
 * The cap is defence in depth and NOT the bound on the admission phase: what
 * makes that phase terminate whatever the estate's size is the queue-level
 * stop above, because a row count cannot be trusted to bound a phase (round-5
 * finding F1). What the cap bounds is the other cost of an unbounded candidate
 * set — the rows themselves and the visibility and selector questions asked
 * over them.
 *
 * The board pseudo-source is ordered AHEAD of the cap, so a large estate can
 * never drop the one source §9 guarantees is always there; the outer ordering
 * then restores §7.4's slug order, so nothing downstream sees a different
 * sequence than before.
 *
 * Card bb88d00b: the cap counts ADMITTED candidates
 * (`KnowledgeCandidateAdmission`), so sources the caller may not see never
 * use it up.
 */
async function loadCandidateRows(req: AuthRequest, actor: AuthorizationActor): Promise<SourceRow[]> {
  // Card bb88d00b: the cap counts sources THIS caller is admitted to (limbs
  // (a)-(c), asked per keyset batch before anything is counted), not the first
  // 512 on the board. One promise, raced by the clock as the query was.
  return loadAdmittedKnowledgeCandidates<SourceRow>(req, actor, CANDIDATE_COLUMNS);
}

/** The candidate row (`SourceRow`): the Service's own columns, its dial trust and its current descriptor. */
const CANDIDATE_COLUMNS = `s.id, s.slug, s.name, s.status, s.retired_at,
            s.knowledge_query_endpoint, s.knowledge_get_endpoint,
            s.knowledge_claims_mode, s.knowledge_subject_mode,
            s.knowledge_relevant_groups, s.knowledge_allowed_networks,
            s.knowledge_core_credential_ref, s.current_descriptor_version,
            s.knowledge_endpoint_trust, s.knowledge_endpoint_certificate_pem,
            s.knowledge_endpoint_certificate_sha256,
            v.descriptor`;

/**
 * §5.2's arm evaluation and the ONE signing it buys, for ONE source, before
 * the final set exists.
 *
 * `null` means NOT ADMITTED: the source is excluded from the final set and
 * from everything downstream of it — no coverage, no group, no audit line,
 * indistinguishable from never-selected (§5.5). A THROW means the same
 * exclusion and is contained by `runBounded`: whether core could not complete
 * the evaluation or the signer refused to emit, core did not establish this
 * source's authority, and §7.5's fail-closed rule says a source without a
 * fresh assertion is not dialed.
 */
async function admit(
  req: AuthRequest,
  source: SelectedSource,
  options: KnowledgeQueryOptions,
  clock: KnowledgeRequestClock,
  timeoutMs: number,
): Promise<AdmittedSource | null> {
  // §5.5: "for `none`-mode and board sources, selection and finality coincide"
  // — there is no signing moment for them to be admitted at.
  if (isBoardSource(source.row.slug) || source.row.knowledge_claims_mode !== 'asserted') {
    return { source };
  }

  const work = (async (): Promise<AdmittedSource | null> => {
    const arms = await evaluateKnowledgeArms(req, source.row);
    if (!arms) return null;
    // Fresh by construction: the evaluation this signs was made on the line
    // above, so it cannot be older than `ARM_EVALUATION_MAX_AGE_SECONDS` (the
    // round-2 finding), and there is no later moment at which it is remade
    // (the terminal finding P2).
    const assertion = await signKnowledgeAssertion({
      armEvaluation: arms,
      issuer: options.issuer,
      callerGroupIds: options.callerGroupIds ?? [],
    });
    return { source, assertion };
  })();

  // THROUGH THE CLOCK. The settle-before-race this function used to carry now
  // lives in `KnowledgeRequestClock.race`, with the reasoning about losers that
  // reject and losers that succeed — admission is one of its callers rather
  // than one of three copies of it.
  const outcome = await clock.race(work, clock.admissionBudgetMs(timeoutMs));

  if (outcome.kind === 'unsettled') {
    // JavaScript cannot cancel the work, so what is guaranteed is that its
    // RESULT is never used: the final set is frozen without this source, and a
    // signing that lands afterwards produces one TTL-bounded `jti` row and
    // reaches no wire, because only an admitted source is ever dialed.
    logCaughtFailure(
      'admit knowledge source',
      new Error('admission did not settle inside its budget'),
    );
    return null;
  }
  // Thrown rather than returned, so that a failed admission and a refused one
  // leave by the SAME door: `runBounded` contains it and the caller excludes
  // the source.
  if (outcome.kind === 'failed') throw outcome.error;
  return outcome.value;
}

/** One admitted source's leg: the board branch, or a dial. */
async function runLeg(
  req: AuthRequest,
  entry: AdmittedSource,
  request: KnowledgeQueryRequest,
  options: KnowledgeQueryOptions,
  clock: KnowledgeRequestClock,
): Promise<LegOutcome> {
  const { source, assertion } = entry;
  const remaining = clock.legsRemainingMs();
  if (remaining <= 0) return { kind: 'timedOut', elapsedMs: 0, budgetMs: 0 };
  const legStartedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - legStartedAt);

  // ── THE BOARD BRANCH — in-process, no channel, no assertion ──
  //
  // §9: "answered IN-PROCESS — no channel, no assertion, no SSRF surface".
  // Acceptance item 13's third and fourth clauses drill that ZERO signings
  // happen for board dials, measured at the signer seam: this branch cannot
  // sign because it never reaches the signer.
  if (isBoardSource(source.row.slug)) {
    // ROUND-5 FINDING F2, AND IT WAS PRE-EXISTING. The leg deadline used to be
    // checked only BEFORE a leg started, and this branch then awaited
    // `searchBoard` directly — PostgreSQL calls with no deadline on them. A
    // board adapter that never settled left the whole query pending past its
    // budget with no audit row written, and three earlier rounds did not reach
    // it. In-process is not the same thing as bounded: the board leg is raced
    // like every other leg, and a board that does not answer inside the
    // request's remaining budget is §7.1's `timedOut`, named in coverage like
    // any other member of the final set.
    const raced = await clock.race(searchBoard(req, {
      q: request.q,
      kinds: request.kinds,
      limit: request.limitPerSource,
    }), remaining);
    if (raced.kind === 'unsettled') return { kind: 'timedOut', elapsedMs: elapsed(), budgetMs: remaining };
    // A REJECTION leaves by the door it always left by: `runBounded` contains
    // it and the caller gives it item 8's `unavailable:transport`.
    if (raced.kind === 'failed') throw raced.error;
    const board = raced.value;
    // The board obeys `limitPerSource` as ONE source (round-1 finding P3), and
    // says so in the same modifier an external source uses.
    return { kind: 'answered', results: board.results, invalid: false, truncated: board.truncated, elapsedMs: elapsed(), budgetMs: remaining };
  }

  // ── THE ASSERTION WAS MADE AT ADMISSION, AND IS NOT MADE AGAIN ──
  //
  // §5.2's arm set was evaluated once, immediately before the one signing this
  // source gets, and both happened before the final set was frozen (the owner
  // default on Q-S3). So there is nothing left to decide here: a source that
  // reaches this line IS a member of the final set and holds its assertion,
  // and a source that holds none never became a member. A `none`-mode source
  // has no assertion by design, and the channel remains its authenticator.
  //
  // THE ASSERTION CANNOT GO STALE BETWEEN ADMISSION AND THIS DIAL, and
  // round-5 finding F3 is that the comment this replaces was WRONG about why.
  // The two phases have two ceilings, so the age of an assertion at its dial is
  // bounded by their SUM — not by either one — and when both were 20 000 ms a
  // time-scaled probe dialed one aged 37 950 ms against a 30 s TTL. The
  // constants are now chosen so that
  // `KNOWLEDGE_ADMISSION_MAX_MS + KNOWLEDGE_WHOLE_REQUEST_MAX_MS` is under
  // `ASSERTION_DEFAULT_TTL_SECONDS × 1000`, before the ±10 s skew budget §5.2
  // gives the source is counted at all. That inequality is drilled from the
  // three shipped constants themselves rather than restated as a number here.

  const endpoint = source.row.knowledge_query_endpoint;
  if (!endpoint) return { kind: 'absent' };

  // ── §4.2's CHANNEL AUTHENTICATION, before anything is sent ──
  //
  // "REQUIRED for every external source in BOTH claims modes … every
  // knowledge dial (search and get) authenticates core to the source over
  // this channel BEFORE anything else is read". A source core cannot
  // authenticate itself to is NOT dialed: sending the query text to an
  // unauthenticated peer is the exfiltration surface §7.7 is written about.
  // The caller sees item 8's ruled outcome for a channel-auth failure.
  const credential = resolveChannelCredential(source.row.knowledge_core_credential_ref);
  if (!credential) return { kind: 'unavailable', reason: 'transport', elapsedMs: elapsed() };
  const channel = channelAuthDialOptions(credential);

  // The dial client keeps its own socket timeout — that is where a stalled
  // TLS handshake is named — and the clock races it with the SAME budget, so a
  // dial client that ever failed to honour its own timer still cannot outlive
  // the request. Both answers are §7.1's `timedOut`, so a tie changes nothing.
  const legBudgetMs = Math.max(1, Math.min(request.timeoutMs, clock.legsRemainingMs()));

  // §7.2's source-facing contract. `kinds` is NOT here, deliberately.
  // Card 3e0ae06e: a v2 source is told how long core waits for it (`budget_ms`,
  // the dial budget less the return margin, KnowledgeDeadline.ts), so its own
  // deadline is derived from the caller's budget, not from a shorter constant.
  const body = JSON.stringify({
    q: request.q,
    limit: request.limitPerSource,
    ...(source.protocolVersion === 2 ? { protocol_version: 2, filter: normalizeKnowledgeFilter(request.kinds, source.searchCategories) } : {}),
    ...(source.protocolVersion === 2 ? { budget_ms: knowledgeSourceBudgetMs(legBudgetMs) } : {}),
    ...(source.protocolVersion === 2 && request.includeSuperseded === true ? { include_superseded: true } : {}),
    // CodeMap v2 (selector amendment v1.7): sent only on the opt-in, so a request without it is byte-identical.
    ...(source.protocolVersion === 2 && request.codemap ? { include_codemap: true, codemap_only: request.codemap.only } : {}),
    ...(assertion ? { assertion } : {}),
  });
  const raced = await clock.race(dialKnowledgeSource({
    url: endpoint,
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...(channel.headers ?? {}) },
    allowedNetworks: source.row.knowledge_allowed_networks ?? [],
    ...(channel.clientCertificate ? { clientCertificate: channel.clientCertificate } : {}),
    timeoutMs: legBudgetMs,
    // Preserve the legacy dial ceiling; only v2 declares a 256 KiB wire envelope.
    ...(source.protocolVersion === 2 ? { maxResponseBytes: KNOWLEDGE_RESPONSE_MAX_BYTES } : {}),
    ...(options.trustAnchors !== undefined ? { trustAnchors: options.trustAnchors } : {}),
    // D1-d (E500): the row's trust, the default store or exactly its pinned certificate.
    trust: dialTrustFor(source.row),
  }), legBudgetMs);
  if (raced.kind === 'unsettled') return { kind: 'timedOut', elapsedMs: elapsed(), budgetMs: legBudgetMs };
  if (raced.kind === 'failed') throw raced.error;
  const dialed = raced.value;

  const jti = assertion ? assertionJti(assertion) : undefined;

  if (!dialed.ok) {
    if (dialed.failure === 'refusedByPolicy') return { kind: 'refusedByPolicy', elapsedMs: elapsed(), budgetMs: legBudgetMs };
    if (dialed.failure === 'timedOut') return { kind: 'timedOut', elapsedMs: elapsed(), budgetMs: legBudgetMs };
    if (dialed.failure === 'rate-limited') {
      return {
        kind: 'unavailable',
        reason: 'rate-limited',
        ...(dialed.retryAfterSeconds !== undefined ? { retryAfterSeconds: dialed.retryAfterSeconds } : {}),
        elapsedMs: elapsed(),
        budgetMs: legBudgetMs,
      };
    }
    // §11.8: "channel-auth failure ⇒ `unavailable:transport`". A refused TLS
    // handshake or a closed socket reaches here as `transport`, and core does
    // not speculate about which of the two it was.
    return { kind: 'unavailable', reason: 'transport', elapsedMs: elapsed(), budgetMs: legBudgetMs };
  }

  // A 401 or 403 is a DENIAL the source stated, which is a different fact
  // from an unreachable source: §7.3's `refusedBySource` is "an explicit
  // denial envelope", and a status-line denial is the same statement without
  // the body.
  if (dialed.status === 401 || dialed.status === 403) return { kind: 'refusedBySource', elapsedMs: elapsed(), budgetMs: legBudgetMs };
  if (dialed.status === 400 || dialed.status === 422) {
    let refusalCode: string | undefined;
    try {
      const errBody = JSON.parse(dialed.body) as { code?: unknown; error?: unknown } | null;
      const rawToken = typeof errBody?.code === 'string'
        ? errBody.code
        : typeof errBody?.error === 'string'
          ? errBody.error
          : undefined;
      if (rawToken && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(rawToken)) {
        refusalCode = rawToken;
      }
    } catch {
      refusalCode = undefined;
    }
    return {
      kind: 'unavailable',
      reason: 'request-refused',
      httpStatus: dialed.status,
      ...(refusalCode ? { refusalCode } : {}),
      elapsedMs: elapsed(),
      budgetMs: legBudgetMs,
    };
  }
  if (dialed.status < 200 || dialed.status >= 300) return { kind: 'unavailable', reason: 'transport', elapsedMs: elapsed(), budgetMs: legBudgetMs };

  let parsed: unknown;
  try {
    parsed = JSON.parse(dialed.body);
  } catch {
    // An unparseable body answered nothing. It is `answered` with every
    // result dropped — the source WAS reachable and DID answer — and
    // `invalidResults` names it, which is exactly §7.3's all-dropped shape.
    if (source.protocolVersion === 2) return { kind: 'unavailable', reason: 'transport', elapsedMs: elapsed(), budgetMs: legBudgetMs };
    return { kind: 'answered', results: [], invalid: true, truncated: false, ...(jti ? { assertionJti: jti } : {}), elapsedMs: elapsed(), budgetMs: legBudgetMs };
  }
  if ((parsed as { refused?: unknown } | null)?.refused === true) return { kind: 'refusedBySource', elapsedMs: elapsed(), budgetMs: legBudgetMs };

  const retrieval = source.protocolVersion === 2 ? validateRetrieval((parsed as { retrieval?: unknown })?.retrieval) : null;
  if (source.protocolVersion === 2 && ((parsed as { protocol_version?: unknown })?.protocol_version !== 2 || ((parsed as {truncated?:unknown})?.truncated !== undefined && typeof (parsed as {truncated?:unknown}).truncated !== 'boolean') || !retrieval || !Array.isArray((parsed as {results?:unknown})?.results))) return { kind: 'unavailable', reason: 'transport', elapsedMs: elapsed(), budgetMs: legBudgetMs };
  // Card 3e0ae06e: `deadline_fired` names the budget behind a `deadline` reason.
  // Optional; when present it must be one of the two names and accompany that
  // reason, or the answer is malformed like any other v2 shape violation.
  const deadlineFired = source.protocolVersion === 2 ? (parsed as { deadline_fired?: unknown })?.deadline_fired : undefined;
  if (deadlineFired !== undefined
    && (!(DEADLINE_FIRED as readonly unknown[]).includes(deadlineFired) || !retrieval?.reasons.includes('deadline'))) {
    return { kind: 'unavailable', reason: 'transport', elapsedMs: elapsed(), budgetMs: legBudgetMs };
  }
  const validated = validateSourceResults({
    raw: parsed,
    requestedKinds: request.kinds,
    declaredCompartments: source.compartments,
    limit: request.limitPerSource,
    protocolVersion: source.protocolVersion, categories: source.searchCategories, declaredCategories: source.categories,
  });
  return {
    kind: 'answered',
    results: validated.results,
    ...(validated.reading ? { reading: validated.reading } : {}),
    ...(retrieval?.status === 'partial' ? { partialReasons: retrieval.reasons } : {}),
    ...(deadlineFired !== undefined ? { deadlineFired: deadlineFired as DeadlineFired } : {}),
    invalid: validated.invalid,
    truncated: validated.truncated || (source.protocolVersion === 2 && (parsed as {truncated?:unknown}).truncated === true),
    ...(jti ? { assertionJti: jti } : {}),
    elapsedMs: elapsed(),
    budgetMs: legBudgetMs,
  };
}

/**
 * S0a: the allow-list over one relayed source's validated results for a
 * Project-only caller. A kept result whose `superseded.by` points outside a
 * matched Project's compartment keeps only the word.
 */
const NO_MATCHED_PROJECTS: ReadonlySet<string> = new Set<string>();

function narrowProjectOnlyResults(
  results: readonly ValidatedKnowledgeResult[],
  matchedProjectIds: ReadonlySet<string>,
): ValidatedKnowledgeResult[] {
  return results
    .filter((result) => projectCompartmentAdmits(result.placement, matchedProjectIds))
    .map((result) => (result.superseded?.by && !projectCompartmentAdmits(result.superseded.by.placement, matchedProjectIds)
      ? { ...result, superseded: {} }
      : result));
}

/** §8.1: every surviving `ref` leaves core sealed, and only sealed. */
function emit(
  result: ValidatedKnowledgeResult,
  sourceId: string,
  descriptorVersion: number,
  filter?: KnowledgeFilter,
  canSealDocOriginal?: boolean,
  reader: string | null = null,
  canSealAttachmentOriginal?: boolean,
): KnowledgeEmittedResult {
  return {
    handle: sealKnowledgeHandle({
      s: sourceId,
      dv: descriptorVersion,
      c: result.compartment,
      r: result.ref,
      ...(filter ? { f: filter } : {}),
    }),
    ...knowledgeNoteIdField('noteId', reader, sourceId, result.ref),
    title: result.title,
    snippet: result.snippet,
    contentKind: result.contentKind,
    compartment: filter ? { id: result.compartment, ...(result.compartmentLabel ? { label: result.compartmentLabel } : {}) } : result.compartment,
    ...(result.category ? { category: result.category } : {}),
    score: result.score,
    ...(result.updatedAt ? { updatedAt: result.updatedAt } : {}),
    ...(result.parentRef
      ? {
        parentHandle: sealKnowledgeHandle({
          s: sourceId,
          dv: descriptorVersion,
          c: result.compartment,
          r: result.parentRef,
          ...(filter ? { f: filter } : {}),
        }),
        ...knowledgeNoteIdField('parentNoteId', reader, sourceId, result.parentRef),
      }
      : {}),
    ...(result.originalRef && (
      (result.category === 'relaybrain:document-text' && canSealDocOriginal)
      || (result.category === 'kf:attachment' && canSealAttachmentOriginal)
    )
      ? {
        original: sealKnowledgeHandle({
          s: sourceId,
          dv: descriptorVersion,
          c: result.compartment,
          r: result.originalRef,
          f: normalizeKnowledgeFilter(['docs']),
        }),
        // Named after its handle field although it addresses a document or attachment original.
        ...knowledgeNoteIdField('originalNoteId', reader, sourceId, result.originalRef),
      }
      : {}),
    ...(result.explain ? { explain: result.explain } : {}),
    ...(result.authorityClass ? { authorityClass: result.authorityClass } : {}),
    // The newer version leaves core sealed like any ref, in ITS Compartment and
    // under the same filter, so a GET of it re-applies every arm. The source
    // sent `by` only for a version the caller may read; without it, the word.
    ...(result.superseded
      ? {
        superseded: result.superseded.by
          ? {
            by: sealKnowledgeHandle({
              s: sourceId,
              dv: descriptorVersion,
              c: result.superseded.by.compartment,
              r: result.superseded.by.ref,
              ...(filter ? { f: filter } : {}),
            }),
            // Inside `superseded`, beside `by` (check note R4).
            ...knowledgeNoteIdField('byNoteId', reader, sourceId, result.superseded.by.ref),
          }
          : {},
      }
      : {}),
    ...(result.match ? { match: result.match } : {}),
  };
}

/** One item's outcome, whether `work` returned or threw. */
type SettledResult<R> = { ok: true; value: R } | { ok: false; error: unknown };

/**
 * Run `work` over `items` with at most `limit` in flight, and SETTLE every
 * item.
 *
 * Deliberately a few lines rather than a dependency: owner decision D4(a) is
 * zero new packages, and a pool that only ever needs "at most N at once, keep
 * every result" is smaller than the sentence describing a library's version
 * policy.
 *
 * TERMINAL FINDING P1. It used to hand `work`'s promise straight to
 * `Promise.all`, so ONE source's rejection — an arm evaluator that threw, a
 * signer that threw, anything unexpected inside a leg — rejected the WHOLE
 * query, against §7.5's "a failed source never fails the whole query". Now
 * every call to `work` is contained at the ITEM; the worker keeps serving the
 * queue after one item fails; and the CALLER decides what that failure means,
 * because the two callers mean different things by it — at admission it is an
 * exclusion (§5.5), inside a leg it is item 8's named bucket. The `Promise.all`
 * below joins WORKERS, not items, and a worker cannot reject: the only
 * expression in its body that can throw is inside the `try`.
 */
async function runBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
  stopDequeuing?: () => boolean,
): Promise<(SettledResult<R> | undefined)[]> {
  const results: (SettledResult<R> | undefined)[] = new Array(items.length).fill(undefined);
  let next = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    for (;;) {
      // THE QUEUE-LEVEL STOP (round-5 finding F1). Asked BEFORE the item is
      // taken, so the phase's cost after its ceiling is one predicate call per
      // worker — four — and not one scheduler turn per remaining candidate.
      // Only admission passes it: the legs must settle every member because
      // coverage is a partition over the final set.
      if (stopDequeuing !== undefined && stopDequeuing()) return;
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        results[index] = { ok: true, value: await work(items[index]) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/** Re-exported for the route's own validation, so the bounds have one home. */
export type { KnowledgeCoverage } from './KnowledgeCoverage';
export type { ServiceDescriptor };
