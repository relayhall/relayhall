import { Pool } from 'pg';
import {
  compileTaskOperatingContract,
  maskUnambiguousSecrets,
  TASK_ELEMENT_INPUT_SCHEMA,
  TASK_STREAM_ENTRY_LIMIT,
  TaskElementError,
  TaskElementService,
} from '../services/TaskElementService';
import { migrationCompatibilityPrefix } from '../db/migrate';

describe('Task element operating contract', () => {
  const service = new TaskElementService({} as Pool);
  const actor = { principalId: '11111111-1111-4111-8111-111111111111', handle: 'worker' };

  test('is compiled from the same constants used by validation', () => {
    expect(TASK_ELEMENT_INPUT_SCHEMA.stream.entryLimitCharacters).toBe(TASK_STREAM_ENTRY_LIMIT);
    expect(compileTaskOperatingContract()).toContain(`${TASK_STREAM_ENTRY_LIMIT} characters`);
    expect(compileTaskOperatingContract()).toContain('stable `id`');
    expect(compileTaskOperatingContract()).toContain('commit together or not at all');
  });

  test('masks only unambiguous secret shapes and preserves hashes', () => {
    const sha = 'a'.repeat(64);
    const result = maskUnambiguousSecrets([
      'sk-abcdefghijklmnop',
      'ghp_abcdefghijklmnop',
      'eyJabc.def.ghi',
      sha,
    ].join('\n'));
    expect(result.masked).toBe(3);
    expect(result.content).toContain('sk-[MASKED]');
    expect(result.content).toContain('ghp_[MASKED]');
    expect(result.content).toContain('[MASKED JWT]');
    expect(result.content).toContain(sha);

    const pemBegin = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const pemEnd = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
    const pem = maskUnambiguousSecrets(`before ${pemBegin}\nABC\n${pemEnd} after`);
    expect(pem).toEqual({ content: 'before [MASKED PRIVATE KEY] after', masked: 1 });

    const started = Date.now();
    const evilPem = pemBegin.repeat(2000);
    const evilJwt = 'eyJaaaa'.repeat(5000);
    expect(maskUnambiguousSecrets(`${evilPem}\n${evilJwt}`).masked).toBe(0);
    expect(Date.now() - started).toBeLessThan(200);
  });

  test('dry-run validates append without touching storage', async () => {
    await expect(service.append('task', { content: 'ready', dryRun: true }, actor))
      .resolves.toMatchObject({ valid: true, dryRun: true });
    await expect(service.append('task', { content: '', dryRun: true }, actor))
      .rejects.toMatchObject({ code: 'INVALID_STREAM_CONTENT', field: 'content' });
  });

  test('finish keeps Reports-first even in dry-run, before it reaches storage', async () => {
    await expect(service.finish('task', { handover: 'done', dryRun: true }, actor))
      .rejects.toMatchObject({ code: 'REPORT_REQUIRED' });
  });

  // Card 19dd180c. Structural pins only: the behavioural proof - the dry run
  // and the real finish paired for the same actor and state, through the
  // router and MCP, over real PostgreSQL - is finishDryRunParityLive.test.ts
  // (npm run test:finish-dryrun-parity).
  describe('finish dry run reads the Task and writes nothing (card 19dd180c)', () => {
    const TASK = '22222222-2222-4222-8222-222222222222';
    const OTHER = '33333333-3333-4333-8333-333333333333';
    const evidence = { report: { title: 'Evidence', content: 'Verified evidence' } };

    function poolFor(roles: Record<string, unknown>) {
      const statements: string[] = [];
      const client = {
        query: jest.fn(async (sql: string) => {
          statements.push(sql);
          if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) throw new Error(`a dry run wrote: ${sql}`);
          if (sql.includes('FROM tasks t') && sql.includes('task_assignments')) {
            return { rowCount: 1, rows: [{ id: TASK, title: 't', status: 'in-progress', visibility: 'default', project_id: null,
              masking_enabled: false, claimant_principal_id: actor.principalId, shepherd_principal_id: OTHER,
              verifier_principal_id: null, ...roles }] };
          }
          return { rowCount: 0, rows: [] };
        }),
        release: jest.fn(),
      };
      return { pool: { connect: jest.fn(async () => client) } as unknown as Pool, statements };
    }

    test('a valid dry run reads the locked Task, issues no write and rolls back', async () => {
      const fake = poolFor({});
      await expect(new TaskElementService(fake.pool).finish(TASK, { ...evidence, dryRun: true }, actor))
        .resolves.toEqual({ valid: true, dryRun: true, targetStatus: 'review' });
      expect(fake.statements.some((sql) => sql.includes('FOR UPDATE OF t'))).toBe(true);
      expect(fake.statements.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toEqual([]);
      expect(fake.statements[fake.statements.length - 1]).toBe('ROLLBACK');
      expect(fake.statements).not.toContain('COMMIT');
    });

    test.each([
      ['the assigned Verifier', { claimant_principal_id: OTHER, shepherd_principal_id: OTHER, verifier_principal_id: '11111111-1111-4111-8111-111111111111' }, 'CLAIMANT_VERIFIER_CONFLICT'],
      ['no Task role', { claimant_principal_id: OTHER, shepherd_principal_id: OTHER }, 'TASK_ROLE_REQUIRED'],
      ['a Task not In Progress', { status: 'todo' }, 'TASK_NOT_FINISHABLE'],
    ])('a dry run by %s is refused as the real finish is, before any write', async (_label, roles, code) => {
      const fake = poolFor(roles);
      await expect(new TaskElementService(fake.pool).finish(TASK, { ...evidence, dryRun: true }, actor))
        .rejects.toMatchObject({ code });
      expect(fake.statements.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql))).toEqual([]);
    });
  });

  test('typed References validate base and inert plugin kinds', async () => {
    await expect(service.createReference('task', {
      kind: 'repository', targetUri: 'https://example.test/repo', label: 'Repo', dryRun: true,
    }, actor)).resolves.toMatchObject({ valid: true, kind: 'repository' });
    await expect(service.createReference('task', {
      kind: 'plugin:demo:artifact', targetUri: 'urn:demo:1', label: 'Artifact', dryRun: true,
    }, actor)).resolves.toMatchObject({ valid: true, kind: 'plugin:demo:artifact' });
    await expect(service.createReference('task', {
      kind: 'free-form', targetUri: 'urn:bad', label: 'Bad', dryRun: true,
    }, actor)).rejects.toMatchObject({ code: 'INVALID_REFERENCE_KIND' });
  });

  // Review brief 3.3: the automated Verifier supersedes a failing Report only
  // through this recorded link, so its shape is refused before storage is read.
  test.each([
    ['a kind other than report', { kind: 'reference', targetId: '44444444-4444-4444-8444-444444444444', label: 'L',
      metadata: { supersedesReportId: '55555555-5555-4555-8555-555555555555' } }],
    ['no superseding targetId', { kind: 'report', targetUri: '/reports/x', label: 'L',
      metadata: { supersedesReportId: '55555555-5555-4555-8555-555555555555' } }],
    ['a superseded id that is not a UUID', { kind: 'report', targetId: '44444444-4444-4444-8444-444444444444', label: 'L',
      metadata: { supersedesReportId: '55555555' } }],
    ['a superseded id that is not a string', { kind: 'report', targetId: '44444444-4444-4444-8444-444444444444', label: 'L',
      metadata: { supersedesReportId: ['55555555-5555-4555-8555-555555555555'] } }],
    ['a Report superseding itself', { kind: 'report', targetId: '44444444-4444-4444-8444-444444444444', label: 'L',
      metadata: { supersedesReportId: '44444444-4444-4444-8444-444444444444' } }],
  ])('a supersession link with %s is refused by name before storage is read', async (_name, input) => {
    await expect(service.createReference('task', { ...(input as any), dryRun: true }, actor))
      .rejects.toMatchObject({ code: 'INVALID_SUPERSESSION_LINK' });
    await expect(service.createReference('task', { ...(input as any) }, actor))
      .rejects.toMatchObject({ code: 'INVALID_SUPERSESSION_LINK' });
  });

  test('redaction is root-only even in dry-run', async () => {
    await expect(service.redact(
      'task', '22222222-2222-4222-8222-222222222222',
      { mode: 'tombstone', reason: 'owner-order', dryRun: true }, actor,
    )).rejects.toBeInstanceOf(TaskElementError);
  });

  test('legacy replay shims preserve immutable migration files', () => {
    expect(migrationCompatibilityPrefix('066_explicit_review_workflow.sql')).toContain('DROP CONSTRAINT');
    expect(migrationCompatibilityPrefix('068_kebab_case_subtask_states.sql')).toContain('DROP CONSTRAINT');
    const taskElementPrefix = migrationCompatibilityPrefix('086_task_element_substrate.sql');
    expect(taskElementPrefix).toContain('CREATE TABLE IF NOT EXISTS task_execution_leases');
    expect(taskElementPrefix).toContain('uq_task_execution_leases_active_task');
    expect(taskElementPrefix).toContain('uq_task_execution_leases_active_resource');
    expect(migrationCompatibilityPrefix('087_audit_events.sql')).toBe('');
  });
});
