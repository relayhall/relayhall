import { delegableScopes, scopesForRole } from './identityScopes';
import { isLoginSessionKind } from './administratorSession';

export interface AuthorityEditSelfApproveCandidate {
  isRoot: boolean;
  isAdministrator: boolean;
  ownsSubtree: boolean;
  role?: string | null;
  sessionScopes?: readonly string[] | null;
  authMethod?: string | null;
  principalKind?: string | null;
}

export interface AuthorityEditSelfApproveCheck {
  eligible: boolean;
  added: string[];
  exceeding: string[];
  reason:
    | null
    | 'already_administrative'
    | 'not_owner_subtree'
    | 'session_required'
    | 'human_account_required'
    | 'object_not_credential'
    | 'no_added_scopes'
    | 'exceeds_account_authority';
}

export function addedScopesOfAuthorityEdit(edit: {
  objectType?: unknown;
  before?: Record<string, unknown> | null;
  requested?: Record<string, unknown> | null;
} | null | undefined): { validCredentialEdit: boolean; added: string[] } {
  if (!edit || edit.objectType !== 'credential') {
    return { validCredentialEdit: false, added: [] };
  }
  const rawBefore = edit.before?.scopes;
  const rawRequested = edit.requested?.scopes;
  const before = Array.isArray(rawBefore) ? rawBefore.map(String) : [];
  const requested = Array.isArray(rawRequested) ? rawRequested.map(String) : [];
  const added = requested.filter((scope) => !before.includes(scope));
  return { validCredentialEdit: true, added };
}

/**
 * Determine whether a non-admin human Account Owner may self-decide an
 * `authority-edit` request filed by one of their Connectors.
 *
 * Admitted ONLY when:
 *   - viewer is neither root nor administrator (those use admin standing),
 *   - viewer is an active human login session owning the requester's subtree,
 *   - edit targets a credential and adds at least one scope, and
 *   - every added scope is within what this Account Owner holds itself
 *     (`delegableScopes(sessionScopes)` intersected with `scopesForRole(role)`).
 */
export function evaluateAuthorityEditSelfApprove(
  edit: {
    objectType?: unknown;
    before?: Record<string, unknown> | null;
    requested?: Record<string, unknown> | null;
  } | null | undefined,
  candidate: AuthorityEditSelfApproveCandidate,
): AuthorityEditSelfApproveCheck {
  if (candidate.isRoot || candidate.isAdministrator) {
    return { eligible: false, added: [], exceeding: [], reason: 'already_administrative' };
  }
  if (!candidate.ownsSubtree) {
    return { eligible: false, added: [], exceeding: [], reason: 'not_owner_subtree' };
  }
  if (candidate.authMethod !== undefined && candidate.authMethod !== null && !isLoginSessionKind(candidate.authMethod)) {
    return { eligible: false, added: [], exceeding: [], reason: 'session_required' };
  }
  if (candidate.principalKind !== undefined && candidate.principalKind !== null && candidate.principalKind !== 'human') {
    return { eligible: false, added: [], exceeding: [], reason: 'human_account_required' };
  }
  const { validCredentialEdit, added } = addedScopesOfAuthorityEdit(edit);
  if (!validCredentialEdit) {
    return { eligible: false, added: [], exceeding: [], reason: 'object_not_credential' };
  }
  if (added.length === 0) {
    return { eligible: false, added: [], exceeding: [], reason: 'no_added_scopes' };
  }
  const own: readonly string[] = delegableScopes(candidate.sessionScopes ? [...candidate.sessionScopes] : []);
  const roleSet: readonly string[] = candidate.role ? scopesForRole(candidate.role) : own;
  const exceeding = added.filter(
    (scope) =>
      scope === 'root'
      || scope.endsWith(':admin')
      || !own.includes(scope)
      || (!roleSet.includes('root') && !roleSet.includes(scope)),
  );
  if (exceeding.length > 0) {
    return { eligible: false, added, exceeding, reason: 'exceeds_account_authority' };
  }
  return { eligible: true, added, exceeding: [], reason: null };
}
