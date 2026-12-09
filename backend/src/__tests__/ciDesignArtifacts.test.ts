import fs from 'fs';
import path from 'path';

jest.mock('../utils/executionProfile', () => ({
  validateConnectorProfile: jest.fn(async (value) => value),
}));
jest.mock('../db/connection', () => ({
  pool: { connect: jest.fn(), query: jest.fn() },
}));
jest.mock('../services/AuthorizationService', () => ({
  authorizationService: { authorizeRoute: jest.fn(() => ({ allowed: true })) },
}));
jest.mock('../services/AuthorizationRepository', () => ({
  authorizationRepository: {
    listScope: jest.fn(() => ({ from: 'projects p', render: () => ({ sql: 'TRUE', params: [] }) })),
    authorizedIds: jest.fn(async () => new Set(['existing-proj-id'])),
  },
}));

import { pool } from '../db/connection';
import { parseSkillDocument, MAX_SKILL_MD_BYTES } from '../utils/skillDocument';
import {
  validateBlueprintDocument,
  validateBlueprintDocumentOutcome,
} from '../utils/blueprintDocument';
import {
  buildBlueprintPlan,
  enforceBlueprintPlan,
  type BlueprintPlanContext,
} from '../services/BlueprintPlanService';
import {
  BlueprintInstantiationService,
  type BlueprintCreationCaller,
} from '../services/BlueprintInstantiationService';
import type { BlueprintRegistryService } from '../services/BlueprintRegistryService';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SKILL_PATH = path.join(REPO_ROOT, 'skills/ci-design/SKILL.md');
const BLUEPRINT_PATH = path.join(REPO_ROOT, 'docs/blueprints/examples/ci-pipeline-setup.json');

const ORDERED_CORE_KEYS = [
  'survey',
  'tiers',
  'sharding',
  'databases-in-ram',
  'limits',
  'rerun-helper',
  'runners',
  'measure',
] as const;

