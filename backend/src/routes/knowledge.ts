import { knowledgeAccountPrincipalId } from '../services/KnowledgeArmEvaluator';
import { normalizeV2Query, KnowledgeSelectorError } from '../services/KnowledgeV2';
/**
 * routes/knowledge.ts — RH-KW1 (card `0b4b779b`), the ONE router module of
 * owner decision D8, mounted at the pinned knowledge paths.
 *
 * CANDIDATE A ships the first of the three: `/knowledge-sources`.
 * `/knowledge-queries` (candidate C) and `/knowledge-contents` (candidates B
 * and C) mount the SAME module at their own paths as they land. The module is
 * one file by decision D8, and each mount is added in the candidate that
 * ships a handler for it — a mount with no handler would be a 404 surface
 * that the route census counts as shipped.
 *
 * AUTHORITY: `knowledge-contents:read` (§5.1, vocabulary amendment A21).
 * The route rule in `utils/scopeMap.ts` is the ONLY place in that table that
 * names this scope, which is how A21's "object = the CONTENTS disclosed"
 * ceiling stays true as the table grows — the `directory-provisioning:write`
 * discipline, applied to the second such scope.
 *
 * THE SET THIS ROUTE RETURNS is §5.5's (a ∩ b ∩ c) predicate, and all three
 * limbs are named at their evaluation points below, each a real conjunct. (d) and (e) are
 * REQUEST-time arms of a search — the class intersection and the `sources[]`
 * narrowing — and belong to the fan-out executor in candidate C, not to a
 * caller asking what it may query at all.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { filterAuthorizedResources, actorFromRequest } from '../middleware/sharedAuthorization';
import { authorizationRepository } from '../services/AuthorizationRepository';
import { ROOT_SCOPE, requiredScopeFor, scopesSatisfy } from '../utils/scopeMap';
import { isBearerCredentialKind } from '../utils/administratorSession';
import { changeRequestService } from '../services/ChangeRequestService';
import { knowledgeSourceService, type KnowledgeSourceSummary } from '../services/KnowledgeSourceService';
import { executeKnowledgeGet } from '../services/KnowledgeGetExecutor';
import { executeKnowledgeNeighbourhood } from '../services/KnowledgeNeighbourhoodExecutor';
import { executeKnowledgeLinks } from '../services/KnowledgeLinksExecutor';
import { executeKnowledgeNotesList } from '../services/KnowledgeNotesListExecutor';
import { executeKnowledgeBacklinks } from '../services/KnowledgeBacklinksExecutor';
import { executeKnowledgeEdges } from '../services/KnowledgeEdgesExecutor';
import {
  executeKnowledgeQuery,
  KNOWLEDGE_QUERY_MAX_LENGTH,
  KNOWLEDGE_SOURCES_NARROWING_CAP,
  KNOWLEDGE_LIMIT_PER_SOURCE_MIN,
  KNOWLEDGE_LIMIT_PER_SOURCE_MAX,
  KNOWLEDGE_LIMIT_PER_SOURCE_DEFAULT,
  KNOWLEDGE_TIMEOUT_MS_MIN,
  KNOWLEDGE_TIMEOUT_MS_MAX,
  KNOWLEDGE_TIMEOUT_MS_DEFAULT,
  KNOWLEDGE_CODEMAP_SOURCE_TOKEN,
  splitCodemapSources,
  type KnowledgeCodemapSelection,
} from '../services/KnowledgeFanoutExecutor';
import { KNOWLEDGE_CONTENT_KINDS, type KnowledgeContentKind } from '../utils/serviceDescriptor';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import {
  executeKnowledgeWrite,
  executeKnowledgeDocumentProposeStream,
  executeKnowledgeMediaProposeStream,
  type KnowledgeWriteOutcome,
} from '../services/KnowledgeWriteExecutor';
import { executeKnowledgeDocumentStatus } from '../services/KnowledgeDocumentStatusExecutor';
import { executeKnowledgeDocumentsResolve } from '../services/KnowledgeDocumentsResolveExecutor';
import { knowledgeAssertionIssuer, callerGroupIds } from '../services/KnowledgeChannelContext';
export { knowledgeAssertionIssuer, callerGroupIds };
import type { KnowledgeWriteOp } from '../services/KnowledgeArmEvaluator';
import { idempotent } from '../middleware/idempotency';
import { knowledgeSourceUseService } from '../services/KnowledgeSourceUse';

const router = Router();

/**
 * KA-4 part C (owner ruling E634): what the REQUESTER of a fulfilled request
 * for a new source reads of the Service that answered it: its id and name
 * when it is in the reader's own `GET /knowledge-sources` set (a bearer only
 * when it may read that set), else nothing, so the 404 rule holds and she
 * asks with Request access. Never the decider, the real approval id or the
 * step-up evidence.
 */
