import { pool } from '../db/connection';
import type { AuthRequest } from '../middleware/auth';
import { knowledgeAccountPrincipalId } from './KnowledgeArmEvaluator';
import { oauthIssuer } from '../utils/oauthMetadata';
import { boardEndpointFor } from '../utils/onboardingPack';

/**
 * The deployment identity that issues assertions (§5.2 `iss`). The board's
 * own public API endpoint, exactly as the OAuth issuer is derived, so a source
 * can tie an assertion to the deployment it already talks to.
 */
export function knowledgeAssertionIssuer(req: AuthRequest): string {
  return oauthIssuer(boardEndpointFor(req));
}

/**
 * The caller's group ids. The signer intersects these with the source's
 * `knowledge_relevant_groups` (§5.3 minimization) — a source never learns a
 * group its owner did not declare relevant.
 */
export async function callerGroupIds(req: AuthRequest): Promise<string[]> {
  const principalId = knowledgeAccountPrincipalId(req);
  if (!principalId) return [];
  const result = await pool.query(
    `SELECT gm.group_id FROM group_members gm
       JOIN principals mp ON mp.id = gm.account_principal_id AND mp.status = 'active'
      WHERE gm.account_principal_id = $1`,
    [principalId],
  );
  return result.rows.map((row) => String(row.group_id));
}
