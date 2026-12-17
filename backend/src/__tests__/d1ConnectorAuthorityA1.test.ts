/**
 * D1 - Connector authority: Option A1 (card 33329326, owner ruling E744).
 *
 * Mocked & static unit verification covering all 6 verbatim E744 conditions:
 *   (1) OAuth default (`OAuthAuthorizationService.ts` `objects: []`) is untouched;
 *   (2) Warrant-attachment R3 (`AccessVehicleService.attachWarrant`) evaluates
 *       delegation-chain authority (`AgentMintService.assertObjectAuthorityCovers`)
 *       for parented, non-legacy principals while preserving raw inventory checks
 *       for parentless and legacy assigners;
 *   (3) Stopping creator grants and refusing manual object grants (`422
 *       CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED`) apply ONLY to parented,
 *       non-legacy principals -- parentless human/service Accounts and legacy
 *       principals retain their existing behaviour;
 *   (4) When a parented, non-legacy Connector or Agent creates a Project, Task,
 *       or Report, its creator grant goes ONLY to `sponsor.principalId` (the
 *       owning Account), never to the Connector or Agent;
 *   (5) `AuthorizationService.sqlCondition` emits `capSql` directly on parented,
 *       non-legacy links without dead `authorityCore(link.principalId)`
 *       subqueries, while keeping `roleGrantSql` (`AZ-A10`) and legacy `!chain`;
 *   (6) `GrantEffectService.probesFor` marks `bypassed = true` for parented,
 *       non-legacy principals without deleting any existing grant rows.
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  AuthorizationService,
  type AuthorizationActor,
  type DelegationActorLink,
} from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';
import {
  GrantService,
  GrantError,
  CONNECTOR_GRANTEE_MESSAGE,
} from '../services/GrantService';
import { GrantEffectService } from '../services/GrantEffectService';
import { accessVehicleService, AssignmentAccessError } from '../services/AccessVehicleService';
import { agentMintService, AgentMintError } from '../services/AgentMintService';
import { accessProfileService } from '../services/AccessProfileService';
import { delegationService } from '../services/DelegationService';
import { principalService } from '../services/PrincipalService';
import { auditService } from '../services/AuditService';
import { feedEventService } from '../services/FeedEventService';
import { pool } from '../db/connection';

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTOR_ID = '22222222-2222-4222-8222-222222222222';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const SERVICE_ACCOUNT_ID = '44444444-4444-4444-8444-444444444444';
const LEGACY_ID = '55555555-5555-4555-8555-555555555555';
const OBJECT_ID = '66666666-6666-4666-8666-666666666666';
const WARRANT_ID = '77777777-7777-4777-8777-777777777777';
const PROFILE_ID = '88888888-8888-4888-8888-888888888888';
const VERSION_ID = '99999999-9999-4999-8999-999999999999';
const CREDENTIAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** Condition 6's two patterns, unchanged since they were written. */
const GRANTS_MUTATION_DIRECT = /\b(?:DELETE\s+FROM|UPDATE|TRUNCATE|DROP\s+TABLE)\s+(?:public\.)?grants\b/i;
const GRANTS_MUTATION_ANYWHERE = /\b(DELETE\s+FROM|UPDATE|TRUNCATE|DROP\s+TABLE)\b[^;]*\bgrants\b/i;

/**
 * CONDITION 6'S ONE EXEMPTION, BY EXACT NAME AND EXACT TEXT (card 94e78d19,
 * ADM-S3; review R1 B1 and R2 B2).
 *
 * Both patterns run on the RAW migration text, exactly as before this card.
 * The "anywhere" pattern reads `grants` anywhere after an UPDATE, so migration
 * 205's statement that moves the `settings.access-grants` catalogue row (the
 * key is a quoted literal; the table is access_surfaces) reads as a grants
 * write. That ONE statement, in that ONE file, is removed before the patterns
 * run — matched as the whole statement's exact text and its sha256, never as
 * a pattern. Two lexers tried before this were each shown to disagree with
 * PostgreSQL's (rounds 1 and 2), and each disagreement hid a real write; with
 * no lexer, no SQL construct can hide one.
 *
 * Fail closed: the exempt text in any OTHER file is not exempt; in 205 it must
 * appear exactly once, or 205 is reported as naming a grants write. 148 holds
 * a statement of the same shape but is below Condition 6's > 196 range, so it
 * needs no exemption.
 */
const CONDITION_6_EXEMPT_FILE = '205_admin_area_menu_paths.sql';
const CONDITION_6_EXEMPT_STATEMENT = "UPDATE access_surfaces SET menu_path = '/admin/access'\n"
  + " WHERE key = 'settings.access-grants' AND menu_path = '/settings/access'\n"
  + "   AND origin = 'core' AND retired_at IS NULL;";
const CONDITION_6_EXEMPT_SHA256 = '71b2497772b79808358a0e26bab1018fa8f28cffccfa6f7ec180350a89bffdf7';
const CONDITION_6_246_TRIGGER_FILE = '246_board_publication_pilot.sql';
const CONDITION_6_246_TRIGGER_STATEMENT = "CREATE TRIGGER trg_bp_authz_grants\n"
  + "  AFTER INSERT OR UPDATE OR DELETE ON grants\n"
  + "  FOR EACH STATEMENT EXECUTE FUNCTION bump_board_publication_authz_generation();";
const CONDITION_6_246_TRIGGER_SHA256 = '6b236adfe8c0ee0d90429a3ad3008e36ea1341e956018a180ecc5950980a07c4';

