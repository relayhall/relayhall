/**
 * Card 89796bca (owner ruling E1432, design SESSIONS-MY-AGENTS section 7):
 * "My agents" by default, with a switch to everything the caller may see.
 *
 * The truth table of design section 2, row by row, through the two production
 * functions in order: `telemetryReadScopeFor` (who may read what at all) and
 * then `telemetryScopeForWhose` (the narrow-only choice). Login-session rows
 * take their scopes from the production `scopesForRole`, so a role that gained
 * or lost root would move the expectation here with it; the bearer rows carry
 * the scopes a credential of that kind can hold (root is never issued and is
 * stripped from every parented principal), and one row (V-164 C3) carries a
 * root that a parentless credential holds anyway, to pin that the read side
 * decides by the sentinel and not by the transport.
 *
 * The property at the end is checked over every row and every choice: the
 * result is never wider than the input, and it is `root` only when the input
 * is `root` and the caller asked for `all`.
 */
import type { AuthorizationActor, DelegationActorLink } from '../services/AuthorizationService';
import type { StatsReadScope } from '../services/StatsAudience';
import {
  parseTelemetryWhose,
  telemetryReadScopeFor,
  telemetryScopeForWhose,
  TELEMETRY_WHOSE_VALUES,
  type TelemetryReadScope,
  type TelemetryWhose,
} from '../services/TelemetryReadScope';
import { scopesForRole } from '../utils/identityScopes';

const ACCOUNT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTOR_A1 = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const AGENT_A1A = 'a1a0a1a0-a1a0-4a1a-8a1a-a1a0a1a0a1a0';
const ACCOUNT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** Every scope a non-root credential may carry, from the production role table. */
const MINTABLE_NON_ROOT = scopesForRole('operator');

function link(principalId: string, kind: string, parent: string | null, role: string | null = null): DelegationActorLink {
  return {
    principalId, kind, role, parentPrincipalId: parent, boundTaskId: null, legacyIdentity: false,
    ownExpression: { scopes: 'parent', objects: 'parent' },
  } as DelegationActorLink;
}

function loginSession(role: string, principalId = ACCOUNT_A): AuthorizationActor {
  return { principalId, handle: `h-${role}`, role, scopes: scopesForRole(role), authenticated: true, authMethod: 'session' };
}

function bearer(principalId: string, scopes: string[], chain: DelegationActorLink[] | null): AuthorizationActor {
  return {
    principalId, handle: 'b', role: null, scopes, authenticated: true, authMethod: 'principal_api_key',
    delegation: chain ? { links: chain } : null,
  };
}

interface Row {
  readonly caller: string;
  readonly actor: AuthorizationActor;
  /** Expected effective scope for each request; null = refused (403). */
  readonly expect: Record<'absent' | TelemetryWhose, { scope: TelemetryReadScope; whose: TelemetryWhose } | null>;
  readonly canWiden: boolean | null;
}

const ownA = { kind: 'account', accountId: ACCOUNT_A } as const;
const ownB = { kind: 'account', accountId: ACCOUNT_B } as const;
const mineOf = (scope: TelemetryReadScope) => ({ scope, whose: 'mine' as const });
const sameEitherWay = (scope: TelemetryReadScope) => ({ absent: mineOf(scope), mine: mineOf(scope), all: mineOf(scope) });

