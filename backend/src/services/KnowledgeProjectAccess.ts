import { pool } from '../db/connection';
import {
  grantAllows,
  ownObjectsFor,
  type AuthorizationActor,
  type DelegationActorLink,
  type DelegationOwnRule,
} from './AuthorizationService';
import { lifecycleSelectionFor, listLifecycleSelectionSourceIds } from './KnowledgeLifecycleSelection';
import { KNOWLEDGE_BOARD_SOURCE_SLUG } from './KnowledgeSourcePolicy';
import { actingIsAgent } from '../utils/connectorHoldClassifier';
import { isObjectRoleSharingEnabled } from '../utils/objectRoleCondition';

export type KnowledgeProjectQueryable = {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
};

// The Project-coverage decision for relayed knowledge is an ALLOW-LIST by
// compartment placement (KnowledgeProjectNarrowing.ts, card 029705b4 S0a). The
// former deny-list of two category names was removed; no category decides.

export interface AccessibleKnowledgeProject {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

export interface ResolvedProjectDerivedActor {
  readonly accountId: string;
  readonly parentedLinks: readonly DelegationActorLink[];
  readonly venueProjectFilterIds: ReadonlySet<string> | null;
}

/**
 * Resolve whether an authenticated caller may receive Project-derived source
 * coverage (K2). Active non-legacy human Accounts and non-Agent delegated
 * Connector chains qualify; Agents and unauthenticated callers never qualify.
 */
export function resolveProjectDerivedActor(
  actor: AuthorizationActor,
): ResolvedProjectDerivedActor | null {
  if (!actor.authenticated || !actor.principalId) return null;
  const links = actor.delegation?.links ?? null;
  if (actingIsAgent(links)) return null;
  if (!links || links.length === 0) {
    return {
      accountId: String(actor.principalId),
      parentedLinks: [],
      venueProjectFilterIds: null,
    };
  }
  if (links.some((link) => link.legacyIdentity)) return null;
  const accountLink = links.find((link) => !link.parentPrincipalId);
  if (!accountLink) return null;
  const parentedLinks = links.filter((link) => Boolean(link.parentPrincipalId));
  for (const link of parentedLinks) {
    if (!link.ownExpression) return null;
    if (ownObjectsFor(link) === null) return null;
  }
  let venueProjectFilterIds: Set<string> | null = null;
  if (links[0]?.syntheticOboLink === true && Array.isArray(links[0].venueProjectFilterIds)) {
    if (links[0].venueProjectFilterIds.length === 0) return null;
    venueProjectFilterIds = new Set(
      links[0].venueProjectFilterIds.map((id) => String(id).toLowerCase()),
    );
  }
  return {
    accountId: String(accountLink.principalId),
    parentedLinks,
    venueProjectFilterIds,
  };
}

function ownRulesAdmitResourceRead(
  rules: readonly DelegationOwnRule[],
  resourceType: 'service' | 'project',
  id: string,
): boolean {
  const lowerId = String(id).toLowerCase();
  return rules.some((rule) => {
    if (rule.resourceType !== resourceType) return false;
    if (!rule.verbs.some((verb) => grantAllows(verb, 'read'))) return false;
    const selectorIds = rule.selectorIds.map((sid) => String(sid).toLowerCase());
    if (rule.selectorForm === 'all-of-type') return true;
    if (rule.selectorForm === 'exact') return selectorIds.includes(lowerId);
    if (rule.selectorForm === 'all-except') return !selectorIds.includes(lowerId);
    return false;
  });
}

function connectorLinksAdmitServiceRead(
  parentedLinks: readonly DelegationActorLink[],
  serviceId: string,
): boolean {
  return parentedLinks.every((link) => {
    const objects = ownObjectsFor(link);
    if (objects === null) return false;
    if (objects === 'parent') return true;
    return ownRulesAdmitResourceRead(objects, 'service', serviceId);
  });
}

function connectorLinksAdmitProjectRead(
  parentedLinks: readonly DelegationActorLink[],
  projectId: string,
): boolean {
  return parentedLinks.every((link) => {
    const objects = ownObjectsFor(link);
    if (objects === null) return false;
    if (objects === 'parent') return true;
    const projectRules = objects.filter((rule) => rule.resourceType === 'project');
    if (projectRules.length === 0) return true;
    return ownRulesAdmitResourceRead(projectRules, 'project', projectId);
  });
}

/**
 * List every non-deleted Project (`active` or `archived`) that the caller can
 * read via human/Group ownership, exact Project `grants` (`read`/`write`/`admin`),
 * or active `object_role_grants`, bounded by any delegated Connector or venue filter.
 */
export async function readAccessibleKnowledgeProjects(
  actor: AuthorizationActor,
  queryable: KnowledgeProjectQueryable = pool,
): Promise<AccessibleKnowledgeProject[]> {
  const resolved = resolveProjectDerivedActor(actor);
  if (!resolved) return [];

  const objectRolesEnabled = isObjectRoleSharingEnabled();
  const result = await queryable.query(
    `SELECT p.id::text AS id, p.name, p.status
       FROM principals ap
       JOIN projects p ON p.status IN ('active', 'archived')
      WHERE ap.id = $1::uuid
        AND ap.kind = 'human'
        AND ap.status = 'active'
        AND ap.parent_principal_id IS NULL
        AND NOT ap.legacy_identity
        AND (
          p.owner_principal_id = ap.id
          OR EXISTS (
            SELECT 1
              FROM principals gp
              JOIN group_members gm ON gm.group_id = gp.id
             WHERE gp.id = p.owner_principal_id
               AND gp.kind = 'group'
               AND gp.status = 'active'
               AND gm.account_principal_id = ap.id
          )
          OR EXISTS (
            SELECT 1
              FROM grants gr
             WHERE gr.resource_type = 'project'
               AND gr.resource_id = p.id
               AND gr.verb IN ('read', 'write', 'admin')
               AND (gr.expires_at IS NULL OR gr.expires_at > NOW())
               AND (
                 (gr.grantee_type = 'principal' AND gr.grantee_id = ap.id)
                 OR (
                   gr.grantee_type = 'group'
                   AND EXISTS (
                     SELECT 1
                       FROM principals gp
                       JOIN group_members gm ON gm.group_id = gp.id
                      WHERE gp.id = gr.grantee_id
                        AND gp.kind = 'group'
                        AND gp.status = 'active'
                        AND gm.account_principal_id = ap.id
                   )
                 )
               )
          )
          OR (
            $2::boolean
            AND EXISTS (
              SELECT 1
                FROM object_role_grants org
               WHERE org.object_type = 'project'
                 AND org.object_id = p.id
                 AND (org.expires_at IS NULL OR org.expires_at > NOW())
                 AND (
                   (org.subject_type = 'account' AND org.subject_id = ap.id)
                   OR (
                     org.subject_type = 'group'
                     AND EXISTS (
                       SELECT 1
                         FROM principals gp
                         JOIN group_members gm ON gm.group_id = gp.id
                        WHERE gp.id = org.subject_id
                          AND gp.kind = 'group'
                          AND gp.status = 'active'
                          AND gm.account_principal_id = ap.id
                     )
                   )
                 )
            )
          )
        )
      ORDER BY p.name ASC, p.id ASC`,
    [resolved.accountId, objectRolesEnabled],
  );

  const projects: AccessibleKnowledgeProject[] = [];
  for (const row of result.rows) {
    const id = String(row.id);
    if (
      resolved.venueProjectFilterIds
      && !resolved.venueProjectFilterIds.has(id.toLowerCase())
    ) {
      continue;
    }
    if (!connectorLinksAdmitProjectRead(resolved.parentedLinks, id)) {
      continue;
    }
    projects.push({
      id,
      name: String(row.name),
      status: String(row.status),
    });
  }
  return projects;
}

/**
 * For a candidate list of knowledge `service` IDs, return each source ID that
 * receives Project-derived coverage (K2) together with the matching exported
 * accessible Projects for the caller.
 */
export async function projectCoveredSourcesWithProjects(
  actor: AuthorizationActor,
  sourceIds: readonly string[],
  queryable: KnowledgeProjectQueryable = pool,
): Promise<Map<string, AccessibleKnowledgeProject[]>> {
  const answer = new Map<string, AccessibleKnowledgeProject[]>();
  const uniqueIds = [...new Set(sourceIds.filter(Boolean))];
  if (uniqueIds.length === 0) return answer;

  const resolved = resolveProjectDerivedActor(actor);
  if (!resolved) return answer;

  const connectorCoveredIds = uniqueIds.filter((id) =>
    connectorLinksAdmitServiceRead(resolved.parentedLinks, id),
  );
  if (connectorCoveredIds.length === 0) return answer;

  const serviceRows = await queryable.query(
    `SELECT id::text AS id, slug, status
       FROM services
      WHERE id = ANY($1::uuid[])`,
    [connectorCoveredIds],
  );

  const accountLower = resolved.accountId.toLowerCase();
  const eligible: Array<{ id: string; isBoard: boolean; projectSelection: 'all-projects' | 'explicit'; projectIds: ReadonlySet<string> | null }> = [];
  for (const row of serviceRows.rows) {
    const status = String(row.status);
    if (status !== 'published' && status !== 'active') continue;
    const id = String(row.id);
    const slug = String(row.slug);
    if (slug === KNOWLEDGE_BOARD_SOURCE_SLUG) {
      eligible.push({ id, isBoard: true, projectSelection: 'all-projects', projectIds: null });
      continue;
    }
    const selection = lifecycleSelectionFor(id);
    if (!selection) continue;
    if (selection.accountSelection !== 'all-human' && !selection.accountIds.has(accountLower)) {
      continue;
    }
    eligible.push({
      id,
      isBoard: false,
      projectSelection: selection.projectSelection,
      projectIds: selection.projectIds,
    });
  }
  if (eligible.length === 0) return answer;

  const accessibleProjects = await readAccessibleKnowledgeProjects(actor, queryable);
  const activeProjects = accessibleProjects.filter((project) => project.status === 'active');
  if (activeProjects.length === 0) return answer;

  for (const entry of eligible) {
    const matched = entry.isBoard || entry.projectSelection === 'all-projects'
      ? activeProjects
      : activeProjects.filter((project) => entry.projectIds?.has(project.id.toLowerCase()));
    if (matched.length > 0) {
      answer.set(entry.id, matched);
    }
  }

  return answer;
}

/**
 * Return the set of `service` IDs from `sourceIds` covered for `actor` via
 * Project-derived source coverage (K2).
 */
export async function projectCoveredSources(
  actor: AuthorizationActor,
  sourceIds: readonly string[],
  queryable: KnowledgeProjectQueryable = pool,
): Promise<Set<string>> {
  const withProjects = await projectCoveredSourcesWithProjects(actor, sourceIds, queryable);
  return new Set(withProjects.keys());
}

/**
 * Compute SQL prefilter bounds for Project-derived knowledge candidate reads
 * (`KnowledgeCandidateAdmission`): which lifecycle-selected service IDs (and
 * whether the board pseudo-source) qualify for `actor` without loading every
 * uncovered knowledge Service on the board first (bb88d00b / V-85 [2087407]).
 */
export async function projectCoveredSourceFilter(
  actor: AuthorizationActor,
  queryable: KnowledgeProjectQueryable = pool,
): Promise<{ allowBoardSource: boolean; eligibleServiceIds: string[] }> {
  const resolved = resolveProjectDerivedActor(actor);
  if (!resolved) return { allowBoardSource: false, eligibleServiceIds: [] };

  const accessibleProjects = await readAccessibleKnowledgeProjects(actor, queryable);
  const accessibleIds = new Set(
    accessibleProjects
      .filter((project) => project.status === 'active')
      .map((project) => project.id.toLowerCase()),
  );
  if (accessibleIds.size === 0) return { allowBoardSource: false, eligibleServiceIds: [] };

  const allowBoardSource = true;
  const accountLower = resolved.accountId.toLowerCase();

  const eligibleServiceIds: string[] = [];
  for (const id of listLifecycleSelectionSourceIds()) {
    if (!connectorLinksAdmitServiceRead(resolved.parentedLinks, id)) continue;
    const selection = lifecycleSelectionFor(id);
    if (!selection) continue;
    if (selection.accountSelection !== 'all-human' && !selection.accountIds.has(accountLower)) continue;
    const projectMatch = selection.projectSelection === 'all-projects'
      || [...selection.projectIds].some((projectId) => accessibleIds.has(projectId));
    if (projectMatch) eligibleServiceIds.push(id);
  }
  return { allowBoardSource, eligibleServiceIds };
}
