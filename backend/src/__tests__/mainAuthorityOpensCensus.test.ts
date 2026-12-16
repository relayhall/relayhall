/**
 * F2 · MAIN S2 — `scopesInForce` Resolver, Raw-Reader Allowlist Census (`d14`),
 * `mainAuthorityOpensCensus` (`d16`), Rollout Switch Read-Back (`N1`/`N2`),
 * and Mutant Kills (`m2`–`m7`, `m22`).
 *
 * Ratified design: MAIN-DERIVES-REFOLD-DRAFT-2026-11-04-v5 §§2, 3.1, 5, 6, 7 row S2
 * (owner rulings E689, E691, E696, E697, E698, E701, E704, E706, E713, E719, E721).
 */

import fs from 'fs';
import path from 'path';
import {
  DelegationChain,
  ChainLink,
  assertMainDerivationSwitchExpected,
  delegationService,
  isAppointedMainConnector,
  isMainDerivationEnabled,
  readMainDerivationSwitch,
  readMainDerivationSwitchAtBoot,
} from '../services/DelegationService';
import { ROOT_SCOPE, RULES, scopesSatisfy } from '../utils/scopeMap';
import { taskAuthoritySnapshot } from '../services/TaskAuthoritySnapshot';

const SRC = path.join(__dirname, '..');

// The derived sets, written out LITERALLY (E713 pins, widened by E789 from 28
// to 29 and 38 to 39 with knowledge-documents:write). They are deliberately
// NOT computed from MINTABLE_SCOPES: a scope added to that list must fail
// here until a ruling says a Main derives it.
const sorted = (xs: readonly string[]) => [...xs].sort();
const ORDINARY_MAIN_DERIVED = sorted([
  'audit:read',
  'blueprints:read', 'blueprints:use', 'blueprints:write',
  'directory-provisioning:write',
  'knowledge-contents:read', 'knowledge-contents:write',
  'knowledge-documents:write',
  'knowledge-repositories:read', 'knowledge-repositories:write',
  'metrics:read',
  'personalities:read', 'personalities:write',
  'phases:read', 'phases:write',
  'principals:read',
  'projects:read', 'projects:write',
  'reports:read', 'reports:write',
  'services:invoke', 'services:read', 'services:write',
  'skills:read', 'skills:use', 'skills:write',
  'tasks:read', 'tasks:shepherd', 'tasks:verify', 'tasks:write',
  'telemetry:write',
]);
const ADMIN_ONLY_SCOPES = [
  'blueprints:admin', 'knowledge-repositories:admin', 'personalities:admin', 'phases:admin', 'principals:admin',
  'projects:admin', 'reports:admin', 'services:admin', 'skills:admin', 'tasks:admin',
];
const ADMIN_MAIN_DERIVED = sorted([...ORDINARY_MAIN_DERIVED, ...ADMIN_ONLY_SCOPES]);
const VIEWER_MAIN_DERIVED = sorted([
  'audit:read', 'blueprints:read', 'knowledge-contents:read', 'knowledge-repositories:read', 'metrics:read',
  'personalities:read', 'phases:read', 'principals:read', 'projects:read', 'reports:read', 'services:read',
  'skills:read', 'tasks:read',
]);
// The counts, literal too: a list edited to agree must also change a number.
if (ORDINARY_MAIN_DERIVED.length !== 31 || ADMIN_ONLY_SCOPES.length !== 10 || ADMIN_MAIN_DERIVED.length !== 41
  || VIEWER_MAIN_DERIVED.length !== 13 || new Set(ADMIN_MAIN_DERIVED).size !== 41) {
  throw new Error('mainAuthorityOpensCensus: the literal Main scope lists no longer hold 31 / 10 / 41 / 13 distinct scopes');
}

function makeAccountLink(role = 'user', id = '11111111-1111-4111-8111-111111111111'): ChainLink {
  return {
    principalId: id,
    kind: 'human',
    role,
    status: 'active',
    parentPrincipalId: null,
    boundTaskId: null,
    legacyIdentity: false,
    ownExpression: null,
    liveCredentialCount: 0,
    ownerControlAccountId: null,
  };
}

function makeMainLink(
  accountId = '11111111-1111-4111-8111-111111111111',
  mainId = '22222222-2222-4222-8222-222222222222',
  appointed = true,
): ChainLink {
  return {
    principalId: mainId,
    kind: 'service',
    role: 'service',
    status: 'active',
    parentPrincipalId: accountId,
    boundTaskId: null,
    legacyIdentity: false,
    ownExpression: { scopes: 'parent', objects: 'parent' },
    liveCredentialCount: 1,
    ownerControlAccountId: appointed ? accountId : null,
  };
}

function makeChain(links: ChainLink[], alive = true): DelegationChain {
  return { links, alive, deadReason: alive ? null : 'dead' };
}

