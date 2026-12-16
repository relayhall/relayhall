/**
 * ServiceRegistry semantics (RH-P2.1).
 *
 * Load-bearing claims: registration defaults are the safe ones (kind
 * service, direct mode, assigned-only tier via schema default, telemetry
 * none, status draft); brokered mode is refused at v1 (C5); mutation is
 * revision-bound; a service cannot publish before its first descriptor
 * version; descriptor publishing validates, deduplicates by canonical
 * content hash, and appends immutably; owner-plane (subscription-class)
 * fields have their own method with delivery-shape validation; retirement
 * is irreversible and version retirement refuses double-retire.
 */

jest.mock('../db/connection', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
}));
jest.mock('../services/AuditService', () => ({ auditService: { record: jest.fn() } }));

import { pool } from '../db/connection';
import { auditService } from '../services/AuditService';
import {
  ServiceRegistry,
  ServiceRegistryError,
} from '../services/ServiceRegistry';
import { DescriptorError } from '../utils/serviceDescriptor';
import { CLAUDE_CODE_DESCRIPTOR } from './fixtures/serviceDescriptors';

const SERVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REVISION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface FakeState {
  head: any | null;
  versions: any[];
  mutations: string[];
  sqls: string[];
}

let state: FakeState;
const registry = new ServiceRegistry();

function headRow(overrides: Record<string, any> = {}): any {
  return {
    id: SERVICE_ID,
    slug: 'claude-code',
    name: 'Claude Code',
    description: '',
    kind: 'connector',
    runtime_mode: 'direct',
    status: 'draft',
    visibility_tier: 'assigned-only',
    delivery_mode: 'none',
    delivery_endpoint: null,
    delivery_poll_interval_seconds: null,
    telemetry_tier: 'none',
    current_descriptor_version: null,
    revision: REVISION,
    created_by_principal_id: 'owner',
    updated_by_principal_id: 'owner',
    created_at: 'now',
    updated_at: 'now',
    retired_at: null,
    ...overrides,
  };
}