export async function requesterFulfilledBy(req: AuthRequest, approvalId: string): Promise<Record<string, unknown>> {
  const serviceId = await changeRequestService.fulfilledServiceIdOf(approvalId);
  if (!serviceId) return {};
  if (isBearerCredentialKind(req.authMethod) && !scopesSatisfy(req.scopes, requiredScopeFor('GET', '/knowledge-sources'))) return {};
  const usable = (await listQueryableSources(req)).find((source) => source.id.toLowerCase() === serviceId.toLowerCase());
  return usable ? { serviceId: usable.id, name: usable.name } : {};
}

/** The requester view (`approvalService.requesterView`) of a fulfilled notice, with the Service named only where `requesterFulfilledBy` allows. */
export async function withRequesterFulfilment<T extends Record<string, any>>(req: AuthRequest, view: T): Promise<T> {
  if (!view || view.kind !== 'change' || view.status !== 'fulfilled') return view;
  return { ...view, applied: { fulfilledBy: await requesterFulfilledBy(req, String(view.id)) } };
}

/** A change record its requester reads (`changeRecordForRequester`), with the same rule. */
export async function recordWithRequesterFulfilment<T extends Record<string, any>>(req: AuthRequest, record: T): Promise<T> {
  if (!record || record.kind !== 'change' || record.status !== 'fulfilled' || !record.change) return record;
  return { ...record, change: { ...record.change, appliedEffect: { fulfilledBy: await requesterFulfilledBy(req, String(record.id)) } } };
}

/**
 * The caller's QUERYABLE SET, in one place: `GET /knowledge-sources` answers it and the
 * source-status endpoint asks the same question, so "a source the viewer may see" is
 * this set and never a second predicate.
 */
export async function listQueryableSources(req: AuthRequest): Promise<KnowledgeSourceSummary[]> {
  // LIMB (a) — knowledge-configured. The ONE capability predicate of §4.2,
  // stated in KnowledgeSourcePolicy.isKnowledgeCapable and asked here.
  const capable = await knowledgeSourceService.listKnowledgeCapableSources();

  // LIMB (b) — source visibility under the shared predicate. The shipped
  // decision, composed and never copied.
  const visible = await filterAuthorizedResources(
    req,
    'read',
    capable,
    (source) => ({ type: 'service', id: source.id }),
  );

  // LIMB (c) — `knowledge-contents:read` SELECTOR coverage over this source.
  //
  // ── WHY THIS IS A SEPARATE CONJUNCT (round-1 finding S2-B1, `8981983f`) ──
  //
  // The first version of this handler evaluated (b) and (c) as ONE call, on
  // the reading that §5.1 layers the scope+selector onto the shipped service
  // grants. The reviewer showed that reading is not enough IN PRACTICE: for
  // `service` rows the shared predicate's visibility arm is the SQL literal
  // `'shared'` (`AuthorizationRepository.sqlResource`), so limb (b) returns
  // TRUE for every authenticated caller and the selector half could never
  // refuse anything. Every holder of the scope saw every knowledge-capable
  // source's id, slug, name, description, modes, classes and compartments —
  // against A21's "always evaluated against an object selector ... never a
  // flat estate-wide grant" and against §5.5's absolute concealment.
  //
  // So the selector is asked SEPARATELY and the two are intersected.
  // `selectorCoveredIds` is not a second predicate: it composes the SAME two
  // shipped fragments `AuthorizationService.sqlCondition` composes in its
  // own `authorityCore`, over the same resource map and the same verb rule.
  //
  // `root` is exempt because A12.1 makes it the global sentinel that
  // satisfies every check — it is not a selector holder and cannot be one.
  // NO other role is exempt: an administrator without a covering selector
  // sees nothing here.
  //
  // That sentence was FALSE when it was first written — `sqlCondition`'s
  // administrator short-circuit answered TRUE for a non-delegated
  // `admin`/`operator`/`orchestrator` and limb (c) could not refuse them
  // (terminal-round finding P2). It is true now: `selectorCoveredIds`
  // suppresses that one arm by owner ruling `623632b0` option (a).
  //
  // THE COST, STATED: this route is deliberately STRICTER than the shipped
  // `GET /services` list, where an operator sees every Service. An operator
  // holding `knowledge-contents:read` but no covering selector gets an
  // EMPTY list here. That is not an oversight — A21 is ratified for the
  // knowledge plane specifically, and "always evaluated against an object
  // selector ... never a flat estate-wide grant" cannot survive a role that
  // is exempt from the selector.
  const actor = req.authorizationActor ?? actorFromRequest(req);
  const holdsRoot = (actor.scopes ?? []).includes(ROOT_SCOPE);
  const covered = holdsRoot
    ? new Set(visible.map((source) => source.id))
    : await authorizationRepository.selectorCoveredIds(
      actor,
      'service',
      visible.map((source) => source.id),
      'read',
      undefined,
      { projectArm: true },
    );

  return visible.filter((source) => covered.has(source.id));
}

