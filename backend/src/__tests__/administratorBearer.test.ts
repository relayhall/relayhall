/**
 * The administrator bearer (the knowledge-source administration amendment,
 * section 3, ratified by owner ruling E612): the predicate alone, over an
 * injected live chain, so every condition is measured on its own.
 *
 *   admits  an administrator Account's own credential (K-C13), its Main
 *           Connector, a Connector holding services:admin (K-C4), for every
 *           role of ROLE_ACT_ISSUER_ROLES (admin, operator, orchestrator);
 *   refuses an Agent (whatever it holds), a Connector of a non-administrator
 *           Account (Main or not), a demoted Account, a withdrawn Main, a
 *           disabled or legacy link, a Task-bound Connector, a parentless
 *           service principal, a credential without services:read, a login
 *           session and every other machine credential, and any chain that
 *           cannot be read.
 *
 * The live suite (knowledgeAdministratorBearerLive) proves the same matrix
 * through the real ingress, the real chain and the real Main appointment.
 */
import {
  administratorBearerOf, administratorBearerRefusal, ADMINISTRATOR_ROLES, KNOWLEDGE_SOURCE_ADMINISTRATION_ACT,
  ROLE_ACT_ISSUER_ROLES, type AdministratorBearerDeps, type AdministratorBearerLink,
} from '../utils/administratorSession';
import { controllerAccount } from '../services/AccountControlService';

const ACCOUNT = 'aaaaaaaa-0000-4000-8000-00000000000a';
const CONNECTOR = 'cccccccc-0000-4000-8000-00000000000c';
const INNER = 'dddddddd-0000-4000-8000-00000000000d';
const AGENT = 'eeeeeeee-0000-4000-8000-00000000000e';
const TASK = 'ffffffff-0000-4000-8000-00000000000f';

const accountLink = (role: string | null, extra: Partial<AdministratorBearerLink> = {}): AdministratorBearerLink => ({
  principalId: ACCOUNT, kind: 'human', role, status: 'active', parentPrincipalId: null, boundTaskId: null,
  legacyIdentity: false, ownerControlAccountId: null, ...extra,
});
const connectorLink = (extra: Partial<AdministratorBearerLink> = {}): AdministratorBearerLink => ({
  principalId: CONNECTOR, kind: 'service', role: null, status: 'active', parentPrincipalId: ACCOUNT, boundTaskId: null,
  legacyIdentity: false, ownerControlAccountId: null, ...extra,
});
const agentLink = (extra: Partial<AdministratorBearerLink> = {}): AdministratorBearerLink => ({
  principalId: AGENT, kind: 'agent', role: null, status: 'active', parentPrincipalId: CONNECTOR, boundTaskId: TASK,
  legacyIdentity: false, ownerControlAccountId: null, ...extra,
});

/** The store as the predicate reads it: the chain given, and the ONE Main predicate of the codebase. */
function storeOf(links: AdministratorBearerLink[] | Error, alive = true): AdministratorBearerDeps & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    resolveChain: async (principalId: string) => {
      reads.push(principalId);
      if (links instanceof Error) throw links;
      return { alive, links };
    },
    mainAccountOf: (chain) => controllerAccount(chain as never),
  };
}

/** The request as the ingress leaves it for each principal shape. */
const accountRequest = (role: string, scopes: string[] = ['services:read']) => ({
  authMethod: 'principal_api_key', scopes,
  principal: { id: ACCOUNT, kind: 'human', status: 'active', parentPrincipalId: null, boundTaskId: null, legacyIdentity: false, role },
});
const connectorRequest = (accountRole: string | null, scopes: string[] = ['services:read']) => ({
  authMethod: 'principal_api_key', scopes,
  principal: { id: CONNECTOR, kind: 'service', status: 'active', parentPrincipalId: ACCOUNT, boundTaskId: null, legacyIdentity: false, role: null },
  delegationLinks: [{ kind: 'service', role: null }, { kind: 'human', role: accountRole }],
});
const agentRequest = (accountRole: string, scopes: string[]) => ({
  authMethod: 'principal_api_key', scopes,
  principal: { id: AGENT, kind: 'agent', status: 'active', parentPrincipalId: CONNECTOR, boundTaskId: TASK, legacyIdentity: false, role: null },
  delegationLinks: [{ kind: 'agent', role: null }, { kind: 'service', role: null }, { kind: 'human', role: accountRole }],
});

