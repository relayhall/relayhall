import type { AuthorizationActor } from '../services/AuthorizationService';
import type { SimulationAssumption } from './simulationAssumption';
import type { ToolArea } from './toolAreas';
import { ROOT_SCOPE } from './scopeMap';

type Queryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * One named seam for a transient `toolAudience` (or Group `membership`) assumption
 * over built-in tool-area audiences (E1299). Isolated by `accessMapCensus.test.ts`
 * so no other code path touches an assumption.
 */
export async function toolAudienceAllowedWithAssumption(
  queryable: Queryable,
  area: ToolArea,
  actor: AuthorizationActor,
  assumption?: SimulationAssumption,
): Promise<boolean> {
  if (!actor.authenticated) return false;
  if (!actor.suppressAdministratorArm && actor.scopes?.includes(ROOT_SCOPE)) return true;

  const aud = (
    await queryable.query(`SELECT audience_mode FROM tool_area_audiences WHERE area = $1 LIMIT 1`, [area])
  ).rows[0];
  const mode = aud?.audience_mode === 'restricted' ? 'restricted' : 'everyone';
  if (mode !== 'restricted') return true;

  if (assumption?.kind === 'toolAudience' && assumption.area === area) {
    if (assumption.syntheticBlank) return true;
    if (assumption.subjectType === 'account' && actor.principalId === assumption.subjectId) return true;
    if (assumption.subjectType === 'group' && actor.principalId) {
      const member = await queryable.query(
        `SELECT 1 FROM group_members gm
          JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
          JOIN principals mp ON mp.id = gm.account_principal_id AND mp.status = 'active'
         WHERE gm.group_id = $1::uuid AND gm.account_principal_id = $2::uuid LIMIT 1`,
        [assumption.subjectId, actor.principalId],
      );
      if (member.rows.length > 0) return true;
    }
  }

  if (assumption?.kind === 'membership' && actor.principalId === assumption.candidatePrincipalId) {
    if (assumption.syntheticBlank) {
      const grpMember = await queryable.query(
        `SELECT 1 FROM tool_area_audience_members m
           JOIN principals gp ON gp.id = m.subject_id AND gp.kind = 'group' AND gp.status = 'active'
          WHERE m.area = $1 AND m.subject_type = 'group' AND m.subject_id = $2::uuid LIMIT 1`,
        [area, assumption.groupId],
      );
      if (grpMember.rows.length > 0) return true;
    } else {
      const grpMember = await queryable.query(
        `SELECT 1 FROM tool_area_audience_members m
           JOIN principals gp ON gp.id = m.subject_id AND gp.kind = 'group' AND gp.status = 'active'
           JOIN principals mp ON mp.id = $3::uuid AND mp.status = 'active'
          WHERE m.area = $1 AND m.subject_type = 'group' AND m.subject_id = $2::uuid LIMIT 1`,
        [area, assumption.groupId, actor.principalId],
      );
      if (grpMember.rows.length > 0) return true;
    }
  }

  if (!actor.principalId) return false;
  const existing = await queryable.query(
    `SELECT 1 FROM tool_area_audience_members m
      WHERE m.area = $1
        AND (
          (m.subject_type = 'account' AND m.subject_id = $2::uuid)
          OR (
            m.subject_type = 'group'
            AND EXISTS (
              SELECT 1 FROM group_members gm
                JOIN principals gp ON gp.id = gm.group_id AND gp.kind = 'group' AND gp.status = 'active'
                JOIN principals mp ON mp.id = gm.account_principal_id AND mp.status = 'active'
               WHERE gm.group_id = m.subject_id AND gm.account_principal_id = $2::uuid
            )
          )
        )
      LIMIT 1`,
    [area, actor.principalId],
  );
  return existing.rows.length > 0;
}