/**
 * GET /api/knowledge-sources — the caller's QUERYABLE SET.
 *
 * §5.5: "A source is consulted iff ALL hold: (a) knowledge-configured;
 * (b) visible to the caller under the shared predicate; (c) inside the
 * caller's `knowledge-contents:read` selector".
 *
 * Sources failing any limb are UNDISCLOSED ABSOLUTELY (§5.5) — they are
 * absent from this response with no marker, no count and no reason, exactly
 * as they will be absent from a search's `consulted` set. The empty set is a
 * 200 with an empty array, never a 403: "you may query nothing" and "there is
 * nothing to query" must be indistinguishable to a caller, or the route
 * becomes an oracle over the estate's source registry.
 *
 * "SOURCES I CAN USE" (owner ruling E622): each listed source carries
 * `usableBecause`, the reasons the caller may use it (root, administrator,
 * grant, selector, and its own compartment rows), computed over THIS set only
 * (services/KnowledgeSourceUse.ts). It annotates the set; it never changes it.
 * Reachability stays out of this route (F14 N2): the caller's own searches of
 * one source are the status read's (`GET /knowledge-source-status/{id}`).
 */
router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const sources = await listQueryableSources(req);
    const because = await knowledgeSourceUseService.usableBecause({
      actor: req.authorizationActor ?? actorFromRequest(req),
      accountId: knowledgeAccountPrincipalId(req),
      groupIds: sources.length > 0 ? await callerGroupIds(req) : [],
    }, sources.map((source) => source.id));
    res.json({
      success: true,
      sources: sources.map((source) => ({ ...source, usableBecause: because.get(source.id.toLowerCase()) ?? [] })),
    });
  } catch (e) {
    const errorId = logCaughtFailure('list knowledge sources', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list knowledge sources', undefined, { errorId });
  }
});

/**
 * POST /api/knowledge-sources/:id/documents/status — DD-5 (§9.3, §12.2).
 *
 * Accepts the sealed document `handle` in the JSON POST body (never in the URL),
 * unseals it, evaluates §5.2 read arms, dials RelayBrain's
 * `/knowledge/document/status`, and seals `derived_ref` into `derivedHandle`.
 */
router.post('/:id/documents/status', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeDocumentStatus(
      req,
      { sourceIdParam: req.params.id, body: req.body },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      const isCallerInput = [
        'invalid_source_id',
        'invalid_body',
        'handle_malformed',
        'handle_tampered',
        'handle_key_retired',
        'handle_key_unknown',
        'handle_version_unsupported',
      ].includes(outcome.refused);
      const status = isCallerInput
        ? 400
        : ['not_authorized', 'source_refused', 'not_supported'].includes(outcome.refused)
          ? 403
          : outcome.refused === 'source_protocol_error'
            ? 502
            : outcome.refused === 'source_timed_out'
              ? 504
              : 503;
      const code = outcome.refused === 'not_authorized' || outcome.refused === 'source_refused'
        ? 'refused'
        : outcome.refused;
      res.status(status).json({
        success: false,
        refused: outcome.refused,
        protocol_version: 2,
        status: 'refused',
        code,
        auditRef: outcome.auditRef,
      });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('read document status', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read document status', undefined, { errorId });
  }
});

/**
 * POST /api/knowledge-sources/:id/documents/resolve — ATT-B3 (9b30eb36, DD-5 §5).
 *
 * Accepts `{ sha256 }` in the JSON POST body, runs §5.2 read arms, dials the
 * source's `/knowledge/documents/resolve`, and seals the live readable copy
 * into a handle for THIS reader. Any denied, absent, retired, or erased copy
 * returns ONE uniform 404 not_found (no existence oracle).
 */
