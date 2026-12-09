/**
 * Card 59a908da (owner rulings E1253 "B, raise effort only" and E1254): the
 * raise-only order a Shepherd run's effort write is judged on. Derived from
 * the ONE effort list, never a copy of it. The live behaviour (REST, MCP,
 * CLI, person and Connector controls) is in shepherdRunLive.test.ts.
 */
import { TELEMETRY_REASONING_EFFORTS } from '../types/TelemetryEnvelope';
import { effortLowered, effortRank, requestedImplementerEffort, SHEPHERD_EFFORT_LOWER_REFUSED } from '../utils/shepherdEffortRaise';

describe('the raise-only effort order', () => {
  test('follows the one effort list: every later level is a raise, every earlier one a lowering', () => {
    const levels = [...TELEMETRY_REASONING_EFFORTS];
    for (let i = 0; i < levels.length; i += 1) {
      for (let j = 0; j < levels.length; j += 1) {
        expect({ current: levels[i], requested: levels[j], lowered: effortLowered(levels[i], levels[j]) })
          .toEqual({ current: levels[i], requested: levels[j], lowered: j < i });
      }
    }
  });

  test('equal is not a lowering', () => {
    for (const level of TELEMETRY_REASONING_EFFORTS) expect(effortLowered(level, level)).toBe(false);
  });

  test('an unset current effort ranks below none, so any level is a raise; clearing a set effort is a lowering', () => {
    for (const unset of [null, undefined, '']) {
      expect(effortRank(unset)).toBeLessThan(effortRank('none'));
      for (const level of TELEMETRY_REASONING_EFFORTS) {
        expect(effortLowered(unset, level)).toBe(false);
        expect(effortLowered(level, unset)).toBe(true);
      }
    }
  });

  test('a stored value outside the list fails closed: nothing is a raise over it', () => {
    for (const level of TELEMETRY_REASONING_EFFORTS) expect(effortLowered('legacy-level', level)).toBe(true);
  });

  test('the requested effort is the Task thinking or roleProfiles.implementer.effort', () => {
    expect(requestedImplementerEffort({ thinking: 'high' })).toBe('high');
    expect(requestedImplementerEffort({ thinking: null })).toBeNull();
    expect(requestedImplementerEffort({ roleProfiles: { implementer: { effort: 'low' } } })).toBe('low');
    expect(requestedImplementerEffort({ model: 'm', autoStart: true })).toBeUndefined();
    expect(requestedImplementerEffort({ roleProfiles: { verifier: { effort: 'low' } } })).toBeUndefined();
    expect(requestedImplementerEffort(null)).toBeUndefined();
  });

  test('the refusal has its own code', () => {
    expect(SHEPHERD_EFFORT_LOWER_REFUSED).toBe('SHEPHERD_EFFORT_LOWER_REFUSED');
  });
});
