/**
 * "SOURCES I CAN USE" (owner ruling E622, the knowledge-source administration
 * amendment's K-C8 option A): WHY the caller may use each source of its own
 * `GET /knowledge-sources` set.
 *
 * It explains the set and never widens or narrows it: the route lists exactly
 * the queryable set it listed before, and this module only annotates the ids
 * that set already holds. Nothing is read about a source outside the set, so
 * the answer is not an oracle over the source registry (F14 section 3.0).
 *
 * The reasons, in this order:
 *
 *   root           the caller holds the `root` sentinel, which the selector
 *                  limb exempts;
 *   administrator  the caller acts for an administrator Account, whose side of
 *                  the delegation chain is board-wide object authority;
 *   grant          an access grant on the source names the caller (directly,
 *                  through a Group, or as a role-linked row);
 *   selector       a published access profile rule whose selector covers the
 *                  source is assigned to the caller;
 *   compartment    one row per knowledge compartment the caller's Account (or
 *                  a Group it belongs to) holds on a Project for this source,
 *                  listed only for a Project the caller can read.
 *
 * The first four are the bases of the very arms of the selector limb that
 * admitted the source (`authorizationRepository.selectorCoverageBases`, the
 * predicate `selectorCoveredIds` asks); the fifth is the source's own
 * compartment rows. No basis invents authority: a basis with no mapping below
 * is not reported, and `knowledgeSourceUse.test.ts` censuses every basis the
 * predicate can emit for a Service against these two lists.
 */
import { pool } from '../db/connection';
import type { AuthorizationActor } from './AuthorizationService';
import { authorizationRepository } from './AuthorizationRepository';
import { projectCoveredSourcesWithProjects } from './KnowledgeProjectAccess';

export type UsableBasis = 'root' | 'administrator' | 'grant' | 'selector' | 'project' | 'compartment';

export type UsableReason =
  | { basis: 'root' | 'administrator' | 'grant' | 'selector' }
  | { basis: 'project'; projectId: string; projectName: string }
  | {
    basis: 'compartment';
    projectId: string;
    projectName: string;
    operation: 'read' | 'write';
    expiresAt: string | null;
    /** `account`: the row names the caller's Account; `group`: a Group the Account is a member of. */
    via: 'account' | 'group';
  };

/** The order reasons are listed in, on every plane. */
export const USABLE_BASIS_ORDER: readonly UsableBasis[] = ['root', 'administrator', 'grant', 'selector', 'project', 'compartment'];

/** The predicate's bases that explain a Service in the set, and what each is called here. */
export const USABLE_BASIS_OF: Readonly<Record<string, Exclude<UsableBasis, 'project' | 'compartment'>>> = {
  root: 'root',
  administrator: 'administrator',
  'account-administrator': 'administrator',
  grant: 'grant',
  'role-grant': 'grant',
  'inherited-project-grant': 'grant',
  profile: 'selector',
};

/**
 * The bases that are not a reason of their own: the delegation chain is the
 * intersection gate every Account-side basis above is already ANDed with.
 */
export const USABLE_BASIS_IGNORED: readonly string[] = ['delegation-chain'];

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export interface UsableCaller {
  /** The enforcing actor, exactly as the shared middleware built it. */
  actor: AuthorizationActor;
  /** The caller's chain-root Account (`knowledgeAccountPrincipalId`), or null when the chain does not resolve. */
  accountId: string | null;
  /** The Groups the Account is an active member of (`callerGroupIds`). */
  groupIds: string[];
}

export class KnowledgeSourceUseService {
  /**
   * The reasons for every id of `sourceIds`, which MUST be the caller's own
   * queryable set: an id outside it is never read about. Every id of the set
   * gets an entry, possibly empty.
   */
  async usableBecause(caller: UsableCaller, sourceIds: string[], queryable: Queryable = pool): Promise<Map<string, UsableReason[]>> {
    const ids = [...new Set(sourceIds.map((id) => String(id).toLowerCase()))];
    const answer = new Map<string, UsableReason[]>(ids.map((id) => [id, []]));
    if (ids.length === 0) return answer;

    const bases = await authorizationRepository.selectorCoverageBases(caller.actor, 'service', ids, 'read', queryable);
    for (const id of ids) {
      const held = new Set((bases.get(id) ?? []).map((basis) => USABLE_BASIS_OF[basis]).filter(Boolean));
      const reasons = answer.get(id)!;
      for (const basis of USABLE_BASIS_ORDER) {
        if (basis !== 'project' && basis !== 'compartment' && held.has(basis)) reasons.push({ basis });
      }
    }

    const compartmentReasons = new Map<string, UsableReason[]>();
    if (caller.accountId) {
      const rows = (await queryable.query(
        `SELECT g.source_id::text AS source_id, g.project_id::text AS project_id, p.name AS project_name,
                g.operation, g.expires_at, g.subject_type
           FROM knowledge_compartment_grants g
           JOIN projects p ON p.id = g.project_id AND p.status = 'active'
          WHERE g.source_id = ANY($1::uuid[])
            AND ((g.subject_type = 'user' AND g.subject_id = $2::uuid)
                 OR (g.subject_type = 'group' AND g.subject_id = ANY($3::uuid[])))
            AND (g.expires_at IS NULL OR g.expires_at > now())
          ORDER BY p.name, g.project_id, g.operation, g.subject_type DESC`,
        [ids, caller.accountId, caller.groupIds],
      )).rows;
      if (rows.length > 0) {
        // A Project is named only where the caller's own authority reads it; a row
        // on any other Project is not listed at all, so no Project leaks by name.
        const readable = await authorizationRepository.authorizedIds(
          caller.actor, 'project', [...new Set(rows.map((row) => String(row.project_id)))], 'read', queryable);
        for (const row of rows) {
          const projectId = String(row.project_id);
          if (!readable.has(projectId)) continue;
          const sid = String(row.source_id).toLowerCase();
          const list = compartmentReasons.get(sid) ?? [];
          list.push({
            basis: 'compartment',
            projectId,
            projectName: String(row.project_name ?? ''),
            operation: row.operation === 'write' ? 'write' : 'read',
            expiresAt: iso(row.expires_at),
            via: row.subject_type === 'group' ? 'group' : 'account',
          });
          compartmentReasons.set(sid, list);
        }
      }
    }

    const projectCovered = caller.accountId
      ? await projectCoveredSourcesWithProjects(caller.actor, ids, queryable)
      : new Map();
    for (const id of ids) {
      const reasons = answer.get(id)!;
      for (const project of projectCovered.get(id) ?? []) {
        reasons.push({
          basis: 'project',
          projectId: project.id,
          projectName: project.name,
        });
      }
      for (const comp of compartmentReasons.get(id) ?? []) {
        reasons.push(comp);
      }
    }
    return answer;
  }
}

export const knowledgeSourceUseService = new KnowledgeSourceUseService();