describe('E1227.3 ci-design registry Skill and CI pipeline setup Blueprint', () => {
  it('validates skills/ci-design/SKILL.md with parseSkillDocument and covers every CI design practice cleanly', () => {
    const skillMd = fs.readFileSync(SKILL_PATH, 'utf8');
    expect(Buffer.byteLength(skillMd, 'utf8')).toBeLessThanOrEqual(MAX_SKILL_MD_BYTES);

    const parsed = parseSkillDocument(skillMd, 'ci-design');
    expect(parsed.name).toBe('ci-design');
    expect(parsed.description.length).toBeGreaterThan(40);
    expect(parsed.description.length).toBeLessThanOrEqual(1024);

    // Core E1227.3 topics
    expect(skillMd).toMatch(/Fast tier/i);
    expect(skillMd).toMatch(/Full tier/i);
    expect(skillMd).toMatch(/fsync=off/);
    expect(skillMd).toMatch(/--tmpfs/);
    expect(skillMd).toMatch(/rerun-failed-jobs/);
    expect(skillMd).toMatch(/max\(2 \* p95(?:_minutes)?, p95(?:_minutes)? \+ 30\)/);
    expect(skillMd).toMatch(/floor\(logical_threads \/ 4\)|threads \/ 4/);
    expect(skillMd).toMatch(/dns-search/);
    expect(skillMd).toMatch(/check-workflow-shape/);

    // Public-residue negative guard: no RFC1918 IPs, local drive paths, or private endpoints
    expect(skillMd).not.toMatch(/\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/);
    expect(skillMd).not.toMatch(/[A-Za-z]:\\/);
    expect(skillMd).not.toMatch(/\/home\/clawd\b/i);
  });

  it('validates docs/blueprints/examples/ci-pipeline-setup.json and enforces the exact ordered task chain', async () => {
    const raw = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, 'utf8'));
    expect(validateBlueprintDocumentOutcome(raw, { limit: 102400 })).toEqual({ valid: true });
    const doc = validateBlueprintDocument(raw, { limit: 102400 });

    const values = {
      repository_name: 'example-app',
      coordinator_principal: 'coordinator',
      verifier_principal: 'verifier',
      target_fast_minutes: 15,
      target_full_minutes: 45,
      runner_platform: 'windows-wsl2-docker',
      forge_mirrors: 'multi-forge-identical',
    };

    const projectId = '11111111-2222-4333-8444-555555555555';
    const context: BlueprintPlanContext = {
      target: { mode: 'new-project' },
      authorize: async () => true,
      executionChoicesEnforced: async () => false,
      resolve: async (kind, name) => ({
        kind,
        name,
        id: kind === 'project' ? projectId : `${kind}-${name}`,
        version: 1,
        handle: kind === 'principal' ? name : undefined,
      }),
    };

    const plan = await buildBlueprintPlan(doc, values, { limit: 102400 }, context);
    expect(() => enforceBlueprintPlan(plan)).not.toThrow();
    expect(plan.refusals).toEqual([]);
    expect(plan.tasks.every((t) => t.autoStart === false)).toBe(true);
    expect(plan.humanGates).toHaveLength(1);
    expect(plan.references.some((r) => r.kind === 'skill' && r.name === 'ci-design' && r.outcome === 'resolved')).toBe(true);

    for (const taskKey of ORDERED_CORE_KEYS) {
      const task = plan.tasks.find((t) => t.key === taskKey);
      expect(task).toBeDefined();
      expect(task?.phase).toBe('ci-setup');
    }

    for (let i = 1; i < ORDERED_CORE_KEYS.length; i += 1) {
      const cur = ORDERED_CORE_KEYS[i];
      const prev = ORDERED_CORE_KEYS[i - 1];
      expect(plan.dependencies.some((d) => d.task === cur && d.dependsOn === prev)).toBe(true);
    }
    expect(plan.dependencies.some((d) => d.task === 'setup-signoff' && d.dependsOn === 'measure')).toBe(true);
  });

  it('previews clean instantiation via BlueprintInstantiationService in both new-project and existing-project modes', async () => {
    const raw = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, 'utf8'));
    const doc = validateBlueprintDocument(raw, { limit: 102400 });

    const principalId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const identity = {
      principalId,
      handle: 'caller',
      role: 'admin',
      scopes: ['root', 'blueprints:use', 'projects:write', 'skills:use'],
      authenticated: true,
    };
    const caller: BlueprintCreationCaller = {
      actor: identity,
      audit: { principalId, handle: 'caller', authMethod: 'session' },
      rootSession: true,
      taskActor: { principalId, handle: 'caller', authMethod: 'session', authorization: identity },
    };

    const queryMock = jest.fn(async (sql: string, values?: unknown[]) => {
        if (sql.includes('FROM blueprint_versions')) {
          return {
            rows: [
              {
                id: values?.[0] ?? 'bp-ver-1',
                version: 1,
                status: 'published',
                document: doc,
                content_sha256: 'a'.repeat(64),
                identity_sha256: 'b'.repeat(64),
              },
            ],
          };
        }
        if (sql.includes('FROM projects p')) {
          return { rows: [{ id: 'existing-proj-id', status: 'active' }] };
        }
        return { rows: [] };
      });
    const client = {
      release: jest.fn(),
      query: queryMock,
    };
    (pool.query as jest.Mock).mockImplementation(queryMock);
    (pool.connect as jest.Mock).mockResolvedValue(client);

    const registry = {
      bodyConfiguration: { limit: 102400 },
      resolve: jest.fn(async () => ({
        id: 'bp-1',
        key: 'ci-pipeline-setup',
        published_version_id: 'bp-ver-1',
      })),
    };
    const contextFactory = () => ({
      target: { mode: 'new-project' as const },
      executionChoicesEnforced: async () => false,
      resolve: jest.fn(async (kind: string, name: string) => ({
        kind: kind as 'skill' | 'principal',
        name,
        id: `${kind}-${name}`,
        version: 1,
        handle: kind === 'principal' ? name : undefined,
      })),
      authorize: jest.fn(async () => true),
    });

    const service = new BlueprintInstantiationService(
      registry as unknown as BlueprintRegistryService,
      contextFactory,
    );

    const baseValues = {
      repository_name: 'sample-service',
      coordinator_principal: 'coordinator',
      verifier_principal: 'verifier',
    };

    const previewNew = await service.preview(
      'ci-pipeline-setup',
      { target: { mode: 'new-project' }, parameterValues: baseValues },
      caller,
    );
    expect(previewNew.plan.refusals).toEqual([]);
    expect(previewNew.plan.phases).toHaveLength(1);
    expect(previewNew.plan.tasks.length).toBe(11);
    expect(previewNew.plan.tasks.every((t) => t.autoStart === false)).toBe(true);

    const previewExisting = await service.preview(
      'ci-pipeline-setup',
      { target: { mode: 'existing-project', project: 'existing-proj-id' }, parameterValues: baseValues },
      caller,
    );
    expect(previewExisting.plan.refusals).toEqual([]);
    expect(previewExisting.plan.counts.phases).toBe(1);
  });
});
