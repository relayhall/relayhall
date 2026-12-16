import { evaluateAuthorityEditSelfApprove } from '../utils/authorityEditStanding';
import { approvalDeciderStanding, decidersRule } from '../services/ApprovalHubService';
import type { ApprovalRecord } from '../services/ApprovalService';
import { scopesForRole } from '../utils/identityScopes';

const USER_SCOPES = scopesForRole('user');
const VIEWER_SCOPES = scopesForRole('viewer');

function makeAuthorityEditRecord(
  beforeScopes: string[],
  requestedScopes: string[],
  over: Partial<ApprovalRecord> = {},
): ApprovalRecord {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'authority-edit',
    status: 'pending',
    requesterPrincipalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    requesterHandle: 'connector-alpha',
    requestingCredentialId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    sessionEvidence: null,
    targetTaskId: null,
    targetTaskTitle: null,
    requestedScopes: [],
    requestedRole: null,
    requestedRules: [],
    approvedScopes: null,
    approvedRules: null,
    decidedByPrincipalId: null,
    decidedAt: null,
    denialReason: null,
    lapseReason: null,
    requestedAt: '2026-12-15T10:00:00.000Z',
    pendingExpiresAt: '2026-12-22T10:00:00.000Z',
    collectExpiresAt: null,
    collectedAt: null,
    mintedPrincipalId: null,
    authorityEdit: {
      objectType: 'credential',
      objectKindLabel: 'Connector configuration',
      objectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      before: { scopes: beforeScopes, transport: 'any' },
      requested: { scopes: requestedScopes, transport: 'any' },
      approved: null,
      diff: [{ field: 'scopes', before: beforeScopes, after: requestedScopes }],
      lifetime: null,
    },
    accessRequest: {
      granteePrincipalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      granteeHandle: 'owner-user',
      reason: 'Need knowledge-contents:write for task execution',
      requestedExpiresAt: null as unknown as string,
      approvedExpiresAt: null,
      relatedTaskId: null,
      relatedTaskTitle: null,
      relatedPhaseId: null,
      relatedPhaseName: null,
      relatedProjectId: null,
      relatedProjectTitle: null,
      createdGrantIds: [],
      issuedCredentialId: null,
      requestedTransport: null,
      approvedTransport: null,
      credentialLabel: null,
    },
    ...over,
  };
}

