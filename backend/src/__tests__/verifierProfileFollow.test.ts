/**
 * Card 3402be18 (owner rulings E1254, E1255 "B, profile follows"): who may let
 * the Verifier role profile follow a Verifier change. Pure: no database.
 *
 * The classification is the S5 guard's (card 754c6f9f, roleProfileEditGuard):
 * an acting Agent is restricted, everyone else (a person, an Account
 * credential, a Connector acting with no Agent) is not. This pins the two to
 * the same acting links, so neither can drift alone, and pins the Agent's
 * refusal text (E1254: it says a person can make the change).
 * The live seam, planes and atomicity are in verifierProfileConnectorLive.
 */
import { crossRoleProfileEdit } from '../utils/roleProfileEditGuard';
import {
  VERIFIER_PROFILE_CONNECTOR_MISMATCH, VERIFIER_PROFILE_CONNECTOR_MISMATCH_AGENT_MESSAGE,
  VERIFIER_PROFILE_CONNECTOR_MISMATCH_MESSAGE, VerifierProfileConnectorMismatchError, verifierChangeActorOf,
} from '../services/VerifierProfileConnector';

const TASK = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
type Link = { kind: string; boundTaskId: string | null; boundTaskRole: 'implementer' | 'verifier' | 'shepherd' | null };

const LINKS: Array<[string, Link | null | undefined]> = [
  ['no acting link (Account plane, legacy identity)', undefined],
  ['a null acting link', null],
  ['a human Account', { kind: 'human', boundTaskId: null, boundTaskRole: null }],
  ['a Connector acting with its Account\'s access, no Agent', { kind: 'service', boundTaskId: null, boundTaskRole: null }],
  ['an implementer Agent', { kind: 'agent', boundTaskId: TASK, boundTaskRole: 'implementer' }],
  ['a verifier Agent', { kind: 'agent', boundTaskId: TASK, boundTaskRole: 'verifier' }],
  ['a Shepherd\'s Agent (shepherd-bound)', { kind: 'agent', boundTaskId: TASK, boundTaskRole: 'shepherd' }],
  ['an Agent with no bound role', { kind: 'agent', boundTaskId: TASK, boundTaskRole: null }],
  ['an Agent bound to another Task', { kind: 'agent', boundTaskId: OTHER, boundTaskRole: 'implementer' }],
];

describe('card 3402be18: the follow classification is the S5 guard\'s', () => {
  test.each(LINKS)('%s', (_label, link) => {
    // An implementer profile edit: the S5 guard decides only Agents (refusing all but this Task's own
    // implementer Agent); a non-Agent is never decided there. The follow rule restricts exactly the Agents.
    const s5Restricts = link?.kind === 'agent';
    const ownImplementer = link?.boundTaskId === TASK && link?.boundTaskRole === 'implementer';
    expect(crossRoleProfileEdit(link as any, TASK, { roleProfiles: { implementer: { unitRef: 'x' } } }) !== null)
      .toBe(s5Restricts && !ownImplementer);
    expect(verifierChangeActorOf(link as any)).toBe(s5Restricts ? 'agent' : 'person');
  });

  test('the S5 guard leaves every non-Agent alone for any profile body, and so does the follow rule', () => {
    for (const [, link] of LINKS) {
      if (link?.kind === 'agent') continue;
      expect(crossRoleProfileEdit(link as any, TASK, { roleProfiles: { verifier: { serviceId: 'x' } }, model: 'm' })).toBeNull();
      expect(verifierChangeActorOf(link as any)).toBe('person');
    }
  });
});

describe('card 3402be18: the refusal text', () => {
  test('an Agent is told a person can make the change; the code and field are unchanged; no ids', () => {
    const toAgent = new VerifierProfileConnectorMismatchError('verifierPrincipalId', true);
    expect([toAgent.status, toAgent.code, toAgent.field]).toEqual([422, VERIFIER_PROFILE_CONNECTOR_MISMATCH, 'verifierPrincipalId']);
    expect(toAgent.message).toBe(VERIFIER_PROFILE_CONNECTOR_MISMATCH_AGENT_MESSAGE);
    expect(toAgent.message.startsWith(VERIFIER_PROFILE_CONNECTOR_MISMATCH_MESSAGE)).toBe(true);
    expect(toAgent.message).toContain('a person can make this change');
    expect(toAgent.message).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
  });

  test('every other refusal keeps the S3 text (direct profile writes, change requests, the default door)', () => {
    for (const field of ['roleProfiles.verifier.serviceId', 'defaultRoleProfiles.verifier.serviceId', 'principalId',
      'verifierPrincipalId', 'verificationNone'] as const) {
      expect(new VerifierProfileConnectorMismatchError(field).message).toBe(VERIFIER_PROFILE_CONNECTOR_MISMATCH_MESSAGE);
    }
  });
});
