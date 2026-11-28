/**
 * The CLI hand-off page model, read UNDER THE APPROVER (CLI step-up design
 * §4.2 "Page model", B2; slice CS-2).
 *
 * The hand-off start reads no target. Everything the page shows about a
 * target, and the re-read at approve, comes from here: the dashboard's OWN
 * read routes, run in-process through the REST ingress's own authentication
 * (`authMiddleware`, stamping `api`) and the shared authorization ceiling, with
 * the approver's OWN stored-session cookie and nothing else. There is no
 * second implementation of any read to drift: a target she cannot read is
 * answered by the route exactly as an absent one is, and both become the one
 * `not_found` target here, byte-identical.
 *
 *   approval approve/deny   GET  /approvals/:id               (concealForeign, as the drawer reads it)
 *   grant revoke            POST /grants/bulk-revoke dryRun   (the grants read; one id)
 *   grant bulk revoke       POST /grants/bulk-revoke dryRun   (§6.2: the live dry-run list and its id-set hash)
 *   source registration     GET  /knowledge-source-registrations (the registration gate)
 *   shared writers          GET  /knowledge-shared-writers?view=administration (the writer gate + source visibility)
 *   approvals read hand-off nothing (no target)
 *
 * A dry run writes nothing (E413). These reads are never audited as acts.
 */
import express, { type Express, type RequestHandler, type Router } from 'express';
import { jsonBodyOptions } from '../utils/jsonBodyTypes';
import { SESSION_COOKIE_NAME } from './LoginSessionService';
import {
  approvalRenderable, registrationFingerprint, type HandoffActRow,
} from '../utils/cliHandoffActs';

export type HandoffTarget =
  | { status: 'found'; renderer: string; view: Record<string, unknown> }
  | { status: 'not_found' }
  | { status: 'not_renderable'; kind: string };

/** THE concealed target: absent and unreadable are this one value. */
export const TARGET_NOT_FOUND: HandoffTarget = Object.freeze({ status: 'not_found' }) as HandoffTarget;

let approverApp: Express | undefined;

/** Built lazily: `routeRegistry` imports every router, and the /auth mount must not import them at load. */
function getApproverApp(): Express {
  if (approverApp) return approverApp;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { registerProtectedRoutes } = require('../routeRegistry') as typeof import('../routeRegistry');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { authMiddleware } = require('../middleware/auth') as typeof import('../middleware/auth');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { sharedAuthorizationMiddleware } = require('../middleware/sharedAuthorization') as typeof import('../middleware/sharedAuthorization');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { apiErrorHandler } = require('../utils/apiErrors') as typeof import('../utils/apiErrors');
  const app = express();
  app.use(express.json(jsonBodyOptions));
  registerProtectedRoutes((path: string, ...handlers: Array<RequestHandler | Router>) => {
    app.use(path, authMiddleware, sharedAuthorizationMiddleware, ...(handlers as RequestHandler[]));
  });
  app.use(apiErrorHandler);
  approverApp = app;
  return app;
}

/** Test seam. */
export function resetApproverReadApp(): void {
  approverApp = undefined;
}

interface ReadAnswer { status: number; body: any }

/** One read as the approver: her session cookie only, no Authorization header. */
async function readAsApprover(sessionToken: string, method: 'GET' | 'POST', url: string, body?: unknown): Promise<ReadAnswer> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { dispatchThroughApp } = require('../mcp/inProcess') as typeof import('../mcp/inProcess');
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  const headers: Record<string, string> = {
    host: 'in-process.handoff.invalid',
    cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.byteLength) } : {}),
  };
  const answer = await dispatchThroughApp(getApproverApp(), method, url, headers, payload);
  return { status: answer.status, body: answer.body };
}

export interface StoredHandoffRequest {
  kind: 'act' | 'read';
  registryAct: string;
  route: string;
  body: Record<string, unknown> | null;
  targetId: string | null;
}

const pathId = (route: string, prefix: string): string => route.slice(prefix.length).split('/')[0];

/**
 * The target(s) of one stored request, as the approver may read them now.
 * A read the dashboard would refuse her, for any reason, is `not_found`.
 */
export async function readTargetAsApprover(sessionToken: string, row: HandoffActRow | null, stored: StoredHandoffRequest): Promise<HandoffTarget> {
  if (stored.kind === 'read' || !row) return { status: 'found', renderer: 'approvals-read', view: {} };
  const body = stored.body ?? {};
  switch (row.renderer) {
    case 'approval-decision': {
      const id = pathId(stored.route, '/approvals/');
      const answer = await readAsApprover(sessionToken, 'GET', `/approvals/${id}`);
      if (answer.status !== 200 || !answer.body?.approval) return TARGET_NOT_FOUND;
      const renderable = approvalRenderable(answer.body.approval);
      if (!renderable.ok) return { status: 'not_renderable', kind: renderable.kind };
      return {
        status: 'found', renderer: row.renderer,
        view: { approval: answer.body.approval, decision: answer.body.decision ?? null, viewer: answer.body.viewer ?? null },
      };
    }
    case 'grant-revoke':
    case 'grant-bulk-revoke': {
      const ids = row.renderer === 'grant-revoke' ? [pathId(stored.route, '/grants/')] : (body.ids as string[]);
      const answer = await readAsApprover(sessionToken, 'POST', '/grants/bulk-revoke', { ids, dryRun: true });
      if (answer.status !== 200 || !Array.isArray(answer.body?.results)) return TARGET_NOT_FOUND;
      // A grant the dry run cannot find is absent: for a single revoke the
      // whole target is then not found, exactly as for an unreadable one.
      const results = answer.body.results as Array<Record<string, unknown>>;
      if (row.renderer === 'grant-revoke' && results.some((r) => r.verdict === 'not_found' || r.verdict === 'missing')) {
        return TARGET_NOT_FOUND;
      }
      return {
        status: 'found', renderer: row.renderer,
        view: { results, idSetHash: answer.body.idSetHash ?? null, ...(answer.body.wouldRollBack !== undefined ? { wouldRollBack: answer.body.wouldRollBack } : {}) },
      };
    }
    case 'knowledge-source-registration': {
      const answer = await readAsApprover(sessionToken, 'GET', '/knowledge-source-registrations');
      if (answer.status !== 200) return TARGET_NOT_FOUND;
      let bundle = body.bundle;
      if (typeof bundle === 'string') { try { bundle = JSON.parse(bundle); } catch { return TARGET_NOT_FOUND; } }
      const record = (bundle && typeof bundle === 'object' && !Array.isArray(bundle)) ? bundle as Record<string, unknown> : {};
      return {
        status: 'found', renderer: row.renderer,
        view: {
          bundle: record,
          endpoint: typeof record.endpoint === 'string' ? record.endpoint : (typeof record.baseUrl === 'string' ? record.baseUrl : null),
          certificateSha256: registrationFingerprint(body),
          allowedNetworks: body.allowedNetworks ?? null,
          slug: body.slug ?? null,
        },
      };
    }
    case 'knowledge-shared-writer': {
      const source = typeof body.source === 'string' ? body.source : '';
      const answer = await readAsApprover(sessionToken, 'GET',
        `/knowledge-shared-writers?view=administration&source=${encodeURIComponent(source)}`);
      if (answer.status !== 200 || !answer.body?.source) return TARGET_NOT_FOUND;
      return {
        status: 'found', renderer: row.renderer,
        view: { source: answer.body.source, writers: answer.body.writers ?? [], accountId: stored.targetId, reason: body.reason ?? null, expiresAt: body.expiresAt ?? null },
      };
    }
    default:
      return TARGET_NOT_FOUND;
  }
}