describe('Rollout switch & N1/N2 read-back verification (§3.8, §5, E706, E719)', () => {
  const savedPrimary = process.env.RELAYHALL_MAIN_DERIVATION;
  const savedAlias = process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;

  afterEach(() => {
    if (savedPrimary === undefined) delete process.env.RELAYHALL_MAIN_DERIVATION;
    else process.env.RELAYHALL_MAIN_DERIVATION = savedPrimary;
    if (savedAlias === undefined) delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
    else process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT = savedAlias;
  });

  it('defaults to off when neither env var is set', () => {
    delete process.env.RELAYHALL_MAIN_DERIVATION;
    delete process.env.RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT;
    expect(isMainDerivationEnabled()).toBe(false);
    expect(readMainDerivationSwitch()).toEqual({ mode: 'off', enabled: false, raw: 'off' });
    expect(assertMainDerivationSwitchExpected('off').mode).toBe('off');
  });

  it('reads RELAYHALL_MAIN_DERIVATION and fallback RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT', () => {
    expect(isMainDerivationEnabled({ RELAYHALL_MAIN_DERIVATION: 'on' })).toBe(true);
    expect(isMainDerivationEnabled({ RELAYHALL_MAIN_DERIVATION: 'true' })).toBe(true);
    expect(isMainDerivationEnabled({ RELAYHALL_MAIN_DERIVATION: '1' })).toBe(true);
    expect(isMainDerivationEnabled({ RELAYHALL_MAIN_DERIVATION: 'off' })).toBe(false);
    expect(isMainDerivationEnabled({ RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT: 'on' })).toBe(true);
    expect(isMainDerivationEnabled({ RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT: 'off' })).toBe(false);
  });

  it('N1/N2: assertMainDerivationSwitchExpected stops the chain on a switch mismatch or conflicting env vars', () => {
    expect(() => assertMainDerivationSwitchExpected('on', { RELAYHALL_MAIN_DERIVATION: 'off' })).toThrow(
      /Main derivation rollout switch read-back mismatch \(N1\/N2\)/,
    );
    expect(() => assertMainDerivationSwitchExpected('off', { RELAYHALL_MAIN_DERIVATION: 'on' })).toThrow(
      /Main derivation rollout switch read-back mismatch \(N1\/N2\)/,
    );
    expect(() =>
      readMainDerivationSwitch({
        RELAYHALL_MAIN_DERIVATION: 'on',
        RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT: 'off',
      }),
    ).toThrow(/Main derivation switch mismatch/);
  });

  it('review 4.9: a request-path read never throws on conflicting env names and falls closed to off; the boot read refuses them and names the mode in one line', () => {
    const conflicting = { RELAYHALL_MAIN_DERIVATION: 'on', RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT: 'off' };
    expect(() => isMainDerivationEnabled(conflicting)).not.toThrow();
    expect(isMainDerivationEnabled(conflicting)).toBe(false);
    expect(() => readMainDerivationSwitchAtBoot(conflicting)).toThrow(/Main derivation switch mismatch/);
    expect(readMainDerivationSwitchAtBoot({}).line).toBe('[Boot] Main derivation switch: off (read from default)');
    expect(readMainDerivationSwitchAtBoot({ RELAYHALL_MAIN_DERIVATION: 'off' }).line)
      .toBe('[Boot] Main derivation switch: off (read from RELAYHALL_MAIN_DERIVATION="off")');
    expect(readMainDerivationSwitchAtBoot({ RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT: 'on' }).line)
      .toBe('[Boot] Main derivation switch: on (read from RELAYHALL_MAIN_DERIVES_FROM_ACCOUNT="on")');
    // server.ts reads it at boot, before bind, and stops the process on a mismatch.
    const server = fs.readFileSync(path.join(SRC, 'server.ts'), 'utf8');
    const read = server.indexOf('readMainDerivationSwitchAtBoot().line');
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(server.indexOf('server.listen('));
    expect(server.slice(read, read + 300)).toMatch(/catch \(err\) \{[\s\S]*process\.exit\(1\)/);
  });

  it('pins RELAYHALL_MAIN_DERIVATION default off in docker-compose.yml', () => {
    const composePath = path.join(SRC, '..', '..', 'docker-compose.yml');
    const compose = fs.readFileSync(composePath, 'utf8');
    expect(compose).toContain('RELAYHALL_MAIN_DERIVATION: ${RELAYHALL_MAIN_DERIVATION:-off}');
  });
});

describe('DelegationService.scopesInForce unit suite (d2–d5, m2–m6, m22)', () => {
  const savedPrimary = process.env.RELAYHALL_MAIN_DERIVATION;

  afterEach(() => {
    if (savedPrimary === undefined) delete process.env.RELAYHALL_MAIN_DERIVATION;
    else process.env.RELAYHALL_MAIN_DERIVATION = savedPrimary;
  });

  it('d2: appointed Main derives all 29 non-admin scopes for an ordinary Account and 39 for an administrator Account when switch is on (E689, E713, E789)', () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const userAccount = makeAccountLink('user');
    const main = makeMainLink(userAccount.principalId);
    const userChain = makeChain([main, userAccount]);

    expect(isAppointedMainConnector(userChain)).toBe(true);

    // Every credential on the appointed Main (primary, secondary, Codex, Claude) derives when switch is on (E689, E713)
    const primaryRes = delegationService.scopesInForce(
      userChain,
      { scopes: ['tasks:read'], narrowedScopes: [], metadata: { seat: 'claude' } },
      'user',
    );
    const codexRes = delegationService.scopesInForce(
      userChain,
      { scopes: ['tasks:read', 'reports:read'], narrowedScopes: [], metadata: { seat: 'codex' } },
      'user',
    );
    expect(primaryRes.source).toBe('account-role');
    expect(codexRes.source).toBe('account-role');
    expect(primaryRes.scopes).toHaveLength(31);
    expect(sorted(primaryRes.scopes)).toEqual(ORDINARY_MAIN_DERIVED);
    // DD-5: a Main is a Connector, so the document scope derives (mint-only binds Agents).
    expect(primaryRes.scopes).toContain('knowledge-documents:write');
    expect(codexRes.scopes).toEqual(primaryRes.scopes);
    expect(primaryRes.scopes).not.toContain('root');
    expect(primaryRes.scopes).not.toContain('holds:write');
    expect(primaryRes.scopes.some((s) => s.endsWith(':admin'))).toBe(false);

    // Administrator Account (operator / admin / orchestrator) derives 39 scopes (including 10 *:admin scopes, never root)
    for (const adminRole of ['admin', 'orchestrator', 'operator']) {
      const adminAccount = makeAccountLink(adminRole);
      const adminChain = makeChain([makeMainLink(adminAccount.principalId), adminAccount]);
      const adminRes = delegationService.scopesInForce(
        adminChain,
        { scopes: ['tasks:read'], narrowedScopes: [] },
        adminRole,
      );
      expect(adminRes.source).toBe('account-role');
      expect(adminRes.scopes).toHaveLength(41);
      expect(sorted(adminRes.scopes)).toEqual(ADMIN_MAIN_DERIVED);
      expect(adminRes.scopes.filter((s) => s.endsWith(':admin'))).toHaveLength(10);
      expect(adminRes.scopes).not.toContain('root');
      expect(adminRes.scopes).not.toContain('holds:write');
    }

    // Viewer Account derives the 13 :read scopes
    const viewerAccount = makeAccountLink('viewer');
    const viewerChain = makeChain([makeMainLink(viewerAccount.principalId), viewerAccount]);
    const viewerRes = delegationService.scopesInForce(viewerChain, { scopes: ['tasks:write'] }, 'viewer');
    expect(viewerRes.source).toBe('account-role');
    expect(viewerRes.scopes).toHaveLength(13);
    expect(sorted(viewerRes.scopes)).toEqual(VIEWER_MAIN_DERIVED);
    expect(viewerRes.scopes.every((s) => s.endsWith(':read'))).toBe(true);
  });

  it('m2: scopesInForce NEVER returns root on an admin or orchestrator Account Main', () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const adminAccount = makeAccountLink('admin');
    const main = makeMainLink(adminAccount.principalId);
    const chain = makeChain([main, adminAccount]);
    const res = delegationService.scopesInForce(
      chain,
      { scopes: ['root', 'tasks:read', 'tasks:admin'], narrowedScopes: [] },
      'admin',
    );
    expect(res.scopes).not.toContain('root');
  });

  it('m3: scopesInForce NEVER leaves *:admin on an Agent under an admin Account Main', () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const adminAccount = makeAccountLink('admin');
    const main = makeMainLink(adminAccount.principalId);
    const agent: ChainLink = {
      principalId: '33333333-3333-4333-8333-333333333333',
      kind: 'agent',
      role: 'agent',
      status: 'active',
      parentPrincipalId: main.principalId,
      boundTaskId: '44444444-4444-4444-8444-444444444444',
      legacyIdentity: false,
      ownExpression: { scopes: 'parent', objects: 'parent' },
      liveCredentialCount: 1,
      ownerControlAccountId: null,
    };
    const agentChain = makeChain([agent, main, adminAccount]);
    expect(isAppointedMainConnector(agentChain)).toBe(false);

    const res = delegationService.scopesInForce(
      agentChain,
      { scopes: ['tasks:read', 'tasks:write', 'tasks:admin', 'projects:admin'], narrowedScopes: [] },
      'admin',
    );
    expect(res.source).toBe('credential');
    expect(res.scopes).toEqual(['tasks:read', 'tasks:write']);
    expect(res.scopes.some((s) => s.endsWith(':admin'))).toBe(false);
  });

  it('d3 & d4 & m22: narrowed_scopes subtracts from derived set when deriving AND from stored set when switch is off or Main is removed', () => {
    const account = makeAccountLink('user');
    const main = makeMainLink(account.principalId);
    const chain = makeChain([main, account]);
    const cred = {
      scopes: ['tasks:read', 'tasks:write', 'reports:read'],
      narrowed_scopes: ['tasks:write', 'projects:write'],
    };

    // d3: Switch on, appointed Main -> derived 29 minus ['tasks:write', 'projects:write'] = 27 scopes
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const derivingRes = delegationService.scopesInForce(chain, cred, 'user');
    expect(derivingRes.source).toBe('account-role');
    expect(derivingRes.narrowed).toEqual(['tasks:write', 'projects:write']);
    expect(derivingRes.scopes).toHaveLength(29);
    expect(sorted(derivingRes.scopes)).toEqual(ORDINARY_MAIN_DERIVED.filter((s) => s !== 'tasks:write' && s !== 'projects:write'));
    expect(derivingRes.scopes).not.toContain('tasks:write');
    expect(derivingRes.scopes).not.toContain('projects:write');
    expect(derivingRes.scopes).toContain('tasks:read');
    expect(derivingRes.scopes).toContain('projects:read');

    // d4 / m22: Switch off -> stored ['tasks:read', 'tasks:write', 'reports:read'] minus narrowed ['tasks:write', 'projects:write']
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    const switchOffRes = delegationService.scopesInForce(chain, cred, 'user');
    expect(switchOffRes.source).toBe('credential');
    expect(switchOffRes.scopes).toEqual(['tasks:read', 'reports:read']);

    // d4 / m22: Switch on, but Main appointment removed -> stored minus narrowed
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const unappointedChain = makeChain([makeMainLink(account.principalId, main.principalId, false), account]);
    const unappointedRes = delegationService.scopesInForce(unappointedChain, cred, 'user');
    expect(unappointedRes.source).toBe('credential');
    expect(unappointedRes.scopes).toEqual(['tasks:read', 'reports:read']);
  });

  it('d5 & m4 & m5: non-Main Connectors, holds:write keys, and untransitioned OAuth keys keep stored scopes', () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const account = makeAccountLink('user');
    const main = makeMainLink(account.principalId);
    const mainChain = makeChain([main, account]);

    // m5: credential carrying holds:write stays on stored ['holds:write']
    const holdsRes = delegationService.scopesInForce(
      mainChain,
      { scopes: ['holds:write'], narrowedScopes: [] },
      'user',
    );
    expect(holdsRes.source).toBe('credential');
    expect(holdsRes.scopes).toEqual(['holds:write']);

    // m4: credential with metadata.issued_by = 'oauth' without live transition receipt stays on stored scopes
    const oauthCredRes = delegationService.scopesInForce(
      mainChain,
      { scopes: ['tasks:read'], narrowedScopes: [], metadata: { issued_by: 'oauth' } },
      'user',
    );
    expect(oauthCredRes.source).toBe('credential');
    expect(oauthCredRes.scopes).toEqual(['tasks:read']);

    // m4: Connector link flagged hasOauthCredential without live transition receipt stays on stored scopes
    const oauthLinkChain = makeChain([{ ...main, hasOauthCredential: true }, account]);
    const oauthChainRes = delegationService.scopesInForce(
      oauthLinkChain,
      { scopes: ['tasks:read'], narrowedScopes: [] },
      'user',
    );
    expect(oauthChainRes.source).toBe('credential');
    expect(oauthChainRes.scopes).toEqual(['tasks:read']);

    // Once transition receipt is live (the chain's EXISTS on the Connector link, the ONE source: review 4.8), OAuth Main derives
    const transitionedChain = makeChain([{ ...main, hasOauthCredential: true, hasLiveOauthMainTransition: true }, account]);
    const transitionedRes = delegationService.scopesInForce(
      transitionedChain,
      { scopes: ['tasks:read'], narrowedScopes: [], metadata: { issued_by: 'oauth' } },
      'user',
    );
    expect(transitionedRes.source).toBe('account-role');
    expect(transitionedRes.scopes).toHaveLength(31);
    expect(sorted(transitionedRes.scopes)).toEqual(ORDINARY_MAIN_DERIVED);

    // Review 4.8: a credential-metadata flag is no source of a transition: without the live receipt the key stays stored
    for (const metadata of [{ issued_by: 'oauth', oauth_main_transitioned: true }, { issued_by: 'oauth', oauthMainTransitioned: true }, { issued_by: 'oauth', mainDerivation: 'v1' }]) {
      const flagged = delegationService.scopesInForce(oauthLinkChain, { scopes: ['tasks:read'], narrowedScopes: [], metadata }, 'user');
      expect({ metadata, source: flagged.source, scopes: flagged.scopes }).toEqual({ metadata, source: 'credential', scopes: ['tasks:read'] });
    }
  });

  it('RF-4 drill m3: with the switch on, a two-link Connector that is not an appointed Main keeps its stored scopes', () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const account = makeAccountLink('admin');
    const chain = makeChain([makeMainLink(account.principalId, undefined, false), account]);
    const res = delegationService.scopesInForce(chain, { scopes: ['tasks:read'], narrowedScopes: [] }, 'admin');
    expect({ source: res.source, scopes: res.scopes }).toEqual({ source: 'credential', scopes: ['tasks:read'] });
  });

  it('RF-4 drill m7: with the switch off, an appointed Main keeps its stored scopes', () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    const account = makeAccountLink('admin');
    const chain = makeChain([makeMainLink(account.principalId), account]);
    const res = delegationService.scopesInForce(chain, { scopes: ['tasks:read'], narrowedScopes: [] }, 'admin');
    expect({ source: res.source, scopes: res.scopes }).toEqual({ source: 'credential', scopes: ['tasks:read'] });
  });

  it('RF-4 drill m22: with the switch off, a narrowed scope is subtracted from the stored scopes of a Connector that is not a Main', () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'off';
    const account = makeAccountLink('admin');
    const chain = makeChain([makeMainLink(account.principalId, undefined, false), account]);
    const res = delegationService.scopesInForce(chain, { scopes: ['tasks:read', 'reports:read'], narrowedScopes: ['reports:read'] }, 'admin');
    expect({ source: res.source, scopes: res.scopes }).toEqual({ source: 'credential', scopes: ['tasks:read'] });
  });

  it('m6: taskAuthoritySnapshot uses scopesInForce without stored-only pre-filter at line 40', async () => {
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    const account = makeAccountLink('user');
    const main = makeMainLink(account.principalId);
    const chain = makeChain([main, account]);

    const spy = jest.spyOn(delegationService, 'resolveChain').mockResolvedValue(chain);
    try {
      const derivedScopes = delegationService.scopesInForce(chain, { scopes: ['tasks:read'] }, 'user').scopes;
      const client: any = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('FROM principal_credentials')) {
            // Stored scopes only has tasks:read, NOT tasks:write!
            return {
              rows: [{ id: 'cred-1', scopes: ['tasks:read'], narrowed_scopes: [], metadata: {} }],
            };
          }
          return { rows: [] };
        }),
      };
      const actor: any = {
        principalId: main.principalId,
        handle: 'main-conn',
        credentialId: 'cred-1',
        authorization: {
          principalId: main.principalId,
          handle: 'main-conn',
          role: 'service',
          scopes: derivedScopes,
          authenticated: true,
        },
      };
      const snapshots = await taskAuthoritySnapshot(client, actor, 'task-1', 'tasks:write');
      expect(snapshots).not.toBeNull();
      expect(snapshots![1].scopes).toContain('tasks:write');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('d14: Raw principal_credentials.scopes reader allowlist census (§3.1)', () => {
  const RESOLVER_CALLERS: Record<string, string> = {
    'services/AccountControlService.ts': 'scopesInForce',
    'services/ApprovalService.ts': 'scopesInForce',
    'services/AuthorityEditExecutor.ts': 'lockObject',
    'services/AuthorityPreviewService.ts': 'scopesInForce',
    'services/AutoTaskRoleWarrantService.ts': 'scopesInForce',
    'services/ChangeRequestService.ts': 'scopesInForce',
    'services/GrantService.ts': 'scopesInForce',
    'services/gateway/GatewayOboService.ts': 'scopesInForce',
    'services/KnowledgeRepositoryChangeTargets.ts': 'scopesInForce',
    'services/PrincipalService.ts': 'narrowed_scopes',
    'services/ReportManager.ts': 'scopesInForce',
    'services/SubscriberActorService.ts': 'scopesInForce',
    'services/TaskAuthoritySnapshot.ts': 'scopesInForce',
    'services/TaskElementService.ts': 'scopesInForce',
    'services/VerifierUsability.ts': 'scopesInForce',
  };

  const STORED_BY_DESIGN_ALLOWLIST: Record<string, string> = {
    'services/AgentMintService.ts': "Agent floor check (c.scopes::jsonb ? 'tasks:write') + currentEffectiveScopes delegates to scopesInForce",
    'services/ConnectorHoldEnrolmentService.ts': 'Budgets hold-connector check (holds:write is excluded from derivation)',
    'services/OwnConnectorsService.ts': 'Stored credential row projection for UI/settings (S4 adds scopesInForce alongside stored scopes)',
    'services/ProductMetricsService.ts': 'telemetry:write collector check',
    'services/ConnectorDeviceBindingService.ts': 'Non-authorization UI/inventory classification for API-only / metrics:read connectors (no access-control decisions)',
  };

  function walkTsFiles(dir: string, acc: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(SRC, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (rel === '__tests__' || rel === 'migrations') continue;
        walkTsFiles(full, acc);
      } else if (entry.name.endsWith('.ts')) {
        acc.push(rel);
      }
    }
    return acc;
  }

  it('every SQL reader of principal_credentials.scopes in backend/src is in the §3.1 allowlist and wired to scopesInForce', () => {
    const sqlScopePattern =
      /\bc\.scopes\b|\bpc\.scopes\b|SELECT\s+[^;`]*\bscopes\b[^;`]*FROM\s+principal_credentials\b/;
    const matchedFiles = new Set<string>();

    for (const rel of walkTsFiles(SRC)) {
      const content = fs.readFileSync(path.join(SRC, rel), 'utf8');
      if (sqlScopePattern.test(content)) {
        matchedFiles.add(rel);
      }
    }

    const allowedFiles = new Set([
      ...Object.keys(RESOLVER_CALLERS),
      ...Object.keys(STORED_BY_DESIGN_ALLOWLIST),
    ]);

    const unexpected = [...matchedFiles].filter((f) => !allowedFiles.has(f)).sort();
    expect(unexpected).toEqual([]);

    for (const [rel, requiredToken] of Object.entries(RESOLVER_CALLERS)) {
      expect(matchedFiles.has(rel)).toBe(true);
      const content = fs.readFileSync(path.join(SRC, rel), 'utf8');
      expect(content).toContain(requiredToken);
    }

    // middleware/auth.ts must route bearer scopes through delegationService.scopesInForce
    const authContent = fs.readFileSync(path.join(SRC, 'middleware/auth.ts'), 'utf8');
    expect(authContent).toContain('delegationService.scopesInForce(chain, authenticated.credential, account.role)');
  });
});