function armPool(): void {
  const query = async (text: string, params: any[] = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      state.mutations.push(sql);
      return { rows: [] };
    }
    if (sql.startsWith('SELECT * FROM services WHERE id = $1 FOR UPDATE')) {
      return { rows: state.head && params[0] === state.head.id ? [state.head] : [] };
    }
    if (sql.startsWith('SELECT * FROM services WHERE id = $1')) {
      return { rows: state.head && params[0] === state.head.id ? [state.head] : [] };
    }
    if (sql.startsWith('SELECT * FROM services WHERE slug = $1')) {
      return { rows: state.head && params[0] === state.head.slug ? [state.head] : [] };
    }
    if (sql.startsWith('SELECT * FROM services')) {
      return { rows: state.head ? [state.head] : [] };
    }
    if (sql.startsWith('INSERT INTO services')) {
      if (state.head && state.head.slug === params[0]) {
        throw new Error('duplicate key value violates unique constraint "services_slug_key"');
      }
      state.mutations.push('INSERT service');
      state.head = headRow({
        slug: params[0], name: params[1], description: params[2],
        kind: params[3], runtime_mode: params[4], telemetry_tier: params[5],
        principal_id: params[6], created_by_principal_id: params[7], updated_by_principal_id: params[7],
      });
      return { rows: [state.head] };
    }
    if (sql.startsWith('UPDATE services')) {
      state.mutations.push('UPDATE service');
      state.sqls.push(`SQL:${sql}`);
      // The service layer only asserts on returned rows' mapped fields the
      // tests inspect; reflect status/retired transitions coarsely.
      if (sql.includes("status = 'retired'")) {
        state.head = headRow({ ...state.head, status: 'retired', retired_at: 'now', decision_wake_enabled: false, decision_wake_account_principal_id: null, revision: 'rotated' });
      } else if (sql.includes('current_descriptor_version = $2')) {
        state.head = headRow({ ...state.head, current_descriptor_version: params[1], revision: 'rotated' });
      } else if (/SET status = \$2/.test(sql)) {
        state.head = headRow({ ...state.head, status: params[1], revision: 'rotated-status' });
      } else {
        state.head = headRow({ ...state.head, revision: 'rotated' });
      }
      return { rows: [state.head] };
    }
    if (sql.startsWith('SELECT content_hash, descriptor FROM service_descriptor_versions')) {
      // OL-1 (card e8abb985): the publish reads the previous head's body for its diff.
      const found = state.versions.find(
        (v) => v.service_id === params[0] && v.version === params[1],
      );
      return { rows: found ? [{ content_hash: found.content_hash, descriptor: found.descriptor }] : [] };
    }
    if (sql.startsWith('SELECT COUNT(*)::int AS n, MAX(retired_at) AS last_retired FROM service_descriptor_versions')) {
      const mine = state.versions.filter((v) => v.service_id === params[0]);
      const retired = mine.map((v) => v.retired_at).filter(Boolean).sort();
      return { rows: [{ n: mine.length, last_retired: retired.length ? retired[retired.length - 1] : null }] };
    }
    if (sql.startsWith('SELECT version, descriptor FROM service_descriptor_versions WHERE service_id = $1 AND version = ANY($2::int[])')) {
      return { rows: state.versions.filter((v) => v.service_id === params[0] && params[1].includes(v.version)) };
    }
    if (sql.startsWith('SELECT COALESCE(MAX(version), 0) + 1')) {
      const max = state.versions.filter((v) => v.service_id === params[0])
        .reduce((m, v) => Math.max(m, v.version), 0);
      return { rows: [{ next: max + 1 }] };
    }
    if (sql.startsWith('INSERT INTO service_descriptor_versions')) {
      state.mutations.push('INSERT version');
      const row = {
        id: `version-${params[1]}`, service_id: params[0], version: params[1],
        descriptor: JSON.parse(params[2]), content_hash: params[3],
        created_by_principal_id: params[4], created_at: 'now', retired_at: null,
      };
      state.versions.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith('SELECT * FROM service_descriptor_versions WHERE service_id = $1 AND version = $2 FOR UPDATE')) {
      const found = state.versions.find((v) => v.service_id === params[0] && v.version === params[1]);
      return { rows: found ? [found] : [] };
    }
    if (sql.startsWith('UPDATE service_descriptor_versions SET retired_at')) {
      const found = state.versions.find((v) => v.service_id === params[0] && v.version === params[1]);
      if (found) found.retired_at = 'now';
      state.mutations.push('RETIRE version');
      return { rows: found ? [found] : [] };
    }
    if (sql.startsWith('SELECT version, descriptor, content_hash')) {
      const found = state.versions.find((v) => v.service_id === params[0] && v.version === params[1]);
      return { rows: found ? [found] : [] };
    }
    if (sql.startsWith('SELECT version, content_hash')) {
      return { rows: state.versions.filter((v) => v.service_id === params[0]) };
    }
    if (sql.startsWith('DELETE FROM services')) {
      if (state.head && params[0] === state.head.id) {
        state.head = null;
        return { rows: [{ id: params[0] }] };
      }
      return { rows: [] };
    }
    if (sql.startsWith('SELECT p.parent_principal_id')) {
      return { rows: state.head?.principal_id ? [{ account_id: 'acc-1' }] : [] };
    }
    if (sql.startsWith('SELECT id, kind, status, parent_principal_id, legacy_identity FROM principals') || /SELECT id, kind, status, parent_principal_id, legacy_identity FROM principals/.test(sql)) {
      return { rows: [{ id: params?.[0], kind: 'human', status: 'active', parent_principal_id: null, legacy_identity: false }] };
    }
    if (/INSERT INTO principals /.test(sql)) {
      return { rows: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }] };
    }
    if (sql.startsWith('INSERT INTO connector_tool_settings')) {
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE principals SET status = \'disabled\'')) {
      state.sqls.push(`SQL:${sql}`);
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE principal_credentials')) {
      state.sqls.push(`SQL:${sql}`);
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE connector_pairing_reservations')) {
      state.sqls.push(`SQL:${sql}`);
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE connector_device_bindings')) {
      state.sqls.push(`SQL:${sql}`);
      return { rows: [{ device_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }] };
    }
    if (sql.startsWith('UPDATE connector_devices d')) {
      state.sqls.push(`SQL:${sql}`);
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM connector_health_notice_dismissals')) {
      state.sqls.push(`SQL:${sql}`);
      return { rows: [] };
    }
    throw new Error(`unexpected sql: ${sql.slice(0, 90)}`);
  };
  (pool.query as jest.Mock).mockImplementation(query);
  (pool.connect as jest.Mock).mockResolvedValue({ query, release: jest.fn() });
}

