import { pool } from '../db/connection';
import type { AuthorizationActor } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import type { GrantResourceType } from '../services/GrantService';
import { scopesSatisfy, type Scope } from './scopeMap';

export const EXPLORER_OBJECT_TYPES = [
  'task',
  'phase',
  'project',
  'report',
  'skill',
  'blueprint',
  'personality',
  'service',
] as const;

export type ExplorerObjectType = (typeof EXPLORER_OBJECT_TYPES)[number];

/**
 * Per-object page read-scope mapping (v1.4 §3.1A, E1056 #2, E1084 Condition 2 & 3).
 *
 * Every object evaluated or returned on `/access-map/neighbours`, `/access-map/why`,
 * `/access-map/simulate`, and Blueprint in `AccessExplorerService` requires the scope
 * its own page requires in `scopeMap.ts` (`BlueprintRegistryService.ts:201` admits
 * `blueprints:read` OR `blueprints:use`, where `blueprints:use` alone only opens
 * published Blueprints for `'use'`).
 */
export const OBJECT_PAGE_READ_SCOPE: Record<ExplorerObjectType, readonly Scope[]> = {
  project: ['projects:read'],
  phase: ['phases:read'],
  task: ['tasks:read'],
  report: ['reports:read'],
  skill: ['skills:read'],
  blueprint: ['blueprints:read', 'blueprints:use'],
  personality: ['personalities:read'],
  service: ['services:read'],
};

export function hasObjectPageReadScope(actor: AuthorizationActor, type: ExplorerObjectType): boolean {
  if (!actor.authenticated) return false;
  const required = OBJECT_PAGE_READ_SCOPE[type];
  return required.some((scope) => scopesSatisfy(actor.scopes, scope));
}

export function objectPageReadAction(actor: AuthorizationActor, type: ExplorerObjectType): 'read' | 'use' {
  if (type === 'blueprint' && !scopesSatisfy(actor.scopes, 'blueprints:read')) {
    return 'use';
  }
  return 'read';
}

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Single shared page-readability gate: verifies BOTH `hasObjectPageReadScope(actor, type)`
 * AND `authorizePoint(actor, type, objectId, action).allowed === true` (including
 * `published_version_id IS NOT NULL` when accessing a Blueprint solely under `blueprints:use`).
 */
export async function canReadObjectForPage(
  actor: AuthorizationActor,
  type: ExplorerObjectType,
  objectId: string,
  queryable: Queryable = pool,
): Promise<boolean> {
  if (!hasObjectPageReadScope(actor, type)) return false;
  const action = objectPageReadAction(actor, type);
  if (type === 'blueprint' && action === 'use') {
    const pub = await queryable.query(
      'SELECT 1 FROM blueprints WHERE id = $1::uuid AND published_version_id IS NOT NULL LIMIT 1',
      [objectId],
    );
    if (pub.rows.length === 0) return false;
  }
  const point = await authorizationRepository.authorizePoint(
    actor,
    type as GrantResourceType,
    objectId,
    action,
    queryable,
  );
  return point.allowed === true;
}
