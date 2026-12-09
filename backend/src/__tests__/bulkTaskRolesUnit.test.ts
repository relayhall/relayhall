/**
 * bulkTaskRolesUnit.test.ts — Fast tier unit coverage for E1157 / 5f3ef9f2:
 *   1. RELAYHALL_BULK_CHANGE_REQUESTS defaults OFF and fails closed across preview, file, and bulk-items.
 *   2. Negative UUID / invalid shape checks refuse before any DB round-trip.
 *   3. verifierChainGuardIds merges non-human G(Task) + TRM v1.4 current-round review movers.
 */
import { bulkChangeRequestsOn, FLAG_BULK_CHANGE_REQUESTS } from '../utils/featureFlags';
import { bulkChangeRequestService } from '../services/BulkChangeRequestService';
import { verifierChainGuardIds } from '../services/VerificationModes';
import { verifierRedFlags } from '../utils/stepUpGrace';
import type { AuthorizationActor } from '../services/AuthorizationService';

const ACTOR: AuthorizationActor = {
  principalId: '11111111-1111-4111-8111-111111111111',
  handle: 'unit-owner',
  role: 'user',
  scopes: ['projects:read', 'projects:write', 'tasks:read', 'tasks:write'],
  authenticated: true,
  delegation: null,
};

describe('E1157 / 5f3ef9f2 bulk task.roles unit contracts', () => {
  const prevFlag = process.env[FLAG_BULK_CHANGE_REQUESTS];

  afterEach(() => {
    if (prevFlag === undefined) delete process.env[FLAG_BULK_CHANGE_REQUESTS];
    else process.env[FLAG_BULK_CHANGE_REQUESTS] = prevFlag;
  });

  it('defaults RELAYHALL_BULK_CHANGE_REQUESTS OFF and fails closed on previewBulk, fileBulk, and listBulkItems', async () => {
    delete process.env[FLAG_BULK_CHANGE_REQUESTS];
    expect(bulkChangeRequestsOn()).toBe(false);

    process.env[FLAG_BULK_CHANGE_REQUESTS] = 'true';
    expect(bulkChangeRequestsOn()).toBe(false);

    process.env[FLAG_BULK_CHANGE_REQUESTS] = 'off';
    expect(bulkChangeRequestsOn()).toBe(false);

    await expect(bulkChangeRequestService.previewBulk({
      door: 'session',
      requesterPrincipalId: ACTOR.principalId!,
      requestingCredentialId: null,
      authorizationActor: ACTOR,
      body: { targetType: 'task.roles', targetIds: [ACTOR.principalId], change: { verifierPrincipalId: ACTOR.principalId } },
    })).rejects.toMatchObject({ status: 404, code: 'BULK_CHANGE_REQUESTS_DISABLED' });

    await expect(bulkChangeRequestService.fileBulk({
      door: 'bearer',
      requesterPrincipalId: ACTOR.principalId!,
      requestingCredentialId: '22222222-2222-4222-8222-222222222222',
      authorizationActor: ACTOR,
      body: {
        targetType: 'task.roles',
        targetIds: [ACTOR.principalId],
        change: { verifierPrincipalId: ACTOR.principalId },
        reason: 'Bulk task.roles request while feature flag is disabled.',
      },
    }, { principalId: ACTOR.principalId!, handle: ACTOR.handle!, authMethod: 'principal_api_key' }))
      .rejects.toMatchObject({ status: 404, code: 'BULK_CHANGE_REQUESTS_DISABLED' });

    await expect(bulkChangeRequestService.listBulkItems(
      ACTOR,
      '33333333-3333-4333-8333-333333333333',
      {},
    )).rejects.toMatchObject({ status: 404, code: 'BULK_CHANGE_REQUESTS_DISABLED' });
  });

  it('listBulkItems refuses non-UUID approvalId with 404 APPROVAL_NOT_FOUND when bulk is enabled', async () => {
    process.env[FLAG_BULK_CHANGE_REQUESTS] = 'on';
    expect(bulkChangeRequestsOn()).toBe(true);

    await expect(bulkChangeRequestService.listBulkItems(ACTOR, 'not-a-uuid', {}))
      .rejects.toMatchObject({ status: 404, code: 'APPROVAL_NOT_FOUND' });
    await expect(bulkChangeRequestService.listBulkItems(ACTOR, 'relayhall-release-review', {}))
      .rejects.toMatchObject({ status: 404, code: 'APPROVAL_NOT_FOUND' });
  });

  it('verifierChainGuardIds merges G(Task) and TRM v1.4 currentRoundReviewMoverIds case-insensitively', async () => {
    const gId = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const moverId = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
    let callIdx = 0;
    const fakeQ = {
      query: async (_sql: string, _params?: unknown[]) => {
        callIdx += 1;
        return callIdx === 1 ? { rows: [{ id: gId }] } : { rows: [{ id: moverId }] };
      },
    };
    const merged = await verifierChainGuardIds(fakeQ, '11111111-1111-4111-8111-111111111111');
    expect(merged.has(gId.toLowerCase())).toBe(true);
    expect(merged.has(moverId.toLowerCase())).toBe(true);
    expect(merged.size).toBe(2);
  });

  it('verifierRedFlags emits red flags for bulk task.roles from bulk_summary.verifierFlags', () => {
    const flags = verifierRedFlags({
      kind: 'change',
      target_type: 'task.roles',
      requester_principal_id: ACTOR.principalId,
      change_spec: { before: { histogram: {} }, requested: { verifierPrincipalId: ACTOR.principalId } },
      bulk_summary: {
        verifierFlags: {
          removesReviewCount: 1,
          removesVerifierCount: 1,
          requesterAsVerifierCount: 2,
          assigneeAsVerifierCount: 1,
          guardChainConflictCount: 1,
        },
      },
    });
    expect(flags).toEqual(expect.arrayContaining([
      'removes_review',
      'removes_verifier',
      'requester_as_verifier',
      'assignee_as_verifier',
      'guard_chain_conflict',
    ]));
  });
});