const MAIN = (role: string) => [connectorLink({ ownerControlAccountId: ACCOUNT }), accountLink(role)];
const PLAIN = (role: string) => [connectorLink(), accountLink(role)];

describe('the role set is the session set, not the first-run set', () => {
  it('admits exactly admin, operator and orchestrator', () => {
    expect([...ROLE_ACT_ISSUER_ROLES].sort()).toEqual(['admin', 'operator', 'orchestrator']);
    // orchestrator is in the session set but NOT the first-run detector's: the bearer test follows the session set.
    expect(ADMINISTRATOR_ROLES).not.toContain('orchestrator');
  });
});

describe('(pass) who is an administrator bearer', () => {
  it.each(['admin', 'operator', 'orchestrator'])("an %s Account's own credential holding services:read (K-C13)", async (role) => {
    const store = storeOf([accountLink(role)]);
    expect(await administratorBearerOf(accountRequest(role), store)).toEqual({ ok: true, accountId: ACCOUNT, via: 'account' });
    expect(store.reads).toEqual([ACCOUNT]);
  });

  it.each(['admin', 'operator', 'orchestrator'])("an %s Account's appointed Main Connector (K-C4)", async (role) => {
    expect(await administratorBearerOf(connectorRequest(role), storeOf(MAIN(role))))
      .toEqual({ ok: true, accountId: ACCOUNT, via: 'main' });
  });

  it.each(['admin', 'operator', 'orchestrator'])("an %s Account's Connector whose effective scopes carry services:admin (K-C4)", async (role) => {
    expect(await administratorBearerOf(connectorRequest(role, ['services:read', 'services:admin']), storeOf(PLAIN(role))))
      .toEqual({ ok: true, accountId: ACCOUNT, via: 'services-admin' });
  });

  it('an Account credential holding the root sentinel passes the route-ceiling condition', async () => {
    expect((await administratorBearerOf(accountRequest('admin', ['root']), storeOf([accountLink('admin')]))).ok).toBe(true);
  });

  it("a services:admin Connector under an administrator's Connector (every link a Connector)", async () => {
    const links = [
      { ...connectorLink(), principalId: INNER, parentPrincipalId: CONNECTOR },
      connectorLink(), accountLink('admin'),
    ];
    const request = { ...connectorRequest('admin', ['services:read', 'services:admin']),
      principal: { ...connectorRequest('admin').principal, id: INNER, parentPrincipalId: CONNECTOR },
      delegationLinks: [{ kind: 'service', role: null }, { kind: 'service', role: null }, { kind: 'human', role: 'admin' }] };
    expect(await administratorBearerOf(request, storeOf(links))).toEqual({ ok: true, accountId: ACCOUNT, via: 'services-admin' });
  });
});

