// DelegationService.ts — the delegation chain evaluator (RH-P3.AZ-S3, card
// 25e5fb92; AUTHZ design 4d961e37 §5, AZ-9/AZ-24/AZ-25/AZ-26/AZ-34).
//
// THREE LAYERS, ONE TABLE: effective(identity) = own(identity) ∩
// effective(parent), evaluated LIVE on every request — nothing is
// materialized, so narrowing an own() expression, disabling an ancestor or
// revoking an intermediate's last live credential takes effect on the very
// next request (T10).
//
// LIVENESS (AZ-9/AZ-25, review B2): chainAlive(p) = p.status='active' AND, IF
// p is DELEGATED (parent set), p holds ≥1 live credential AND
// chainAlive(parent). Accounts are keyless by design — an Account link is
// live purely by active status. Live credential = not revoked, not
// expired, grace not elapsed.
// legacy_identity rows are EXEMPT (§10): they evaluate under the unchanged
// Phase-2 arms until the Phase-5 transition retires the compatibility arm.
//
// own() (AZ-24): a stored, live-evaluated selector expression —
//   { "scopes": "parent" | [scope strings],
//     "objects": "parent" | [ {resourceType, selectorForm, selectorIds?, verbs} ] }
// "parent" = full width of the parent (later parent gains flow through);
// an explicit list pins the set (later gains do NOT flow). Inheritance is
// NEVER implicit: a NON-legacy delegated principal whose own_expression is
// NULL evaluates to EMPTY authority — fail closed.
//
// FAILURE (AZ-34, T29): any evaluator error fails the WHOLE request (503),
// never a partial or empty-success list — the middleware maps
// DelegationEvaluatorError to 503.
import { pool } from '../db/connection';
import { ProfileRule, validateRules } from './AccessProfileService';
import { isScope } from '../utils/scopeMap';
import { delegableScopes, scopesForRole } from '../utils/identityScopes';

export class DelegationEvaluatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DelegationEvaluatorError';
  }
}

export interface OwnExpression {
  scopes: 'parent' | string[];
  objects: 'parent' | ProfileRule[];
}

export interface ChainLink {
  principalId: string;
  // AZ-A12 clause 1: the kind vocabulary includes 'group'. A Group principal
  // is never on a chain (it is parentless and never a parent), so no link
  // ever carries it; the type says what the column admits.
  kind: 'human' | 'agent' | 'service' | 'group';
  role: string | null;
  status: string;
  parentPrincipalId: string | null;
  boundTaskId: string | null;
  boundTaskRole?: 'implementer' | 'verifier' | 'shepherd' | null;
  legacyIdentity: boolean;
  ownExpression: OwnExpression | null;
  storedOwnExpression?: OwnExpression | null;
  liveCredentialCount: number;
  ownerControlAccountId?: string | null;
  hasOauthCredential?: boolean;
  hasLiveOauthMainTransition?: boolean;
}

export interface DelegationChain {
  /** acting identity first, then ancestors up to the Account. */
  links: ChainLink[];
  alive: boolean;
  deadReason: string | null;
}

/**
 * The ratified chain depth (§5.1). EXPORTED so a second walk of
 * `parent_principal_id` cannot come to disagree with `resolveChain` about how
 * deep a chain goes: `TelemetryProjectionService` resolves a Connector's
 * current chain head in SQL and imports this rather than writing a 3.
 */
export const MAX_CHAIN_DEPTH = 3;

/** §7.3/T6 live bound context, shared by credential acceptance and previews.
 * The sweeper is persistence, never the authorization boundary. */
export async function boundAgentContextIsLive(
  acting: Pick<ChainLink, 'kind' | 'boundTaskId'>,
  queryable: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
): Promise<boolean> {
  if (acting.kind !== 'agent' || !acting.boundTaskId) return true;
  const taskState = await queryable.query(
    `SELECT t.status,
            EXISTS (SELECT 1 FROM task_execution_leases l
                     WHERE l.task_id = t.id AND l.status = 'active' AND l.expires_at <= NOW()) AS lease_expired
       FROM tasks t WHERE t.id = $1`, [acting.boundTaskId]);
  const taskRow = taskState.rows[0];
  return Boolean(taskRow && !['completed', 'archived'].includes(String(taskRow.status)) && taskRow.lease_expired !== true);
}

