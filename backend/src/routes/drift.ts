/**
 * /drift — the "Affected assignments" queue (Connector option lifecycle, card
 * e8abb985, design v0.2 §5, slice OL-3). Mounted at `/drift` through
 * routeRegistry.ts, route ceiling `tasks:read` (scopeMap); the one-Connector
 * form is `GET /services/:id/drift` on the services router (ceiling
 * `services:read`, the Connector point read concealing an unreadable one).
 *
 *   GET /drift                     every group the caller may see: groups keyed
 *                                  (Connector, withdrawn address), counts per holder kind
 *   GET /drift?group=KEY[&cursor&limit]
 *                                  one group's items (Task roles, Project/Phase defaults,
 *                                  Blueprint drafts), keyset-paged
 *
 * Every holder is admitted by the caller's own read authority
 * (`filterAuthorizedResources`) before it is judged or counted: an unreadable
 * holder is neither listed nor counted (§11 Q9). A holder whose Connector the
 * caller cannot read is grouped by class only, with no Connector, address,
 * label, version, date or held value (C2). No free unit input value is in any
 * group key or item (C3). Read only: the remap (OL-4) is not here.
 */
import { Router, Response } from 'express';
import type { AuthRequest } from '../middleware/auth';
import { actorFromRequest, filterAuthorizedResources } from '../middleware/sharedAuthorization';
import { sendApiError } from '../utils/apiErrors';
import { logCaughtFailure } from '../utils/secretSafeLog';
import { pool } from '../db/connection';
import {
  connectorDriftQueueService, decodeDriftCursor, DRIFT_PAGE_DEFAULT, DRIFT_PAGE_MAX,
  type DriftNarrowing, type DriftQueueViewer,
} from '../services/ConnectorDriftQueueService';

const router = Router();

/** The caller's narrowing: `filterAuthorizedResources`, per object type and action, as a set of lower-case ids. */
export function requestDriftNarrowing(req: AuthRequest): DriftNarrowing {
  return async (type, action, ids) => {
    if (ids.length === 0) return new Set();
    const admitted = await filterAuthorizedResources(req, action, ids, (id) => ({ type, id }));
    return new Set(admitted.map((id) => String(id).toLowerCase()));
  };
}

export function driftQueueViewer(req: AuthRequest): DriftQueueViewer {
  return { actor: req.authorizationActor ?? actorFromRequest(req), narrow: requestDriftNarrowing(req) };
}

const QUERY_KEYS = ['group', 'cursor', 'limit'];

/**
 * The answer for `GET /drift` and `GET /services/:id/drift` (`serviceId` set:
 * the Connector the services router already resolved and admitted).
 */
export async function answerDriftQueue(req: AuthRequest, res: Response, serviceId: string | null): Promise<void> {
  const unknown = Object.keys(req.query ?? {}).filter((key) => !QUERY_KEYS.includes(key));
  if (unknown.length > 0) {
    sendApiError(res, 400, 'UNKNOWN_FIELD', `Unknown query parameter '${unknown[0]}' (use ${QUERY_KEYS.join(', ')})`);
    return;
  }
  const one = (name: string): string | null | { error: string } => {
    const value = req.query[name];
    if (value === undefined || value === '') return null;
    return typeof value === 'string' ? value : { error: `${name} must be one value` };
  };
  const group = one('group');
  const rawCursor = one('cursor');
  const rawLimit = one('limit');
  for (const v of [group, rawCursor, rawLimit]) {
    if (v !== null && typeof v === 'object') { sendApiError(res, 400, 'INVALID_QUERY_VALUE', v.error); return; }
  }
  if (typeof group === 'string' && group.length > 600) {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'group must be a group key this route returned', 'group');
    return;
  }
  const limit = rawLimit === null ? DRIFT_PAGE_DEFAULT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > DRIFT_PAGE_MAX) {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', `limit must be an integer from 1 to ${DRIFT_PAGE_MAX}`, 'limit');
    return;
  }
  const cursor = decodeDriftCursor(rawCursor);
  if (cursor === 'invalid') {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'cursor must be a cursor this route returned', 'cursor');
    return;
  }
  if (group === null && (rawCursor !== null || rawLimit !== null)) {
    sendApiError(res, 400, 'INVALID_QUERY_VALUE', 'cursor and limit page the items of one group (?group=)');
    return;
  }
  const viewer = driftQueueViewer(req);
  if (typeof group === 'string') {
    const page = await connectorDriftQueueService.page(pool, viewer, group, { serviceId, cursor, limit });
    if (!page) {
      // No such group FOR THIS CALLER: the same answer whether it never existed or holds only what the caller cannot read.
      sendApiError(res, 404, 'DRIFT_GROUP_NOT_FOUND', 'No such group of affected assignments');
      return;
    }
    res.json({ success: true, ...(serviceId ? { serviceId } : {}), ...page });
    return;
  }
  const answer = await connectorDriftQueueService.list(pool, viewer, { serviceId });
  res.json({ success: true, ...(serviceId ? { serviceId } : {}), ...answer, asOf: new Date().toISOString() });
}

/** GET /drift — the queue over every Connector (see the module comment). */
router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await answerDriftQueue(req, res, null);
  } catch (err) {
    const errorId = logCaughtFailure('[Drift API] Error reading the affected assignments:', err);
    sendApiError(res, 500, 'DRIFT_READ_FAILED', 'The affected assignments could not be read', undefined, { errorId });
  }
});

export default router;
