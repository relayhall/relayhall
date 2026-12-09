/**
 * Unit test for 56908aa5: WarrantService maps AccessProfileError from
 * validateRules and publishCeilingProfile into typed WarrantError so
 * POST /warrants (and PATCH/preview) never emit 500 WARRANT_CREATE_FAILED.
 */
import * as accessProfileModule from '../services/AccessProfileService';
import { warrantService, WarrantError } from '../services/WarrantService';

const ROOT_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '33333333-3333-4333-8333-333333333333';

describe('56908aa5: WarrantService converts AccessProfileError into WarrantError', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws WarrantError (422 INVALID_RULE) rather than raw AccessProfileError when ceilingRules are invalid', async () => {
    await expect(
      warrantService.prepareAuthorityFields(
        {
          ceilingRules: [{ resourceType: 'bogus_type', selectorForm: 'exact', selectorIds: [TASK_ID], verbs: ['read'] }],
        },
        [{ anchorType: 'task', anchorId: TASK_ID }],
      ),
    ).rejects.toMatchObject({
      name: 'WarrantError',
      status: 422,
    });
    await expect(
      warrantService.prepareAuthorityFields(
        {
          ceilingRules: [{ resourceType: 'bogus_type', selectorForm: 'exact', selectorIds: [TASK_ID], verbs: ['read'] }],
        },
        [{ anchorType: 'task', anchorId: TASK_ID }],
      ),
    ).rejects.toBeInstanceOf(WarrantError);
  });

  it('throws WarrantError rather than raw AccessProfileError when publishCeilingProfile rejects a selector', async () => {
    jest.spyOn(accessProfileModule, 'assertGovernableSurfaceSelectors').mockRejectedValue(
      new accessProfileModule.AccessProfileError(403, 'LOCKED_SURFACE', 'locked surface cannot be delegated'),
    );

    const fakeClient = { query: jest.fn() } as any;
    await expect(
      warrantService.publishCeilingProfile(
        fakeClient,
        'blocked-surface-warrant',
        [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [TASK_ID], verbs: ['read'] }],
        ROOT_ID,
        { principalId: ROOT_ID, handle: 'root', authMethod: 'session' },
      ),
    ).rejects.toMatchObject({
      name: 'WarrantError',
      status: 403,
      code: 'LOCKED_SURFACE',
    });
  });
});
