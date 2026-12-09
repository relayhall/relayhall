/**
 * DECIDER PARITY CENSUS (design section 8.3: "an approval never does what its
 * decider could not do directly").
 *
 * For EVERY registered change target, both sides are derived, never listed:
 *   - the DIRECT DOOR: every human-act catalogue row whose `targetType` is the
 *     target, and the scope `requiredScopeFor(method, route)` gives that route
 *     in the scope map;
 *   - the DECIDER: the target definition's `decider` (its tier and the scopes
 *     it requires), read from the runtime registry once every family module
 *     has loaded, and again from the seeded table after a reset.
 * The census goes red when the decider could be a session the direct door
 * would refuse: a root-sentinel door decided by anything but a root session,
 * or a door scope the weakest admitted decider need not hold. It also binds
 * the declared self-decision mode to the tier (the mode is read at runtime,
 * so a tier the mode does not admit is dead or wrong), and every `account`
 * target to the hook that names its one deciding Account.
 */

import fs from 'fs';
import path from 'path';
import { HUMAN_ACT_CATALOGUE } from '../utils/humanActs';
import {
  SELF_DECISION_MODE_STANDINGS,
  defineChangeTarget,
  getChangeTargetDefinition,
  listRegisteredChangeTargets,
  resetChangeTargetTableForTests,
  type ChangeTargetDefinition,
} from '../utils/changeTargetTable';
import { CHANGE_TARGET_TYPES } from '../utils/changeTargets';
import { requiredScopeFor, scopesSatisfy, type RequiredScope } from '../utils/scopeMap';
import { scopesForRole } from '../utils/identityScopes';

const SERVICES = path.join(__dirname, '..', 'services');

/** Every family module that registers targets, found on disk (not listed). */
function loadFamilyModules(): string[] {
  const files = fs.readdirSync(SERVICES).filter((f) => /ChangeTargets\.ts$/.test(f)).sort();
  for (const f of files) require(path.join(SERVICES, f));
  return files;
}

/** The standings each decider tier admits (what `changeDeciderArm` can answer for it). */
function tierStandings(def: ChangeTargetDefinition): string[] {
  switch (def.decider.tier) {
    case 'root': return ['root'];
    case 'administrator': return def.decider.admitsToolManagerGroup ? ['root', 'administrator', 'tool-manager'] : ['root', 'administrator'];
    case 'account': return ['owner'];
    default: {
      const out = ['root', 'administrator', 'owner'];
      if (!def.decider.personOwnerOnly) out.push('group-owner');
      if (def.decider.admitsManagerTier) out.push('group-manager');
      return out;
    }
  }
}

/**
 * The scopes the WEAKEST session a tier admits is guaranteed to hold: root
 * holds the sentinel; the weakest administrator role is `operator`; an owner,
 * a repository registrant or an account-tier Account may hold any role, so it
 * is guaranteed only what the definition re-checks at apply (requiredScopes).
 */
/**
 * A live object-action check (`decider.objectAction` on a project, phase, task,
 * report or skill) runs the decider's own authorization against the object at
 * that action, and its role ceiling with it: a viewer owner is refused
 * DECIDER_CEILING_EXCEEDED (changeRequestObjectTargetsLive R1-R6, R13-R15). So
 * it guarantees the object family's scope at that action.
 */
const OBJECT_SCOPE_FAMILY: Readonly<Record<string, string>> = {
  project: 'projects', phase: 'phases', task: 'tasks', report: 'reports', skill: 'skills',
};
function objectActionScopes(def: ChangeTargetDefinition): string[] {
  const family = def.objectType ? OBJECT_SCOPE_FAMILY[def.objectType] : undefined;
  const action = def.decider.objectAction;
  if (!family || !action) return [];
  return action === 'admin' ? [`${family}:admin`, `${family}:write`] : [`${family}:write`];
}