describe('d16: mainAuthorityOpensCensus (§2.4, §6, §7 row S2)', () => {
  // Committed table of route-scope rules in scopeMap.ts that are NOT opened to an ordinary Account's Main (user role)
  const ORDINARY_MAIN_CLOSED_SCOPES = new Set<string>([
    'root',
    'holds:write',
    'tasks:admin',
    'projects:admin',
    'phases:admin',
    'reports:admin',
    'skills:admin',
    'personalities:admin',
    'services:admin',
    'blueprints:admin',
    'principals:admin',
    'knowledge-repositories:admin',
  ]);

  // Committed table of route-scope rules in scopeMap.ts that are NOT opened even to an administrator Account's Main
  const ADMIN_MAIN_CLOSED_SCOPES = new Set<string>([
    'root',
    'holds:write',
  ]);

  // Exact committed snapshot of every rule in RULES (`pattern.source | methods | scope`) opened to an ordinary Main
  const EXPECTED_ORDINARY_OPEN_RULES: ReadonlyArray<string> = [
    '^\\/metrics$ | GET | metrics:read',
    '^\\/tasks\\/[^/]+\\/brief$ | * | tasks:read',
    '^\\/projects\\/[^/]+\\/brief$ | * | tasks:read',
    '^\\/blueprints(?:\\/[^/]+)?$ | GET | authenticated',
    '^\\/blueprints\\/[^/]+\\/instantiations(?:\\/preview)?$ | POST | blueprints:use',
    '^\\/blueprints\\/[^/]+$ | DELETE | authenticated',
    '^\\/blueprints(\\/|$) | GET | blueprints:read',
    '^\\/blueprints(\\/|$) | * | blueprints:write',
    '^\\/instantiations\\/[^/]+$ | GET | blueprints:read',
    '^\\/instantiations\\/[^/]+\\/setup(?:\\/preview)?$ | POST | blueprints:use',
    '^\\/principals\\/me\\/brief$ | POST | authenticated',
    '^\\/principals\\/me$ | GET | authenticated',
    '^\\/principals\\/me\\/effective-access$ | GET | authenticated',
    '^\\/principals\\/me\\/directory-group-references$ | GET | authenticated',
    '^\\/principals\\/me\\/lenses$ | GET | authenticated',
    '^\\/principals\\/me\\/home-group$ | * | authenticated',
    '^\\/principals\\/[^/]+\\/owner-control$ | POST | authenticated',
    '^\\/principals\\/[^/]+\\/owner-control\\/oauth-transition$ | GET,POST | authenticated',
    '^\\/object-access\\/shareable-targets$ | GET | principals:read',
    '^\\/object-access\\/[^/]+\\/[^/]+$ | GET | authenticated',
    '^\\/object-access\\/[^/]+\\/[^/]+\\/(preview|grants(?:\\/[^/]+)?)$ | POST,PATCH,DELETE | authenticated',
    '^\\/principals\\/me\\/connectors\\/[^/]+$ | PATCH | authenticated',
    '^\\/principals\\/me\\/connectors\\/[^/]+\\/device$ | PATCH | authenticated',
    '^\\/principals\\/me\\/connectors\\/[^/]+\\/alerts$ | PATCH | authenticated',
    '^\\/principals\\/me\\/connectors\\/[^/]+\\/credentials$ | POST | authenticated',
    '^\\/principals\\/me\\/connectors\\/[^/]+\\/retire$ | POST | authenticated',
    // F7-QUOTA S2 (card 5908f92c): limits reads for any credential (its own; others concealed), and the
    // override writes, which the route answers SESSION_ONLY to every bearer (V-F7Q-1).
    '^\\/principals\\/[^/]+\\/quotas$ | GET | authenticated',
    '^\\/principals\\/[^/]+\\/quotas\\/[^/]+$ | PUT,DELETE | authenticated',
    '^\\/principals(\\/|$) | GET | principals:read',
    '^\\/credentials\\/[^/]+\\/(reveal|revoke)$ | * | authenticated',
    '^\\/credentials\\/[^/]+$ | PATCH | authenticated',
    '^\\/credentials\\/[^/]+\\/cli-handoff-requester$ | POST | authenticated',
    '^\\/access-profiles(\\/|$) | GET | principals:read',
    '^\\/access-explorer(\\/|$) | GET | principals:read',
  '^\\/access-map(\\/|$) | GET | principals:read',
    '^\\/warrants(\\/|$) | * | authenticated',
    '^\\/approvals(\\/|$) | * | authenticated',
    '^\\/delegation\\/agent-mints(\\/|$) | * | authenticated',
    '^\\/delegation\\/access-requests(\\/|$) | * | authenticated',
    '^\\/delegation\\/warrants$ | GET | authenticated',
    '^\\/directory-group-references(\\/|$) | GET | principals:read',
    '^\\/groups\\/[^/]+\\/grants$ | POST | authenticated',
    '^\\/groups\\/[^/]+\\/grants\\/[^/]+$ | DELETE | authenticated',
    '^\\/groups\\/[^/]+\\/managers$ | POST | authenticated',
    '^\\/groups\\/[^/]+\\/managers\\/[^/]+$ | DELETE | authenticated',
    '^\\/groups\\/[^/]+\\/knowledge-writers$ | GET,POST | authenticated',
    '^\\/groups\\/[^/]+\\/knowledge-writers\\/[^/]+$ | DELETE | authenticated',
    '^\\/groups(\\/|$) | GET | principals:read',
    '^\\/appearance\\/?$ | GET | authenticated',
    '^\\/appearance\\/info\\/?$ | GET | authenticated',
    '^\\/appearance\\/runtime\\/?$ | GET | authenticated',
    '^\\/preferences(\\/|$) | * | authenticated',
    '^\\/audit(\\/|$) | GET | audit:read',
    '^\\/events(\\/|$) | GET | tasks:read',
    '^\\/notifications\\/(actions|timeline)$ | GET | tasks:read',
    '^\\/notifications\\/timeline\\/seen$ | POST | tasks:read',
    '^\\/notifications\\/actions\\/seen$ | POST | tasks:read',
    '^\\/notifications\\/actions\\/owner$ | GET | tasks:read',
    // Task 89b72105: read-only owner triage buckets (agent-pending / agent-working / human-required).
    '^\\/notifications\\/actions\\/verify-buckets$ | GET | tasks:read',
    '^\\/notifications\\/actions\\/reconcile(\\/snapshots)?$ | GET | tasks:read',
    '^\\/notifications\\/actions\\/reconcile\\/snapshots$ | POST | projects:write',
    '^\\/notifications\\/actions\\/reconcile\\/projects\\/[^/]+\\/(preview|policy|audit)$ | GET | tasks:read',
    '^\\/notifications\\/actions\\/reconcile\\/projects\\/[^/]+\\/verify$ | POST | projects:write',
    '^\\/notifications\\/actions\\/reconcile\\/projects\\/[^/]+\\/policy$ | PUT | projects:write',
    '^\\/notifications\\/actions\\/reconcile\\/projects\\/[^/]+\\/rollback$ | POST | projects:write',
    // Card e8abb985 OL-3: the read-only Affected assignments queue, the Action Center's ceiling.
    '^\\/drift$ | GET | tasks:read',
    '^\\/tasks\\/[^/]+\\/account-owner\\/steward$ | PUT | tasks:write',
    '^\\/tasks\\/[^/]+\\/namings\\/[^/]+\\/revoke$ | POST | authenticated',
    '^\\/tasks\\/[^/]+\\/invoker-assertion$ | POST | tasks:read',
    '^\\/tasks(\\/|$) | GET | tasks:read',
    '^\\/tasks(\\/|$) | * | tasks:write',
    '^\\/reports(\\/|$) | GET | reports:read',
    '^\\/reports(\\/|$) | * | reports:write',
    '^\\/projects\\/[^/]+\\/charter\\/approve$ | POST | projects:write',
    '^\\/projects\\/[^/]+\\/charter(\\/|$) | GET | projects:read',
    '^\\/projects\\/[^/]+\\/phases$ | GET | projects:read',
    // Card c3853d59 (owner ruling E832): the atomic Phase reorder of one Project rides
    // phases:write, the Phase edit's own ceiling.
    '^\\/projects\\/[^/]+\\/phases\\/reorder$ | POST | phases:write',
    '^\\/projects\\/[^/]+\\/owner\\/steward$ | PUT | projects:write',
    '^\\/projects\\/[^/]+\\/default-verifier$ | PUT | authenticated',
    '^\\/projects\\/[^/]+\\/default-worker(\\/|$) | GET | projects:read',
    '^\\/projects\\/[^/]+\\/default-worker$ | PUT | authenticated',
    '^\\/projects\\/[^/]+\\/default-shepherd$ | GET | projects:read',
    '^\\/projects\\/[^/]+\\/default-shepherd$ | PUT | authenticated',
    '^\\/projects\\/[^/]+\\/default-role-profiles(\\/|$) | GET | projects:read',
    '^\\/projects\\/[^/]+\\/default-role-profiles(\\/|$) | PUT | authenticated',
    '^\\/projects(\\/|$) | GET | projects:read',
    '^\\/projects(\\/|$) | * | projects:write',
    '^\\/phases\\/[^/]+\\/default-verifier$ | PUT | authenticated',
    '^\\/phases\\/[^/]+\\/default-worker(\\/|$) | GET | phases:read',
    '^\\/phases\\/[^/]+\\/default-worker$ | PUT | authenticated',
    '^\\/phases\\/[^/]+\\/default-shepherd$ | GET | phases:read',
    '^\\/phases\\/[^/]+\\/default-shepherd$ | PUT | authenticated',
    '^\\/phases\\/[^/]+\\/default-role-profiles(\\/|$) | GET | phases:read',
    '^\\/phases\\/[^/]+\\/default-role-profiles(\\/|$) | PUT | authenticated',
    '^\\/phases\\/[^/]+\\/brief$ | * | phases:read',
    '^\\/phases(\\/|$) | GET | phases:read',
    '^\\/phases(\\/|$) | * | phases:write',
    '^\\/sessions(\\/|$) | GET | tasks:read',
    '^\\/personalities(\\/|$) | GET | personalities:read',
    '^\\/personalities(\\/|$) | * | personalities:write',
    '^\\/skills\\/[^/]+\\/versions\\/[^/]+\\/(content|files\\/raw)$ | GET | skills:use',
    '^\\/skills(\\/|$) | GET | skills:read',
    '^\\/skills(\\/|$) | * | skills:write',
    '^\\/knowledge-sources\\/[^/]+\\/documents\\/(status|resolve)$ | POST | knowledge-contents:read',
    '^\\/knowledge-sources(\\/|$) | GET | knowledge-contents:read',
    '^\\/knowledge-contents(\\/|$) | GET | knowledge-contents:read',
    '^\\/knowledge-contents\\/edges$ | POST | knowledge-contents:read',
    '^\\/knowledge-notes$ | GET | knowledge-contents:read',
    '^\\/knowledge-queries(\\/|$) | POST | knowledge-contents:read',
    '^\\/knowledge-writes\\/(documents|media)\\/propose$ | PUT | knowledge-documents:write',
    '^\\/knowledge-writes\\/(propose|preview|commit)$ | POST | knowledge-contents:write',
    '^\\/knowledge-shared-writers$ | GET | services:read',
    '^\\/knowledge-shared-writers(\\/remove)?$ | POST | authenticated',
    '^\\/knowledge-source-registrations$ | GET | services:read',
    '^\\/knowledge-source-registrations$ | POST | authenticated',
    '^\\/knowledge-source-registrations\\/[^/]+(\\/return-bundle)?$ | GET | services:read',
    '^\\/knowledge-source-registrations\\/[^/]+\\/endpoint-certificate$ | POST | authenticated',
    '^\\/knowledge-source-administration$ | GET | services:read',
    '^\\/knowledge-digestion-settings$ | GET | services:read',
    '^\\/knowledge-digestion-settings\\/[^/]+\\/preview$ | POST | authenticated',
    '^\\/knowledge-digestion-settings\\/[^/]+$ | PUT | authenticated',
    '^\\/knowledge-source-status\\/[^/]+$ | GET | services:read',
    '^\\/knowledge-source-access\\/[^/]+$ | GET | services:read',
    '^\\/knowledge-source-statistics$ | GET | services:read',
    '^\\/knowledge-source-content-statistics\\/[^/]+$ | GET | services:read',
    '^\\/board-publication\\/status$ | GET | services:read',
    '^\\/board-publication\\/contract$ | POST | services:read',
    '^\\/board-publication\\/decisions\\/[^/]+\\/[^/]+$ | POST | services:read',
    '^\\/board-publication\\/(reconcile|acks)$ | POST | services:read',
    '^\\/board-publication\\/broker\\/get$ | POST | knowledge-contents:read',
    '^\\/board-publication\\/deployments\\/[^/]+\\/processing-items$ | GET | authenticated',
    '^\\/board-publication\\/deployments\\/[^/]+$ | PUT | authenticated',
    '^\\/board-publication\\/deployments\\/[^/]+\\/rollback$ | POST | authenticated',
    '^\\/stats\\/subjects$ | GET | services:read',
    '^\\/stats\\/work$ | GET | services:read',
    '^\\/stats\\/compare$ | GET | services:read',
    '^\\/stats\\/usage-cost$ | GET | services:read',
    '^\\/stats\\/pricing\\/catalogue$ | GET | services:read',
    '^\\/stats\\/pricing\\/events\\/[^/]+\\/history$ | GET | services:read',
    '^\\/knowledge-repositories(\\/forge-(hosts|credentials)|\\/[^/]+)?$ | GET | knowledge-repositories:read',
    '^\\/knowledge-repositories$ | POST | knowledge-repositories:write',
    '^\\/knowledge-repositories\\/(?!forge-(hosts|credentials)$)[^/]+$ | PATCH | knowledge-repositories:write',
    '^\\/knowledge-repositories\\/(?!forge-(hosts|credentials)\\/)[^/]+\\/(attachments|unregister)$ | POST | knowledge-repositories:write',
    '^\\/knowledge-repositories\\/(?!forge-(hosts|credentials)\\/)[^/]+\\/attachments\\/[^/]+$ | DELETE | knowledge-repositories:write',
    // CodeMap v2 RM-1b (E961(b)): Rebuild now (a login-session act in its handler, so a Main bearer is
    // refused there and files knowledge.repository_rebuild), org discovery (usableBy in its handler) and
    // the CodeMap reads (404 concealment, then the Guardian channel of RM-5).
    '^\\/knowledge-repositories\\/(?!forge-(hosts|credentials)\\/)[^/]+\\/rebuild$ | POST | knowledge-repositories:write',
    '^\\/knowledge-repositories\\/forge-credentials\\/[^/]+\\/discover$ | POST | knowledge-repositories:write',
    '^\\/code-map\\/repos\\/[^/]+\\/(status|search|path|file|nodes\\/[^/]+\\/neighborhood)$ | GET | knowledge-repositories:read',
    '^\\/services\\/selectability\\/settings\\/preflight$ | GET | authenticated',
    '^\\/services\\/selectability\\/settings$ | PUT | authenticated',
    '^\\/services\\/selectability\\/settings$ | GET | services:read',
    '^\\/services\\/execution-choices\\/settings\\/preflight$ | GET | authenticated',
    '^\\/services\\/execution-choices\\/settings$ | PUT | authenticated',
    '^\\/services\\/execution-choices\\/settings$ | GET | services:read',
    '^\\/services\\/[^/]+\\/selectability(\\/|$) | * | authenticated',
    '^\\/services\\/[^/]+\\/automation-mark(\\/|$) | * | authenticated',
    '^\\/services\\/[^/]+\\/invoker-disclosure$ | GET | services:read',
    '^\\/services\\/[^/]+\\/invoker-disclosure$ | * | authenticated',
    '^\\/services\\/[^/]+\\/drift\\/remap$ | POST | services:read',
    '^\\/services(\\/|$) | GET | services:read',
    '^\\/services(\\/|$) | * | services:write',
    '^\\/scim(\\/|$) | * | directory-provisioning:write',
    '^\\/telemetry\\/frames$ | POST | telemetry:write',
    '^\\/telemetry\\/service-metrics$ | POST | telemetry:write',
    '^\\/telemetry\\/quotas$ | POST | telemetry:write',
    '^\\/telemetry\\/quotas$ | GET | services:read',
    '^\\/connector-holds\\/self$ | GET | tasks:read',
    '^\\/connector-holds$ | GET | services:read',
    '^\\/connector-holds\\/[0-9a-f-]{36}$ | GET | services:read',
    '^\\/connector-holds\\/batch-(set|clear)$ | POST | authenticated',
    '^\\/connector-holds\\/[^/]+\\/release$ | POST | authenticated',
    '^\\/connector-holds\\/account\\/(observations|rollups|release-windows)$ | GET | services:read',
    '^\\/connector-holds\\/enrolment$ | GET | services:read',
    '^\\/connector-holds\\/enrolment(\\/leave)?$ | POST | authenticated',
    '^\\/plugins$ | GET | services:read',
    '^\\/plugin-host\\/[^/]+\\/bridge$ | GET | services:read',
    '^\\/plugin-host\\/choices$ | GET | services:read',
    '^\\/plugin-host\\/[^/]+\\/settings$ | GET | services:read',
    '^\\/plugin-host\\/[^/]+\\/settings\\/account$ | PUT | authenticated',
    '^\\/plugin-host\\/[^/]+\\/choice$ | PUT | authenticated',
    '^\\/plugin-admin$ | GET | authenticated',
    '^\\/plugin-admin\\/[^/]+\\/(policy|settings)$ | GET,PUT | authenticated',
    '^\\/plugin-admin\\/[^/]+\\/settings\\/cleanup$ | POST | authenticated',
    '^\\/telemetry\\/events$ | POST | telemetry:write',
    '^\\/telemetry\\/events\\/batch$ | POST | telemetry:write',
    '^\\/telemetry\\/otlp\\/v1\\/(traces|logs|metrics)$ | POST | telemetry:write',
    '^\\/telemetry\\/otlp\\/[^/]+\\/[^/]+$ | POST | telemetry:write',
    '^\\/telemetry\\/discovery$ | GET | authenticated',
    '^\\/telemetry\\/presence$ | GET | services:read',
    '^\\/telemetry\\/sessions$ | GET | services:read',
    '^\\/telemetry\\/sessions\\/counts$ | GET | services:read',
    '^\\/telemetry\\/sessions\\/[^/]+$ | GET | services:read',
    '^\\/telemetry\\/session-links$ | POST | telemetry:write',
    '^\\/telemetry\\/session-links\\/[^/]+\\/revoke$ | POST | services:write',
    '^\\/telemetry\\/stats$ | GET | services:read',
    '^\\/telemetry\\/stats\\/series$ | GET | services:read',
    // Telemetry design v3 section 3.3 item 3 (E961, TQ4 A): adapter health, the same read family and ceiling.
    '^\\/telemetry\\/adapter-health$ | GET | services:read',
    '^\\/connectors\\/trust-policy$ | GET | services:read',
    '^\\/connectors\\/client\\/status$ | GET | services:read',
    '^\\/connectors\\/pairing\\/policy$ | GET,PUT | authenticated',
    '^\\/connectors\\/[^/]+\\/pairing$ | GET,POST,DELETE | authenticated',
    '^\\/connectors\\/[^/]+\\/pairing\\/[^/]+$ | GET,DELETE | authenticated',
    '^\\/connectors\\/[^/]+\\/pairing\\/[^/]+\\/(approve|deny)$ | POST | authenticated',
    '^\\/connectors\\/setup$ | GET | services:read',
    '^\\/connectors\\/client-state$ | POST | telemetry:write',
    '^\\/connectors\\/[^/]+\\/client-state$ | GET | services:read',
    '^\\/connectors\\/device-inventory$ | GET | services:read',
    '^\\/connectors\\/device-bindings\\/contact$ | POST | telemetry:write',
    '^\\/connectors\\/[^/]+\\/device-(binding|receipts)$ | GET | services:read',
    '^\\/connectors\\/[^/]+\\/device-bindings\\/(pair|test-event)$ | POST | authenticated',
    '^\\/connectors\\/[^/]+\\/device-bindings\\/[^/]+\\/(confirm|move|repair|rotate|retire|lost)$ | POST | authenticated',
    '^\\/connectors\\/[^/]+\\/device-bindings\\/[^/]+\\/alias$ | PATCH | authenticated',
    '^\\/connectors\\/health-notices\\/dismissals$ | GET | services:read',
    '^\\/connectors\\/health-notices\\/dismissals$ | PUT | authenticated',
    '^\\/connectors\\/health-notices\\/dismissals\\/[^/]+\\/[^/]+$ | DELETE | authenticated',
    // Wave 10 F8 (E944): gateway routes require kind='gateway' service, interactive browser cookie, or account caller in handler
    '^\\/gateway\\/verify$ | POST | services:invoke',
    '^\\/gateway\\/verifications\\/confirm$ | POST | services:invoke',
    '^\\/gateway\\/verifications\\/[^/]+\\/status$ | GET | services:invoke',
    '^\\/gateway\\/execute$ | POST | services:invoke',
    '^\\/gateway\\/access-check$ | POST | authenticated',
    '^\\/gateway\\/verifications\\/[^/]+\\/inspect$ | POST | authenticated',
    '^\\/gateway\\/verifications\\/[^/]+\\/approve-browser$ | POST | authenticated',
    '^\\/gateway\\/installations$ | GET | services:read',
    '^\\/gateway\\/venues$ | GET | services:read',
    '^\\/gateway\\/introspect$ | POST | services:invoke',
    '^\\/gateway\\/venues\\/watchdog-report$ | POST | services:invoke',
    '^\\/gateway\\/venues\\/ack-reset$ | POST | services:invoke',
    '^\\/gateway\\/venues\\/watchdog$ | GET | services:read',
    '^\\/assertions\\/invoker\\/introspect$ | POST | authenticated',
    '^\\/gateway\\/confirmations$ | POST | services:invoke',
    '^\\/gateway\\/audiences$ | GET | services:read',
    '^\\/gateway\\/dead-letters$ | GET | services:read',
    '^\\/identity-links\\/platform\\/me$ | GET | authenticated',
    '^\\/identity-links\\/platform\\/me\\/[^/]+$ | DELETE | authenticated',
    '^\\/tools\\/connectors$ | POST | authenticated',
    '^\\/tools\\/connectors\\/[^/]+\\/shares$ | GET,PUT | authenticated',
    '^\\/tools\\/areas$ | GET | authenticated',
    '^\\/tools\\/areas\\/[^/]+\\/audience$ | PUT | authenticated',
    '^\\/tools\\/connectors\\/[^/]+\\/refresh$ | POST | services:write',
    '^\\/tools\\/(connectors|builtins)\\/[^/]+(\\/units\\/[^/]+)?\\/skills\\/[^/]+$ | POST,DELETE | authenticated',
    '^\\/tools\\/connectors\\/[^/]+\\/(enable|disable)$ | POST | authenticated',
    '^\\/tools\\/connectors\\/[^/]+\\/owner$ | PUT | authenticated',
    '^\\/tools\\/settings\\/manager-group$ | GET,PUT | authenticated',
    '^\\/tools(\\/[^/]+)?$ | GET | authenticated',
    '^\\/tool-catalogue\\/?$ | GET | authenticated',
    '^\\/openapi\\.json$ | GET | authenticated',
    '^\\/(models|dashboard)(\\/|$) | GET | tasks:read',
  ];

  // Exact committed snapshot of the additional `:admin` rules opened only to an administrator Main
  const EXPECTED_ADMIN_ADDITIONAL_RULES: ReadonlyArray<string> = [
    '^\\/tasks\\/[^/]+$ | DELETE | tasks:admin',
    '^\\/tasks\\/[^/]+\\/access$ | * | tasks:admin',
    '^\\/blueprints\\/[^/]+\\/versions\\/[^/]+\\/(reject|publish|retire)$ | POST | blueprints:admin',
    '^\\/blueprints\\/[^/]+\\/owner$ | PUT | blueprints:admin',
    '^\\/principals(\\/|$) | * | principals:admin',
    '^\\/credentials(\\/|$) | * | principals:admin',
    '^\\/reports\\/[^/]+$ | DELETE | reports:admin',
    '^\\/projects\\/[^/]+\\/compatibility$ | * | projects:admin',
    '^\\/tasks\\/[^/]+\\/account-owner$ | PUT | tasks:admin',
    '^\\/projects\\/[^/]+\\/owner$ | PUT | projects:admin',
    '^\\/projects\\/[^/]+\\/owner-candidates$ | GET | projects:admin',
    '^\\/phases\\/[^/]+$ | DELETE | phases:admin',
    '^\\/phases\\/[^/]+\\/access$ | * | phases:admin',
    '^\\/personalities\\/[^/]+$ | DELETE | personalities:admin',
    '^\\/skills\\/[^/]+\\/versions\\/[^/]+\\/(publish|retire)$ | * | skills:admin',
    '^\\/skills\\/[^/]+\\/audience$ | * | skills:admin',
    '^\\/skills\\/[^/]+\\/owner$ | PUT | skills:admin',
    '^\\/skills\\/[^/]+$ | DELETE | skills:admin',
    '^\\/stats\\/pricing\\/recalculations$ | GET | services:admin',
    '^\\/stats\\/pricing\\/(entries|fx|preview|recalculate)$ | POST | services:admin',
    '^\\/stats\\/pricing\\/entries\\/[^/]+\\/versions$ | POST | services:admin',
    '^\\/stats\\/pricing\\/settings$ | PATCH | services:admin',
    '^\\/knowledge-repositories\\/forge-(hosts|credentials)$ | POST | knowledge-repositories:admin',
    '^\\/knowledge-repositories\\/forge-(hosts|credentials)\\/[^/]+$ | PATCH | knowledge-repositories:admin',
    '^\\/services\\/[^/]+$ | DELETE | services:admin',
    '^\\/services\\/[^/]+\\/retire$ | * | services:admin',
    '^\\/services\\/[^/]+\\/descriptor\\/versions\\/[^/]+\\/retire$ | * | services:admin',
    // Wave 10 F8 (E944): require protective admin stored login session + step-up inside handler
    '^\\/gateway\\/venues\\/[^/]+\\/narrow$ | POST | services:admin',
    '^\\/gateway\\/venues\\/[^/]+$ | DELETE | services:admin',
    '^\\/identity-links\\/platform$ | GET | principals:admin',
    '^\\/identity-links\\/platform\\/[^/]+$ | DELETE | principals:admin',
  ];

  it('walks RULES at the derived set for ordinary and administrator Main against the committed table and fails on any newly opened route', () => {
    const saved = process.env.RELAYHALL_MAIN_DERIVATION;
    process.env.RELAYHALL_MAIN_DERIVATION = 'on';
    try {
      const userAccount = makeAccountLink('user');
      const userChain = makeChain([makeMainLink(userAccount.principalId), userAccount]);
      const ordinaryScopes = delegationService.scopesInForce(userChain, { scopes: [] }, 'user').scopes;

      const adminAccount = makeAccountLink('admin');
      const adminChain = makeChain([makeMainLink(adminAccount.principalId), adminAccount]);
      const adminScopes = delegationService.scopesInForce(adminChain, { scopes: [] }, 'admin').scopes;

      const formatRule = (r: (typeof RULES)[number]) =>
        `${r.pattern.source} | ${r.methods ? r.methods.join(',') : '*'} | ${r.scope}`;

      const ordinaryOpened = RULES.filter((r) => scopesSatisfy(ordinaryScopes, r.scope)).map(formatRule);
      const ordinaryClosed = RULES.filter((r) => !scopesSatisfy(ordinaryScopes, r.scope));

      expect(ordinaryOpened).toEqual(EXPECTED_ORDINARY_OPEN_RULES);
      for (const r of ordinaryClosed) {
        expect(ORDINARY_MAIN_CLOSED_SCOPES.has(r.scope)).toBe(true);
      }

      const adminAdditional = RULES.filter(
        (r) => !scopesSatisfy(ordinaryScopes, r.scope) && scopesSatisfy(adminScopes, r.scope),
      ).map(formatRule);
      const adminClosed = RULES.filter((r) => !scopesSatisfy(adminScopes, r.scope));

      expect(adminAdditional).toEqual(EXPECTED_ADMIN_ADDITIONAL_RULES);
      for (const r of adminClosed) {
        expect(ADMIN_MAIN_CLOSED_SCOPES.has(r.scope)).toBe(true);
      }

      // Neither ordinary nor administrator Main ever satisfies root or holds:write
      expect(scopesSatisfy(ordinaryScopes, ROOT_SCOPE)).toBe(false);
      expect(scopesSatisfy(adminScopes, ROOT_SCOPE)).toBe(false);
      expect(scopesSatisfy(ordinaryScopes, 'holds:write')).toBe(false);
      expect(scopesSatisfy(adminScopes, 'holds:write')).toBe(false);

      // Read-only (viewer) Main opens ONLY ':read' and 'authenticated' RULES; never any write/use/invoke/admin/root rule
      const viewerAccount = makeAccountLink('viewer');
      const viewerChain = makeChain([makeMainLink(viewerAccount.principalId), viewerAccount]);
      const viewerScopes = delegationService.scopesInForce(viewerChain, { scopes: [] }, 'viewer').scopes;
      const viewerOpened = RULES.filter((r) => scopesSatisfy(viewerScopes, r.scope)).map(formatRule);
      const expectedViewerOpened = EXPECTED_ORDINARY_OPEN_RULES.filter(
        (line) => line.endsWith(':read') || line.endsWith('| authenticated'),
      );
      expect(viewerOpened).toEqual(expectedViewerOpened);
      for (const r of RULES) {
        if (r.scope !== 'authenticated' && !r.scope.endsWith(':read')) {
          expect(scopesSatisfy(viewerScopes, r.scope)).toBe(false);
        }
      }
    } finally {
      if (saved === undefined) delete process.env.RELAYHALL_MAIN_DERIVATION;
      else process.env.RELAYHALL_MAIN_DERIVATION = saved;
    }
  });
});