export function parseOwnExpression(raw: unknown): OwnExpression | null {
  if (raw === null || raw === undefined) return null;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new DelegationEvaluatorError('own_expression is not valid JSON');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DelegationEvaluatorError('own_expression must be an object');
  }
  const scopes = (value as any).scopes;
  const objects = (value as any).objects;
  let parsedScopes: 'parent' | string[];
  if (scopes === 'parent') parsedScopes = 'parent';
  else if (Array.isArray(scopes) && scopes.every((s: unknown) => isScope(s) && s !== 'root')) {
    parsedScopes = scopes as string[];
  } else {
    throw new DelegationEvaluatorError("own_expression.scopes must be 'parent' or an array of non-root scopes");
  }
  let parsedObjects: 'parent' | ProfileRule[];
  if (objects === 'parent') parsedObjects = 'parent';
  // AZ-S4 (§6/§8.1): a minted Agent may carry ZERO extra object authority —
  // it then works purely through its bound-task role arms. An explicit
  // empty list is the fail-closed way to express that; validateRules keeps
  // refusing empties everywhere a non-empty rule set is the contract.
  else if (Array.isArray(objects) && objects.length === 0) parsedObjects = [];
  else parsedObjects = validateRules(objects);
  return { scopes: parsedScopes, objects: parsedObjects };
}

function mapLink(row: any): ChainLink {
  const parsedOwn = parseOwnExpression(row.own_expression);
  return {
    principalId: String(row.id),
    kind: row.kind,
    role: row.role ?? null,
    status: String(row.status),
    parentPrincipalId: row.parent_principal_id ? String(row.parent_principal_id) : null,
    boundTaskId: row.bound_task_id ? String(row.bound_task_id) : null,
    boundTaskRole: row.bound_task_role ?? null,
    legacyIdentity: Boolean(row.legacy_identity),
    ownExpression: parsedOwn,
    storedOwnExpression: parsedOwn,
    ownerControlAccountId: row.owner_control_account_id ?? null,
    liveCredentialCount: Number(row.live_credential_count ?? 0),
    ...(row.has_oauth_credential ? { hasOauthCredential: true } : {}),
    ...(row.has_live_oauth_main_transition ? { hasLiveOauthMainTransition: true } : {}),
  };
}

// The switch reader lives in a dependency-free module so server.ts can read
// and validate it at boot without loading the evaluator (review 4.9).
export {
  type MainDerivationSwitchState,
  readMainDerivationSwitch,
  isMainDerivationEnabled,
  readMainDerivationSwitchAtBoot,
  assertMainDerivationSwitchExpected,
} from '../utils/mainDerivationSwitch';
import { isMainDerivationEnabled } from '../utils/mainDerivationSwitch';

/**
 * The ONE SQL definition of a Connector's two OAuth facts, shared by the
 * resolver (resolveChain) and every reader that builds a chain itself (My
 * connections), so they cannot disagree. `alias` is the principals row alias.
 */
export function oauthChainFlagsSql(alias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) throw new Error('oauthChainFlagsSql: bad alias');
  return `(
         SELECT EXISTS (
           SELECT 1 FROM principal_credentials oc
            WHERE oc.principal_id = ${alias}.id
              AND oc.metadata ->> 'issued_by' = 'oauth'
         ) OR (${alias}.source_tag LIKE 'oauth:%')
       ) AS has_oauth_credential, (
         SELECT EXISTS (
           SELECT 1 FROM oauth_main_transitions omt
            WHERE omt.connector_principal_id = ${alias}.id
              AND omt.account_principal_id = ${alias}.parent_principal_id
              AND omt.withdrawn_at IS NULL
         )
       ) AS has_live_oauth_main_transition`;
}


export function isAppointedMainConnector(chain: Pick<DelegationChain, 'links'>): boolean {
  const { links } = chain;
  if (links.length !== 2 || links.some(link => link.status !== 'active' || link.legacyIdentity)) return false;
  const [acting, parent] = links;
  if (acting.kind !== 'service' || acting.boundTaskId
    || parent.kind !== 'human' || parent.parentPrincipalId
    || acting.parentPrincipalId !== parent.principalId
    || acting.ownerControlAccountId !== parent.principalId) return false;
  return true;
}

