/**
 * The `rh.ai.telemetry/1.0` FREEZE and the §2.2.2 kind-vocabulary delta.
 *
 * These assertions are deliberately anchored OUTSIDE the TypeScript module
 * under test: the base vocabulary is read out of migration 055 (which this
 * card did not write) and the widened vocabulary out of migration 111's SQL.
 * A drift between the TypeScript map and the database CHECK therefore reddens
 * here rather than at 3am on a live ingest.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import {
  TELEMETRY_ACCEPTED_OUTCOME_FIELDS,
  TELEMETRY_REFUSED_OUTCOME_FIELDS,
  TELEMETRY_VALIDATOR_FIELD_SETS,
  validateTelemetryEnvelope,
} from '../utils/telemetryEnvelopeValidator';
import { applyTelemetryPolicy, TELEMETRY_REASONING_EFFORTS_TIER0 } from '../services/TelemetryPolicyEngine';
import {
  TELEMETRY_CORRELATION_MAX_TASK_IDS,
  TELEMETRY_ENVELOPE_SCHEMA_VERSION_1_2,
  SESSION_EVENT_KINDS_055,
  TELEMETRY_ENVELOPE_ACCEPTED_MAJORS,
  TELEMETRY_ENVELOPE_ACCEPTED_MINOR,
  TELEMETRY_ENVELOPE_SCHEMA_VERSION_1_1,
  TELEMETRY_REASONING_EFFORTS,
  TELEMETRY_ENVELOPE_KINDS,
  TELEMETRY_ENVELOPE_KIND_TO_EVENT_KIND,
  TELEMETRY_ENVELOPE_SCHEMA_VERSION,
} from '../types/TelemetryEnvelope';

const MIGRATIONS = path.resolve(__dirname, '../migrations');

function readMigration(name: string): string {
  return fs.readFileSync(path.join(MIGRATIONS, name), 'utf8');
}

/** Pull the literal set out of a `CHECK (event_kind IN ( ... ))` clause. */
function eventKindsInCheck(sql: string, marker: string): string[] {
  const start = sql.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const open = sql.indexOf('(', sql.indexOf('event_kind IN', start));
  let depth = 0;
  let end = open;
  for (let i = open; i < sql.length; i += 1) {
    if (sql[i] === '(') depth += 1;
    else if (sql[i] === ')') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  const body = sql.slice(open + 1, end);
  return [...body.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}

describe('rh.ai.telemetry/1.0 freeze', () => {
  it('names the ratified schema version and accepts exactly major 1', () => {
    expect(TELEMETRY_ENVELOPE_SCHEMA_VERSION).toBe('rh.ai.telemetry/1.0');
    expect([...TELEMETRY_ENVELOPE_ACCEPTED_MAJORS]).toEqual([1]);
  });

  it('carries exactly the eleven ratified kinds (design 7d5c0cdc §4.2)', () => {
    expect([...TELEMETRY_ENVELOPE_KINDS].sort()).toEqual([
      'agent_step', 'audit', 'error', 'feedback', 'health', 'metric',
      'model_call', 'session', 'tool_call', 'turn', 'usage',
    ]);
  });
});

describe('rh.ai.telemetry/1.1 — the one additive field (slice S-D1)', () => {
  it('1.0 stays the frozen label; 1.1 is the first minor (the receiver now advertises 1.2, below)', () => {
    expect(TELEMETRY_ENVELOPE_SCHEMA_VERSION_1_1).toBe('rh.ai.telemetry/1.1');
    expect(TELEMETRY_ENVELOPE_ACCEPTED_MINOR).toBeGreaterThanOrEqual(1);
  });

  it('the effort list is exactly the owner\'s fixed list (Q4 = A), in order', () => {
    expect([...TELEMETRY_REASONING_EFFORTS]).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('Tier 0 keeps exactly the list the validator accepts (no drift between the two copies)', () => {
    expect([...TELEMETRY_REASONING_EFFORTS_TIER0]).toEqual([...TELEMETRY_REASONING_EFFORTS]);
  });

  it('the model block admits the field, and the frozen interface declares it', () => {
    expect([...TELEMETRY_VALIDATOR_FIELD_SETS.model()].sort())
      .toEqual(['operation', 'provider', 'reasoning_effort', 'requested', 'resolved']);
    const declared = interfaceMembers(fs.readFileSync(ENVELOPE_TYPES_PATH, 'utf8'), 'TelemetryEnvelopeModel');
    expect(declared.sort()).toEqual(['operation', 'provider', 'reasoning_effort', 'requested', 'resolved']);
  });
});

describe('rh.ai.telemetry/1.2 — task_ids and parent_session_id (telemetry design v3 section 4.1, E961)', () => {
  const TASK = '0a1b2c3d-0000-4000-8000-00000000000a';
  let prevPeppers: string | undefined;
  let prevActive: string | undefined;
  beforeAll(() => {
    prevPeppers = process.env.RELAYHALL_TELEMETRY_PEPPERS;
    prevActive = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
    process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ t: Buffer.alloc(32, 7).toString('base64') });
    process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 't';
  });
  afterAll(() => {
    if (prevPeppers === undefined) delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
    else process.env.RELAYHALL_TELEMETRY_PEPPERS = prevPeppers;
    if (prevActive === undefined) delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
    else process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = prevActive;
  });
  const base = (correlation: Record<string, unknown>, schema = 'rh.ai.telemetry/1.2') => ({
    schema_version: schema, event_id: 'e-1', kind: 'model_call',
    source: { product: 'antigravity', adapter: 'antigravity-transcript' }, correlation,
  });

  it('the receiver advertises minor 2, and 1.2 is its label', () => {
    expect(TELEMETRY_ENVELOPE_ACCEPTED_MINOR).toBe(2);
    expect(TELEMETRY_ENVELOPE_SCHEMA_VERSION_1_2).toBe('rh.ai.telemetry/1.2');
    expect(TELEMETRY_CORRELATION_MAX_TASK_IDS).toBe(16);
  });

  it('the correlation block admits exactly the 1.0 fields plus the two 1.2 fields, and the frozen interface declares them', () => {
    const expected = ['attempt_id', 'conversation_id', 'parent_session_id', 'parent_span_id', 'request_id',
      'session_id', 'span_id', 'task_ids', 'tool_call_id', 'trace_id'];
    expect([...TELEMETRY_VALIDATOR_FIELD_SETS.correlation()].sort()).toEqual(expected);
    const declared = interfaceMembers(fs.readFileSync(ENVELOPE_TYPES_PATH, 'utf8'), 'TelemetryEnvelopeCorrelation');
    expect(declared.sort()).toEqual(expected);
  });

  it('accepts canonical Task ids under any 1.x label, and refuses every other shape', () => {
    expect(validateTelemetryEnvelope(base({ task_ids: [TASK] })).ok).toBe(true);
    expect(validateTelemetryEnvelope(base({ task_ids: [TASK] }, 'rh.ai.telemetry/1.0')).ok).toBe(true);
    expect(validateTelemetryEnvelope(base({ parent_session_id: 'conv-parent-1' })).ok).toBe(true);
    const refused = [
      { task_ids: [TASK.toUpperCase()] },
      { task_ids: ['not-a-uuid'] },
      { task_ids: 'a-string' },
      { task_ids: [42] },
      { task_ids: Array.from({ length: 17 }, (_, i) => `0a1b2c3d-0000-4000-8000-${String(i).padStart(12, '0')}`) },
      { parent_session_id: 'has a space' },
    ];
    for (const correlation of refused) {
      const result = validateTelemetryEnvelope(base(correlation));
      expect({ correlation, ok: result.ok }).toEqual({ correlation, ok: false });
    }
  });

  it('a 1.3 field is still refused: the correlation block stays closed', () => {
    const result = validateTelemetryEnvelope(base({ future_correlation_field: 'x' }, 'rh.ai.telemetry/1.3'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.field).toBe('correlation');
  });

  it('Tier 0 keeps the Task ids raw and de-duplicated, and stores the parent id only as a session pseudonym', () => {
    const validation = validateTelemetryEnvelope(base({ task_ids: [TASK, TASK], parent_session_id: 'conv-parent-1' }));
    expect(validation.ok).toBe(true);
    if (!validation.ok) return;
    const { record } = applyTelemetryPolicy(0, validation.envelope, { observedAt: new Date('2026-11-21T00:00:00Z') });
    expect(record.correlation.task_ids).toEqual([TASK]);
    expect(record.correlation.parent_session_id).toMatch(/^rhp_/);
    expect(JSON.stringify(record)).not.toContain('conv-parent-1');
    // It IS the parent's own session_ref: the same domain over the same seed.
    const parent = validateTelemetryEnvelope({ ...base({ session_id: 'conv-parent-1' }), event_id: 'e-2' });
    expect(parent.ok).toBe(true);
    if (!parent.ok) return;
    expect(applyTelemetryPolicy(0, parent.envelope, { observedAt: new Date('2026-11-21T00:00:00Z') }).sessionRef)
      .toBe(record.correlation.parent_session_id);
  });
});

describe('§2.2.2 kind-vocabulary delta', () => {
  it('reproduces the migration-055 vocabulary from the migration file itself', () => {
    // Outside anchor: 055 is not this card's file.
    const kinds055 = eventKindsInCheck(readMigration('055_canonical_session_foundation.sql'), 'CREATE TABLE IF NOT EXISTS session_events');
    expect(kinds055.sort()).toEqual([...SESSION_EVENT_KINDS_055].sort());
  });

  it('maps every envelope kind, and NEVER through "other"', () => {
    for (const kind of TELEMETRY_ENVELOPE_KINDS) {
      const mapped = TELEMETRY_ENVELOPE_KIND_TO_EVENT_KIND[kind];
      expect(typeof mapped).toBe('string');
      expect(mapped).not.toBe('other');
    }
    // Every kind has an entry — no silent undefined.
    expect(Object.keys(TELEMETRY_ENVELOPE_KIND_TO_EVENT_KIND).sort())
      .toEqual([...TELEMETRY_ENVELOPE_KINDS].sort());
  });

  it('maps the three COINCIDING kinds onto the existing 055 spellings', () => {
    for (const coinciding of ['tool_call', 'usage', 'error'] as const) {
      expect(SESSION_EVENT_KINDS_055).toContain(coinciding);
      expect(TELEMETRY_ENVELOPE_KIND_TO_EVENT_KIND[coinciding]).toBe(coinciding);
    }
  });

  it('migration 111 admits exactly the 055 vocabulary UNION the mapped kinds', () => {
    const widened = eventKindsInCheck(readMigration('111_telemetry_envelope_foundation.sql'), 'session_events_event_kind_envelope_check');
    const expected = new Set<string>([
      ...SESSION_EVENT_KINDS_055,
      ...Object.values(TELEMETRY_ENVELOPE_KIND_TO_EVENT_KIND),
    ]);
    expect([...new Set(widened)].sort()).toEqual([...expected].sort());
    // And no spelling is admitted twice — a duplicated literal in the CHECK
    // would hide a mapping mistake behind a set comparison.
    expect(widened.length).toBe(new Set(widened).size);
  });

  it('migration 111 makes attempt_id nullable on BOTH 055 tables (§2.2.1)', () => {
    const sql = readMigration('111_telemetry_envelope_foundation.sql');
    expect(sql).toContain('ALTER TABLE session_events ALTER COLUMN attempt_id DROP NOT NULL;');
    expect(sql).toContain('ALTER TABLE session_observations ALTER COLUMN attempt_id DROP NOT NULL;');
  });

  it('migration 111 adds the TW1c grouping columns as COLUMNS, not JSONB probes', () => {
    const sql = readMigration('111_telemetry_envelope_foundation.sql');
    for (const column of ['connector_id', 'account_id', 'agent_id', 'source_product', 'session_ref', 'policy_tier', 'schema_version', 'observed_at']) {
      expect(sql).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS ${column}\\b`));
    }
    expect(sql).toContain('idx_session_events_envelope_grouping');
  });

  it('migration 111 adds the org/key/day accounting receipts ALONGSIDE the attempt-grained table', () => {
    const sql = readMigration('111_telemetry_envelope_foundation.sql');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS session_accounting_receipts');
    expect(sql).toMatch(/usage_day\s+DATE\s+NOT NULL/);
    // The 055 attempt-grained table is not touched by this file.
    expect(sql).not.toMatch(/ALTER TABLE session_usage_receipts/);
  });
});

/**
 * The members of an interface in `TelemetryEnvelope.ts`, enumerated with the
 * TYPESCRIPT COMPILER API (review `4c1eb429`, R4-F2).
 *
 * The first version matched `/^ {2}([a-z_]+)\??:/` against the raw text, which
 * a perfectly legal member defeated: `error_code_v2?: string | null` contains a
 * digit, so the parser returned the unchanged member list and the parity
 * comparison stayed green — the same false-green class as R3-F4, reappearing in
 * the control written for R3-F4. A regex over source text is not a parser.
 * `ts.createSourceFile` is, and it sees optional markers, type annotations,
 * quoted names, comments and multi-line members without being told about any
 * of them.
 */
function interfaceMembers(source: string, interfaceName: string): string[] {
  const file = ts.createSourceFile('probe.ts', source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && member.name) {
          found.push(member.name.getText(file).replace(/^['"]|['"]$/g, ''));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const ENVELOPE_TYPES_PATH = path.resolve(__dirname, '../types/TelemetryEnvelope.ts');

/** The `TelemetryEnvelopeOutcome` members as the compiler sees them. */
function declaredOutcomeFields(): string[] {
  return interfaceMembers(fs.readFileSync(ENVELOPE_TYPES_PATH, 'utf8'), 'TelemetryEnvelopeOutcome');
}

describe('R3-F4 — the wire contract and the frozen type cannot drift apart', () => {
  it('the accepted outcome fields are exactly what the frozen interface declares', () => {
    // Round 3 found `error_frames` accepted by the validator, documented for
    // reporters and consumed by the engine — while absent from
    // `TelemetryEnvelopeOutcome`, reached instead through a cast that hid the
    // drift from the compiler. TypeScript types do not survive to runtime, so
    // the interface is read from its own source: adding a field to the
    // validator without the interface (or the reverse) reddens here.
    expect(declaredOutcomeFields().sort()).toEqual([...TELEMETRY_ACCEPTED_OUTCOME_FIELDS].sort());
  });

  it('every refused outcome field is absent from the frozen interface, with a stated reason', () => {
    const declared = declaredOutcomeFields();
    for (const [field, reason] of Object.entries(TELEMETRY_REFUSED_OUTCOME_FIELDS)) {
      expect(declared).not.toContain(field);
      expect(reason.length).toBeGreaterThan(40);
    }
    expect(Object.keys(TELEMETRY_REFUSED_OUTCOME_FIELDS).sort())
      .toEqual(['error_fingerprint', 'error_frames']);
  });

  it('the parser is not vacuous — it finds the fields that ARE declared', () => {
    expect(declaredOutcomeFields().length).toBeGreaterThan(1);
    expect(declaredOutcomeFields()).toContain('status');
  });

  it('RED PROOF: the parser sees the exact member that defeated the regex', () => {
    // R4-F2's mutation, run against the real parser. `error_code_v2?: string`
    // is legal TypeScript and contains a digit; the old regex could not see it,
    // so a one-sided interface addition passed the parity check.
    const mutated = fs.readFileSync(ENVELOPE_TYPES_PATH, 'utf8').replace(
      'export interface TelemetryEnvelopeOutcome {',
      'export interface TelemetryEnvelopeOutcome {\n  error_code_v2?: string | null;');
    const seen = interfaceMembers(mutated, 'TelemetryEnvelopeOutcome');
    expect(seen).toContain('error_code_v2');
    // …and the parity comparison it feeds would therefore FAIL, which is the
    // whole point: the control can now redden on a one-sided addition.
    expect(seen.sort()).not.toEqual([...TELEMETRY_ACCEPTED_OUTCOME_FIELDS].sort());
  });

  it('RED PROOF: the parser also sees quoted and multi-line members', () => {
    // Two more shapes a text regex misses. Each must be visible, or the parity
    // control is only as good as the formatting it happened to be written for.
    const quoted = interfaceMembers(
      'export interface Probe {\n  \'quoted-name\'?: string;\n  plain: number;\n}', 'Probe');
    expect(quoted.sort()).toEqual(['plain', 'quoted-name']);
    const multiline = interfaceMembers(
      'export interface Probe {\n  spread?:\n    | string\n    | null;\n}', 'Probe');
    expect(multiline).toEqual(['spread']);
  });

  it('RED PROOF: the parser reports NOTHING for an interface that is absent', () => {
    // Guards the opposite failure: a silently-empty result would make every
    // "field is absent" assertion pass vacuously.
    expect(interfaceMembers('export interface Other { a: string; }', 'TelemetryEnvelopeOutcome'))
      .toEqual([]);
  });

  it('the §6.1 narrowing is stated where the mechanism used to be', () => {
    const engine = fs.readFileSync(
      path.resolve(__dirname, '../services/TelemetryPolicyEngine.ts'), 'utf8');
    expect(engine).toContain('DECLARED NARROWING');
    expect(engine).toContain('TEL-A1');
    expect(engine).toContain('permanently withdrawn');
    expect(engine).not.toContain('TW2');
    expect(engine).not.toContain('telemetryErrorFingerprint');
  });
});
