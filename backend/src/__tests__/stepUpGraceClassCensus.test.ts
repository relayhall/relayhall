/**
 * STEP-UP GRACE CLASS CENSUS (card 0ea090b2; design W95 v1.4 section 3.2,
 * "Census (binding)"; owner ruling E988).
 *
 * The frozen map in `utils/stepUpGrace.ts` classifies every approval kind and
 * every change target as L (grace and batch), B (batch only) or H (always
 * alone). Nothing here is listed by hand that the code can say for itself:
 *   1. it iterates EVERY `APPROVAL_KINDS` value and EVERY registered change
 *      target (after the parity census's loader has loaded every family
 *      module), and is red when one has no class;
 *   2. every target declares `destructive`, and the declaration is checked
 *      against two readings derived from code: (a) the target's exported
 *      accepted-operation constant (an operation value is destructive iff it
 *      matches /delete|erase|purge|hard/), which its validator gates through,
 *      with no operation literal outside the constant; (b) the human-act
 *      catalogue's DELETE rows for the target;
 *   3. an L or B entry is never destructive; an L entry is never decided by
 *      root or one Account, never governs principals:*, never asks a
 *      fingerprint and never carries a Verifier field; a B entry is never
 *      decided by root (by tier, by `changeTargetNeedsRootSession`, or by a
 *      rule that names a root session for some rows); every other kind is H.
 * Each red has its own mutant in scripts/step-up-grace-mutations.py.
 *
 * Owner ruling E1425 (cards aa3f2a58 and 86bdd138; design v0.2 Change 1 and
 * Verifier condition C4) moves exactly kind `credential` and change target
 * `warrant.create` from H to B. The moves are exempted BY NAME below, and the
 * raw counts before them are still checked beside the new numbers.
 */
import fs from 'fs';
import path from 'path';
import { APPROVAL_KINDS } from '../services/ApprovalService';
import { HUMAN_ACT_CATALOGUE, HUMAN_ACT_THIRTY_CATALOGUE } from '../utils/humanActs';
import {
  DESTRUCTIVE_DECLARATIONS, FAMILY_SCOPE_MAP, defineChangeTarget, listRegisteredChangeTargets, type ChangeTargetDefinition,
} from '../utils/changeTargetTable';
import { changeTargetNeedsRootSession } from '../utils/changeTargets';
import { DESTRUCTIVE_OPERATION_PATTERN, isAcceptedOperation } from '../utils/changeTargetOperations';
import {
  APPROVAL_KIND_CLASS, CHANGE_TARGET_CLASS, isVerifierField, mappedApprovalClass,
} from '../utils/stepUpGrace';

const SERVICES = path.join(__dirname, '..', 'services');

/** E1425 (design v0.2 Change 1): the only moves from H to B, by name. Nothing else moved. */
const E1425_MOVED_TARGETS = ['warrant.create'] as const;
const E1425_MOVED_KINDS = ['credential'] as const;
/** Design v0.2 C1: these stay H until the owner answers Q1, and the rest named there stay H by design. */
const STAY_H_PENDING_Q1 = ['credential.issue', 'warrant.resume'] as const;
const STAY_H_BY_DESIGN = ['identity.role', 'credential.scopes', 'warrant.edit', 'warrant.revoke'] as const;

/** Every family module that registers targets, found on disk (the parity census's loader). */
function loadFamilyModules(): string[] {
  const files = fs.readdirSync(SERVICES).filter((f) => /ChangeTargets\.ts$/.test(f)).sort();
  for (const f of files) require(path.join(SERVICES, f));
  return files;
}

/**
 * Census item 2 (a): each target with an `operation` field, the family module
 * that validates it, and the ONE exported constant its validator gates through.
 * A target that gains an `operation` field without an entry here is red.
 */
