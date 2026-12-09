/**
 * Unit test for 7d42837f: ApprovalService.request checks Task read authorization
 * before AgentMintService.assertTaskMintable inspects task status or role warrants.
 */

const mockAuthorizedIds = jest.fn();
const mockAssertRequesterLive = jest.fn();
const mockAssertTaskMintable = jest.fn();
const mockGetPrincipalById = jest.fn();
const mockAuditRecord = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    authorizedIds: (...args: unknown[]) => mockAuthorizedIds(...args),
  },
}));

jest.mock('../services/AgentMintService', () => ({
  ...jest.requireActual('../services/AgentMintService'),
  agentMintService: {
    assertRequesterLive: (...args: unknown[]) => mockAssertRequesterLive(...args),
    assertTaskMintable: (...args: unknown[]) => mockAssertTaskMintable(...args),
    currentEffectiveScopes: jest.fn(async () => ['tasks:read']),
    assertScopesWithinEffective: jest.fn(),
    assertObjectAuthorityCovers: jest.fn(async () => undefined),
  },
}));

jest.mock('../services/PrincipalService', () => ({
  principalService: {
    getPrincipalById: (...args: unknown[]) => mockGetPrincipalById(...args),
  },
}));

jest.mock('../services/AuditService', () => ({
  auditService: {
    record: (...args: unknown[]) => mockAuditRecord(...args),
  },
}));

import { approvalService } from '../services/ApprovalService';

const CONNECTOR_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const CREDENTIAL_ID = '33333333-3333-4333-8333-333333333333';
const TASK_ID = '44444444-4444-4444-8444-444444444444';

describe('7d42837f: ApprovalService.request conceals unreadable target Tasks', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetPrincipalById.mockResolvedValue({
      id: CONNECTOR_ID,
      handle: 'conn-1',
      kind: 'service',
      parentPrincipalId: ACCOUNT_ID,
      legacyIdentity: false,
    });
    mockAssertRequesterLive.mockResolvedValue(undefined);
  });

  it('refuses with 404 TASK_NOT_FOUND before calling assertTaskMintable when authorizationActor cannot read targetTaskId', async () => {
    mockAuthorizedIds.mockResolvedValue(new Set<string>());

    await expect(approvalService.request({
      requesterPrincipalId: CONNECTOR_ID,
      requestingCredentialId: CREDENTIAL_ID,
      targetTaskId: TASK_ID,
      requestedScopes: ['tasks:read'],
      authorizationActor: { principalId: CONNECTOR_ID, kind: 'service', scopes: ['tasks:read'] } as any,
    }, { principalId: CONNECTOR_ID, handle: 'conn-1', authMethod: 'system' })).rejects.toMatchObject({
      status: 404,
      code: 'TASK_NOT_FOUND',
      message: 'target task resolves to no row',
    });

    expect(mockAuthorizedIds).toHaveBeenCalledWith(
      expect.objectContaining({ principalId: CONNECTOR_ID }),
      'task',
      [TASK_ID],
      'read',
    );
    expect(mockAssertTaskMintable).not.toHaveBeenCalled();
  });
});
