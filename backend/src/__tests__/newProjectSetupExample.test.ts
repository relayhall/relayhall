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
    authorizedIds: jest.fn(async () => new Set()),
  },
}));

import { pool } from '../db/connection';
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
const EXAMPLE_PATH = path.join(REPO_ROOT, 'docs/blueprints/examples/new-project-setup.json');

describe('portable Blueprint example: new-project-setup (v3)', () => {
  it('validates cleanly, is v3, and contains zero private identifiers or nonportable paths', () => {
    const text = fs.readFileSync(EXAMPLE_PATH, 'utf8');
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(text).not.toMatch(/[A-Za-z]:\\/);
    expect(text).not.toMatch(/\/home\/clawd\b/i);

    const raw = JSON.parse(text);
    expect(validateBlueprintDocumentOutcome(raw, { limit: 102400 })).toEqual({ valid: true });
    const doc = validateBlueprintDocument(raw, { limit: 102400 });

    expect(doc.blueprint.key).toBe('new-project-setup');
    expect(doc.blueprint.version).toBe(3);
    expect(doc.blueprint.provenance).toBe('human-authored');
    expect(doc.target.mode).toBe('new-project');
    expect(doc.references).toEqual([]);
    expect(doc.reports).toEqual([]);
    expect(doc.phases.map((p) => p.key)).toEqual(['phase-define', 'phase-set-up', 'phase-kick-off']);
    expect(doc.parameters.map((p) => p.key)).toEqual([
      'project_name',
      'project_description',
      'project_goal',
      'planned_phases',
      'environments',
      'repositories',
      'working_rules',
      'kickoff_decider',
    ]);
    expect(doc.tasks).toHaveLength(9);
    expect(doc.humanGates).toHaveLength(1);
    expect(doc.humanGates[0].key).toBe('kickoff-decision');
    expect(doc.humanGates[0].arms.map((a: { key: string }) => a.key)).toEqual(['start', 'revise']);
    expect(doc.dependencies).toHaveLength(8);
  });

  it('compiles with both required-only and full parameter answers, parking all tasks and binding kickoff_decider', async () => {
    const doc = validateBlueprintDocument(JSON.parse(fs.readFileSync(EXAMPLE_PATH, 'utf8')), { limit: 102400 });
    const projectId = '11111111-2222-4333-8444-555555555555';
    const context: BlueprintPlanContext = {
      target: { mode: 'new-project', projectId },
      authorize: async () => true,
      executionChoicesEnforced: async () => false,
      resolve: async (kind, name) => ({
        kind,
        name,
        id: kind === 'project' ? projectId : `principal-${name}`,
        version: 1,
        handle: kind === 'principal' ? name : undefined,
      }),
    };

    const minimalPlan = await buildBlueprintPlan(
      doc,
      {
        project_name: 'Portable Starter',
        project_description: 'Starter project description.',
        project_goal: 'Ship first milestone.',
        kickoff_decider: 'decider-alice',
      },
      { limit: 102400 },
      context,
    );
    expect(() => enforceBlueprintPlan(minimalPlan)).not.toThrow();
    expect(minimalPlan.refusals).toEqual([]);
    expect(minimalPlan.phases.map((p) => p.key)).toEqual(['phase-define', 'phase-set-up', 'phase-kick-off']);
    expect(minimalPlan.counts.tasks).toBe(10);
    expect(minimalPlan.tasks.every((t) => t.autoStart === false)).toBe(true);
    expect(minimalPlan.tasks.find((t) => t.key === 'kickoff-decision')?.roles.verifierHandle).toBe('decider-alice');
    expect(minimalPlan.tasks.find((t) => t.key === 'start-work')?.roles.shepherdHandle).toBe('decider-alice');
    expect(minimalPlan.tasks.find((t) => t.key === 'revise-setup')?.roles.shepherdHandle).toBe('decider-alice');

    const fullPlan = await buildBlueprintPlan(
      doc,
      {
        project_name: 'Portable Starter Full',
        project_description: 'Starter project description.',
        project_goal: 'Ship first milestone.',
        planned_phases: 'Define, Build, Release',
        environments: 'dev https://dev.example.test',
        repositories: 'core https://git.example.test/core',
        working_rules: 'Two-person review required.',
        kickoff_decider: 'decider-alice',
      },
      { limit: 102400 },
      context,
    );
    expect(() => enforceBlueprintPlan(fullPlan)).not.toThrow();
    expect(fullPlan.tasks.find((t) => t.key === 'register-resources')?.description).toContain('dev.example.test');
    expect(fullPlan.tasks.find((t) => t.key === 'draft-charter')?.description).toContain('Two-person review required.');
  });

  it('previews clean new-project instantiation via BlueprintInstantiationService', async () => {
    const doc = validateBlueprintDocument(JSON.parse(fs.readFileSync(EXAMPLE_PATH, 'utf8')), { limit: 102400 });
    const principalId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const identity = {
      principalId,
      handle: 'caller',
      role: 'admin',
      scopes: ['root', 'blueprints:use', 'projects:write'],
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
              id: values?.[0] ?? 'bp-ver-3',
              version: 3,
              status: 'published',
              document: doc,
              content_sha256: 'a'.repeat(64),
              identity_sha256: 'b'.repeat(64),
            },
          ],
        };
      }
      return { rows: [] };
    });
    (pool.query as jest.Mock).mockImplementation(queryMock);
    (pool.connect as jest.Mock).mockResolvedValue({ release: jest.fn(), query: queryMock });

    const registry = {
      bodyConfiguration: { limit: 102400 },
      resolve: jest.fn(async () => ({
        id: 'bp-setup',
        key: 'new-project-setup',
        published_version_id: 'bp-ver-3',
      })),
    };
    const contextFactory = () => ({
      target: { mode: 'new-project' as const },
      executionChoicesEnforced: async () => false,
      resolve: jest.fn(async (kind: string, name: string) => ({
        kind: kind as 'principal',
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

    const preview = await service.preview(
      'new-project-setup',
      {
        target: { mode: 'new-project' },
        parameterValues: {
          project_name: 'Demo Setup',
          project_description: 'Demo project scope.',
          project_goal: 'Complete setup.',
          kickoff_decider: 'decider-alice',
        },
      },
      caller,
    );

    expect(preview.plan.refusals).toEqual([]);
    expect(preview.plan.phases).toHaveLength(3);
    expect(preview.plan.tasks).toHaveLength(10);
    expect(preview.plan.tasks.every((t) => t.autoStart === false)).toBe(true);
    expect(preview.plan.humanGates).toHaveLength(1);
    expect(preview.plan.dependencies).toHaveLength(10);
  });
});