const OPERATION_CONSTANTS: Record<string, { module: string; constant: string }> = {
  'knowledge.compartment': { module: 'ChangeRequestService.ts', constant: 'KNOWLEDGE_COMPARTMENT_OPERATIONS' },
  'knowledge.shared_writer': { module: 'ChangeRequestService.ts', constant: 'KNOWLEDGE_SHARED_WRITER_OPERATIONS' },
  'plugin.capability': { module: 'PluginChangeTargets.ts', constant: 'PLUGIN_CAPABILITY_OPERATIONS' },
  'service.lifecycle': { module: 'ServiceAndBlueprintChangeTargets.ts', constant: 'SERVICE_LIFECYCLE_OPERATIONS' },
  'knowledge.source_retire': { module: 'ServiceAndBlueprintChangeTargets.ts', constant: 'KNOWLEDGE_SOURCE_RETIRE_OPERATIONS' },
  'blueprint.lifecycle': { module: 'ServiceAndBlueprintChangeTargets.ts', constant: 'BLUEPRINT_LIFECYCLE_OPERATIONS' },
  'task.archive': { module: 'TaskChangeTargets.ts', constant: 'TASK_ARCHIVE_OPERATIONS' },
  'knowledge.forge_declaration': { module: 'RegistryChangeTargets.ts', constant: 'FORGE_DECLARATION_OPERATIONS' },
  'connector.hold_enrolment': { module: 'IdentityAndConnectorChangeTargets.ts', constant: 'CONNECTOR_HOLD_ENROLMENT_OPERATIONS' },
  'connector.hold': { module: 'IdentityAndConnectorChangeTargets.ts', constant: 'CONNECTOR_HOLD_OPERATIONS' },
  'appearance.change': { module: 'ConfigChangeTargets.ts', constant: 'APPEARANCE_CHANGE_OPERATIONS' },
  'webhook.change': { module: 'ConfigChangeTargets.ts', constant: 'WEBHOOK_CHANGE_OPERATIONS' },
  'litellm.change': { module: 'ConfigChangeTargets.ts', constant: 'LITELLM_CHANGE_OPERATIONS' },
  'notification.endpoint': { module: 'ConfigChangeTargets.ts', constant: 'NOTIFICATION_ENDPOINT_OPERATIONS' },
  'directory_group.reference': { module: 'ConfigChangeTargets.ts', constant: 'DIRECTORY_GROUP_REFERENCE_OPERATIONS' },
  'profile.definition': { module: 'ConfigChangeTargets.ts', constant: 'PROFILE_DEFINITION_OPERATIONS' },
  'task.native_quarantine': { module: 'RestChangeTargets.ts', constant: 'TASK_NATIVE_QUARANTINE_OPERATIONS' },
  'group.home_pointer': { module: 'RestChangeTargets.ts', constant: 'GROUP_HOME_POINTER_OPERATIONS' },
  'identity.terminate': { module: 'E716ChangeTargets.ts', constant: 'IDENTITY_TERMINATE_OPERATIONS' },
  'skill.lifecycle': { module: 'E716ChangeTargets.ts', constant: 'SKILL_LIFECYCLE_OPERATIONS' },
  'personality.rows': { module: 'E716ChangeTargets.ts', constant: 'PERSONALITY_ROWS_OPERATIONS' },
  'identity_provider.policy': { module: 'E716ChangeTargets.ts', constant: 'IDENTITY_PROVIDER_POLICY_OPERATIONS' },
  'gateway.installation_bind': { module: 'GatewayChangeTargets.ts', constant: 'GATEWAY_INSTALLATION_BIND_OPERATIONS' },
  'gateway.venue_override': { module: 'GatewayChangeTargets.ts', constant: 'GATEWAY_VENUE_OVERRIDE_OPERATIONS' },
  'gateway.venue_bind': { module: 'GatewayChangeTargets.ts', constant: 'GATEWAY_VENUE_BIND_OPERATIONS' },
  'gateway.broker_audience': { module: 'GatewayChangeTargets.ts', constant: 'GATEWAY_BROKER_AUDIENCE_OPERATIONS' },
  'gateway.watchdog_override': { module: 'GatewayChangeTargets.ts', constant: 'GATEWAY_WATCHDOG_OVERRIDE_OPERATIONS' },
};

