/**
 * Leftover L1 of the lifecycle pin race design, carried with slice S0: a
 * knowledge source's descriptor publish and metadata update leave an audit
 * row, in the act's own transaction, when the route passes an audit actor
 * (it does so only for a knowledge source). Without an actor, and on a dry
 * run, the registry writes no row, so every other caller (the registration
 * act among them) is unchanged.
 *
 * The real registry runs against a scripted client: no database is reached.
 */
const queries: string[] = [];
let head: Record<string, unknown> = {};

const fakeClient = {
  query: jest.fn(async (text: string) => {
    queries.push(text.trim().split(/\s+/).slice(0, 3).join(' '));
    if (/FROM services WHERE id = \$1 FOR UPDATE/.test(text)) return { rows: [head] };
    if (/COALESCE\(MAX\(version\), 0\) \+ 1/.test(text)) return { rows: [{ next: 2 }] };
    if (/^\s*INSERT INTO service_descriptor_versions/.test(text)) {
      return { rows: [{ version: 2, content_hash: 'x', created_by_principal_id: 'p', created_at: 'now', retired_at: null }] };
    }
    if (/^\s*UPDATE services/.test(text)) return { rows: [{ ...head, revision: 'next-revision' }] };
    return { rows: [] };
  }),
  release: jest.fn(),
};

jest.mock('../db/connection', () => ({
  pool: { connect: jest.fn(async () => fakeClient), query: jest.fn(async () => ({ rows: [] })) },
}));
jest.mock('../services/AuditService', () => ({ auditService: { record: jest.fn(async () => ({})) } }));
jest.mock('../services/LifecyclePolicyService', () => ({
  lifecyclePolicyService: { evaluate: jest.fn(async () => undefined) },
}));

import { serviceRegistry } from '../services/ServiceRegistry';
import { auditService, type AuditActor } from '../services/AuditService';

const record = auditService.record as unknown as jest.Mock;
const SERVICE_ID = '55555555-5555-4555-8555-555555555555';
const ACTOR: AuditActor = { principalId: 'p-1', handle: 'a-person', authMethod: 'session', credentialId: null };

beforeEach(() => {
  jest.clearAllMocks();
  queries.length = 0;
  head = {
    id: SERVICE_ID, slug: 'knowledge-fixture', kind: 'service', status: 'published', revision: 'r-1',
    current_descriptor_version: 1, knowledge_query_endpoint: null, knowledge_write_endpoint: null,
  };
});

describe('update()', () => {
  it('records service.update with the actor and the changed field names, before COMMIT', async () => {
    await serviceRegistry.update(SERVICE_ID, { name: 'Renamed', description: undefined }, 'r-1', 'p-1', { auditActor: ACTOR });
    expect(record).toHaveBeenCalledTimes(1);
    const [write, client] = record.mock.calls[0];
    expect(write).toEqual({
      action: 'service.update',
      actor: ACTOR,
      resourceType: 'service',
      resourceId: SERVICE_ID,
      metadata: { slug: 'knowledge-fixture', changedFields: ['name'] },
    });
    expect(client).toBe(fakeClient);
    expect(queries[queries.length - 1]).toBe('COMMIT');
  });

  it('records nothing without an actor, and nothing on a dry run', async () => {
    await serviceRegistry.update(SERVICE_ID, { name: 'Renamed' }, 'r-1', 'p-1', {});
    await serviceRegistry.update(SERVICE_ID, { name: 'Renamed' }, 'r-1', 'p-1', { dryRun: true, auditActor: ACTOR });
    expect(record).not.toHaveBeenCalled();
  });
});

describe('publishDescriptor()', () => {
  it('records service.descriptor_publish with the versions and content hash, before COMMIT', async () => {
    await serviceRegistry.publishDescriptor(SERVICE_ID, { options: [] }, 'r-1', 'p-1', { auditActor: ACTOR });
    expect(record).toHaveBeenCalledTimes(1);
    const [write, client] = record.mock.calls[0];
    expect(write).toMatchObject({
      action: 'service.descriptor_publish',
      actor: ACTOR,
      resourceType: 'service',
      resourceId: SERVICE_ID,
      metadata: { slug: 'knowledge-fixture', previousVersion: 1, version: 2 },
    });
    expect(write.metadata.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(write.metadata)).not.toContain('descriptor');
    expect(client).toBe(fakeClient);
    expect(queries[queries.length - 1]).toBe('COMMIT');
  });

  it('records nothing without an actor, and nothing on a dry run', async () => {
    await serviceRegistry.publishDescriptor(SERVICE_ID, { options: [] }, 'r-1', 'p-1', {});
    await serviceRegistry.publishDescriptor(SERVICE_ID, { options: [] }, 'r-1', 'p-1', { dryRun: true, auditActor: ACTOR });
    expect(record).not.toHaveBeenCalled();
  });
});