router.post('/:id/documents/resolve', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeDocumentsResolve(
      req,
      { sourceIdParam: req.params.id, body: req.body },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      const isCallerInput = outcome.refused === 'invalid_source_id' || outcome.refused === 'invalid_body';
      if (isCallerInput) {
        res.status(400).json({
          success: false,
          refused: outcome.refused,
          protocol_version: 2,
          status: 'refused',
          code: outcome.refused,
          auditRef: outcome.auditRef,
        });
        return;
      }
      if (outcome.refused === 'not_found') {
        res.status(404).json({
          success: false,
          protocol_version: 2,
          status: 'refused',
          code: 'not_found',
          error: 'Knowledge document not found',
        });
        return;
      }
      const status = outcome.refused === 'source_protocol_error'
        ? 502
        : outcome.refused === 'source_timed_out'
          ? 504
          : 503;
      res.status(status).json({
        success: false,
        refused: outcome.refused,
        protocol_version: 2,
        status: 'refused',
        code: outcome.refused,
        auditRef: outcome.auditRef,
      });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('resolve knowledge document by sha256', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to resolve knowledge document', undefined, { errorId });
  }
});


/**
 * §10.2 pins THREE knowledge paths and owner decision D8 puts them in ONE
 * module. A single Express router cannot serve them: each mount would answer
 * every path the router declares, so `/knowledge-contents` would also return
 * the source list. One module, one router per pinned path.
 */
export const knowledgeContentsRouter = Router();


/**
 * GET /api/knowledge-contents — §8.2's drill-down.
 *
 * The handle is the ONLY source selector: this route takes no source
 * parameter, so acceptance item 3's "a handle for source A presented against
 * B" is not merely refused, it is unaddressable. Everything else — the full
 * §5.2 arm set, the compartment check against the handle's PINNED descriptor
 * version, the §8.2 mode branch and §8.3's two-authority etag — lives in the
 * get executor, in that order, so nothing leaves the deployment before core
 * has re-evaluated the caller's authority.
 *
 * Refusals are CORE-AUTHORED tokens. A source's own error text is never
 * forwarded (§7.6), and the refusal shape is identical whether the caller
 * lost the compartment, never had the source, or presented a forged handle —
 * §11.10's oracle resistance.
 */
knowledgeContentsRouter.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeGet(
      req,
      {
        handle: req.query.handle,
        continuation: req.query.continuation,
        continueFrom: req.query.continueFrom === undefined ? undefined : Number(req.query.continueFrom),
        contentHash: typeof req.query.contentHash === 'string' ? req.query.contentHash : undefined,
        ifNoneMatch: typeof req.query.ifNoneMatch === 'string' ? req.query.ifNoneMatch : undefined,
      },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      res.status(403).json({
        success: false,
        refused: outcome.refused,
        ...(outcome.message ? { error: outcome.message, message: outcome.message } : {}),
        ...(outcome.protocol_version === 2 ? { protocol_version: 2, status: outcome.status, code: outcome.code, auditRef: outcome.auditRef } : {}),
      });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('read knowledge contents', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read knowledge contents', undefined, { errorId });
  }
});

/**
 * GET /api/knowledge-contents/neighbourhood — a note's neighbourhood (notes
 * design v1.2 §6, slice D-3): the notes it links to and the notes linking to
 * it, to `depth` 1 (default) or 2, one page of at most 24, with the start
 * note's Report and Task links the caller may read. Query: `handle` (the
 * note's sealed handle; the only source selector, as for the get), `depth`,
 * `after` (the sealed cursor of the previous page).
 *
 * Under the `/knowledge-contents` mount and its `knowledge-contents:read`
 * rule: it discloses note CONTENT metadata (titles, compartments, links), the
 * same object the get discloses. Refusals are the get's: core-authored tokens,
 * the estate-dependent ones presented as `refused`. Knowledge views slice S2
 * widens it for vault answers (design v5 §2.3, amendment v6 item b): vault refs
 * are sealed like native ones, a vault cursor is opaque and bound to the
 * handle, and a source whose read waits for its link index answers the named
 * `not_available_yet`.
 */
knowledgeContentsRouter.get('/neighbourhood', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeNeighbourhood(
      req,
      { handle: req.query.handle, depth: req.query.depth, after: req.query.after },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      res.status(403).json({ success: false, refused: outcome.refused, protocol_version: 2, status: 'refused', code: outcome.code, auditRef: outcome.auditRef });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('read a note neighbourhood', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the note neighbourhood', undefined, { errorId });
  }
});

