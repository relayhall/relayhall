// Card d7d19694 (E1190 S1): the wire shapes the role panels send.
import { describe, expect, test } from 'vitest';
import {
  EMPTY_ROLE_PROFILE_DRAFT,
  createRoleProfilesPayload,
  draftFromStored,
  implementerFieldsPatch,
  refusalText,
  roleProfileBody,
} from './roleProfiles';

const connectorDraft = {
  ...EMPTY_ROLE_PROFILE_DRAFT,
  execution: { serviceId: 'svc-1', descriptorVersion: 4, options: { mode: 'fast' } },
  unitRef: 'review',
  model: 'm',
  effort: 'xhigh',
};

describe('role profile wire shapes', () => {
  test('a whole profile carries explicit nulls, and no unit without a Connector', () => {
    expect(roleProfileBody(EMPTY_ROLE_PROFILE_DRAFT, { connector: true }))
      .toEqual({ serviceId: null, model: null, effort: null, personalityId: null });
    expect(roleProfileBody({ ...EMPTY_ROLE_PROFILE_DRAFT, unitRef: 'stale' }, { connector: true })).not.toHaveProperty('unitRef');
    expect(roleProfileBody(connectorDraft, { connector: true })).toEqual({
      serviceId: 'svc-1', descriptorVersion: 4, options: { mode: 'fast' }, unitRef: 'review', model: 'm', effort: 'xhigh', personalityId: null,
    });
  });

  test('connector: false never names a Connector', () => {
    expect(roleProfileBody(connectorDraft, { connector: false })).toEqual({ model: 'm', effort: 'xhigh', personalityId: null });
  });

  test('create sends only the roles that were filled, so empty ones keep the scope default', () => {
    expect(createRoleProfilesPayload({ shepherd: EMPTY_ROLE_PROFILE_DRAFT, verifier: EMPTY_ROLE_PROFILE_DRAFT }, { assigneeHasConnector: true })).toBeUndefined();
    expect(createRoleProfilesPayload({ verifier: { ...EMPTY_ROLE_PROFILE_DRAFT, effort: 'max' } }, { assigneeHasConnector: false }))
      .toEqual({ verifier: { serviceId: null, model: null, effort: 'max', personalityId: null } });
  });

  test('the Assignee profile on create rides only beside a Connector assignment and never names one', () => {
    const drafts = { implementer: { ...connectorDraft } };
    expect(createRoleProfilesPayload(drafts, { assigneeHasConnector: false })).toBeUndefined();
    expect(createRoleProfilesPayload(drafts, { assigneeHasConnector: true }))
      .toEqual({ implementer: { model: 'm', effort: 'xhigh', personalityId: null } });
  });

  test('the Assignee patch carries only changed Task fields', () => {
    const draft = draftFromStored({ model: 'a', effort: 'low', personalityId: null });
    expect(implementerFieldsPatch(draft, { model: 'a', thinking: 'low', personalityId: null })).toEqual({});
    expect(implementerFieldsPatch({ ...draft, effort: 'high' }, { model: 'a', thinking: 'low' })).toEqual({ thinking: 'high' });
    expect(implementerFieldsPatch({ ...draft, model: '' }, { model: 'a', thinking: 'low' })).toEqual({ model: null });
  });

  test('refusals keep the server text and code', () => {
    expect(refusalText({ code: 'X', error: 'no' }, 'fallback')).toBe('no (X)');
    expect(refusalText({ message: 'only message' }, 'fallback')).toBe('only message');
    expect(refusalText(null, 'fallback')).toBe('fallback');
  });
});