describe('(refuse) who is never an administrator bearer', () => {
  it.each(['user', 'editor', 'viewer', 'reviewer', 'qa', 'agent', 'service'])(
    "a %s Account: its own credential, its Main and its services:admin Connector are all refused", async (role) => {
      expect((await administratorBearerOf(accountRequest(role), storeOf([accountLink(role)]))).ok).toBe(false);
      expect((await administratorBearerOf(connectorRequest(role), storeOf(MAIN(role)))).ok).toBe(false);
      expect((await administratorBearerOf(connectorRequest(role, ['services:read', 'services:admin']), storeOf(PLAIN(role)))).ok).toBe(false);
      // The live chain decides even when the request claims an administrator.
      expect((await administratorBearerOf(accountRequest('admin'), storeOf([accountLink(role)]))).ok).toBe(false);
      expect((await administratorBearerOf(connectorRequest('admin'), storeOf(MAIN(role)))).ok).toBe(false);
    });

  it('does not read the store for a caller whose request already shows a non-administrator chain root (a shortcut)', async () => {
    for (const request of [accountRequest('user'), connectorRequest('user', ['services:read', 'services:admin']), connectorRequest(null)]) {
      const store = storeOf(MAIN('admin'));
      expect((await administratorBearerOf(request, store)).ok).toBe(false);
      expect(store.reads).toEqual([]);
    }
  });

  it("an administrator's Connector that is neither its Main nor holds services:admin", async () => {
    expect(await administratorBearerOf(connectorRequest('admin', ['services:read', 'services:write', 'principals:read']), storeOf(PLAIN('admin'))))
      .toEqual({ ok: false, reason: 'neither the Main Connector nor a services:admin Connector' });
  });

  it('an Agent of an administrator, whatever its scopes say and even under its Main Connector', async () => {
    const store = storeOf([agentLink(), connectorLink({ ownerControlAccountId: ACCOUNT }), accountLink('admin')]);
    for (const scopes of [['services:read'], ['services:read', 'services:admin'], ['root']]) {
      expect(await administratorBearerOf(agentRequest('admin', scopes), store)).toEqual({ ok: false, reason: 'not a Connector chain' });
    }
  });

  it('an Agent link anywhere in the live chain refuses, even when the request claims a Connector', async () => {
    const lying = [agentLink({ principalId: CONNECTOR, parentPrincipalId: ACCOUNT, boundTaskId: null }), accountLink('admin')];
    expect((await administratorBearerOf(connectorRequest('admin', ['services:read', 'services:admin']), storeOf(lying))).ok).toBe(false);
  });

  it('a demoted Account: the live chain decides, not the role the request was authenticated with', async () => {
    expect((await administratorBearerOf(accountRequest('admin'), storeOf([accountLink('user')]))).ok).toBe(false);
    expect((await administratorBearerOf(connectorRequest('admin'), storeOf(MAIN('user')))).ok).toBe(false);
    expect((await administratorBearerOf(connectorRequest('admin', ['services:read', 'services:admin']), storeOf(PLAIN('user')))).ok).toBe(false);
  });

  it('a withdrawn Main appointment (the Main revoked): the live chain decides', async () => {
    expect(await administratorBearerOf(connectorRequest('admin'), storeOf(PLAIN('admin'))))
      .toEqual({ ok: false, reason: 'neither the Main Connector nor a services:admin Connector' });
    // An appointment naming another Account is not one either.
    const other = [connectorLink({ ownerControlAccountId: 'bbbbbbbb-0000-4000-8000-00000000000b' }), accountLink('admin')];
    expect((await administratorBearerOf(connectorRequest('admin'), storeOf(other))).ok).toBe(false);
  });

  it('a disabled link: on the services:admin path, an Account credential and a Main', async () => {
    // On the services:admin path, which no Main predicate re-checks: the link test alone decides.
    const sadmin = connectorRequest('admin', ['services:read', 'services:admin']);
    expect(await administratorBearerOf(sadmin, storeOf([connectorLink(), accountLink('admin', { status: 'disabled' })])))
      .toEqual({ ok: false, reason: 'a link is legacy or not active' });
    expect(await administratorBearerOf(accountRequest('admin'), storeOf([accountLink('admin', { status: 'disabled' })])))
      .toEqual({ ok: false, reason: 'a link is legacy or not active' });
    expect((await administratorBearerOf(connectorRequest('admin'), storeOf([connectorLink({ ownerControlAccountId: ACCOUNT }), accountLink('admin', { status: 'disabled' })]))).ok).toBe(false);
  });

  it('a legacy link: on the services:admin path, an Account credential and a Main', async () => {
    const sadmin = connectorRequest('admin', ['services:read', 'services:admin']);
    expect(await administratorBearerOf(sadmin, storeOf([connectorLink({ legacyIdentity: true }), accountLink('admin')])))
      .toEqual({ ok: false, reason: 'a link is legacy or not active' });
    expect(await administratorBearerOf(accountRequest('admin'), storeOf([accountLink('admin', { legacyIdentity: true })])))
      .toEqual({ ok: false, reason: 'a link is legacy or not active' });
    expect((await administratorBearerOf(connectorRequest('admin'), storeOf([connectorLink({ ownerControlAccountId: ACCOUNT, legacyIdentity: true }), accountLink('admin')]))).ok).toBe(false);
  });

  it('a chain the store reports not alive, or empty', async () => {
    expect(await administratorBearerOf(connectorRequest('admin'), storeOf(MAIN('admin'), false)))
      .toEqual({ ok: false, reason: 'the chain is not alive' });
    expect((await administratorBearerOf(accountRequest('admin'), storeOf([]))).ok).toBe(false);
  });

  it('a chain that cannot be read', async () => {
    expect(await administratorBearerOf(connectorRequest('admin'), storeOf(new Error('evaluator down'))))
      .toEqual({ ok: false, reason: 'the chain could not be read' });
  });

  it('a chain whose acting link is not the presented principal', async () => {
    expect((await administratorBearerOf(accountRequest('admin'), storeOf([{ ...accountLink('admin'), principalId: CONNECTOR }]))).ok).toBe(false);
  });

  it('a Connector the live chain shows bound to a Task', async () => {
    expect(await administratorBearerOf(connectorRequest('admin', ['services:read', 'services:admin']),
      storeOf([connectorLink({ boundTaskId: TASK }), accountLink('admin')]))).toEqual({ ok: false, reason: 'not a Connector chain' });
  });

  it('a chain whose links are not parent to child', async () => {
    const broken = [connectorLink({ parentPrincipalId: INNER, ownerControlAccountId: ACCOUNT }), accountLink('admin')];
    expect(await administratorBearerOf(connectorRequest('admin', ['services:read', 'services:admin']), storeOf(broken)))
      .toEqual({ ok: false, reason: 'not a Connector chain' });
  });

  it('a parentless SERVICE principal holding an administrator role, and a non-human chain root', async () => {
    const service = { ...accountRequest('admin'), principal: { ...accountRequest('admin').principal, kind: 'service' } };
    expect((await administratorBearerOf(service, storeOf([accountLink('admin', { kind: 'service' })]))).ok).toBe(false);
    expect((await administratorBearerOf(connectorRequest('admin'), storeOf([connectorLink({ ownerControlAccountId: ACCOUNT }), accountLink('admin', { kind: 'service' })]))).ok).toBe(false);
    // On the services:admin path the chain-root test alone decides; and an Account credential whose row is not a person.
    expect(await administratorBearerOf(connectorRequest('admin', ['services:read', 'services:admin']), storeOf([connectorLink(), accountLink('admin', { kind: 'service' })])))
      .toEqual({ ok: false, reason: 'the chain-root Account is not an active administrator Account' });
    expect(await administratorBearerOf(accountRequest('admin'), storeOf([accountLink('admin', { kind: 'service' })])))
      .toEqual({ ok: false, reason: 'the chain-root Account is not an active administrator Account' });
  });

  it('a credential without services:read (the route ceiling), whoever holds it', async () => {
    const store = storeOf([accountLink('admin')]);
    expect(await administratorBearerOf(accountRequest('admin', ['tasks:read', 'services:admin']), store)).toEqual({ ok: false, reason: 'no services:read' });
    expect(store.reads).toEqual([]);
  });

  it('a login session, the legacy API key and the reports key are never bearers here', async () => {
    for (const authMethod of ['session', 'dashboard_jwt', 'legacy_api_key', 'reports_read_key', undefined]) {
      const store = storeOf([accountLink('admin')]);
      expect((await administratorBearerOf({ ...accountRequest('admin', ['root']), authMethod }, store)).ok).toBe(false);
      expect(store.reads).toEqual([]);
    }
  });

  it('an inactive presented principal', async () => {
    const store = storeOf([accountLink('admin')]);
    expect((await administratorBearerOf({ ...accountRequest('admin'), principal: { ...accountRequest('admin').principal, status: 'disabled' } }, store)).ok).toBe(false);
    expect(store.reads).toEqual([]);
  });

  it('a legacy presented principal', async () => {
    const store = storeOf([accountLink('admin')]);
    expect((await administratorBearerOf({ ...accountRequest('admin'), principal: { ...accountRequest('admin').principal, legacyIdentity: true } }, store)).ok).toBe(false);
    expect(store.reads).toEqual([]);
  });

  it('no presented principal', async () => {
    const store = storeOf([accountLink('admin')]);
    expect((await administratorBearerOf({ ...accountRequest('admin'), principal: undefined }, store)).ok).toBe(false);
    expect(store.reads).toEqual([]);
  });
});

describe('the refusal keeps the act code and names who may read', () => {
  it("answers the act's own session code, unchanged, and never says bearers never read it", () => {
    const refusal = administratorBearerRefusal(KNOWLEDGE_SOURCE_ADMINISTRATION_ACT, 'The list');
    expect(refusal).toMatchObject({ ok: false, status: 403, code: 'KNOWLEDGE_SOURCE_ADMINISTRATION_REQUIRES_SESSION' });
    expect(refusal.message).toMatch(/Main Connector/);
    expect(refusal.message).toMatch(/services:admin/);
    expect(refusal.message).toMatch(/An Agent never reads it/);
    expect(refusal.message).not.toMatch(/Bearer credentials never/);
  });
});