async function expectError(
  promise: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  try {
    await promise;
    throw new Error(`expected ServiceRegistryError ${code}, got success`);
  } catch (e) {
    if (e instanceof ServiceRegistryError) {
      expect(e.status).toBe(status);
      expect(e.code).toBe(code);
      return;
    }
    throw e;
  }
}

beforeEach(() => {
  state = { head: null, versions: [], mutations: [], sqls: [] };
  armPool();
});

describe('registration', () => {
  it('registers with the safe defaults and server-written attribution', async () => {
    const service = await registry.register(
      { slug: 'claude-code', name: 'Claude Code', kind: 'connector' },
      'principal-1',
    );
    expect(service.kind).toBe('connector');
    expect(service.runtimeMode).toBe('direct');
    expect(service.status).toBe('draft');
    expect(service.visibilityTier).toBe('assigned-only');
    expect(service.deliveryMode).toBe('none');
    expect(service.telemetryTier).toBe('none');
    expect(service.currentDescriptorVersion).toBeNull();
    expect(service.createdByPrincipalId).toBe('principal-1');
  });

  it("refuses runtime mode 'brokered' at v1 (C5 cut) with the deferral named", async () => {
    await expectError(
      registry.register({ slug: 's', name: 'S', runtimeMode: 'brokered' }, 'p'),
      422,
      'BROKERED_MODE_NOT_AVAILABLE',
    );
  });

  it('refuses a malformed slug, naming the accepted form', async () => {
    await expectError(
      registry.register({ slug: 'Not A Slug', name: 'S' }, 'p'),
      422,
      'INVALID_SERVICE_VALUE',
    );
  });

  it('maps a duplicate slug onto 409', async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code' }, 'p');
    await expectError(
      registry.register({ slug: 'claude-code', name: 'Again' }, 'p'),
      409,
      'SERVICE_SLUG_TAKEN',
    );
  });

  it('does not accept subscription-class fields at registration', async () => {
    // The route allowlist rejects them before the service is reached; the
    // service input type carries no delivery/visibility members at all —
    // this pin documents the shape rather than a runtime branch.
    const service = await registry.register({ slug: 's1', name: 'S1' }, 'p');
    expect(service.deliveryMode).toBe('none');
    expect(service.visibilityTier).toBe('assigned-only');
  });
});