describe('bf5e865d: authority-edit self-approval within Account Owner authority', () => {
  it('admits a human Account Owner adding scopes already held by their account (e.g. knowledge-contents:write)', () => {
    const check = evaluateAuthorityEditSelfApprove(
      {
        objectType: 'credential',
        before: { scopes: ['tasks:read'] },
        requested: { scopes: ['tasks:read', 'knowledge-contents:write'] },
      },
      {
        isRoot: false,
        isAdministrator: false,
        ownsSubtree: true,
        role: 'user',
        sessionScopes: USER_SCOPES,
        authMethod: 'session',
        principalKind: 'human',
      },
    );
    expect(check).toEqual({
      eligible: true,
      added: ['knowledge-contents:write'],
      exceeding: [],
      reason: null,
    });
  });

  it('refuses when the request asks for MORE authority than a viewer Account Owner holds', () => {
    const check = evaluateAuthorityEditSelfApprove(
      {
        objectType: 'credential',
        before: { scopes: ['tasks:read'] },
        requested: { scopes: ['tasks:read', 'knowledge-contents:write'] },
      },
      {
        isRoot: false,
        isAdministrator: false,
        ownsSubtree: true,
        role: 'viewer',
        sessionScopes: VIEWER_SCOPES,
        authMethod: 'session',
        principalKind: 'human',
      },
    );
    expect(check).toEqual({
      eligible: false,
      added: ['knowledge-contents:write'],
      exceeding: ['knowledge-contents:write'],
      reason: 'exceeds_account_authority',
    });
  });

  it('admits a viewer Account Owner adding a read scope they do hold', () => {
    const check = evaluateAuthorityEditSelfApprove(
      {
        objectType: 'credential',
        before: { scopes: ['tasks:read'] },
        requested: { scopes: ['tasks:read', 'phases:read'] },
      },
      {
        isRoot: false,
        isAdministrator: false,
        ownsSubtree: true,
        role: 'viewer',
        sessionScopes: VIEWER_SCOPES,
        authMethod: 'session',
        principalKind: 'human',
      },
    );
    expect(check).toEqual({
      eligible: true,
      added: ['phases:read'],
      exceeding: [],
      reason: null,
    });
  });

  it('refuses narrowed sessions, enrolment-only holds:write, *:admin, root, non-owners, and bearer sessions', () => {
    expect(
      evaluateAuthorityEditSelfApprove(
        { objectType: 'credential', before: { scopes: ['tasks:read'] }, requested: { scopes: ['tasks:read', 'knowledge-contents:write'] } },
        { isRoot: false, isAdministrator: false, ownsSubtree: true, role: 'user', sessionScopes: ['tasks:read'], authMethod: 'session', principalKind: 'human' },
      ),
    ).toMatchObject({ eligible: false, reason: 'exceeds_account_authority', exceeding: ['knowledge-contents:write'] });

    for (const forbidden of ['holds:write', 'services:admin', 'root']) {
      expect(
        evaluateAuthorityEditSelfApprove(
          { objectType: 'credential', before: { scopes: ['tasks:read'] }, requested: { scopes: ['tasks:read', forbidden] } },
          { isRoot: false, isAdministrator: false, ownsSubtree: true, role: 'user', sessionScopes: USER_SCOPES, authMethod: 'session', principalKind: 'human' },
        ),
      ).toMatchObject({ eligible: false, reason: 'exceeds_account_authority', exceeding: [forbidden] });
    }

    expect(
      evaluateAuthorityEditSelfApprove(
        { objectType: 'credential', before: { scopes: ['tasks:read'] }, requested: { scopes: ['tasks:read', 'phases:read'] } },
        { isRoot: false, isAdministrator: false, ownsSubtree: false, role: 'user', sessionScopes: USER_SCOPES, authMethod: 'session', principalKind: 'human' },
      ),
    ).toMatchObject({ eligible: false, reason: 'not_owner_subtree' });

    expect(
      evaluateAuthorityEditSelfApprove(
        { objectType: 'credential', before: { scopes: ['tasks:read'] }, requested: { scopes: ['tasks:read', 'phases:read'] } },
        { isRoot: false, isAdministrator: false, ownsSubtree: true, role: 'user', sessionScopes: USER_SCOPES, authMethod: 'principal_key', principalKind: 'human' },
      ),
    ).toMatchObject({ eligible: false, reason: 'session_required' });
  });

  it('approvalDeciderStanding admits owning-account only for authority-edit within authority and rejects grant/credential or exceeding edits', () => {
    const within = makeAuthorityEditRecord(['tasks:read'], ['tasks:read', 'knowledge-contents:write']);
    expect(
      approvalDeciderStanding(
        {
          principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          isRoot: false,
          administratorOk: false,
          actorRole: 'user',
          scopes: USER_SCOPES,
          authMethod: 'session',
          principalKind: 'human',
        },
        'authority-edit',
        null,
        { record: within, ownsSubtree: true },
      ),
    ).toBe('owning-account');

    expect(
      approvalDeciderStanding(
        {
          principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          isRoot: false,
          administratorOk: false,
          actorRole: 'viewer',
          scopes: VIEWER_SCOPES,
          authMethod: 'session',
          principalKind: 'human',
        },
        'authority-edit',
        null,
        { record: within, ownsSubtree: true },
      ),
    ).toBeNull();

    // Grant & credential kinds still require root or an administrator.
    expect(
      approvalDeciderStanding(
        { isRoot: false, administratorOk: false, actorRole: 'user', scopes: USER_SCOPES, authMethod: 'session', principalKind: 'human' },
        'credential',
      ),
    ).toBeNull();
    expect(
      approvalDeciderStanding(
        { isRoot: false, administratorOk: false, actorRole: 'user', scopes: USER_SCOPES, authMethod: 'session', principalKind: 'human' },
        'grant',
      ),
    ).toBeNull();

    expect(decidersRule('authority-edit')).toMatch(/Account that owns the connector/i);
  });
});
