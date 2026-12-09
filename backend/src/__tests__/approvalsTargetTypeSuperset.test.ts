/**
 * approvalsTargetTypeSuperset.test.ts — Runner identity design v0.2 section D,
 * migration rule B4.3 (card 7ad3f3f0). Static: reads every published migration
 * that restates approvals_target_type_check, in ledger order, and proves each
 * restatement keeps every value of the one before it. A lane that regenerates
 * the list on a stale base and so silently drops a neighbour's value goes red
 * here before its migration can run.
 *
 * One NAMED exemption, never a pattern: migration 215 restated from a base
 * older than 207 and dropped the four tool targets (the known lost update);
 * migration 216 repaired it as the union, which this test proves too
 * (216 ⊇ 207 ∪ 215).
 *
 * The newest restatement equals CHANGE_TARGET_TYPES (order included), and the
 * guard array at the head of migration 234 equals that file's CHECK list.
 */
import fs from 'fs';
import path from 'path';
import { CHANGE_TARGET_TYPES } from '../utils/changeTargets';

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const ANCHOR = 'ADD CONSTRAINT approvals_target_type_check';

/** The one restatement exempt from the superset rule, by name, and what it lost. */
const NAMED_EXEMPTIONS: Record<string, string[]> = {
  '215_f8_messaging_gateway_completion.sql': [
    'tool.connector.enable', 'tool.connector.disable', 'tool.connector.owner', 'tool.manager_group.set',
  ],
};

function checkList(text: string): string[] {
  const at = text.indexOf(ANCHOR);
  return [...text.slice(at, text.indexOf('));', at)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
}

const restatements = fs.readdirSync(MIGRATIONS)
  .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
  .sort()
  .map((name) => ({ name, text: fs.readFileSync(path.join(MIGRATIONS, name), 'utf8') }))
  .filter(({ text }) => text.includes(ANCHOR))
  .map(({ name, text }) => ({ name, text, values: checkList(text) }));

describe('approvals_target_type_check restatements never drop a value (design v0.2 B4)', () => {
  it('finds the restatement chain, ending at migration 234', () => {
    expect(restatements.length).toBeGreaterThanOrEqual(23);
    expect(restatements[0].name).toBe('158_universal_change_requests.sql');
    expect(restatements[restatements.length - 1].name).toBe('234_invoker_provenance_and_disclosure.sql');
    for (const r of restatements) {
      expect(r.text.split(ANCHOR).length - 1).toBe(1);
      expect(new Set(r.values).size).toBe(r.values.length);
      expect(r.values.length).toBeGreaterThan(0);
    }
  });

  it('each restatement is a superset of the one before it, but for the one named exemption', () => {
    const drops: string[] = [];
    for (let i = 1; i < restatements.length; i += 1) {
      const prev = restatements[i - 1];
      const cur = restatements[i];
      const missing = prev.values.filter((v) => !cur.values.includes(v));
      const exempt = NAMED_EXEMPTIONS[cur.name];
      if (exempt) {
        expect(missing).toEqual(exempt);
        continue;
      }
      if (missing.length > 0) drops.push(`${cur.name} drops ${missing.join(', ')} held by ${prev.name}`);
    }
    expect(drops).toEqual([]);
  });

  it('the exemption is repaired by 216 as the union of 207 and 215', () => {
    const by = (name: string) => restatements.find((r) => r.name === name)!.values;
    const union = new Set([...by('207_tool_registry.sql'), ...by('215_f8_messaging_gateway_completion.sql')]);
    const repaired = by('216_rc_approvals_target_type_union.sql');
    expect([...union].filter((v) => !repaired.includes(v))).toEqual([]);
  });

  it('the newest restatement equals CHANGE_TARGET_TYPES, order included', () => {
    expect(restatements[restatements.length - 1].values).toEqual([...CHANGE_TARGET_TYPES]);
  });

  it("migration 234's guard array equals its CHECK list and the guard runs before any change", () => {
    const text = restatements.find((r) => r.name === '234_invoker_provenance_and_disclosure.sql')!.text;
    const g = text.indexOf('restated TEXT[] := ARRAY[');
    const guard = [...text.slice(g, text.indexOf('];', g)).matchAll(/'([a-z_.]+)'/g)].map((m) => m[1]);
    expect(guard).toEqual(checkList(text));
    expect(guard).toHaveLength(89);
    expect(text.indexOf('DO $guard$')).toBeLessThan(text.indexOf('ALTER TABLE'));
    expect(text).toMatch(/RAISE EXCEPTION 'migration 234 would drop approvals target types/);
  });
});