const PROBE_LITERALS = ['delete', 'erase', 'purge', 'hard_delete', 'remove_all', 'destroy', 'never-an-operation'];

function constantOf(type: string): readonly string[] {
  const entry = OPERATION_CONSTANTS[type];
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const exported = require(path.join(SERVICES, entry.module))[entry.constant];
  return exported as readonly string[];
}

function sourceOf(module: string): string {
  return fs.readFileSync(path.join(SERVICES, module), 'utf8');
}

/** The operation literals a module compares an operation value against (`op === 'x'`, `x.operation !== 'y'`, `['a'].includes(op)`). */
function operationLiterals(raw: string): string[] {
  // A type test (`typeof change.operation === 'string'`) names no operation.
  const source = raw.replace(/typeof\s+[\w.?]+\s*[!=]==\s*'[a-z]+'/g, '');
  const found: string[] = [];
  const opRef = String.raw`(?:\b(?:op|rawOp|inferredOp|operation|rawAction)\b|\.operation\b)`;
  for (const m of source.matchAll(new RegExp(`${opRef}\\s*[!=]==\\s*'([^']+)'`, 'g'))) found.push(m[1]);
  for (const m of source.matchAll(new RegExp(`'([^']+)'\\s*[!=]==\\s*${opRef}`, 'g'))) found.push(m[1]);
  for (const m of source.matchAll(new RegExp(`\\[([^\\]]*)\\]\\s*\\.includes\\(\\s*${opRef}`, 'g'))) {
    for (const lit of m[1].matchAll(/'([^']+)'/g)) found.push(lit[1]);
  }
  return found;
}

function deleteRowsFor(type: string): number {
  return [...HUMAN_ACT_CATALOGUE, ...HUMAN_ACT_THIRTY_CATALOGUE]
    .filter((row) => row.method === 'DELETE' && row.targetType === type).length;
}

function familyGovernsPrincipals(def: ChangeTargetDefinition): boolean {
  const rule = FAMILY_SCOPE_MAP[def.family];
  return [...rule.readScopes, ...rule.writeScopes, ...rule.adminScopes].some((scope) => scope.startsWith('principals:'));
}

let targets: ChangeTargetDefinition[] = [];

beforeAll(() => {
  loadFamilyModules();
  targets = listRegisteredChangeTargets();
});

describe('census item 1: every approval kind and every change target has a class', () => {
  it('every APPROVAL_KINDS value is classified, and only change is classified per target', () => {
    const unclassified = APPROVAL_KINDS.filter((kind) => APPROVAL_KIND_CLASS[kind] === undefined);
    expect(unclassified).toEqual([]);
    expect(Object.keys(APPROVAL_KIND_CLASS).sort()).toEqual([...APPROVAL_KINDS].sort());
  });

  it('every registered change target is classified, and the map names no target the table lacks', () => {
    expect(targets.length).toBe(89);
    const registered = targets.map((t) => t.type).sort();
    expect(registered.filter((type) => CHANGE_TARGET_CLASS[type] === undefined)).toEqual([]);
    expect(Object.keys(CHANGE_TARGET_CLASS).filter((type) => !registered.includes(type))).toEqual([]);
  });

  it('the classes count L 2 + B 25 + H 62 = 89 after E1425, and the raw L 2 + B 24 + H 63 = 89 with its one named move undone', () => {
    const count = (map: Record<string, string>, cls: string) => Object.values(map).filter((c) => c === cls).length;
    const now: Record<string, string> = { ...CHANGE_TARGET_CLASS };
    expect({ L: count(now, 'L'), B: count(now, 'B'), H: count(now, 'H') }).toEqual({ L: 2, B: 25, H: 62 });
    // The raw census (F9 Tool Registry v1.5 + F8 v1.1 + SD-C1 + X5 + F7-QUOTA S2 + runner identity S1), the exempted move put back.
    const raw: Record<string, string> = { ...now };
    for (const type of E1425_MOVED_TARGETS) {
      expect([type, now[type]]).toEqual([type, 'B']);
      raw[type] = 'H';
    }
    expect({ L: count(raw, 'L'), B: count(raw, 'B'), H: count(raw, 'H') }).toEqual({ L: 2, B: 24, H: 63 });
  });

  it('an unknown kind or target reads as H', () => {
    expect(mappedApprovalClass('never-a-kind', null)).toBe('H');
    expect(mappedApprovalClass('change', 'never.a_target')).toBe('H');
  });
});

