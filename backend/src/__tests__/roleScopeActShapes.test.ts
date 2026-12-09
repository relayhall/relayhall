/**
 * Card 0e8d333e (V-62, V-74): the fast-tier census of the role-scope act
 * shapes. No database: the pure shape functions and the route stage they
 * feed (AuthorizationService.authorizeRoute with the request), so a widening
 * goes red on every branch push, not only in the full tier where
 * roleScopeRouteActLive proves the same against PostgreSQL.
 */
jest.mock('../db/connection', () => ({ pool: { query: jest.fn(), connect: jest.fn() } }));
import {
  isGuidanceStreamBody, isShepherdRolesPatch, isShepherdRouteAct, isShepherdTaskPatch, isVerifierRouteAct,
} from '../utils/taskRoleActShapes';
import { authorizationService, type AuthorizationActor } from '../services/AuthorizationService';

const T = '/tasks/0e8d333e-1895-4c93-aa91-62eee1e17300';
const actor = (scopes: string[]): AuthorizationActor => ({
  authenticated: true, principalId: '11111111-1111-4111-8111-111111111111', scopes, role: 'user',
} as unknown as AuthorizationActor);

describe('the guidance stream shape is exact (V-74 C1)', () => {
  test.each([
    [{ content: 'x', eventType: 'guidance' }],
    [{ content: 'x', kind: 'guidance' }],
    [{ content: 'x', entryType: 'guidance', eventType: 'guidance', metadata: { kind: 'guidance' } }],
    [{ content: 'x', metadata: { kind: 'guidance' } }],
  ])('guidance %j', (body) => expect(isGuidanceStreamBody(body)).toBe(true));
  test.each([
    [{ content: 'x', kind: 'guidance', eventType: 'handover.note' }],
    [{ content: 'x', metadata: { kind: 'guidance' }, eventType: 'review.verdict' }],
    [{ content: 'x', entryType: 'guidance', metadata: { kind: 'note' } }],
    [{ content: 'x', eventType: 'guidance', metadata: 'guidance' }],
    [{ content: 'x', eventType: 'Guidance' }],
    [{ content: 'x' }],
    [null],
    [[]],
    [Object.create(null)],
  ])('not guidance %j', (body) => expect(isGuidanceStreamBody(body)).toBe(false));
});

describe('the roles shape: set the Verifier, optionally dated, nothing else', () => {
  test.each([
    [{ verifierPrincipalId: 'v' }],
    [{ verifierPrincipalId: 'v', roleGrantExpiresAt: '2027-01-01T00:00:00Z' }],
    [{ verifierPrincipalId: 'v', roleGrantExpiresAt: { local: '2027-01-01T00:00', zone: 'UTC' } }],
  ])('admits %j', (body) => expect(isShepherdRolesPatch(body)).toBe(true));
  test.each([
    [{ roleGrantExpiresAt: 'unlimited' }],
    [{ verifierPrincipalId: null }],
    [{ verifierPrincipalId: 'v', shepherdPrincipalId: 's' }],
    [{ verifierPrincipalId: 'v', verificationNone: false }],
    [{ shepherdPrincipalId: 's' }],
    [{ verificationNone: true }],
    [{}],
    [{ verifierPrincipalId: 'v', roleGrantExpiresAt: null }],
  ])('refuses %j', (body) => expect(isShepherdRolesPatch(body)).toBe(false));
});

describe('route acts per role', () => {
  test.each([
    ['POST', `${T}/arm`, {}],
    ['POST', `${T}/park`, {}],
    ['POST', `${T}/rearm`, {}],
    ['POST', `${T}/recover`, {}],
    ['POST', `${T}/release`, {}],
    ['POST', `${T}/stream`, { content: 'x', eventType: 'guidance' }],
    ['PATCH', T, { effort: 'high' }],
    ['PATCH', T, { roleProfiles: { implementer: { model: 'm', effort: 'max' } } }],
    ['PATCH', `${T}/roles`, { verifierPrincipalId: 'v' }],
  ])('Shepherd act %s %s %j', (method, path, body) => expect(isShepherdRouteAct(path, { method, body })).toBe(true));
  test.each([
    ['PATCH', T, { title: 'x' }],
    ['PATCH', T, { effort: 'high', title: 'x' }],
    ['PATCH', T, { status: 'completed' }],
    ['PATCH', `${T}/roles`, { shepherdPrincipalId: 's' }],
    ['POST', `${T}/stream`, { content: 'x', kind: 'guidance', eventType: 'handover.note' }],
    ['POST', `${T}/subtasks`, { text: 'x' }],
    ['GET', `${T}/arm`, undefined],
    ['PATCH', `${T}/success-criteria`, {}],
  ])('not a Shepherd act %s %s %j', (method, path, body) => expect(isShepherdRouteAct(path, { method, body })).toBe(false));
  test.each([
    ['PATCH', T, { status: 'completed' }],
    ['POST', '/tasks/reviewer/x/reject', { reason: 'r' }],
    ['POST', `${T}/subtasks/by-id/7/approve`, {}],
    ['POST', `${T}/report-links`, {}],
  ])('Verifier act %s %s %j', (method, path, body) => expect(isVerifierRouteAct(path, { method, body })).toBe(true));
  test.each([
    ['PATCH', T, { status: 'completed', title: 'x' }],
    ['PATCH', T, { title: 'x' }],
    ['PATCH', `${T}/roles`, { verifierPrincipalId: 'v' }],
    ['POST', `${T}/stream`, { content: 'x', eventType: 'guidance' }],
  ])('not a Verifier act %s %s %j', (method, path, body) => expect(isVerifierRouteAct(path, { method, body })).toBe(false));
  test('a mixed Shepherd PATCH body is not shaped', () => {
    expect(isShepherdTaskPatch({ effort: 'high', priority: 'urgent' })).toBe(false);
  });
});

describe('the route stage asks the request, and fails closed without it', () => {
  test('a role scope satisfies tasks:write only for its own act', () => {
    const shepherd = actor(['tasks:read', 'tasks:shepherd']);
    const verifier = actor(['tasks:read', 'tasks:verify']);
    const route = (who: AuthorizationActor, path: string, method?: string, body?: unknown) =>
      authorizationService.authorizeRoute(who, 'tasks:write', path, method ? { method, body } : undefined).allowed;
    expect(route(shepherd, T, 'PATCH', { effort: 'high' })).toBe(true);
    expect(route(shepherd, T, 'PATCH', { title: 'x' })).toBe(false);
    expect(route(shepherd, T)).toBe(false);
    expect(route(shepherd, `${T}/stream`, 'POST', { content: 'x', metadata: { kind: 'guidance' }, eventType: 'review.verdict' })).toBe(false);
    expect(route(verifier, T, 'PATCH', { status: 'completed' })).toBe(true);
    expect(route(verifier, T, 'PATCH', { priority: 'urgent' })).toBe(false);
    expect(route(verifier, `${T}/roles`, 'PATCH', { verifierPrincipalId: 'v' })).toBe(false);
    expect(route(actor(['tasks:read']), T, 'PATCH', { effort: 'high' })).toBe(false);
  });
});