describe('registration with a first descriptor (connector wizard, E462 S1)', () => {
  const HARNESS = { options: [], telemetry: { tier: 'full', products: ['claude-code'] } };

  it('registers, publishes version 1 and moves to published in ONE transaction', async () => {
    const service = await registry.register(
      { slug: 'laptop-claude', name: 'Laptop Claude', kind: 'connector', descriptor: HARNESS },
      'principal-1',
    );
    expect(service.status).toBe('published');
    expect(service.currentDescriptorVersion).toBe(1);
    // The registry column follows the declared tier, so the two cannot disagree.
    expect(service.telemetryTier).toBe('full');
    expect(state.versions).toHaveLength(1);
    expect(state.versions[0].descriptor.telemetry).toEqual({ tier: 'full', products: ['claude-code'] });
    // One BEGIN, one COMMIT, and the writes between them in the only order that works.
    expect(state.mutations).toEqual([
      'BEGIN', 'INSERT service', 'INSERT version', 'UPDATE service', 'UPDATE service', 'COMMIT',
    ]);
  });

  it('an explicit telemetryTier on the registration is kept, not overwritten by the descriptor', async () => {
    const service = await registry.register(
      { slug: 'laptop-codex', name: 'Laptop Codex', kind: 'connector', telemetryTier: 'presence', descriptor: HARNESS },
      'principal-1',
    );
    expect(service.telemetryTier).toBe('presence');
  });

  it('an invalid descriptor is refused BEFORE a transaction opens: nothing is written at all', async () => {
    await expect(registry.register(
      { slug: 'bad-one', name: 'Bad', kind: 'connector', descriptor: { options: [], telemetry: { tier: 'loud' } } },
      'principal-1',
    )).rejects.toBeInstanceOf(DescriptorError);
    expect(state.mutations).toEqual([]);
    expect(state.versions).toHaveLength(0);
  });

  it('a failure AFTER the service row exists rolls the whole registration back', async () => {
    // Fault injection on the seam: the registry row is written first, then the
    // publication fails. The row must not survive, and nothing may commit.
    const spy = jest.spyOn(registry, 'publishDescriptor').mockRejectedValueOnce(new Error('injected'));
    try {
      await expect(registry.register(
        { slug: 'half-made', name: 'Half', kind: 'connector', descriptor: HARNESS },
        'principal-1',
      )).rejects.toThrow('injected');
    } finally {
      spy.mockRestore();
    }
    expect(state.mutations).toContain('INSERT service');
    expect(state.mutations).toContain('ROLLBACK');
    expect(state.mutations).not.toContain('COMMIT');
  });

  it('a descriptor on a plain service is refused by name, before anything is written', async () => {
    await expectError(
      registry.register({ slug: 'plain-svc', name: 'Plain', kind: 'service', descriptor: HARNESS }, 'p'),
      422,
      'INVALID_SERVICE_VALUE',
    );
    expect(state.mutations).not.toContain('INSERT service');
  });

  it('a dry run validates and rehearses the publication and writes nothing durable', async () => {
    await registry.register(
      { slug: 'rehearse', name: 'Rehearse', kind: 'connector', descriptor: HARNESS },
      'p',
      { dryRun: true },
    );
    expect(state.mutations).toContain('ROLLBACK');
    expect(state.mutations).not.toContain('COMMIT');
  });

  it('CONTROL: registering with no descriptor stays a draft with no version', async () => {
    const service = await registry.register({ slug: 'no-descriptor', name: 'None', kind: 'connector' }, 'p');
    expect(service.status).toBe('draft');
    expect(service.currentDescriptorVersion).toBeNull();
    expect(state.versions).toHaveLength(0);
  });
});

describe('metadata update', () => {
  beforeEach(async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code' }, 'p');
  });

  it('requires the observed revision (If-Match) and rejects a stale one', async () => {
    await expectError(registry.update(SERVICE_ID, { name: 'X' }, undefined, 'p'), 400, 'REVISION_REQUIRED');
    await expectError(registry.update(SERVICE_ID, { name: 'X' }, 'stale', 'p'), 412, 'REVISION_MISMATCH');
  });

  it('refuses publishing a service that has no descriptor version', async () => {
    await expectError(
      registry.update(SERVICE_ID, { status: 'published' }, REVISION, 'p'),
      409,
      'SERVICE_HAS_NO_DESCRIPTOR',
    );
  });

  it("routes status 'retired' to the admin retire surface, not a metadata update", async () => {
    await expectError(
      registry.update(SERVICE_ID, { status: 'retired' }, REVISION, 'p'),
      422,
      'INVALID_SERVICE_VALUE',
    );
  });

  it('refuses updates on a retired service', async () => {
    state.head = headRow({ status: 'retired', retired_at: 'now' });
    await expectError(registry.update(SERVICE_ID, { name: 'X' }, REVISION, 'p'), 409, 'SERVICE_RETIRED');
  });
});