describe('census item 2: the destructive attribute against the code', () => {
  it('every target declares destructive, and the declarations name exactly the registered targets', () => {
    const undeclared = targets.filter((t) => !(t.destructive === 'never' || t.destructive === 'always'
      || (Array.isArray(t.destructive) && t.destructive.length > 0))).map((t) => t.type);
    expect(undeclared).toEqual([]);
    expect(Object.keys(DESTRUCTIVE_DECLARATIONS).sort()).toEqual(targets.map((t) => t.type).sort());
    expect(targets.filter((t) => JSON.stringify(t.destructive) !== JSON.stringify(DESTRUCTIVE_DECLARATIONS[t.type])).map((t) => t.type))
      .toEqual([]);
  });

  it('defineChangeTarget refuses a new target without a destructive declaration', () => {
    expect(() => defineChangeTarget({
      type: 'census.no_destructive', family: 'task', actIds: [], filerTier: 'user', decider: 'administrator',
      fields: [], selfDecision: { mode: 'admin_step_up_only' }, built: true,
    } as never)).toThrow(/must declare its destructive attribute/);
    expect(listRegisteredChangeTargets().some((t) => t.type === 'census.no_destructive')).toBe(false);
  });

  it('(a) every target with an operation field names its one exported constant, and its module gates through it', () => {
    const withOperation = targets.filter((t) => t.fields.includes('operation')).map((t) => t.type).sort();
    expect(withOperation).toEqual(Object.keys(OPERATION_CONSTANTS).sort());
    const drift: string[] = [];
    for (const [type, { module, constant }] of Object.entries(OPERATION_CONSTANTS)) {
      const source = sourceOf(module);
      const declarations = source.match(new RegExp(`export const ${constant} = \\[`, 'g')) ?? [];
      if (declarations.length !== 1) drift.push(`${type}: ${constant} declared ${declarations.length} times`);
      if (!new RegExp(`isAcceptedOperation\\(\\s*(?:[^,]*[?:]\\s*)?${constant}\\b`).test(source)) {
        drift.push(`${type}: no validator gates through ${constant}`);
      }
    }
    expect(drift).toEqual([]);
  });

  it('(a) no validator compares an operation against a literal its module constants lack', () => {
    const byModule = new Map<string, Set<string>>();
    for (const [type, { module }] of Object.entries(OPERATION_CONSTANTS)) {
      const set = byModule.get(module) ?? new Set<string>();
      for (const value of constantOf(type)) set.add(value);
      byModule.set(module, set);
    }
    const outside: string[] = [];
    for (const [module, accepted] of byModule) {
      for (const literal of operationLiterals(sourceOf(module))) {
        if (!accepted.has(literal)) outside.push(`${module}: '${literal}'`);
      }
    }
    expect([...new Set(outside)].sort()).toEqual([]);
  });

  it('(a) each constant accepts exactly its own members and refuses every probe literal it lacks', () => {
    const wrong: string[] = [];
    for (const type of Object.keys(OPERATION_CONSTANTS)) {
      const accepted = constantOf(type);
      for (const value of accepted) if (!isAcceptedOperation(accepted, value)) wrong.push(`${type} refuses '${value}'`);
      for (const probe of PROBE_LITERALS) {
        if (!accepted.includes(probe) && isAcceptedOperation(accepted, probe)) wrong.push(`${type} accepts '${probe}'`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('(a) a destructive operation value is named by the declaration', () => {
    const undeclared: string[] = [];
    for (const type of Object.keys(OPERATION_CONSTANTS)) {
      const def = targets.find((t) => t.type === type)!;
      for (const value of constantOf(type).filter((v) => DESTRUCTIVE_OPERATION_PATTERN.test(v))) {
        if (def.destructive === 'never' || (Array.isArray(def.destructive) && !def.destructive.includes(value))) {
          undeclared.push(`${type}: '${value}'`);
        }
      }
    }
    expect(undeclared).toEqual([]);
  });

  it('(b) a target with a DELETE catalogue row never declares never', () => {
    const contradicted = targets.filter((t) => deleteRowsFor(t.type) > 0 && t.destructive === 'never').map((t) => t.type);
    expect(contradicted).toEqual([]);
  });
});

describe('census item 3: what each class may hold', () => {
  it('no L or B target is destructive', () => {
    const destructive = targets.filter((t) => ['L', 'B'].includes(CHANGE_TARGET_CLASS[t.type]) && t.destructive !== 'never')
      .map((t) => t.type);
    expect(destructive).toEqual([]);
  });

  it('no L target is decided by root or one Account, governs principals:*, asks a fingerprint or carries a Verifier field', () => {
    const wrong: string[] = [];
    for (const t of targets.filter((d) => CHANGE_TARGET_CLASS[d.type] === 'L')) {
      if (t.decider.tier === 'root' || t.decider.tier === 'account') wrong.push(`${t.type}: tier ${t.decider.tier}`);
      if (familyGovernsPrincipals(t)) wrong.push(`${t.type}: family ${t.family} governs principals:*`);
      if (t.fingerprintConfirmed) wrong.push(`${t.type}: fingerprint`);
      const verifier = t.fields.filter(isVerifierField);
      if (verifier.length > 0) wrong.push(`${t.type}: Verifier fields ${verifier.join(', ')}`);
    }
    expect(wrong).toEqual([]);
  });

  it('no B target is decided by root, by tier, by a root-session rule or for some rows', () => {
    const wrong: string[] = [];
    for (const t of targets.filter((d) => CHANGE_TARGET_CLASS[d.type] === 'B')) {
      if (t.decider.tier === 'root' || t.decider.tier === 'account') wrong.push(`${t.type}: tier ${t.decider.tier}`);
      if (changeTargetNeedsRootSession(t.type)) wrong.push(`${t.type}: needs a root session`);
      if (/root session/i.test(String(t.decider.rule ?? ''))) wrong.push(`${t.type}: rule names a root session`);
    }
    expect(wrong).toEqual([]);
  });

  it('every kind other than change, grant and credential (E1425) is H; grant and credential are B', () => {
    const batchable: readonly string[] = ['grant', ...E1425_MOVED_KINDS];
    expect(APPROVAL_KINDS.filter((k) => k !== 'change' && !batchable.includes(k) && APPROVAL_KIND_CLASS[k] !== 'H')).toEqual([]);
    expect(batchable.map((k) => [k, APPROVAL_KIND_CLASS[k]])).toEqual(batchable.map((k) => [k, 'B']));
    expect(['agent-mint', 'authority-edit'].map((k) => APPROVAL_KIND_CLASS[k])).toEqual(['H', 'H']);
  });

  it('E1425 leaves credential.issue and warrant.resume H pending Q1, and identity.role, credential.scopes, warrant.edit and warrant.revoke H', () => {
    const named = [...STAY_H_PENDING_Q1, ...STAY_H_BY_DESIGN];
    expect(named.map((t) => [t, mappedApprovalClass('change', t)])).toEqual(named.map((t) => [t, 'H']));
    expect(E1425_MOVED_TARGETS.map((t) => mappedApprovalClass('change', t))).toEqual(['B']);
    expect(E1425_MOVED_KINDS.map((k) => mappedApprovalClass(k, null))).toEqual(['B']);
  });

  it('the map cannot be edited at runtime', () => {
    expect(Object.isFrozen(CHANGE_TARGET_CLASS)).toBe(true);
    expect(Object.isFrozen(APPROVAL_KIND_CLASS)).toBe(true);
  });
});