export function isOauthMainTransitionBypassActive(
  link: ChainLink,
  links?: readonly ChainLink[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isMainDerivationEnabled(env) || link.hasLiveOauthMainTransition !== true) return false;
  if (!link.parentPrincipalId || link.ownerControlAccountId !== link.parentPrincipalId) return false;
  if (link.status !== 'active' || link.legacyIdentity || link.boundTaskId) return false;
  const parent = links?.find((candidate) => candidate.principalId === link.parentPrincipalId);
  if (parent) {
    return isAppointedMainConnector({ links: [link, parent] });
  }
  return true;
}

export interface CredentialScopesInput {
  scopes?: unknown;
  narrowedScopes?: unknown;
  narrowed_scopes?: unknown;
  metadata?: unknown;
}

export interface ScopesInForceResult {
  scopes: string[];
  source: 'account-role' | 'credential';
  narrowed: string[];
}

function parseScopeList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((s): s is string => typeof s === 'string');
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((s): s is string => typeof s === 'string');
    } catch {
      return [];
    }
  }
  return [];
}

function parseCredentialMetadata(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return {};
}

export class DelegationService {
  /**
   * Resolve the acting principal's chain up to its Account (depth ≤ 3) with
   * per-link live-credential counts, in one query. Throws
   * DelegationEvaluatorError on any structural problem — the caller maps
   * that to a whole-request 503 (AZ-34, T29).
   */
  async resolveChain(
    principalId: string,
    queryable: { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> } = pool,
  ): Promise<DelegationChain> {
    const result = await queryable.query(
      `WITH RECURSIVE chain AS (
         SELECT p.*, 0 AS depth FROM principals p WHERE p.id = $1
         UNION ALL
         SELECT parent.*, chain.depth + 1
           FROM principals parent
           JOIN chain ON parent.id = chain.parent_principal_id
          WHERE chain.depth < ${MAX_CHAIN_DEPTH + 1}
       )
       SELECT chain.*, (
         SELECT COUNT(*) FROM principal_credentials c
          WHERE c.principal_id = chain.id
            AND c.credential_type <> 'obo_token'
            AND c.revoked_at IS NULL
            AND (c.expires_at IS NULL OR c.expires_at > clock_timestamp())
            AND (c.grace_until IS NULL OR c.grace_until > clock_timestamp())
       ) AS live_credential_count, ${oauthChainFlagsSql('chain')}
       FROM chain ORDER BY depth ASC`,
      [principalId],
    );
    if (result.rows.length === 0) {
      throw new DelegationEvaluatorError(`principal ${principalId} resolved to no row`);
    }
    if (result.rows.length > MAX_CHAIN_DEPTH) {
      throw new DelegationEvaluatorError('delegation chain exceeds the ratified depth (§5.1)');
    }
    const links = result.rows.map(mapLink);
    for (const link of links) {
      if (isOauthMainTransitionBypassActive(link, links)) {
        link.ownExpression = { scopes: 'parent', objects: 'parent' };
      }
    }
    const top = links[links.length - 1];
    if (top.parentPrincipalId && !top.legacyIdentity) {
      throw new DelegationEvaluatorError('delegation chain does not terminate at an Account');
    }

    // Liveness (§5.1). Legacy rows evaluate under the Phase-2 arms and are
    // exempt from chain liveness entirely.
    if (links[0].legacyIdentity) {
      return { links, alive: true, deadReason: null };
    }
    for (const link of links) {
      if (link.status !== 'active') {
        return { links, alive: false, deadReason: `principal ${link.principalId} is ${link.status}` };
      }
      if (link.parentPrincipalId && link.liveCredentialCount === 0) {
        return { links, alive: false, deadReason: `delegated principal ${link.principalId} holds no live credential` };
      }
    }
    return { links, alive: true, deadReason: null };
  }