describe('descriptor publishing', () => {
  beforeEach(async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code', kind: 'connector' }, 'p');
  });

  it('publishes version 1, bumps the head pointer, and returns the validated descriptor', async () => {
    const result = await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    expect(result.descriptorVersion.version).toBe(1);
    expect(result.service.currentDescriptorVersion).toBe(1);
    expect(state.mutations).toContain('INSERT version');
  });

  it('refuses a byte-identical re-publish instead of silently bumping the version', async () => {
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    await expectError(
      registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, 'rotated', 'p'),
      409,
      'DESCRIPTOR_UNCHANGED',
    );
  });

  it('a changed parameter schema is a NEW version — pinning covers parameters (E-17 obligation 4)', async () => {
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    const amended = {
      options: [
        ...CLAUDE_CODE_DESCRIPTOR.options,
        { key: 'workflow', type: 'enum', values: [{ value: 'w1' }], parameters: [{ key: 'p1', type: 'string' }] },
      ],
    };
    const result = await registry.publishDescriptor(SERVICE_ID, amended, 'rotated', 'p');
    expect(result.descriptorVersion.version).toBe(2);
  });

  it('rejects an invalid descriptor with the DescriptorError field intact', async () => {
    await expect(
      registry.publishDescriptor(SERVICE_ID, { options: [], extra: 1 }, REVISION, 'p'),
    ).rejects.toBeInstanceOf(DescriptorError);
    expect(state.mutations).not.toContain('INSERT version');
  });
});

describe('option lifecycle OL-1 (card e8abb985): publish diff, audit row, history, diff read', () => {
  const record = auditService.record as jest.Mock;
  const withoutOpus = {
    options: [
      { ...CLAUDE_CODE_DESCRIPTOR.options[0], values: [{ value: 'claude-fable-5', label: 'Fable 5' }] },
      CLAUDE_CODE_DESCRIPTOR.options[1],
    ],
  };

  beforeEach(async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code', kind: 'connector' }, 'p');
    record.mockClear();
  });

  it('the publish answer carries the diff against the previous head (first version: all added)', async () => {
    const v1 = await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    expect(v1.previousVersion).toBeNull();
    expect(v1.diff.withdrawn).toEqual([]);
    expect(v1.diff.added.map((a) => a.address)).toEqual(expect.arrayContaining(['model', 'model=claude-opus-5', 'effort=high']));
    const v2 = await registry.publishDescriptor(SERVICE_ID, withoutOpus, 'rotated', 'p2');
    expect(v2.previousVersion).toBe(1);
    expect(v2.diff.added).toEqual([]);
    expect(v2.diff.withdrawn).toEqual([
      { address: 'model=claude-opus-5', kind: 'value', label: 'Opus 5', type: null, convention: 'model' },
    ]);
  });

  it('every Connector publish writes the service.descriptor_publish audit row with diff counts; a dry run writes none', async () => {
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    await registry.publishDescriptor(SERVICE_ID, withoutOpus, 'rotated', 'p', { dryRun: true });
    const rows = record.mock.calls.map((c) => c[0]).filter((r) => r.action === 'service.descriptor_publish');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      resourceType: 'service',
      resourceId: SERVICE_ID,
      actor: { principalId: 'p' },
      metadata: { previousVersion: null, version: 1, diff: { added: 7, withdrawn: 0, changed: 0 } },
    });
  });

  it('CONTROL: a plain (non-Connector) Service publish without an audit actor still writes no audit row', async () => {
    state.head = { ...state.head, kind: 'service' };
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    expect(record.mock.calls.filter((c) => c[0].action === 'service.descriptor_publish')).toHaveLength(0);
  });

  it('history: withdraw then reintroduce gives two intervals, the label survives, the publisher is named', async () => {
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    await registry.publishDescriptor(SERVICE_ID, withoutOpus, 'rotated', 'p2');
    let history = await registry.getOptionHistory(SERVICE_ID);
    const opus = () => history.choices.find((c) => c.address === 'model=claude-opus-5')!;
    expect(history.currentVersion).toBe(2);
    expect(history.withdrawnCount).toBe(1);
    expect(opus()).toMatchObject({
      status: 'withdrawn',
      label: 'Opus 5',
      intervals: [{ fromVersion: 1, toVersion: 1, retiredInVersion: 2, retiredByPrincipalId: 'p2', endReason: 'withdrawn' }],
    });
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, 'rotated', 'p3');
    history = await registry.getOptionHistory(SERVICE_ID);
    expect(opus().status).toBe('offered');
    expect(opus().intervals).toEqual([
      expect.objectContaining({ fromVersion: 1, toVersion: 1, retiredInVersion: 2 }),
      { fromVersion: 3, toVersion: null },
    ]);
    expect(history.versions.map((v) => [v.version, v.added, v.withdrawn, v.current])).toEqual([
      [3, 1, 0, true], [2, 0, 1, false], [1, 7, 0, false],
    ]);
  });

  it('diff read: defaults to (head - 1 -> head); explicit versions; a missing version is 404', async () => {
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    await registry.publishDescriptor(SERVICE_ID, withoutOpus, 'rotated', 'p');
    const d = await registry.getDescriptorDiff(SERVICE_ID);
    expect([d.from, d.to]).toEqual([1, 2]);
    expect(d.diff.withdrawn.map((w) => w.address)).toEqual(['model=claude-opus-5']);
    const back = await registry.getDescriptorDiff(SERVICE_ID, 2, 1);
    expect(back.diff.added.map((w) => w.address)).toEqual(['model=claude-opus-5']);
    const same = await registry.getDescriptorDiff(SERVICE_ID, 2, 2);
    expect(same.diff).toEqual({ added: [], withdrawn: [], changed: [] });
    await expectError(registry.getDescriptorDiff(SERVICE_ID, 9, 2), 404, 'DESCRIPTOR_VERSION_NOT_FOUND');
    await expectError(registry.getDescriptorDiff(SERVICE_ID, 0, 2), 400, 'INVALID_QUERY_VALUE');
  });
});