/**
 * GET /api/knowledge-contents/links — a note's OUTGOING LINKS (knowledge views
 * design v5 §2.3 and §5, slice S2, as amended by v6 items a, b, d and f): the
 * notes it links to, in body order, one page of at most 24, each entry as the
 * source releases it ({handle, raw when the source allows it, title,
 * contentKind, category, compartment}). Query: `handle` (the note's sealed
 * handle; the only source selector), `after` (the sealed cursor of the
 * previous page).
 *
 * Under the `/knowledge-contents` mount and its `knowledge-contents:read` rule,
 * as the neighbourhood read. The core never resolves a link name: which note a
 * link names is the source's answer, made per reader. Refusals are the get's:
 * a start note the caller cannot read, an absent one and a source refusal are
 * one `refused`.
 */
knowledgeContentsRouter.get('/links', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeLinks(
      req,
      { handle: req.query.handle, after: req.query.after },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      res.status(403).json({ success: false, refused: outcome.refused, protocol_version: 2, status: 'refused', code: outcome.code, auditRef: outcome.auditRef });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('read the outgoing links of a note', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the outgoing links of the note', undefined, { errorId });
  }
});

/**
 * GET /api/knowledge-contents/backlinks — a note's BACKLINKS (backlinks and
 * graph design v1 sections 3.3 to 3.5, slice G3): the notes that link to it,
 * one page of at most 24, each {handle, title, contentKind, category,
 * compartment} as the source releases it; never `raw`, never a total. Query:
 * `handle` (the note's sealed handle; the only source selector), `after` (the
 * sealed cursor of the previous page, bound to the same handle and caller).
 *
 * Under the `/knowledge-contents` mount and its `knowledge-contents:read` rule,
 * as the links read. Which note links here is the source's answer, made per
 * reader; the core relays it and adds nothing. Refusals are the get's: a start
 * note the caller cannot read, an absent one and a source refusal are one
 * `refused`.
 */
knowledgeContentsRouter.get('/backlinks', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeBacklinks(
      req,
      { handle: req.query.handle, after: req.query.after },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      res.status(403).json({ success: false, refused: outcome.refused, protocol_version: 2, status: 'refused', code: outcome.code, auditRef: outcome.auditRef });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('read the backlinks of a note', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the backlinks of the note', undefined, { errorId });
  }
});

/**
 * POST /api/knowledge-contents/edges — the links AMONG notes the caller
 * already holds (backlinks and graph design v1 sections 3.4, 3.5 and 3.7,
 * slice G3). Body: `handles` (1..25 sealed handles of one source, descriptor
 * version and filter). Answer: `edges[{from, to}]`, each a pair of the handles
 * the caller sent; it never names a note the caller did not send. POST because
 * the handles are a body, but a READ: it rides `knowledge-contents:read`, as
 * the search does. Refusals are the get's.
 */
knowledgeContentsRouter.post('/edges', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'handles')) {
      res.status(403).json({ success: false, refused: 'invalid_handles', protocol_version: 2, status: 'refused', code: 'invalid_handles' });
      return;
    }
    const outcome = await executeKnowledgeEdges(
      req,
      { handles: body.handles },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      res.status(403).json({ success: false, refused: outcome.refused, protocol_version: 2, status: 'refused', code: outcome.code, auditRef: outcome.auditRef });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('read the links among held notes', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to read the links among the notes', undefined, { errorId });
  }
});

/**
 * GET /api/knowledge-notes — a source's NOTE LIST (knowledge views design v5
 * §2.3 and §12, slice S4, as amended by v6 items a, d, e and g): one page of at
 * most 24 notes the source releases to the caller, sorted by title (default) or
 * path, never "updated", each {handle, title, contentKind, category,
 * compartment, snippet} as the source releases it. Query: `sourceId` (the
 * source; a list addresses a source, not a note), `compartment` (an opaque
 * compartment id the caller holds from an earlier answer; listing only),
 * `category` (one of the source's current categories), `type` (the note type,
 * e.g. `moc`), `order` (`title` | `path`), `after` (the sealed cursor of the
 * previous page, bound to the same source, list and caller).
 *
 * Its own pinned path and router on the knowledge module (owner decision D8:
 * one module, one router per path). It discloses note CONTENT metadata
 * (titles, compartments), so it rides `knowledge-contents:read`, exactly as the
 * links read. The core never lists or resolves a note: the page, its order and
 * its `truncated` are the source's. Refusals are the get's: a source the caller
 * cannot query, an unknown one and a source refusal are one `refused`.
 */
