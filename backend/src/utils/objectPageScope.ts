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
  'tool',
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
  tool: ['services:read'],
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

const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isExplorerObjectType(value: unknown): value is ExplorerObjectType {
  return typeof value === 'string' && (EXPLORER_OBJECT_TYPES as readonly string[]).includes(value);
}

/**
 * Card 00dcd30a: which of `ids` (all of one type) the actor's own point read
 * admits. This is `canReadObjectForPage` for many rows in one statement: the
 * page read scope, then the shared predicate through `authorizedIds` (with the
 * Blueprint `use` arm limited to published Blueprints). It adds one rule that
 * gate leaves to its route: a deleted Report is answered 404 by
 * `GET /reports/:id` whatever the predicate says, so it is never admitted here.
 * Ids that are not exact UUIDs are never admitted. Answers lower-case ids.
 */
export async function readableObjectIds(
  actor: AuthorizationActor,
  type: ExplorerObjectType,
  ids: readonly string[],
  queryable: Queryable = pool,
): Promise<Set<string>> {
  const unique = [...new Set(ids.filter((id) => OBJECT_ID.test(id)).map((id) => id.toLowerCase()))];
  if (unique.length === 0 || !hasObjectPageReadScope(actor, type)) return new Set();
  const action = objectPageReadAction(actor, type);
  let admitted = [...await authorizationRepository.authorizedIds(actor, type as GrantResourceType, unique, action, queryable)]
    .map((id) => id.toLowerCase());
  if (admitted.length > 0 && type === 'blueprint' && action === 'use') {
    admitted = (await queryable.query(
      'SELECT id::text AS id FROM blueprints WHERE id = ANY($1::uuid[]) AND published_version_id IS NOT NULL',
      [admitted],
    )).rows.map((row) => String(row.id).toLowerCase());
  }
  if (admitted.length > 0 && type === 'report') {
    admitted = (await queryable.query(
      'SELECT id::text AS id FROM reports WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL',
      [admitted],
    )).rows.map((row) => String(row.id).toLowerCase());
  }
  return new Set(admitted);
}

/**
 * Card 00dcd30a: the rows of `rows` whose object coordinate the actor's own
 * point read admits (`readableObjectIds`), in their original order. A row
 * naming no object (a typed wildcard, `resourceId` null) is kept: it names no
 * row. A row whose type has no point read (`plugin`, `surface`) is kept as it
 * was: there is no object page to conceal it behind.
 */
export async function admittedCoordinateRows<T>(
  actor: AuthorizationActor,
  rows: readonly T[],
  coordinate: (row: T) => { type: unknown; id: unknown },
  queryable: Queryable = pool,
): Promise<T[]> {
  const wanted = new Map<ExplorerObjectType, string[]>();
  for (const row of rows) {
    const { type, id } = coordinate(row);
    if (!isExplorerObjectType(type) || id === null || id === undefined) continue;
    wanted.set(type, [...(wanted.get(type) ?? []), String(id)]);
  }
  const readable = new Map<ExplorerObjectType, Set<string>>();
  for (const [type, ids] of wanted) readable.set(type, await readableObjectIds(actor, type, ids, queryable));
  return rows.filter((row) => {
    const { type, id } = coordinate(row);
    if (!isExplorerObjectType(type) || id === null || id === undefined) return true;
    return readable.get(type)?.has(String(id).toLowerCase()) === true;
  });
}

/**
 * Card 00dcd30a (V-88 C2): selector rules (`resourceType`, `selectorForm`,
 * `selectorIds`: an Access profile rule, a Connector's own() object cap) with
 * only the selector ids the actor's own point read admits. An `all-in-project`
 * rule names Projects; every other form names objects of its `resourceType`.
 * A rule whose type has no point read, or with no id list, is kept as it was.
 */
export async function admittedSelectorRules<T extends { resourceType?: unknown; selectorForm?: unknown; selectorIds?: unknown }>(
  actor: AuthorizationActor,
  rules: readonly T[],
  queryable: Queryable = pool,
): Promise<T[]> {
  const typeOf = (rule: T): unknown => (rule.selectorForm === 'all-in-project' ? 'project' : rule.resourceType);
  const wanted = new Map<ExplorerObjectType, string[]>();
  for (const rule of rules) {
    const type = typeOf(rule);
    if (!isExplorerObjectType(type) || !Array.isArray(rule.selectorIds)) continue;
    wanted.set(type, [...(wanted.get(type) ?? []), ...rule.selectorIds.map(String)]);
  }
  const readable = new Map<ExplorerObjectType, Set<string>>();
  for (const [type, ids] of wanted) readable.set(type, await readableObjectIds(actor, type, ids, queryable));
  return rules.map((rule) => {
    const type = typeOf(rule);
    if (!isExplorerObjectType(type) || !Array.isArray(rule.selectorIds)) return rule;
    return { ...rule, selectorIds: rule.selectorIds.filter((id) => readable.get(type)?.has(String(id).toLowerCase()) === true) };
  });
}