describe('owner-plane (subscription-class) fields', () => {
  beforeEach(async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code' }, 'p');
  });

  it("delivery mode 'webhook' requires an http(s) endpoint AND a signing secret", async () => {
    await expectError(
      registry.updateOwnerPlane(SERVICE_ID, { deliveryMode: 'webhook' }, REVISION, 'p'),
      422,
      'INVALID_SERVICE_VALUE',
    );
    await expectError(
      registry.updateOwnerPlane(
        SERVICE_ID,
        { deliveryMode: 'webhook', deliveryEndpoint: 'ftp://x.test/hook', deliverySecret: 's3cret' },
        REVISION,
        'p',
      ),
      422,
      'INVALID_SERVICE_VALUE',
    );
    // Ruling ccd53781 R1: the registry row is the single source of truth for
    // delivery, and unsigned delivery is not representable — an endpoint
    // without a secret is refused here as well as by the 101 CHECK.
    await expectError(
      registry.updateOwnerPlane(
        SERVICE_ID,
        { deliveryMode: 'webhook', deliveryEndpoint: 'https://runner.test/hook' },
        REVISION,
        'p',
      ),
      422,
      'INVALID_SERVICE_VALUE',
    );
    // F8 v1.1 (§4.3): inline plaintext deliverySecret is refused; env-var ref is required.
    await expectError(
      registry.updateOwnerPlane(
        SERVICE_ID,
        { deliveryMode: 'webhook', deliveryEndpoint: 'https://runner.test/hook', deliverySecret: 's3cret' },
        REVISION,
        'p',
      ),
      422,
      'INVALID_SERVICE_VALUE',
    );
    process.env.TEST_F8_SR_SECRET = 's3cret';
    try {
      const ok = await registry.updateOwnerPlane(
        SERVICE_ID,
        { deliveryMode: 'webhook', deliveryEndpoint: 'https://runner.test/hook', deliverySecretEnv: 'TEST_F8_SR_SECRET' },
        REVISION,
        'p',
      );
      expect(state.mutations).toContain('UPDATE service');
      expect(ok.revision).toBe('rotated');
    } finally {
      delete process.env.TEST_F8_SR_SECRET;
    }
  });

  it('clears the delivery secret with the endpoint when the mode leaves webhook', async () => {
    // A mode flip must never leave a live signing secret addressed at
    // nothing: poll and none clear both halves together.
    await registry.updateOwnerPlane(SERVICE_ID, { deliveryMode: 'none' }, REVISION, 'p');
    const source = require('fs').readFileSync(
      require('path').join(__dirname, '../services/ServiceRegistry.ts'), 'utf8',
    );
    const block = source.slice(source.indexOf('const deliveryTouched'), source.indexOf("push('delivery_mode'"));
    expect(block).toMatch(/endpoint = null;\s*\n\s*secret = null;/);
  });

  it('never round-trips the delivery secret through a read', async () => {
    process.env.TEST_F8_SR_SECRET_READ = 's3cret';
    try {
      const record = await registry.updateOwnerPlane(
        SERVICE_ID,
        { deliveryMode: 'webhook', deliveryEndpoint: 'https://runner.test/hook', deliverySecretEnv: 'TEST_F8_SR_SECRET_READ' },
        REVISION,
        'p',
      );
      expect(record).not.toHaveProperty('deliverySecret');
      expect(JSON.stringify(record)).not.toContain('s3cret');
      expect(record).toHaveProperty('deliveryHasSecret');
    } finally {
      delete process.env.TEST_F8_SR_SECRET_READ;
    }
  });

  it("delivery mode 'poll' requires a bounded integer interval", async () => {
    await expectError(
      registry.updateOwnerPlane(
        SERVICE_ID,
        { deliveryMode: 'poll', deliveryPollIntervalSeconds: 5 },
        REVISION,
        'p',
      ),
      422,
      'INVALID_SERVICE_VALUE',
    );
  });

  it('refuses brokered runtime mode here too (C5)', async () => {
    await expectError(
      registry.updateOwnerPlane(SERVICE_ID, { runtimeMode: 'brokered' }, REVISION, 'p'),
      422,
      'BROKERED_MODE_NOT_AVAILABLE',
    );
  });

  it('is revision-bound like every mutation', async () => {
    await expectError(
      registry.updateOwnerPlane(SERVICE_ID, { visibilityTier: 'unrestricted' }, 'stale', 'p'),
      412,
      'REVISION_MISMATCH',
    );
  });
});