export const knowledgeNotesRouter = Router();
knowledgeNotesRouter.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeNotesList(
      req,
      {
        sourceId: req.query.sourceId,
        compartment: req.query.compartment,
        category: req.query.category,
        type: req.query.type,
        group: req.query.group,
        connectivity: req.query.connectivity,
        order: req.query.order,
        after: req.query.after,
        clustersOnly: req.query.clustersOnly,
        clusterOrder: req.query.clusterOrder,
        clusterKind: req.query.clusterKind,
        clusterQuery: req.query.clusterQuery,
        clusterAfter: req.query.clusterAfter,
      },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );
    if (!outcome.ok) {
      res.status(403).json({ success: false, refused: outcome.refused, protocol_version: 2, status: 'refused', code: outcome.code, auditRef: outcome.auditRef });
      return;
    }
    res.json({ success: true, ...outcome });
  } catch (e) {
    const errorId = logCaughtFailure('list the notes of a knowledge source', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to list the notes of the knowledge source', undefined, { errorId });
  }
});

/**
 * POST /api/knowledge-queries — §7's search.
 *
 * The THIRD pinned path of §10.2 and the last of owner decision D8's three
 * mounts. Its own router, for the reason stated above: one Express router per
 * pinned path, one module for all three.
 *
 * ── WHY THE REQUEST IS VALIDATED HERE AND NOT IN THE EXECUTOR ──
 *
 * §7.1's bounds are a REQUEST contract — "`q`: string(1..1024) — validated
 * globally, independent of any source" — so they are checked at the boundary
 * where a caller can be told what it got wrong, and the executor receives a
 * request it can trust. The bounds themselves are the executor's exported
 * constants, so the two cannot drift.
 *
 * ── WHAT A REFUSAL HERE MAY SAY ──
 *
 * Everything on this path is about the CALLER'S OWN input: a query that is
 * too long, a `kinds` value that is not vocabulary, more than sixteen ids.
 * None of it discloses estate state, so these refusals are named. The
 * estate-dependent outcomes — which sources exist, which the caller may
 * reach — are concealed by the executor and never reach a status code here.
 */
export const knowledgeQueriesRouter = Router();