function guaranteedScopes(def: ChangeTargetDefinition): string[] {
  const required = [...(def.decider.requiredScopes ?? []), ...objectActionScopes(def)];
  if (def.decider.tier === 'root') return ['root'];
  if (def.decider.tier === 'administrator') return [...scopesForRole('operator'), ...required];
  return required;
}

interface Door { actId: string; method: string; route: string; scope: RequiredScope }

function doorsOf(type: string): Door[] {
  return HUMAN_ACT_CATALOGUE
    .filter((row) => row.targetType === type)
    .map((row) => ({ actId: row.actId, method: row.method, route: row.route, scope: requiredScopeFor(row.method, row.route) }));
}

/**
 * The targets that have NO human-act catalogue row, so no direct door the
 * census can compare against. Named, not skipped: the list may only shrink.
 * A new target without a door fails the census, and an entry that gains a
 * catalogue row fails until it is removed here.
 */
const NO_DIRECT_DOOR_ROW: readonly string[] = [
  'knowledge.compartment',
  'credential.revoke',
  'report.account_owner',
  'phase.goal',
  'report.visibility',
  'knowledge.repository_erase',
  'knowledge.source_retire',
  // Note erase design v1.4 section 2.3: no caller verb removes a note's bytes, so the request is the only path.
  'knowledge.note_erase',
  // DD-7 (document door section 10): nor a document's; retire is the door's last act on it.
  'knowledge.document_erase',
  // SD-C1 (migration 219): schema + census registration before SD-C2 builds naming/share routes.
  'task.connector_selection',
  'service.selectability_share',
];

/** 0 authenticated < 1 a read < 2 any other verb < 3 an admin scope < 4 root. */
function rank(scope: RequiredScope): number {
  if (scope === 'authenticated') return 0;
  if (scope === 'root') return 4;
  if (scope.endsWith(':read')) return 1;
  if (scope.endsWith(':admin')) return 3;
  return 2;
}

/**
 * The census over the CURRENT registry: one line per violation. A target with
 * several doors is compared with its weakest one (the act is direct for anyone
 * one of its doors admits); a target whose every door is the root sentinel is
 * decided by a root session only.
 */
export function deciderParityViolations(defs: ChangeTargetDefinition[]): string[] {
  const out: string[] = [];
  for (const def of defs) {
    const doors = doorsOf(def.type);
    if (doors.length > 0) {
      const weakest = [...doors].sort((a, b) => rank(a.scope) - rank(b.scope))[0];
      if (weakest.scope === 'root' && def.decider.tier !== 'root') {
        out.push(`${def.type}: every direct door is the root sentinel (${doors.map((d) => `${d.actId} ${d.method} ${d.route}`).join('; ')}) but its decider tier is '${def.decider.tier}'`);
      } else if (!scopesSatisfy(guaranteedScopes(def), weakest.scope)) {
        out.push(`${def.type}: its weakest direct door ${weakest.actId} ${weakest.method} ${weakest.route} needs ${weakest.scope}, which a '${def.decider.tier}' decider with requiredScopes [${(def.decider.requiredScopes ?? []).join(', ')}] need not hold`);
      }
    }
    const modeAdmits = SELF_DECISION_MODE_STANDINGS[def.selfDecision.mode] ?? [];
    const dead = tierStandings(def).filter((standing) => !modeAdmits.includes(standing));
    if (dead.length === tierStandings(def).length) {
      out.push(`${def.type}: its self-decision mode '${def.selfDecision.mode}' admits none of the standings its '${def.decider.tier}' tier decides with`);
    }
    if (def.decider.tier === 'account' && typeof def.deciderAccount !== 'function') {
      out.push(`${def.type}: an 'account' tier target names no deciding Account (deciderAccount)`);
    }
  }
  return out;
}

