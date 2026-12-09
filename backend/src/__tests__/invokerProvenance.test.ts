/**
 * invokerProvenance.test.ts — Runner identity design v0.2 A-1 and A-9 (slice S1,
 * card 7ad3f3f0). Pure: the canonical unitInputs hash and the A-1 decision
 * table. The live suite runnerInvokerIdentityLive proves the same rows through
 * the real arm, re-arm, create and Blueprint paths.
 */
import crypto from 'crypto';
import {
  canonicalJson, canonicalUnitInputsHash, currentSnapshotOf, decideInvocation, snapshotsEqual, storedSnapshotOf,
  type InvocationFacts,
} from '../services/InvokerProvenance';

const sha = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const PERSON = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '22222222-2222-4222-8222-222222222222';
const OTHER_PERSON = '33333333-3333-4333-8333-333333333333';
const GROUP = '44444444-4444-4444-8444-444444444444';
const INSTANCE = '55555555-5555-4555-8555-555555555555';

function facts(over: Partial<InvocationFacts>): InvocationFacts {
  return {
    act: 'arm', actor: null, actorIsAutomatedShepherd: false,
    current: { invokerPrincipalId: null, basis: null, retryCount: 0, blueprintInstanceId: null },
    profileEqualsSnapshot: false, ...over,
  };
}
const human = (id = PERSON) => ({ principalId: id, kind: 'human', rootId: id, rootKind: 'human' });
const connector = (rootId: string | null = PERSON, rootKind: string | null = 'human') => ({ principalId: CONNECTOR, kind: 'connector', rootId, rootKind });

describe('canonical unitInputs hash (A-9)', () => {
  it('sorts keys, drops whitespace and keeps values as typed', () => {
    expect(canonicalJson({ b: 1, a: 'x', c: [true, null, { z: 2, y: '2' }] })).toBe('{"a":"x","b":1,"c":[true,null,{"y":"2","z":2}]}');
    expect(canonicalUnitInputsHash({ b: 1, a: 'x' })).toBe(sha('{"a":"x","b":1}'));
    expect(canonicalUnitInputsHash({ a: 'x', b: 1 })).toBe(canonicalUnitInputsHash({ b: 1, a: 'x' }));
  });
  it('distinguishes a number from its string and absent inputs hash as {}', () => {
    expect(canonicalUnitInputsHash({ n: 1 })).not.toBe(canonicalUnitInputsHash({ n: '1' }));
    expect(canonicalUnitInputsHash(undefined)).toBe(sha('{}'));
    expect(canonicalUnitInputsHash(null)).toBe(sha('{}'));
    expect(canonicalUnitInputsHash({ s: 'é' })).toBe(sha('{"s":"é"}'));
  });
});

describe('the armed snapshot (A-9)', () => {
  const row = {
    execution_service_id: CONNECTOR.toUpperCase(), execution_descriptor_version: 3,
    execution_profile: { unitRef: 'build.run', unitInputs: { b: 2, a: 1 } },
  };
  it('reads the four current values', () => {
    expect(currentSnapshotOf(row)).toEqual({ serviceId: CONNECTOR, unitRef: 'build.run', descriptorVersion: 3, inputsHash: sha('{"a":1,"b":2}') });
    expect(currentSnapshotOf({ ...row, execution_profile: JSON.stringify(row.execution_profile) }).unitRef).toBe('build.run');
  });
  it('never records a malformed unit reference or version', () => {
    expect(currentSnapshotOf({ ...row, execution_profile: { unitRef: 'Bad Ref' } }).unitRef).toBeNull();
    expect(currentSnapshotOf({ ...row, execution_descriptor_version: 0 }).descriptorVersion).toBeNull();
  });
  it('equals only when all four values are equal, and no snapshot never equals', () => {
    const current = currentSnapshotOf(row);
    const stored = storedSnapshotOf({ armed_service_id: CONNECTOR, armed_unit_ref: 'build.run', armed_descriptor_version: 3, armed_inputs_hash: current.inputsHash });
    expect(snapshotsEqual(current, stored)).toBe(true);
    expect(snapshotsEqual(current, storedSnapshotOf({}))).toBe(false);
    expect(snapshotsEqual(current, { ...stored!, unitRef: 'build.other' })).toBe(false);
    expect(snapshotsEqual(current, { ...stored!, descriptorVersion: 4 })).toBe(false);
    expect(snapshotsEqual(current, { ...stored!, serviceId: GROUP })).toBe(false);
    expect(snapshotsEqual(current, { ...stored!, inputsHash: sha('{}') })).toBe(false);
  });
});