/** §7.1's `sources?: uuid[]`, in canonical form. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

knowledgeQueriesRouter.post('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (body.protocol_version !== undefined && body.protocol_version !== 2) throw new KnowledgeSelectorError('INVALID_SELECTOR');
    const v2 = body.protocol_version === 2 ? normalizeV2Query(body) : undefined;
    if (body.categories !== undefined && !v2) throw new KnowledgeSelectorError('INVALID_SELECTOR');
    // Card 40e0e542: `includeArchive` is a v2 selector field like `categories`
    // (the archive is a category declaration, and a v1 request never reaches a
    // v2 source), so a v1 body carrying it is refused the same way.
    if (body.includeArchive !== undefined && !v2) throw new KnowledgeSelectorError('INVALID_SELECTOR');
    // Search ratings (knowledge views S9): `includeSuperseded` is a v2 selector field too.
    if (body.includeSuperseded !== undefined && !v2) throw new KnowledgeSelectorError('INVALID_SELECTOR');
    const q = body.q;
    if (typeof q !== 'string' || q.length < 1 || q.length > KNOWLEDGE_QUERY_MAX_LENGTH) {
      sendApiError(res, 422, 'KNOWLEDGE_QUERY_INVALID',
        `'q' must be a string of 1..${KNOWLEDGE_QUERY_MAX_LENGTH} characters`, 'q');
      return;
    }

    // §7.1: "`kinds`?: ('code'|'docs'|'data')[] default all". `mixed` is a
    // SOURCE-side declaration meaning "matches every request" (§5.5), never a
    // request value: asking for `mixed` would be asking for a routing arm, so
    // it is refused rather than silently reinterpreted.
    const requestableKinds = KNOWLEDGE_CONTENT_KINDS.filter((kind) => kind !== 'mixed');
    let kinds: KnowledgeContentKind[] = [...requestableKinds];
    if (body.kinds !== undefined) {
      if (!Array.isArray(body.kinds) || body.kinds.length === 0
        || !body.kinds.every((kind) => (requestableKinds as readonly string[]).includes(kind as string))) {
        sendApiError(res, 422, 'KNOWLEDGE_KINDS_INVALID',
          `'kinds' must be a non-empty array of ${requestableKinds.join(', ')}`, 'kinds');
        return;
      }
      kinds = [...new Set(body.kinds as KnowledgeContentKind[])];
    }

    // §7.1: "`sources`?: uuid[] narrowing-only, deduplicated, cap 16,
    // out-of-set ids silently ignored". Deduplicated BEFORE the cap, so a
    // caller repeating one id sixteen times is not refused for a list of one.
    // Out-of-set ids are ignored in the EXECUTOR, where "out of set" is
    // decided — this route cannot know it without disclosing the set.
    let sources: string[] | undefined;
    let codemap: KnowledgeCodemapSelection | undefined;
    if (body.sources !== undefined) {
      // §7.1 types this field `uuid[]`, and round-1 finding P6 is that the
      // route only checked for a string: `not-a-uuid` was accepted, narrowed
      // to nothing it could ever match, and answered 200. A malformed id is
      // the caller's own input, so it is NAMED — this discloses nothing about
      // which sources exist, which is why an id that is well-formed but
      // unknown is still silently ignored by the executor.
      // CodeMap v2 (CQ4, Q3 A; selector amendment v1.7): the token "codemap"
      // stands beside Service ids and is STRIPPED here, before any narrowing
      // by Service id; it is a v2 selector field like `categories`.
      if (!Array.isArray(body.sources)
        || !body.sources.every((id) => typeof id === 'string' && (UUID_PATTERN.test(id) || id === KNOWLEDGE_CODEMAP_SOURCE_TOKEN))) {
        sendApiError(res, 422, 'KNOWLEDGE_SOURCES_INVALID',
          `'sources' must be an array of source ids in canonical UUID form, or the token "${KNOWLEDGE_CODEMAP_SOURCE_TOKEN}"`, 'sources');
        return;
      }
      const named = [...new Set(body.sources as string[])];
      if (named.length > KNOWLEDGE_SOURCES_NARROWING_CAP) {
        sendApiError(res, 422, 'KNOWLEDGE_SOURCES_INVALID',
          `'sources' carries at most ${KNOWLEDGE_SOURCES_NARROWING_CAP} ids`, 'sources');
        return;
      }
      const stripped = splitCodemapSources(named);
      if (stripped.codemap && !v2) throw new KnowledgeSelectorError('INVALID_SELECTOR');
      sources = stripped.sources;
      codemap = stripped.codemap;
    }

    const limitPerSource = boundedInteger(
      body.limitPerSource, KNOWLEDGE_LIMIT_PER_SOURCE_DEFAULT,
      KNOWLEDGE_LIMIT_PER_SOURCE_MIN, KNOWLEDGE_LIMIT_PER_SOURCE_MAX,
    );
    if (limitPerSource === null) {
      sendApiError(res, 422, 'KNOWLEDGE_LIMIT_INVALID',
        `'limitPerSource' must be an integer in ${KNOWLEDGE_LIMIT_PER_SOURCE_MIN}..${KNOWLEDGE_LIMIT_PER_SOURCE_MAX}`,
        'limitPerSource');
      return;
    }
    const timeoutMs = boundedInteger(
      body.timeoutMs, KNOWLEDGE_TIMEOUT_MS_DEFAULT, KNOWLEDGE_TIMEOUT_MS_MIN, KNOWLEDGE_TIMEOUT_MS_MAX,
    );
    if (timeoutMs === null) {
      sendApiError(res, 422, 'KNOWLEDGE_TIMEOUT_INVALID',
        `'timeoutMs' must be an integer in ${KNOWLEDGE_TIMEOUT_MS_MIN}..${KNOWLEDGE_TIMEOUT_MS_MAX}`, 'timeoutMs');
      return;
    }

    const outcome = await executeKnowledgeQuery(
      req,
      { q, kinds, ...(sources ? { sources } : {}), ...(codemap ? { codemap } : {}), limitPerSource, timeoutMs, ...(v2 ? { ...v2, protocol_version: 2 as const } : {}) },
      { issuer: knowledgeAssertionIssuer(req), callerGroupIds: await callerGroupIds(req) },
    );

    // §7.5: "a failed source never fails the whole query (HTTP 200 + named
    // degradation)". There is deliberately no status code here that depends
    // on how many sources answered.
    res.json({ success: true, ...outcome });
  } catch (e) {
    if (e instanceof KnowledgeSelectorError) {
      if (e.auditRef) {
        res.status(e.status).json({ success: false, error: e.message, code: e.code, message: e.message, auditRef: e.auditRef });
      } else {
        sendApiError(res, e.status, e.code, e.message);
      }
      return;
    }
    const errorId = logCaughtFailure('run knowledge query', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to run knowledge query', undefined, { errorId });
  }
});

/** An optional bounded integer: the default when absent, `null` when wrong. */
function boundedInteger(value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined || value === null) return fallback;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(numeric) || numeric < min || numeric > max) return null;
  return numeric;
}