describe('decider parity census (section 8.3: no approval does what its decider could not do directly)', () => {
  const families = loadFamilyModules();
  const runtime = listRegisteredChangeTargets().map((d) => ({ ...d }));

  it('finds the family modules on disk and every migration-bound target type in the registry', () => {
    expect(families.length).toBeGreaterThan(0);
    const registered = new Set(runtime.map((d) => d.type));
    expect(CHANGE_TARGET_TYPES.filter((t) => !registered.has(t))).toEqual([]);
  });

  it('every target without a catalogue row is named in the shrink-only exemption list, and every entry still lacks one', () => {
    const doorless = runtime.filter((d) => doorsOf(d.type).length === 0).map((d) => d.type).sort();
    expect(doorless).toEqual([...NO_DIRECT_DOOR_ROW].sort());
  });

  it('every runtime target: its decider is no weaker than its direct door', () => {
    expect(deciderParityViolations(runtime)).toEqual([]);
  });

  it('the seeded table (after a reset) agrees: the table itself never names a weaker decider', () => {
    // The reset re-seeds the table and re-attaches the runtime handlers the
    // family modules registered, so the registry is the seeded copy here.
    resetChangeTargetTableForTests();
    expect(deciderParityViolations(listRegisteredChangeTargets())).toEqual([]);
  });

  it('every account-tier target names its deciding Account at runtime', () => {
    const account = runtime.filter((d) => d.decider.tier === 'account');
    expect(account.length).toBeGreaterThan(0);
    for (const def of account) expect(typeof getChangeTargetDefinition(def.type)?.deciderAccount === 'function' || typeof def.deciderAccount === 'function').toBe(true);
  });

  it('negative control: weakening ONE root-sentinel target to administrator turns the census red, and only for it', () => {
    const rootDoor = runtime.find((d) => d.decider.tier === 'root' && doorsOf(d.type).length > 0 && doorsOf(d.type).every((door) => door.scope === 'root'));
    expect(rootDoor).toBeDefined();
    const weakened = { ...rootDoor!, decider: { ...rootDoor!.decider, tier: 'administrator' as const } };
    const red = deciderParityViolations(runtime.map((d) => (d.type === rootDoor!.type ? weakened : d)));
    expect(red).toHaveLength(1);
    expect(red[0]).toContain(rootDoor!.type);
  });

  it('negative control: dropping the required admin scope of an owner-tier decider turns the census red', () => {
    const scoped = runtime.find((d) => d.decider.tier !== 'root' && d.decider.tier !== 'administrator'
      && doorsOf(d.type).length > 0 && (d.decider.requiredScopes ?? []).length > 0 && objectActionScopes(d).length === 0
      && rank([...doorsOf(d.type)].sort((a, b) => rank(a.scope) - rank(b.scope))[0].scope) >= 2);
    expect(scoped).toBeDefined();
    const weakened = { ...scoped!, decider: { ...scoped!.decider, requiredScopes: [] } };
    const red = deciderParityViolations(runtime.map((d) => (d.type === scoped!.type ? weakened : d)));
    expect(red.some((line) => line.startsWith(`${scoped!.type}:`))).toBe(true);
  });

  it('negative control: a mode that admits none of its tier\'s standings is caught', () => {
    const ownerTier = runtime.find((d) => d.decider.tier === 'account');
    expect(ownerTier).toBeDefined();
    const wrong = { ...ownerTier!, selfDecision: { ...ownerTier!.selfDecision, mode: 'admin_step_up_only' as const } };
    expect(deciderParityViolations([wrong]).some((line) => line.includes('admits none'))).toBe(true);
  });

  it('a family module that re-declares a seeded target with a weaker decider refuses to load', () => {
    const seeded = runtime.find((d) => d.type === 'webhook.change');
    expect(seeded?.decider.tier).toBe('root');
    expect(() => defineChangeTarget({
      type: 'webhook.change', actIds: [...seeded!.actIds], filerTier: seeded!.filerTier,
      decider: { tier: 'administrator' }, storedSession: seeded!.storedSession, objectType: seeded!.objectType,
      fields: [...seeded!.fields], selfDecision: { ...seeded!.selfDecision }, built: true,
    })).toThrow(/re-declares its decider authority differently/);
  });
});