describe('the A-1 table', () => {
  it('a person arms, re-arms or creates armed: that person, basis armed, snapshot now', () => {
    for (const act of ['arm', 'rearm', 'create'] as const) {
      expect(decideInvocation(facts({ act, actor: human() }))).toEqual({
        invokerPrincipalId: PERSON, basis: 'armed', chainPrincipalId: null, take: 'now', retryCount: 0, blueprintInstanceId: null,
      });
    }
  });
  it('a Blueprint step created armed: the instantiating person, basis blueprint, the instance kept', () => {
    expect(decideInvocation(facts({ act: 'blueprint', actor: human(), blueprintInstanceId: INSTANCE }))).toEqual({
      invokerPrincipalId: PERSON, basis: 'blueprint', chainPrincipalId: null, take: 'now', retryCount: 0, blueprintInstanceId: INSTANCE,
    });
  });
  it('an automation instantiating: its owning Account, delegated', () => {
    const d = decideInvocation(facts({ act: 'blueprint', actor: connector(), blueprintInstanceId: INSTANCE }));
    expect(d).toMatchObject({ invokerPrincipalId: PERSON, basis: 'delegated', chainPrincipalId: CONNECTOR, blueprintInstanceId: INSTANCE });
  });
  it('the automated Shepherd re-arms with an equal profile: the original person kept, retry + 1, snapshot kept', () => {
    for (const basis of ['armed', 'retry', 'blueprint']) {
      const d = decideInvocation(facts({
        act: 'rearm', actor: connector(OTHER_PERSON), actorIsAutomatedShepherd: true, profileEqualsSnapshot: true,
        current: { invokerPrincipalId: PERSON, basis, retryCount: 2, blueprintInstanceId: null },
      }));
      expect(d).toEqual({ invokerPrincipalId: PERSON, basis: 'retry', chainPrincipalId: CONNECTOR, take: 'keep', retryCount: 3, blueprintInstanceId: null });
    }
  });
  it('the Shepherd re-arms after an edit: delegated to its owner, snapshot now', () => {
    const d = decideInvocation(facts({
      act: 'rearm', actor: connector(OTHER_PERSON), actorIsAutomatedShepherd: true, profileEqualsSnapshot: false,
      current: { invokerPrincipalId: PERSON, basis: 'armed', retryCount: 0, blueprintInstanceId: null },
    }));
    expect(d).toEqual({ invokerPrincipalId: OTHER_PERSON, basis: 'delegated', chainPrincipalId: CONNECTOR, take: 'now', retryCount: 0, blueprintInstanceId: null });
  });
  it('a re-arm by an automation that is not the Shepherd, or over a delegated or empty invocation, is not a retry', () => {
    const base = { act: 'rearm' as const, actor: connector(OTHER_PERSON), profileEqualsSnapshot: true };
    expect(decideInvocation(facts({ ...base, actorIsAutomatedShepherd: false, current: { invokerPrincipalId: PERSON, basis: 'armed', retryCount: 0, blueprintInstanceId: null } })).basis).toBe('delegated');
    expect(decideInvocation(facts({ ...base, actorIsAutomatedShepherd: true, current: { invokerPrincipalId: PERSON, basis: 'delegated', retryCount: 0, blueprintInstanceId: null } })).basis).toBe('delegated');
    expect(decideInvocation(facts({ ...base, actorIsAutomatedShepherd: true })).basis).toBe('delegated');
  });
  it('an automated arm (not a re-arm) is never a retry', () => {
    const d = decideInvocation(facts({
      act: 'arm', actor: connector(OTHER_PERSON), actorIsAutomatedShepherd: true, profileEqualsSnapshot: true,
      current: { invokerPrincipalId: PERSON, basis: 'armed', retryCount: 0, blueprintInstanceId: null },
    }));
    expect(d).toMatchObject({ invokerPrincipalId: OTHER_PERSON, basis: 'delegated', take: 'now' });
  });
  it('no human behind the chain: no invoker and no basis, the snapshot still taken', () => {
    expect(decideInvocation(facts({ actor: connector(GROUP, 'group') }))).toEqual({
      invokerPrincipalId: null, basis: null, chainPrincipalId: CONNECTOR, take: 'now', retryCount: 0, blueprintInstanceId: null,
    });
    expect(decideInvocation(facts({ actor: null }))).toMatchObject({ invokerPrincipalId: null, basis: null, take: 'now' });
  });
});