/**
 * POST /api/knowledge-writes/{propose,preview,commit} — RB-11 Governor v0
 * (card `b796067e`; ratified design C.12, answer E1; declared change D-8).
 *
 * The REST twins of the three `relayhall_knowledge_note_*` MCP tools, on the
 * SAME module as the read paths (the "same module" note of the route
 * registry), and on a router of their own for the reason stated above: one
 * Express router per mounted path. The scope map routes exactly these three
 * POSTs to `knowledge-contents:write` and everything else under the mount to
 * `root`.
 *
 * A DOOR RELAY, not a core write: the executor relays each verb to the
 * source's own write surface and answers with the source's answer; the core
 * stores no note content. Refusals carry `refusedBy` so a caller can tell the
 * core's door from the source's Governor: the core's tokens are its own, and
 * the source's C.11 codes pass through with their status unchanged.
 *
 * Only COMMIT is retry-keyed (`knowledge.note.commit`, credential scope,
 * replay `return`): its receipt is a sealed handle and a digest. Propose and
 * preview answer with the rendered bytes, and a stored receipt would put note
 * content in the core.
 */
export const knowledgeWritesRouter = Router();

function sendKnowledgeWriteOutcome(res: Response, outcome: KnowledgeWriteOutcome): void {
  if (outcome.ok) {
    res.status(200).json({ success: true, ...outcome.body });
    return;
  }
  if (outcome.missingScope) {
    sendApiError(
      res,
      403,
      'FORBIDDEN',
      'This identity is not authorized for the requested operation',
      undefined,
      { requiredScopes: [outcome.missingScope] },
    );
    return;
  }
  res.status(outcome.status).json({
    success: false,
    error: outcome.fromSource
      ? 'Refused by the knowledge source'
      : outcome.status >= 500 ? 'Knowledge write unavailable' : 'Refused',
    code: outcome.code,
    message: outcome.message,
    protocol_version: 1,
    status: 'refused',
    refusedBy: outcome.fromSource ? 'source' : 'core',
    ...(outcome.field ? { field: outcome.field } : {}),
    ...(outcome.auditRef ? { auditRef: outcome.auditRef } : {}),
    ...(outcome.handle ? { handle: outcome.handle } : {}),
    ...(outcome.errorId ? { details: { errorId: outcome.errorId } } : {}),
  });
}

async function relayKnowledgeWrite(req: AuthRequest, res: Response, op: KnowledgeWriteOp): Promise<void> {
  try {
    const outcome = await executeKnowledgeWrite(req, op, req.body ?? {}, {
      issuer: knowledgeAssertionIssuer(req),
      callerGroupIds: await callerGroupIds(req),
    });
    sendKnowledgeWriteOutcome(res, outcome);
  } catch (e) {
    const errorId = logCaughtFailure(`relay knowledge ${op}`, e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to relay the knowledge write', undefined, { errorId });
  }
}

knowledgeWritesRouter.put('/documents/propose', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeDocumentProposeStream(req, {
      issuer: knowledgeAssertionIssuer(req),
      callerGroupIds: await callerGroupIds(req),
    });
    if (!outcome.ok) {
      res.setHeader('Connection', 'close');
    }
    sendKnowledgeWriteOutcome(res, outcome);
  } catch (e) {
    const errorId = logCaughtFailure('relay knowledge document propose', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to relay the knowledge document proposal', undefined, { errorId });
  }
});
knowledgeWritesRouter.put('/media/propose', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const outcome = await executeKnowledgeMediaProposeStream(req, {
      issuer: knowledgeAssertionIssuer(req),
      callerGroupIds: await callerGroupIds(req),
    });
    if (!outcome.ok) {
      res.setHeader('Connection', 'close');
    }
    sendKnowledgeWriteOutcome(res, outcome);
  } catch (e) {
    const errorId = logCaughtFailure('relay knowledge media propose', e);
    sendApiError(res, 500, 'INTERNAL_ERROR', 'Failed to relay the knowledge media proposal', undefined, { errorId });
  }
});
knowledgeWritesRouter.post('/propose', (req: AuthRequest, res: Response) => relayKnowledgeWrite(req, res, 'propose'));
knowledgeWritesRouter.post('/preview', (req: AuthRequest, res: Response) => relayKnowledgeWrite(req, res, 'preview'));
knowledgeWritesRouter.post('/commit', idempotent('knowledge.note.commit'),
  (req: AuthRequest, res: Response) => relayKnowledgeWrite(req, res, 'commit'));

export default router;