/** Condition 6 on one migration file: the two unchanged patterns on its raw text, minus the exact reviewed exemptions. */
function namesGrantsMutation(file: string, sql: string): boolean {
  let text = sql;
  if (file === CONDITION_6_EXEMPT_FILE) {
    if (text.split(CONDITION_6_EXEMPT_STATEMENT).length !== 2) return true;
    text = text.replace(CONDITION_6_EXEMPT_STATEMENT, '');
  }
  if (file === CONDITION_6_246_TRIGGER_FILE) {
    if (text.split(CONDITION_6_246_TRIGGER_STATEMENT).length !== 2) return true;
    text = text.replace(CONDITION_6_246_TRIGGER_STATEMENT, '');
  }
  return GRANTS_MUTATION_DIRECT.test(text) || GRANTS_MUTATION_ANYWHERE.test(text);
}

function makeLink(overrides: Partial<DelegationActorLink> & { principalId: string }): DelegationActorLink {
  return {
    kind: 'service',
    role: null,
    parentPrincipalId: null,
    boundTaskId: null,
    legacyIdentity: false,
    ownExpression: { scopes: 'parent', objects: 'parent' },
    ...overrides,
  };
}

describe('D1 Option A1 (E744) -- Condition (1): OAuth default objects: [] is untouched', () => {
  it('keeps objects: [] at both insert and re-consent sites in OAuthAuthorizationService.ts', () => {
    const oauthSource = fs.readFileSync(
      path.join(__dirname, '..', 'services', 'OAuthAuthorizationService.ts'),
      'utf8',
    );
    const emptyObjectsMatches = oauthSource.match(/objects:\s*\[\]/g) ?? [];
    expect(emptyObjectsMatches.length).toBeGreaterThanOrEqual(2);
    expect(oauthSource).not.toMatch(/scopes:\s*granted,\s*objects:\s*'parent'/);
  });
});

describe('D1 Option A1 (E744) -- AuthorizationService.sqlCondition Connector link simplification', () => {
  const authz = new AuthorizationService();
  const taskShape = authorizationRepository.sqlResource('task').resource;

  it('emits capSql directly for parented non-legacy Connectors without dead Connector grant subqueries', () => {
    const adminConnector: AuthorizationActor = {
      principalId: CONNECTOR_ID,
      handle: 'conn-admin',
      role: 'agent',
      scopes: ['tasks:read', 'tasks:write'],
      authenticated: true,
      delegation: {
        links: [
          makeLink({ principalId: CONNECTOR_ID, parentPrincipalId: ACCOUNT_ID }),
          makeLink({ principalId: ACCOUNT_ID, kind: 'human', role: 'admin', ownExpression: null }),
        ],
      },
    };
    const decision = authz.sqlCondition(adminConnector, 'read', taskShape);
    expect(decision.sql).toContain('(TRUE AND TRUE)');
    expect(decision.sql).not.toContain('FROM grants g');
    expect(decision.params).not.toContain(ACCOUNT_ID);

    // Narrowing own_expression.objects on the Connector still caps the admin Account side.
    const cappedConnector: AuthorizationActor = {
      ...adminConnector,
      delegation: {
        links: [
          makeLink({
            principalId: CONNECTOR_ID,
            parentPrincipalId: ACCOUNT_ID,
            ownExpression: {
              scopes: 'parent',
              objects: [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [OBJECT_ID], verbs: ['read'] }],
            },
          }),
          makeLink({ principalId: ACCOUNT_ID, kind: 'human', role: 'admin', ownExpression: null }),
        ],
      },
    };
    const cappedDecision = authz.sqlCondition(cappedConnector, 'read', taskShape);
    expect(cappedDecision.sql).toContain('AND TRUE)');
    expect(cappedDecision.sql).toContain('= ANY(');
    expect(cappedDecision.params).toContainEqual([OBJECT_ID]);
  });

  it('keeps roleGrantSql on the non-admin Account side (AZ-A10) and keeps !chain for legacy principals', () => {
    const userConnector: AuthorizationActor = {
      principalId: CONNECTOR_ID,
      handle: 'conn-user',
      role: 'agent',
      scopes: ['tasks:read'],
      authenticated: true,
      delegation: {
        links: [
          makeLink({ principalId: CONNECTOR_ID, parentPrincipalId: ACCOUNT_ID }),
          makeLink({ principalId: ACCOUNT_ID, kind: 'human', role: 'user', ownExpression: null }),
        ],
      },
    };
    const userDecision = authz.sqlCondition(userConnector, 'read', taskShape, 1, { includeSources: true });
    expect((userDecision.sources ?? []).map((s) => s.basis)).toContain('role-grant');
    expect(userDecision.sql).toContain("role_link.vehicle_kind = 'role'");

    const legacyConnector: AuthorizationActor = {
      ...userConnector,
      principalId: LEGACY_ID,
      delegation: {
        links: [
          makeLink({ principalId: LEGACY_ID, parentPrincipalId: ACCOUNT_ID, legacyIdentity: true }),
          makeLink({ principalId: ACCOUNT_ID, kind: 'human', role: 'user', ownExpression: null }),
        ],
      },
    };
    const legacyDecision = authz.sqlCondition(legacyConnector, 'read', taskShape);
    expect(legacyDecision.params).toContain(LEGACY_ID);
    expect(legacyDecision.params).not.toContain(ACCOUNT_ID);
  });
});