describe('retirement and deletion', () => {
  beforeEach(async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code' }, 'p');
  });

  it('retires a service irreversibly (§4.4): a second retire is refused', async () => {
    const retired = await registry.retireService(SERVICE_ID, REVISION, 'p');
    expect(retired.status).toBe('retired');
    await expectError(registry.retireService(SERVICE_ID, 'rotated', 'p'), 409, 'SERVICE_RETIRED');
  });

  it('retires one descriptor version and refuses a double retire', async () => {
    await registry.publishDescriptor(SERVICE_ID, CLAUDE_CODE_DESCRIPTOR, REVISION, 'p');
    const meta = await registry.retireDescriptorVersion(SERVICE_ID, 1, 'p');
    expect(meta.retiredAt).not.toBeNull();
    await expectError(registry.retireDescriptorVersion(SERVICE_ID, 1, 'p'), 409, 'DESCRIPTOR_VERSION_RETIRED');
  });

  it('404s a retire of a version that does not exist', async () => {
    await expectError(registry.retireDescriptorVersion(SERVICE_ID, 7, 'p'), 404, 'DESCRIPTOR_VERSION_NOT_FOUND');
  });

  it('hard delete 404s an absent service', async () => {
    await registry.delete(SERVICE_ID);
    await expectError(registry.delete(SERVICE_ID), 404, 'SERVICE_NOT_FOUND');
  });
});