const ROWS: Row[] = [
  {
    caller: 'Account, role admin, login session',
    actor: loginSession('admin'),
    expect: { absent: mineOf(ownA), mine: mineOf(ownA), all: { scope: { kind: 'root' }, whose: 'all' } },
    canWiden: true,
  },
  {
    caller: 'Account, role orchestrator, login session',
    actor: loginSession('orchestrator'),
    expect: { absent: mineOf(ownA), mine: mineOf(ownA), all: { scope: { kind: 'root' }, whose: 'all' } },
    canWiden: true,
  },
  { caller: 'Account, role operator, login session (623632b0)', actor: loginSession('operator'), expect: sameEitherWay(ownA), canWiden: false },
  { caller: 'Account, role user, login session', actor: loginSession('user'), expect: sameEitherWay(ownA), canWiden: false },
  { caller: 'Account, role viewer, login session', actor: loginSession('viewer'), expect: sameEitherWay(ownA), canWiden: false },
  {
    caller: "Account's own rh_ credential (parentless, no root)",
    actor: bearer(ACCOUNT_A, MINTABLE_NON_ROOT, null), expect: sameEitherWay(ownA), canWiden: false,
  },
  {
    caller: 'Main (a Connector of A)',
    actor: bearer(CONNECTOR_A1, ['services:read', 'tasks:read'], [link(CONNECTOR_A1, 'connector', ACCOUNT_A), link(ACCOUNT_A, 'account', null, 'admin')]),
    expect: sameEitherWay(ownA), canWiden: false,
  },
  {
    caller: 'Connector of A holding services:admin',
    actor: bearer(CONNECTOR_A1, ['services:read', 'services:admin'], [link(CONNECTOR_A1, 'connector', ACCOUNT_A), link(ACCOUNT_A, 'account', null, 'admin')]),
    expect: sameEitherWay(ownA), canWiden: false,
  },
  {
    caller: 'Agent under Connector A1',
    actor: bearer(AGENT_A1A, ['services:read'], [link(AGENT_A1A, 'agent', CONNECTOR_A1), link(CONNECTOR_A1, 'connector', ACCOUNT_A), link(ACCOUNT_A, 'account', null, 'admin')]),
    expect: sameEitherWay(ownA), canWiden: false,
  },
  {
    caller: 'Connector of B (another Account) reads its own Account only',
    actor: bearer('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', ['services:read'], [link('b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'connector', ACCOUNT_B), link(ACCOUNT_B, 'account', null, 'user')]),
    expect: sameEitherWay(ownB), canWiden: false,
  },
  // V-164 C3. "No bearer is root" is a rule of ISSUING: an Account's own
  // credential is refused root at issue and a parented principal has it
  // stripped live. Nothing at READ time strips it from a parentless
  // credential, so if one carried root (an old row, a direct write) it reads
  // as root here, exactly as telemetryReadScopeFor already treats it: mine by
  // default, every Account when it asks for all. The help states the rule as
  // the issue-time rule it is; this row keeps the read side honest about it.
  {
    caller: 'parentless credential whose stored scopes contain root (C3)',
    actor: bearer(ACCOUNT_B, ['root'], null),
    expect: { absent: mineOf(ownB), mine: mineOf(ownB), all: { scope: { kind: 'root' }, whose: 'all' } },
    canWiden: true,
  },
  {
    caller: 'root with no resolvable Account (mine has nothing to narrow to)',
    actor: { principalId: null, handle: 'legacy', role: 'admin', scopes: ['root'], authenticated: true },
    expect: { absent: null, mine: null, all: { scope: { kind: 'root' }, whose: 'all' } },
    canWiden: true,
  },
  {
    caller: 'unauthenticated',
    actor: { principalId: null, handle: '', role: null, scopes: null, authenticated: false },
    expect: { absent: null, mine: null, all: null },
    canWiden: null,
  },
];

function decide(actor: AuthorizationActor, raw: unknown) {
  const whose = parseTelemetryWhose(raw);
  if (whose === null) throw new Error('shape refusal');
  const scope = telemetryReadScopeFor(actor);
  if (!scope) return null;
  return telemetryScopeForWhose(scope, actor, whose);
}

describe('the section 2 truth table (card 89796bca)', () => {
  test.each(ROWS)('$caller', (row) => {
    for (const [label, raw] of [['absent', undefined], ['mine', 'mine'], ['all', 'all']] as const) {
      const got = decide(row.actor, raw);
      const want = row.expect[label];
      if (want === null) {
        expect({ label, got }).toEqual({ label, got: null });
        continue;
      }
      expect({ label, scope: got?.scope, whose: got?.whose }).toEqual({ label, scope: want.scope, whose: want.whose });
      expect({ label, canWiden: got?.canWiden }).toEqual({ label, canWiden: row.canWiden });
    }
  });

  test('a root caller in mine reports its own Account as the scope it read', () => {
    const got = decide(loginSession('admin'), undefined);
    expect(got).toEqual({ scope: ownA, whose: 'mine', canWiden: true, ownAccountId: ACCOUNT_A });
  });

  test('a non-root caller asking for all is answered mine, not refused', () => {
    expect(decide(loginSession('operator'), 'all')).toEqual({ scope: ownA, whose: 'mine', canWiden: false, ownAccountId: ACCOUNT_A });
  });
});

describe('whose is checked by shape before anything is read', () => {
  test.each([['ALL'], [''], [['mine', 'all']], [['mine']], ['everyone'], ['Mine'], [' all'], [1], [null], [{}]])(
    'refuses %p', (raw) => {
      expect(parseTelemetryWhose(raw)).toBeNull();
    });
  test('accepts exactly mine and all, and reads absent as mine', () => {
    expect(parseTelemetryWhose(undefined)).toBe('mine');
    expect(parseTelemetryWhose('mine')).toBe('mine');
    expect(parseTelemetryWhose('all')).toBe('all');
    expect([...TELEMETRY_WHOSE_VALUES]).toEqual(['mine', 'all']);
  });
});

describe('property: never wider than the input', () => {
  test('root comes out only when root went in AND whose is all', () => {
    for (const row of ROWS) {
      const scope = telemetryReadScopeFor(row.actor);
      if (!scope) continue;
      for (const whose of TELEMETRY_WHOSE_VALUES) {
        const got = telemetryScopeForWhose(scope, row.actor, whose);
        if (!got) continue;
        if (got.scope.kind === 'root') {
          expect({ caller: row.caller, in: scope.kind, whose }).toEqual({ caller: row.caller, in: 'root', whose: 'all' });
        } else if (scope.kind === 'account') {
          expect(got.scope).toEqual(scope);
        }
        expect(got.canWiden).toBe(scope.kind === 'root');
      }
    }
  });
});

describe('Stats v2 C2 wall: the whose narrowing takes a TelemetryReadScope, never a StatsReadScope', () => {
  test('compile-time guard', () => {
    const stats = { kind: 'estate', via: 'root' } as unknown as StatsReadScope;
    const actor = loginSession('admin');
    // @ts-expect-error a StatsReadScope is not a TelemetryReadScope (the estate member has no counterpart)
    const attempt = () => telemetryScopeForWhose(stats, actor, 'all');
    expect(typeof attempt).toBe('function');
  });
});