  /**
   * Effective SCOPE ceiling for the acting identity presenting a credential
   * (§5.2 rule 1 + AZ-26): credential scopes ∩ ownScopes(acting) ∩
   * ownScopes(each delegated ancestor) ∩ scope authority of the Account
   * (its role-derived set). `root` never survives delegation (rule 2), and
   * `*:admin` never survives to an Agent (rule 3). Account-plane callers
   * (no parent) keep their credential/role scopes untouched here.
   */
  effectiveScopes(chain: DelegationChain, credentialScopes: string[], accountScopes: string[]): string[] {
    const acting = chain.links[0];
    if (!acting.parentPrincipalId || acting.legacyIdentity) {
      return credentialScopes;
    }
    let effective = new Set(credentialScopes);
    effective.delete('root'); // rule 2: root is never delegable.
    if (acting.kind === 'agent') {
      // rule 3: *:admin verbs never reach the Agent layer.
      effective = new Set([...effective].filter((scope) => !scope.endsWith(':admin')));
    }
    for (const link of chain.links) {
      if (!link.parentPrincipalId) {
        // The Account layer: its role-derived scope authority bounds the
        // whole chain (the base of §5.2 rule 1). A ROOT Account's sentinel
        // set means "everything" (review 87fec3e2 B1): the sentinel is the
        // Account-side SUPERSET, never a literal one-element intersection —
        // root itself was already stripped from the delegated result above,
        // so nothing delegable widens.
        if (!accountScopes.includes('root')) {
          effective = new Set([...effective].filter((scope) => accountScopes.includes(scope)));
        }
      } else {
        const baseOwn = link.storedOwnExpression !== undefined ? link.storedOwnExpression : link.ownExpression;
        const own = isOauthMainTransitionBypassActive(link, chain.links)
          ? { scopes: 'parent' as const, objects: 'parent' as const }
          : baseOwn;
        if (!own) {
          // Inheritance is never implicit (AZ-24): no expression, no authority.
          return [];
        }
        if (own.scopes !== 'parent') {
          effective = new Set([...effective].filter((scope) => (own.scopes as string[]).includes(scope)));
        }
      }
    }
    return [...effective];
  }

  /**
   * Single authority scope resolver for any bearer credential (§2, §3.1,
   * E689, E691, E696, E697, E698, E701, E704, E713).
   */
  scopesInForce(
    chain: DelegationChain,
    credential: CredentialScopesInput | readonly string[] | null | undefined,
    accountRole?: string | null,
  ): ScopesInForceResult {
    const stored = parseScopeList(
      Array.isArray(credential) ? credential : (credential as CredentialScopesInput | null | undefined)?.scopes,
    );
    const narrowed = parseScopeList(
      Array.isArray(credential)
        ? []
        : ((credential as CredentialScopesInput | null | undefined)?.narrowedScopes ??
           (credential as CredentialScopesInput | null | undefined)?.narrowed_scopes),
    );
    const metadata = Array.isArray(credential)
      ? {}
      : parseCredentialMetadata((credential as CredentialScopesInput | null | undefined)?.metadata);
    const resolvedAccountRole =
      accountRole !== undefined ? accountRole : (chain.links[chain.links.length - 1]?.role ?? null);
    const accountScopes = scopesForRole(resolvedAccountRole);
    const appointed = isAppointedMainConnector(chain);
    const acting = chain.links[0];
    // Review 4.8: the live receipt table is the ONE source of a transition
    // (the chain's EXISTS); no credential-metadata flag stands in for it.
    const hasLiveTransition = acting?.hasLiveOauthMainTransition === true;
    const hasUntransitionedOauth =
      !hasLiveTransition &&
      (metadata.issued_by === 'oauth' || Boolean(acting?.hasOauthCredential));
    const holdsWrite = stored.includes('holds:write');
    const deriving =
      appointed &&
      isMainDerivationEnabled() &&
      !holdsWrite &&
      !hasUntransitionedOauth;
    const narrowedSet = new Set(narrowed);
    if (deriving) {
      const base = delegableScopes(accountScopes).filter((s) => !narrowedSet.has(s));
      return {
        scopes: this.effectiveScopes(chain, base, accountScopes),
        source: 'account-role',
        narrowed,
      };
    }
    const storedMinusNarrowed = stored.filter((s) => !narrowedSet.has(s));
    return {
      scopes: this.effectiveScopes(chain, storedMinusNarrowed, accountScopes),
      source: 'credential',
      narrowed,
    };
  }
}

export const delegationService = new DelegationService();