describe('dry-run (E-11)', () => {
  it('a dry-run register runs the full validation transaction and rolls back', async () => {
    await registry.register({ slug: 'rehearsal', name: 'Rehearsal' }, 'p', { dryRun: true });
    expect(state.mutations).toContain('ROLLBACK');
    expect(state.mutations).not.toContain('COMMIT');
  });

  it('a dry-run publish still refuses an invalid descriptor', async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code' }, 'p');
    await expect(
      registry.publishDescriptor(SERVICE_ID, { options: [], extra: 1 }, REVISION, 'p', { dryRun: true }),
    ).rejects.toBeInstanceOf(DescriptorError);
  });

  it('a live mutation commits', async () => {
    await registry.register({ slug: 'real', name: 'Real' }, 'p');
    expect(state.mutations).toContain('COMMIT');
  });
});

describe('resolution', () => {
  it('resolves by slug and by UUID identically', async () => {
    await registry.register({ slug: 'claude-code', name: 'Claude Code' }, 'p');
    const bySlug = await registry.getByIdOrSlug('claude-code');
    const byId = await registry.getByIdOrSlug(SERVICE_ID);
    expect(bySlug.id).toBe(byId.id);
  });

  it('404s an unknown service', async () => {
    await expectError(registry.getByIdOrSlug('missing'), 404, 'SERVICE_NOT_FOUND');
  });
});


describe('E1112: flagged Connector unflag & retire guarantees', () => {
  it('retireService explicitly clears decision_wake_enabled and decision_wake_account_principal_id', async () => {
    state.head = headRow({ status: 'published', decision_wake_enabled: true, decision_wake_account_principal_id: 'acc-1' });
    const retired = await registry.retireService(SERVICE_ID, REVISION, 'p');
    expect(retired.status).toBe('retired');
    expect(retired.decisionWakeEnabled).toBe(false);
    const updateSql = state.sqls.find((m) => m.startsWith('SQL:UPDATE services') && m.includes("status = 'retired'"));
    expect(updateSql).toContain('decision_wake_enabled = FALSE');
    expect(updateSql).toContain('decision_wake_account_principal_id = NULL');
  });

  it('retireService on a connector cancels open pairing reservations, retires active device bindings/devices, and deletes health notice dismissals', async () => {
    const CONN_PID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    state.head = headRow({ status: 'draft', principal_id: CONN_PID, decision_wake_enabled: false });
    const retired = await registry.retireService(SERVICE_ID, REVISION, 'p');
    expect(retired.status).toBe('retired');
    expect(state.sqls.some((s) => s.startsWith('SQL:UPDATE connector_pairing_reservations') && s.includes("state = 'cancelled'"))).toBe(true);
    expect(state.sqls.some((s) => s.startsWith('SQL:UPDATE connector_device_bindings') && s.includes("binding_state = 'retired'"))).toBe(true);
    expect(state.sqls.some((s) => s.startsWith('SQL:UPDATE connector_devices d') && s.includes("availability = 'offline'"))).toBe(true);
    expect(state.sqls.some((s) => s.startsWith('SQL:DELETE FROM connector_health_notice_dismissals'))).toBe(true);
  });

  it('updateOwnerPlane allows decisionWakeEnabled=false even when parent Account is disabled or principal_id is absent', async () => {
    state.head = headRow({ status: 'published', principal_id: null, decision_wake_enabled: true });
    const unflagged = await registry.updateOwnerPlane(SERVICE_ID, { decisionWakeEnabled: false }, REVISION, 'p');
    expect(unflagged.revision).toBe('rotated');
    const updateSql = state.sqls.find((m) => m.startsWith('SQL:UPDATE services') && m.includes('decision_wake_enabled = $2'));
    expect(updateSql).toContain('decision_wake_account_principal_id = $3');
  });
});