describe('D1 Option A1 (E744) -- Condition (2): AccessVehicleService.attachWarrant R3 chain check', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const ASSIGNEE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  function makeVehicleClient() {
    const rules = [{ resource_type: 'task', selector_form: 'exact', selector_ids: [OBJECT_ID], verbs: ['read', 'write'] }];
    return {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('pg_try_advisory_xact_lock')) {
          return { rows: [{ locked: true }] };
        }
        if (sql.includes('FROM services WHERE id')) {
          return { rows: [{ principal_id: ASSIGNEE_ID, kind: 'connector', status: 'published' }] };
        }
        if (sql.includes('SELECT * FROM warrants WHERE id')) {
          return {
            rows: [{
              id: WARRANT_ID,
              status: 'active',
              expires_at: null,
              holder_principal_id: ASSIGNEE_ID,
              ceiling_profile_version_id: VERSION_ID,
            }],
          };
        }
        if (sql.includes('FROM warrant_anchors')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (sql.includes('FROM access_profile_versions v')) {
          return { rows: [{ profile_id: PROFILE_ID, published_version_id: VERSION_ID }] };
        }
        if (sql.includes('FROM access_profile_rules')) {
          return { rows: rules };
        }
        if (sql.includes('FROM access_profile_assignments')) {
          return { rows: [{ id: 'apa-1' }] };
        }
        if (sql.includes('FROM access_vehicle_links')) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
    };
  }

  it('admits a parented non-legacy Connector under an admin Account via assertObjectAuthorityCovers without reading raw Connector effectiveAccess', async () => {
    const client = makeVehicleClient();
    const connectorChain = {
      alive: true,
      deadReason: null,
      root: { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      links: [
        { principalId: ASSIGNEE_ID, kind: 'service', role: null, status: 'active', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' }, liveCredentialCount: 1 },
        { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      ],
    };
    jest.spyOn(delegationService, 'resolveChain').mockResolvedValue(connectorChain as any);
    const coversSpy = jest.spyOn(agentMintService, 'assertObjectAuthorityCovers').mockResolvedValue(undefined);
    const effectiveSpy = jest.spyOn(accessProfileService, 'effectiveAccess');
    jest.spyOn(authorizationRepository, 'authorizedIds').mockResolvedValue(new Set([OBJECT_ID]));
    jest.spyOn(auditService, 'record').mockResolvedValue(undefined as any);

    const assigner: AuthorizationActor = {
      principalId: CONNECTOR_ID,
      handle: 'conn-admin',
      role: 'agent',
      scopes: ['tasks:write', 'services:invoke'],
      authenticated: true,
      delegation: { links: connectorChain.links as any },
    };

    const result = await accessVehicleService.attach(client as any, {
      taskId: OBJECT_ID,
      serviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      warrantId: WARRANT_ID,
      actor: { principalId: CONNECTOR_ID, handle: 'conn-admin', authMethod: 'principal_api_key' },
      assigner,
    });

    expect(result.vehicleKind).toBe('warrant');
    expect(coversSpy).toHaveBeenCalledWith(
      CONNECTOR_ID,
      [{ resourceType: 'task', selectorForm: 'exact', selectorIds: [OBJECT_ID], verbs: ['read', 'write'] }],
      client,
    );
    expect(effectiveSpy).not.toHaveBeenCalled();
  });

  it('maps MINT_EXCEEDS_REQUESTER on a restricted Connector to 403 ACCESS_EXCEEDS_ASSIGNER on warrantId', async () => {
    const client = makeVehicleClient();
    const assigneeChain = {
      alive: true,
      deadReason: null,
      root: { principalId: ACCOUNT_ID, kind: 'human', role: 'user', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      links: [
        { principalId: ASSIGNEE_ID, kind: 'service', role: null, status: 'active', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' }, liveCredentialCount: 1 },
        { principalId: ACCOUNT_ID, kind: 'human', role: 'user', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      ],
    };
    const connectorChain = {
      alive: true,
      deadReason: null,
      root: { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      links: [
        { principalId: CONNECTOR_ID, kind: 'service', role: null, status: 'active', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: [] }, liveCredentialCount: 1 },
        { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      ],
    };
    jest.spyOn(delegationService, 'resolveChain').mockImplementation(async (id: string) => (id === ASSIGNEE_ID ? assigneeChain : connectorChain) as any);
    jest.spyOn(agentMintService, 'assertObjectAuthorityCovers').mockRejectedValue(
      new AgentMintError(403, 'MINT_EXCEEDS_REQUESTER', 'own() cap excludes task'),
    );

    const assigner: AuthorizationActor = {
      principalId: CONNECTOR_ID,
      handle: 'conn-restricted',
      role: 'agent',
      scopes: ['tasks:write', 'services:invoke'],
      authenticated: true,
      delegation: { links: connectorChain.links as any },
    };

    await expect(
      accessVehicleService.attach(client as any, {
        taskId: OBJECT_ID,
        serviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        warrantId: WARRANT_ID,
        actor: { principalId: CONNECTOR_ID, handle: 'conn-restricted', authMethod: 'principal_api_key' },
        assigner,
      }),
    ).rejects.toMatchObject({
      name: AssignmentAccessError.name,
      status: 403,
      code: 'ACCESS_EXCEEDS_ASSIGNER',
      field: 'warrantId',
    });
  });

  it('refuses 403 ACCESS_EXCEEDS_ASSIGNER when the parented non-legacy assigner delegation chain is dead, even on an empty ceiling', async () => {
    const emptyRulesClient = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }] };
        if (sql.includes('FROM services WHERE id')) return { rows: [{ principal_id: ASSIGNEE_ID, kind: 'connector', status: 'published' }] };
        if (sql.includes('SELECT * FROM warrants WHERE id')) {
          return { rows: [{ id: WARRANT_ID, status: 'active', expires_at: null, holder_principal_id: ASSIGNEE_ID, ceiling_profile_version_id: VERSION_ID }] };
        }
        if (sql.includes('FROM warrant_anchors')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('FROM access_profile_versions v')) return { rows: [{ profile_id: PROFILE_ID, published_version_id: VERSION_ID }] };
        if (sql.includes('FROM access_profile_rules')) return { rows: [] };
        return { rows: [] };
      }),
    };
    const assigneeChain = {
      alive: true,
      deadReason: null,
      root: { principalId: ACCOUNT_ID, kind: 'human', role: 'user', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      links: [
        { principalId: ASSIGNEE_ID, kind: 'service', role: null, status: 'active', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' }, liveCredentialCount: 1 },
        { principalId: ACCOUNT_ID, kind: 'human', role: 'user', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      ],
    };
    const deadAssignerChain = {
      alive: false,
      deadReason: 'parent_inactive',
      root: { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', status: 'disabled', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      links: [
        { principalId: CONNECTOR_ID, kind: 'service', role: null, status: 'active', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' }, liveCredentialCount: 1 },
        { principalId: ACCOUNT_ID, kind: 'human', role: 'admin', status: 'disabled', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      ],
    };
    jest.spyOn(delegationService, 'resolveChain').mockImplementation(async (id: string) => (id === ASSIGNEE_ID ? assigneeChain : deadAssignerChain) as any);
    const coversSpy = jest.spyOn(agentMintService, 'assertObjectAuthorityCovers');

    await expect(
      accessVehicleService.attach(emptyRulesClient as any, {
        taskId: OBJECT_ID,
        serviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        warrantId: WARRANT_ID,
        actor: { principalId: CONNECTOR_ID, handle: 'conn-dead', authMethod: 'principal_api_key' },
        assigner: {
          principalId: CONNECTOR_ID,
          handle: 'conn-dead',
          role: 'agent',
          scopes: ['tasks:write', 'services:invoke'],
          authenticated: true,
          delegation: { links: deadAssignerChain.links as any },
        },
      }),
    ).rejects.toMatchObject({
      name: AssignmentAccessError.name,
      status: 403,
      code: 'ACCESS_EXCEEDS_ASSIGNER',
      field: 'warrantId',
    });
    expect(coversSpy).not.toHaveBeenCalled();
  });

  it('keeps raw effectiveAccess check for parentless non-admin assigners and legacy assigners', async () => {
    const client = makeVehicleClient();
    const chain = {
      alive: true,
      deadReason: null,
      root: { principalId: ACCOUNT_ID, kind: 'human', role: 'user', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      links: [
        { principalId: ASSIGNEE_ID, kind: 'service', role: null, status: 'active', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' }, liveCredentialCount: 1 },
        { principalId: ACCOUNT_ID, kind: 'human', role: 'user', status: 'active', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null, liveCredentialCount: 0 },
      ],
    };
    jest.spyOn(delegationService, 'resolveChain').mockResolvedValue(chain as any);
    const effectiveSpy = jest.spyOn(accessProfileService, 'effectiveAccess').mockResolvedValue({ grants: [], profiles: [] } as any);
    const coversSpy = jest.spyOn(agentMintService, 'assertObjectAuthorityCovers');

    await expect(
      accessVehicleService.attach(client as any, {
        taskId: OBJECT_ID,
        serviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        warrantId: WARRANT_ID,
        actor: { principalId: ACCOUNT_ID, handle: 'user', authMethod: 'session' },
        assigner: { principalId: ACCOUNT_ID, handle: 'user', role: 'user', scopes: ['tasks:write', 'services:invoke'], authenticated: true, delegation: null },
      }),
    ).rejects.toMatchObject({ status: 403, code: 'ACCESS_EXCEEDS_ASSIGNER' });
    expect(effectiveSpy).toHaveBeenCalledWith(ACCOUNT_ID, client);
    expect(coversSpy).not.toHaveBeenCalled();
  });
});

describe('D1 Option A1 (E744) -- Conditions (3) & (4): GrantService manual refusal and Project/Task/Report creator grants', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('refuses manual grants on parented non-legacy Connectors and Agents (422), accepts parentless human & service Accounts, and preserves 409 LEGACY_FROZEN on legacy rows', async () => {
    const svc = new GrantService();
    const txClient = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO grants')) {
          return {
            rows: [{
              id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              grantee_type: params[0],
              grantee_id: params[1],
              resource_type: params[2],
              resource_id: params[3],
              verb: params[4],
              granted_by_principal_id: params[5],
              expires_at: params[6],
              created_at: '2026-11-18T00:00:00Z',
              origin: 'manual',
            }],
          };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    (jest.spyOn(pool, 'connect') as jest.SpyInstance).mockImplementation(async () => txClient);
    jest.spyOn(auditService, 'record').mockResolvedValue(undefined as any);
    jest.spyOn(feedEventService, 'emit').mockResolvedValue(undefined as any);

    const getById = jest.spyOn(principalService, 'getPrincipalById');

    // Parented non-legacy Connector -> 422 CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED
    getById.mockResolvedValueOnce({
      id: CONNECTOR_ID,
      kind: 'service',
      handle: 'conn',
      status: 'active',
      parentPrincipalId: ACCOUNT_ID,
      legacyIdentity: false,
    } as any);
    await expect(
      svc.create({ granteeId: CONNECTOR_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' }, 'root'),
    ).rejects.toMatchObject({
      name: GrantError.name,
      status: 422,
      code: 'CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED',
      message: CONNECTOR_GRANTEE_MESSAGE,
      field: 'granteeId',
    });

    // Parented non-legacy Agent -> 422 CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED
    getById.mockResolvedValueOnce({
      id: AGENT_ID,
      kind: 'agent',
      handle: 'agent',
      status: 'active',
      parentPrincipalId: CONNECTOR_ID,
      boundTaskId: OBJECT_ID,
      legacyIdentity: false,
    } as any);
    await expect(
      svc.create({ granteeId: AGENT_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' }, 'root'),
    ).rejects.toMatchObject({
      status: 422,
      code: 'CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED',
    });

    // Parentless service Account -> ACCEPTED
    getById.mockResolvedValueOnce({
      id: SERVICE_ACCOUNT_ID,
      kind: 'service',
      handle: 'svc-account',
      status: 'active',
      parentPrincipalId: null,
      legacyIdentity: false,
    } as any);
    const svcGrant = await svc.create(
      { granteeId: SERVICE_ACCOUNT_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' },
      'root',
    );
    expect(svcGrant.granteeId).toBe(SERVICE_ACCOUNT_ID);

    // Parentless human Account -> ACCEPTED
    getById.mockResolvedValueOnce({
      id: ACCOUNT_ID,
      kind: 'human',
      handle: 'human-account',
      status: 'active',
      parentPrincipalId: null,
      legacyIdentity: false,
    } as any);
    const humanGrant = await svc.create(
      { granteeId: ACCOUNT_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' },
      'root',
    );
    expect(humanGrant.granteeId).toBe(ACCOUNT_ID);

    // Legacy service principal -> 409 LEGACY_FROZEN (T37), never 422 CONNECTOR_OBJECT_GRANT_NOT_SUPPORTED
    getById.mockResolvedValueOnce({
      id: LEGACY_ID,
      kind: 'service',
      handle: 'legacy-svc',
      status: 'active',
      parentPrincipalId: ACCOUNT_ID,
      legacyIdentity: true,
    } as any);
    await expect(
      svc.create({ granteeId: LEGACY_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' }, 'root'),
    ).rejects.toMatchObject({
      status: 409,
      code: 'LEGACY_FROZEN',
    });
  });

  it('E744(4): when a parented non-legacy Connector creates a Project, creator grants go ONLY to sponsor.principalId and never to the Connector', async () => {
    const svc = new GrantService();
    const links: any[] = [
      {
        principalId: CONNECTOR_ID,
        kind: 'service',
        role: null,
        status: 'active',
        parentPrincipalId: ACCOUNT_ID,
        boundTaskId: null,
        legacyIdentity: false,
        ownExpression: { scopes: 'parent', objects: 'parent' },
        liveCredentialCount: 1,
      },
      {
        principalId: ACCOUNT_ID,
        kind: 'human',
        role: 'user',
        status: 'active',
        parentPrincipalId: null,
        boundTaskId: null,
        legacyIdentity: false,
        ownExpression: null,
        liveCredentialCount: 0,
      },
    ];
    jest.spyOn(delegationService, 'resolveChain').mockResolvedValue({
      links: JSON.parse(JSON.stringify(links)),
      alive: true,
      deadReason: null,
      root: links[1],
    } as any);
    jest.spyOn(auditService, 'record').mockResolvedValue(undefined as any);
    jest.spyOn(feedEventService, 'emit').mockResolvedValue(undefined as any);
    const createUnlessHeldSpy = jest
      .spyOn(svc, 'createUnlessHeld')
      .mockImplementation(async (_client, input) => ({
        id: `grant-${input.verb}`,
        granteeType: 'principal',
        granteeId: input.granteeId,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        verb: input.verb,
        grantedByPrincipalId: CONNECTOR_ID,
        expiresAt: null,
        createdAt: '2026-11-18T00:00:00Z',
        origin: 'manual',
      }));

    let recordedOwner: string | null = null;
    const client = {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('SELECT id,status,legacy_identity')) {
          return {
            rows: [
              { id: ACCOUNT_ID, status: 'active', legacy_identity: false },
              { id: CONNECTOR_ID, status: 'active', legacy_identity: false },
            ],
          };
        }
        if (sql.includes('SELECT scopes, narrowed_scopes, metadata FROM principal_credentials')) {
          return { rows: [{ scopes: ['projects:read', 'projects:write'] }] };
        }
        if (sql.includes("kind='human'")) {
          return { rows: [{ id: ACCOUNT_ID }] };
        }
        if (sql.includes('UPDATE projects SET owner_principal_id')) {
          recordedOwner = params[1];
          return { rows: [] };
        }
        return { rows: [] };
      }),
    };

    const actor: AuthorizationActor = {
      principalId: CONNECTOR_ID,
      handle: 'conn',
      role: 'agent',
      scopes: ['projects:read', 'projects:write'],
      authenticated: true,
      delegation: { links },
    };
    const audit = {
      principalId: CONNECTOR_ID,
      handle: 'conn',
      authMethod: 'principal_api_key' as const,
      credentialId: CREDENTIAL_ID,
    };

    await svc.createForProjectCreator(client as any, OBJECT_ID, actor, audit);

    expect(recordedOwner).toBe(ACCOUNT_ID);
    expect(createUnlessHeldSpy.mock.calls.map(([, input]) => [input.granteeId, input.verb])).toEqual([
      [ACCOUNT_ID, 'read'],
      [ACCOUNT_ID, 'write'],
    ]);
    expect(createUnlessHeldSpy.mock.calls.some(([, input]) => input.granteeId === CONNECTOR_ID)).toBe(false);
  });
});

describe('D1 Option A1 (E744) -- Condition (6): GrantEffectService bypasses raw inventory on parented non-legacy principals and adds 0 SQL migrations', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('marks containment bypassed for parented non-legacy principals while preserving false for plain Accounts, parentless services, operators, and legacy rows', async () => {
    const effect = new GrantEffectService();
    const resolveSpy = jest.spyOn(delegationService, 'resolveChain');

    const queryFor = (row: any) => ({
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM principals WHERE id')) return { rows: [row] };
        return { rows: [] };
      }),
    });

    // Parented non-legacy Connector -> bypassed: true
    resolveSpy.mockResolvedValueOnce({
      alive: true,
      deadReason: null,
      links: [
        { principalId: CONNECTOR_ID, kind: 'service', role: null, parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: { scopes: 'parent', objects: 'parent' } },
        { principalId: ACCOUNT_ID, kind: 'human', role: 'user', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null },
      ],
    } as any);
    const connectorQ = await effect.questionsFor(
      { granteeType: 'principal', granteeId: CONNECTOR_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' },
      queryFor({ id: CONNECTOR_ID, handle: 'conn', kind: 'service', role: null, parent: ACCOUNT_ID, legacy_identity: false }),
    );
    expect(connectorQ.containment.bypassed).toBe(true);

    // Parented legacy principal -> bypassed: false
    resolveSpy.mockResolvedValueOnce({
      alive: true,
      deadReason: null,
      links: [{ principalId: LEGACY_ID, kind: 'service', role: 'agent', parentPrincipalId: ACCOUNT_ID, boundTaskId: null, boundTaskRole: null, legacyIdentity: true, ownExpression: null }],
    } as any);
    const legacyQ = await effect.questionsFor(
      { granteeType: 'principal', granteeId: LEGACY_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' },
      queryFor({ id: LEGACY_ID, handle: 'legacy', kind: 'service', role: 'agent', parent: ACCOUNT_ID, legacy_identity: true }),
    );
    expect(legacyQ.containment.bypassed).toBe(false);

    // Parentless service Account -> bypassed: false
    resolveSpy.mockResolvedValueOnce({
      alive: true,
      deadReason: null,
      links: [{ principalId: SERVICE_ACCOUNT_ID, kind: 'service', role: 'user', parentPrincipalId: null, boundTaskId: null, boundTaskRole: null, legacyIdentity: false, ownExpression: null }],
    } as any);
    const svcAccountQ = await effect.questionsFor(
      { granteeType: 'principal', granteeId: SERVICE_ACCOUNT_ID, resourceType: 'task', resourceId: OBJECT_ID, verb: 'read' },
      queryFor({ id: SERVICE_ACCOUNT_ID, handle: 'svc', kind: 'service', role: 'user', parent: null, legacy_identity: false }),
    );
    expect(svcAccountQ.containment.bypassed).toBe(false);
  });

  it('adds zero SQL migrations deleting or mutating grants rows (Condition 6)', () => {
    const migrationsDir = path.join(__dirname, '..', 'migrations');
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    // Condition 6: Additive migrations above 196 (197..201, and 203 of card 2bc7b303, which only restates the two
    // retry-contract CHECKs) must add ZERO SQL statements deleting or mutating public.grants rows.
    const above196 = files.filter((f) => Number(f.split('_')[0]) > 196);
    expect(above196).toEqual([
      '197_unified_object_role_grants.sql',
      '198_connector_object_cap_target.sql',
      '199_gateway_core_contract.sql',
      '200_gateway_change_targets.sql',
      // Cards dac2ca71 / 5854f0d6 (E961): session_task_links only; it touches no grants row.
      '201_task_session_telemetry.sql',
      // CodeMap v2 RM-1b (E961(b)): repository columns, sync state, the approvals vocabulary; it touches no grants row.
      '202_codemap_cq2_cq3_contract.sql',
      '203_task_bulk_archive_retry.sql',
      '204_step_up_token_provenance.sql',
      // Card 94e78d19 (ADM-S3, design Q-B A): access_surfaces menu_path and label data only; no grants row.
      '205_admin_area_menu_paths.sql',
      // Card a4ee4a62 (amendment E1006, Part 2): the reports.visibility default and trigger only; no grants row.
      '206_private_report_defaults.sql',
      // F9 Tool Registry Slice 1 (E1053): tool settings, links, and CHECK widenings; touches zero grants rows.
      '207_tool_registry.sql',
      '208_bulk_change_requests.sql',
      // Decision Wake v1.1 (E1058, E1085) - reserved slot 209 (207 and 208 held in RESERVED): feed_events_object_type_check + services.decision_wake_enabled + decision_wake_deliveries; zero grants rows.
      '209_decision_wake.sql',
      '210_telemetry_rollups.sql',
      '211_connector_decision_wake_unflag_retire.sql',
      // Tools Page & Area-Audience Amendment v1.6 (E1127-E1134): area audiences, connector shares, owner settings; touches zero grants rows.
      '212_tools_page_v1_6.sql',
      // E1137 (UI/knowledge RC): board search indexes only; no grants row.
      '213_knowledge_board_search_indexes.sql',
      // Card f069a303 (TRM v1.4, E1113): additive role/profile schema, triggers & server_written; no grants mutation.
      '214_task_role_model.sql',
      '215_f8_messaging_gateway_completion.sql',
      '216_rc_approvals_target_type_union.sql',
      '217_telemetry_model_session_rollups.sql',
      '218_connector_pairing.sql',
      '219_connector_selectability.sql',
      // Card 430db0a2 (CC-1, D-S3 E1384): content consent columns & claim fingerprints; no grants mutation.
      '220_content_consent_records.sql',
      '221_access_map_authority_epoch.sql',
      '222_connector_client_state.sql',
      // ATT-B3 (9b30eb36): knowledge-document Task References + document Project Resources server-side tuples; zero grants rows.
      '223_knowledge_document_attachments.sql',
      // Card bfdb4229 (E1202 S1): additive telemetry_session_days tables only; zero grants mutation.
      '224_telemetry_stats_series.sql',
      '225_task_list_read_indexes.sql',
      '226_execution_choices_and_automation_mark.sql',
      '227_role_profile_unit_inputs.sql',
      '228_execution_setting_change_requests.sql',
      '229_role_profile_warrants.sql',
      // Connector option lifecycle OL-3 (card e8abb985) - reserved slot 230: the Action Center seen mark admits `adjust`.
      '230_action_seen_adjust_kind.sql',
      '231_work_metric_rollups.sql',
      // F7-QUOTA S2 (card 5908f92c) - reserved slot 232 (230-231 held in RESERVED): principal_quota_overrides, warrants.agent_quota, principal.quota.
      '232_principal_quota_overrides.sql',
      // My requests S5 (cards aa3f2a58, 86bdd138; E1425) - reserved slot 233: step_up_tokens.manifest_hash only; no grants row.
      '233_step_up_token_manifest_hash.sql',
      // Runner identity S1 (card 7ad3f3f0) - reserved slot 234 (233 held in RESERVED): invoker provenance, disclosure, connector.invoker_disclosure.
      '234_invoker_provenance_and_disclosure.sql',
      // Connector option lifecycle OL-4 (card e8abb985; D-69, Amendment 1 A1) - reserved slot 235: the closed idempotency
      // operation set gains connector.drift.remap (CHECKs restated from 203); no grants row.
      '235_connector_drift_remap_retry.sql',
      '236_connector_device_names.sql',
      '237_bulk_archive_batch_id.sql',
      '238_skill_attached_files.sql',
      '239_appearance_v2_enterprise.sql',
      '240_appearance_orb_branding.sql',
      '241_drop_dead_notification_tables.sql',
      '242_task_batch_idempotency.sql',
      '243_action_seen_expiry_stale_alerts.sql',
      '244_action_seen_adjust_holders.sql',
      '245_session_cross_channel_links.sql',
      '246_board_publication_pilot.sql',
      '247_task_review_controls.sql',
      '248_task_shepherd_recovery.sql',
      '249_connector_device_bindings.sql',
      '250_model_pricing_and_usage_attribution.sql',
      '251_task_verify_dispatch.sql',
      '252_action_queue_reconciliation.sql',
      '253_connector_agnostic_verify_dispatch.sql',
      '254_auto_task_role_warrants.sql',
      '255_default_worker_role.sql',
      '256_connector_health_notice_dismissals.sql',
      '257_auto_warrant_task_delete_fix.sql',
      '258_plugin_usage_preferences.sql',
      '259_forge_security_alert_intake.sql',
      '260_board_publication_projects.sql',
      '261_forge_alert_min_severity.sql',
      '262_session_events_usage_attribution_backfill_index.sql',
      '263_unified_role_groups_and_default_warrants.sql',
    ]);
    expect(above196.filter((file) => namesGrantsMutation(file, fs.readFileSync(path.join(migrationsDir, file), 'utf8')))).toEqual([]);
  });

  /**
   * THE ORACLE ABOVE, REPAIRED BY NAME (card 94e78d19, ADM-S3; review R1 B1
   * and R2 B2). It reads the raw text with one exact exemption (see
   * `CONDITION_6_EXEMPT_STATEMENT`). These assertions are the evidence that
   * the exemption is exactly one statement in one file, and that every
   * construct the two earlier lexers were blind to is named.
   */
  it('the Condition 6 oracle names every grants write, the constructs two lexers missed included', () => {
    const red: Array<[string, string]> = [
      ['a plain direct write', 'UPDATE grants SET expires_at = NOW();'],
      ['schema-qualified', "UPDATE public.grants SET verb = 'read' WHERE id = $1;"],
      ['delete', "DELETE FROM grants WHERE resource_type = 'surface';"],
      ['truncate', 'TRUNCATE grants;'],
      ['drop', 'DROP TABLE grants;'],
      ['FROM grants', 'UPDATE access_surfaces s SET label = g.verb FROM grants g WHERE g.id = s.id;'],
      ['a quoted identifier', `UPDATE "grants" SET verb = 'read' WHERE verb = 'use';`],
      ['ONLY', "UPDATE ONLY grants SET verb = 'read' WHERE verb = 'use';"],
      ['a commented-out write', "-- UPDATE grants SET verb = 'read';\nSELECT 1;"],
      // Review R1 B1 (fixtures R1_caseA.sql, R1_caseC.sql).
      ['R1 case A: `--` inside an earlier literal', "COMMENT ON TABLE access_surfaces IS 'menu -- data';\nUPDATE grants SET verb = 'read' WHERE verb = 'use';\n"],
      ['R1 case C: an E-string escape', "SELECT E'it\\'s';  UPDATE grants SET verb = 'read';\n"],
      // Review R2 B2 (fixtures N1, N2, N3, S1, D1, D2, E1, C1 under the reviewer's r2 fixtures), byte for byte.
      ['R2 N1: nested block comment', `/* outer /* inner */ don't */\nUPDATE "grants" SET verb = 'read' WHERE verb = 'use';\n`],
      ['R2 N2: nested block comment, FROM grants', "/* outer /* inner */ don't */\nUPDATE access_surfaces s SET label = g.verb FROM grants g WHERE g.id = s.id;\n"],
      ['R2 N3: nested block comment, ONLY', "/* outer /* inner */ don't */\nUPDATE ONLY grants SET verb = 'read' WHERE verb = 'use';\n"],
      ['R2 S1: standard_conforming_strings off', `SET standard_conforming_strings = off;\nSELECT 'a\\' b';\nUPDATE "grants" SET verb = 'read' WHERE verb = 'use';\n`],
      ['R2 D1: a non-ASCII dollar tag', `SELECT $é$ it's $é$;\nUPDATE "grants" SET verb = 'read' WHERE verb = 'use';\n`],
      ['R2 D2: $ after a non-ASCII identifier', `SELECT 1 AS é$a$, 'it $a$ x';\nUPDATE "grants" SET verb = 'read' WHERE verb = 'use';\n`],
      ['R2 E1: E after a non-ASCII identifier letter', `SELECT éE'x\\';\nUPDATE "grants" SET verb = 'read' WHERE verb = 'use';\n`],
      ['R2 C1: a bare-CR comment end', `-- note\rUPDATE "grants" SET verb = 'read' WHERE verb = 'use';\n`],
    ];
    const verdict = ([name, sql]: [string, string]) => [name, namesGrantsMutation('999_synthetic.sql', sql)];
    expect(red.map(verdict)).toEqual(red.map(([name]) => [name, true]));
    // Not vacuous the other way: ordinary SQL that writes no grants row passes.
    expect(namesGrantsMutation('999_synthetic.sql', "UPDATE access_surfaces SET label = 'Agents and warrants' WHERE key = 'settings.access-manager';")).toBe(false);
  });

  it('the exemption is exactly one statement in one file, and fails closed', () => {
    const migrationsDir = path.join(__dirname, '..', 'migrations');
    const real205 = fs.readFileSync(path.join(migrationsDir, CONDITION_6_EXEMPT_FILE), 'utf8');
    // The exempt text is the statement as 205 carries it, byte for byte, once.
    expect(crypto.createHash('sha256').update(CONDITION_6_EXEMPT_STATEMENT).digest('hex')).toBe(CONDITION_6_EXEMPT_SHA256);
    expect(real205.split(CONDITION_6_EXEMPT_STATEMENT).length).toBe(2);
    expect(namesGrantsMutation(CONDITION_6_EXEMPT_FILE, real205)).toBe(false);
    // Without the exemption 205 is named: it is needed, and it is the only reason 205 passes.
    expect(GRANTS_MUTATION_ANYWHERE.test(real205)).toBe(true);
    expect(GRANTS_MUTATION_ANYWHERE.test(real205.replace(CONDITION_6_EXEMPT_STATEMENT, ''))).toBe(false);
    // The exempt statement placed in ANY other migration file is named.
    for (const other of ['206_next.sql', '148_authority_edit_in_place.sql', '205_admin_area_menu_paths.sql.bak', '205_ADMIN_AREA_MENU_PATHS.sql']) {
      expect([other, namesGrantsMutation(other, `${CONDITION_6_EXEMPT_STATEMENT}\n`)]).toEqual([other, true]);
    }
    // A second grants write added to 205 is named, before, after or beside the exempt statement.
    for (const planted of [
      "UPDATE grants SET verb = 'read';",
      `UPDATE "grants" SET verb = 'read';`,
      'UPDATE access_surfaces s SET label = g.verb FROM grants g;',
      "UPDATE access_surfaces SET menu_path = '/x' WHERE key = 'settings.access-grants';",
    ]) {
      expect([planted, namesGrantsMutation(CONDITION_6_EXEMPT_FILE, `${planted}\n${real205}`)]).toEqual([planted, true]);
      expect([planted, namesGrantsMutation(CONDITION_6_EXEMPT_FILE, `${real205}\n${planted}\n`)]).toEqual([planted, true]);
    }
    // The exempt statement twice is not "one statement".
    expect(namesGrantsMutation(CONDITION_6_EXEMPT_FILE, `${real205}\n${CONDITION_6_EXEMPT_STATEMENT}\n`)).toBe(true);
    // The exempt statement with ONE character changed is no longer exempt, at every position that changes a byte.
    const exact = CONDITION_6_EXEMPT_STATEMENT;
    const unflagged: number[] = [];
    for (let at = 0; at < exact.length; at += 1) {
      const changed = exact.slice(0, at) + (exact[at] === 'x' ? 'y' : 'x') + exact.slice(at + 1);
      if (!namesGrantsMutation(CONDITION_6_EXEMPT_FILE, real205.replace(exact, changed))) unflagged.push(at);
    }
    // Every one-character change, at every position, leaves 205 named: the
    // changed statement is no longer the exempt text, so the raw patterns read
    // the whole file.
    expect(unflagged).toEqual([]);
    // ...and one ordinary edit, spelled out: a changed target path is flagged.
    expect(namesGrantsMutation(CONDITION_6_EXEMPT_FILE, real205.replace(exact, exact.replace("'/admin/access'", "'/admin/acces5'")))).toBe(true);
  });

  it('the real catalogue migrations, 109 (the seeded rows) and 205, pass Condition 6', () => {
    const migrationsDir = path.join(__dirname, '..', 'migrations');
    for (const file of ['109_access_surfaces.sql', CONDITION_6_EXEMPT_FILE]) {
      expect([file, namesGrantsMutation(file, fs.readFileSync(path.join(migrationsDir, file), 'utf8'))]).toEqual([file, false]);
    }
  });

  it('246 trigger exemption is exact, read-only on grants, and fails closed', () => {
    const migrationsDir = path.join(__dirname, '..', 'migrations');
    const real246 = fs.readFileSync(path.join(migrationsDir, CONDITION_6_246_TRIGGER_FILE), 'utf8');
    expect(crypto.createHash('sha256').update(CONDITION_6_246_TRIGGER_STATEMENT).digest('hex')).toBe(CONDITION_6_246_TRIGGER_SHA256);
    expect(real246.split(CONDITION_6_246_TRIGGER_STATEMENT).length).toBe(2);
    expect(namesGrantsMutation(CONDITION_6_246_TRIGGER_FILE, real246)).toBe(false);
    expect(namesGrantsMutation('247_other.sql', `${CONDITION_6_246_TRIGGER_STATEMENT}\n`)).toBe(true);
    expect(namesGrantsMutation(CONDITION_6_246_TRIGGER_FILE, `${real246}\nUPDATE grants SET verb = 'read';\n`)).toBe(true);
    expect(namesGrantsMutation(CONDITION_6_246_TRIGGER_FILE, `${real246}\n${CONDITION_6_246_TRIGGER_STATEMENT}\n`)).toBe(true);
  });
});
