import crypto from 'crypto';
import express from 'express';
import http from 'http';

// Mock connection pool with an in-memory transactional Postgres simulator for synthetic producer-consumer tests.
const mockQuery = jest.fn();
const mockConnect = jest.fn();
jest.mock('../db/connection', () => ({
  pool: { query: (...args: any[]) => mockQuery(...args), connect: (...args: any[]) => mockConnect(...args) },
}));

const mockFilterAuthorized = jest.fn();
jest.mock('../middleware/sharedAuthorization', () => {
  const actual = jest.requireActual('../middleware/sharedAuthorization');
  return {
    ...actual,
    filterAuthorizedResources: (...args: any[]) => mockFilterAuthorized(...args),
  };
});

const mockFilterVisibleReports = jest.fn();
jest.mock('../services/ReportVisibility', () => {
  const actual = jest.requireActual('../services/ReportVisibility');
  return {
    ...actual,
    filterVisibleReports: (...args: any[]) => mockFilterVisibleReports(...args),
  };
});

const mockNarrowReportAnswer = jest.fn();
jest.mock('../middleware/taskAnswer', () => {
  const actual = jest.requireActual('../middleware/taskAnswer');
  return {
    ...actual,
    narrowReportAnswer: (...args: any[]) => mockNarrowReportAnswer(...args),
  };
});

const mockStepUpConsume = jest.fn();
jest.mock('../services/StepUpService', () => {
  const actual = jest.requireActual('../services/StepUpService');
  return {
    ...actual,
    stepUpService: {
      ...actual.stepUpService,
      consume: (...args: any[]) => mockStepUpConsume(...args),
    },
  };
});

const mockAuditRecord = jest.fn();
jest.mock('../services/AuditService', () => ({
  auditService: {
    record: (...args: any[]) => mockAuditRecord(...args),
  },
}));

import { boardPublicationRouter } from '../routes/boardPublication';
import knowledgeJwksRouter from '../routes/knowledgeJwks';
import { requiredScopeFor } from '../utils/scopeMap';
import {
  BOARD_BROKER_GRANT_MAX_TTL_SECONDS,
  BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS,
  BoardPublicationSignerError,
  boardPublicationSigningConfigured,
  computeCanonicalRequestDigest,
  publicJwksForAuthority,
  signBoardBrokerGrant,
  signBoardPublicationCapability,
  signBoardPublicationDecision,
  verifyBoardBrokerGrant,
  verifyBoardPublicationCapability,
  verifyBoardPublicationDecision,
} from '../services/BoardPublicationSigner';
import {
  BOARD_PUBLICATION_BATCH_MAX,
  BOARD_PUBLICATION_PAGE_MAX,
  BOARD_PUBLICATION_RATE_LIMIT_PER_MIN,
  BoardPublicationError,
  BoardPublicationService,
  enforceDeploymentRateLimit,
  resetBoardPublicationRateLimiterForTests,
} from '../services/BoardPublicationService';
import { evaluateObjectPublicationEligibility } from '../services/BoardPublicationEligibility';
import { validateEstateStatsResponse } from '../services/KnowledgeContentStatistics';
import type { AuthRequest } from '../middleware/auth';

const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTOR_ID = '22222222-2222-4222-8222-222222222222';
const BROKER_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const READER_ID = '55555555-5555-4555-8555-555555555555';
const PROJECT_A = 'aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT_B = 'bbbb0002-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_UNAPPROVED = 'cccc0003-cccc-4ccc-8ccc-cccccccccccc';
const PHASE_OK = 'dddd0001-dddd-4ddd-8ddd-dddddddddddd';
const PHASE_RESTRICTED = 'dddd0002-dddd-4ddd-8ddd-dddddddddddd';
const PHASE_MISSING = 'dddd0003-dddd-4ddd-8ddd-dddddddddddd';
const TASK_OK = 'eeee0001-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_RESTRICTED = 'eeee0002-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_RESTRICTED_PHASE = 'eeee0003-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_MISSING_PHASE = 'eeee0004-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_OTHER_PROJECT = 'eeee0005-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_ARCHIVED = 'eeee0006-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_MISSING_DEP = 'eeee0007-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_WITH_REF = 'eeee0008-eeee-4eee-8eee-eeeeeeeeeeee';
const TASK_MOVE_CANDIDATE = 'eeee0009-eeee-4eee-8eee-eeeeeeeeeeee';
const REPORT_OK = 'ffff0001-ffff-4fff-8fff-ffffffffffff';
const REPORT_PRIVATE = 'ffff0002-ffff-4fff-8fff-ffffffffffff';
const REPORT_ASSIGNED_ONLY = 'ffff0003-ffff-4fff-8fff-ffffffffffff';
const REPORT_RESTRICTED_LINK = 'ffff0004-ffff-4fff-8fff-ffffffffffff';
const REPORT_MISSING_LINK = 'ffff0005-ffff-4fff-8fff-ffffffffffff';
const REPORT_CROSS_PROJECT_LINK = 'ffff0006-ffff-4fff-8fff-ffffffffffff';
const REPORT_REVERSE_REF_RESTRICTED = 'ffff0007-ffff-4fff-8fff-ffffffffffff';
const MISSING_UUID = '99999999-9999-4999-8999-999999999999';

function makeEd25519Base64(): string {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  return (privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer).toString('base64');
}

interface SyntheticDbState {
  deployments: Map<string, any>;
  ledger: any[];
  heads: Map<string, any>;
  nonces: Map<string, { nonce: string; deployment_id: string; expires_at: Date; consumed_at: Date | null }>;
  services: Map<string, any>;
  projects: Map<string, any>;
  phases: Map<string, any>;
  projectCharters: Map<string, any>;
  tasks: Map<string, any>;
  reports: Map<string, any>;
  taskDependencies: Array<{ task_id: string; depends_on_task_id: string }>;
  taskReferences: Array<{ task_id: string; kind: string; target_id: string | null; unlinked_at: string | null }>;
}

function createSyntheticDb(): SyntheticDbState {
  const nowIso = '2026-12-13T08:00:00.000Z';
  const db: SyntheticDbState = {
    deployments: new Map(),
    ledger: [],
    heads: new Map(),
    nonces: new Map(),
    services: new Map([
      [SOURCE_ID, { id: SOURCE_ID, status: 'published', retired_at: null }],
    ]),
    projects: new Map([
      [PROJECT_A, {
        id: PROJECT_A, name: 'Project Alpha', description: 'Alpha description', goal: 'Ship Alpha goal',
        status: 'active', is_hidden: false, visibility: 'shared', owner_principal_id: ADMIN_ID,
        revision: '11111111-1111-4111-8111-aaaaaaaa0001', created_at: nowIso, updated_at: nowIso,
      }],
      [PROJECT_B, {
        id: PROJECT_B, name: 'Project Beta', description: 'Beta description', goal: 'Ship Beta goal',
        status: 'active', is_hidden: false, visibility: 'shared', owner_principal_id: ADMIN_ID,
        revision: '11111111-1111-4111-8111-bbbbbbbb0002', created_at: nowIso, updated_at: nowIso,
      }],
      [PROJECT_UNAPPROVED, {
        id: PROJECT_UNAPPROVED, name: 'Unapproved Project', description: 'Unapproved', goal: null,
        status: 'active', is_hidden: false, visibility: 'shared', owner_principal_id: ADMIN_ID,
        revision: '11111111-1111-4111-8111-cccccccc0003', created_at: nowIso, updated_at: nowIso,
      }],
    ]),
    phases: new Map([
      [PHASE_OK, {
        id: PHASE_OK, project_id: PROJECT_A, name: 'Phase One', goal: 'Complete milestone 1',
        status: 'in-progress', position: 0, restricted_access: false,
        revision: '22222222-2222-4222-8222-dddddddd0001', created_at: nowIso, updated_at: nowIso,
      }],
      [PHASE_RESTRICTED, {
        id: PHASE_RESTRICTED, project_id: PROJECT_A, name: 'Secret Phase', goal: 'Classified goal',
        status: 'todo', position: 1, restricted_access: true,
        revision: '22222222-2222-4222-8222-dddddddd0002', created_at: nowIso, updated_at: nowIso,
      }],
    ]),
    projectCharters: new Map([
      [PROJECT_A, {
        id: '33333333-3333-4333-8333-aaaaaaaa0001',
        project_id: PROJECT_A,
        content: '# Alpha Charter\n\nApproved operating rules.',
        content_hash: 'hash-alpha-charter-v1',
        version: 1,
        revision: '44444444-4444-4444-8444-aaaaaaaa0001',
        updated_at: nowIso,
      }],
    ]),
    tasks: new Map([
      [TASK_OK, {
        id: TASK_OK, title: 'Clean Project A Task', description: 'Inherited description', status: 'todo',
        priority: 'medium', tags: ['pilot'], subtasks: [{ text: 'Step 1', status: 'empty' }],
        definition_of_done: ['Criterion 1'], created_at: nowIso, updated_at: nowIso, archived_at: null,
        project_id: PROJECT_A, phase_id: PHASE_OK, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_RESTRICTED, {
        id: TASK_RESTRICTED, title: 'Secret Restricted Task', description: 'Secret', status: 'todo',
        priority: 'high', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: null, project_id: PROJECT_A, phase_id: PHASE_OK, visibility: 'private', restricted_access: true,
        owner_principal_id: READER_ID, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_RESTRICTED_PHASE, {
        id: TASK_RESTRICTED_PHASE, title: 'Restricted Phase Task', description: 'Phase secret', status: 'todo',
        priority: 'medium', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: null, project_id: PROJECT_A, phase_id: PHASE_RESTRICTED, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_MISSING_PHASE, {
        id: TASK_MISSING_PHASE, title: 'Missing Phase Task', description: 'Missing phase', status: 'todo',
        priority: 'medium', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: null, project_id: PROJECT_A, phase_id: PHASE_MISSING, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_OTHER_PROJECT, {
        id: TASK_OTHER_PROJECT, title: 'Project B Task', description: 'Other project', status: 'todo',
        priority: 'low', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: null, project_id: PROJECT_B, phase_id: null, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_ARCHIVED, {
        id: TASK_ARCHIVED, title: 'Archived Task', description: 'Archived', status: 'archived',
        priority: 'low', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: nowIso, project_id: PROJECT_A, phase_id: PHASE_OK, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_MISSING_DEP, {
        id: TASK_MISSING_DEP, title: 'Task with Missing Dep', description: 'Blocked', status: 'todo',
        priority: 'low', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: null, project_id: PROJECT_A, phase_id: PHASE_OK, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_WITH_REF, {
        id: TASK_WITH_REF, title: 'Task referencing restricted report', description: 'Blocked ref', status: 'todo',
        priority: 'low', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: null, project_id: PROJECT_A, phase_id: PHASE_OK, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
      [TASK_MOVE_CANDIDATE, {
        id: TASK_MOVE_CANDIDATE, title: 'Movable Task', description: 'Moves across projects', status: 'todo',
        priority: 'medium', tags: [], subtasks: [], definition_of_done: [], created_at: nowIso, updated_at: nowIso,
        archived_at: null, project_id: PROJECT_A, phase_id: PHASE_OK, visibility: 'private', restricted_access: false,
        owner_principal_id: null, creator_principal_id: ADMIN_ID, account_owner_principal_id: ADMIN_ID,
        shepherd_principal_id: null, verifier_principal_id: null, verification_none: true,
      }],
    ]),
    reports: new Map([
      [REPORT_OK, {
        id: REPORT_OK, title: 'Clean Report', summary: 'Summary', content: 'Body', tags: ['pilot'],
        created_at: nowIso, updated_at: nowIso, deleted_at: null, status: 'active', visibility: 'default',
        project_id: PROJECT_A, auto_promoted: false, source_task_id: TASK_OK,
        source_outpost_visibility_tier: null, task_ids: [TASK_OK],
      }],
      [REPORT_PRIVATE, {
        id: REPORT_PRIVATE, title: 'Private Report', summary: 'Secret', content: 'Secret', tags: [],
        created_at: nowIso, updated_at: nowIso, deleted_at: null, status: 'active', visibility: 'private',
        project_id: PROJECT_A, auto_promoted: false, source_task_id: null,
        source_outpost_visibility_tier: null, task_ids: [],
      }],
      [REPORT_ASSIGNED_ONLY, {
        id: REPORT_ASSIGNED_ONLY, title: 'Assigned Only Promotion', summary: null, content: 'Secret', tags: [],
        created_at: nowIso, updated_at: nowIso, deleted_at: null, status: 'active', visibility: 'default',
        project_id: PROJECT_A, auto_promoted: true, source_task_id: TASK_OK,
        source_outpost_visibility_tier: 'assigned-only', task_ids: [TASK_OK],
      }],
      [REPORT_RESTRICTED_LINK, {
        id: REPORT_RESTRICTED_LINK, title: 'Report Linked to Restricted Task', summary: null, content: 'Secret', tags: [],
        created_at: nowIso, updated_at: nowIso, deleted_at: null, status: 'active', visibility: 'default',
        project_id: PROJECT_A, auto_promoted: false, source_task_id: null,
        source_outpost_visibility_tier: null, task_ids: [TASK_RESTRICTED],
      }],
      [REPORT_MISSING_LINK, {
        id: REPORT_MISSING_LINK, title: 'Report With Missing Linked Task', summary: null, content: 'Missing', tags: [],
        created_at: nowIso, updated_at: nowIso, deleted_at: null, status: 'active', visibility: 'default',
        project_id: PROJECT_A, auto_promoted: false, source_task_id: MISSING_UUID,
        source_outpost_visibility_tier: null, task_ids: [],
      }],
      [REPORT_CROSS_PROJECT_LINK, {
        id: REPORT_CROSS_PROJECT_LINK, title: 'Cross Project Linked Report', summary: null, content: 'Cross', tags: [],
        created_at: nowIso, updated_at: nowIso, deleted_at: null, status: 'active', visibility: 'default',
        project_id: PROJECT_A, auto_promoted: false, source_task_id: TASK_OTHER_PROJECT,
        source_outpost_visibility_tier: null, task_ids: [],
      }],
      [REPORT_REVERSE_REF_RESTRICTED, {
        id: REPORT_REVERSE_REF_RESTRICTED, title: 'Reverse Ref Restricted', summary: null, content: 'Rev', tags: [],
        created_at: nowIso, updated_at: nowIso, deleted_at: null, status: 'active', visibility: 'default',
        project_id: PROJECT_A, auto_promoted: false, source_task_id: null,
        source_outpost_visibility_tier: null, task_ids: [],
      }],
    ]),
    taskDependencies: [
      { task_id: TASK_MISSING_DEP, depends_on_task_id: MISSING_UUID },
    ],
    taskReferences: [
      { task_id: TASK_WITH_REF, kind: 'report', target_id: REPORT_PRIVATE, unlinked_at: null },
      { task_id: TASK_RESTRICTED, kind: 'report', target_id: REPORT_REVERSE_REF_RESTRICTED, unlinked_at: null },
    ],
  };
  return db;
}

function wireSyntheticDb(db: SyntheticDbState) {
  const execQuery = async (text: string, params: any[] = []): Promise<{ rows: any[] }> => {
    const sql = text.replace(/\s+/g, ' ').trim();
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.startsWith('SET LOCAL')) {
      return { rows: [] };
    }
    if (sql.includes('FROM board_publication_deployments d JOIN services s')) {
      const dep = db.deployments.get(String(params[0]));
      if (!dep) return { rows: [] };
      const svc = db.services.get(dep.source_id);
      if (!svc || svc.retired_at !== null || svc.status === 'retired') return { rows: [] };
      return { rows: [{ ...dep }] };
    }
    if (sql.includes('SELECT * FROM board_publication_deployments WHERE deployment_id = $1 FOR SHARE')) {
      const dep = db.deployments.get(String(params[0]));
      return { rows: dep ? [{ ...dep }] : [] };
    }
    if (sql.includes('COUNT(*) FILTER (WHERE enabled = TRUE)')) {
      const deps = [...db.deployments.values()];
      const active = deps.filter((d) => d.enabled && (!params[0] || d.connector_principal_id === params[0]));
      const projCount = active.reduce((acc, d) => acc + (d.approved_project_ids?.length ?? 0), 0);
      return { rows: [{ active_count: active.length, proj_count: projCount, last_sync: null }] };
    }
    if (sql.includes('SELECT COUNT(*) AS pending_count FROM board_publication_ledger')) {
      const count = db.ledger.filter((l) => {
        const dep = db.deployments.get(l.deployment_id);
        return dep?.enabled && l.outbox_state === 'pending';
      }).length;
      return { rows: [{ pending_count: count }] };
    }
    if (sql.startsWith('SELECT id::text AS id FROM projects WHERE id = ANY($1::uuid[])')) {
      const ids = new Set((params[0] as string[]).map((x) => x.toLowerCase()));
      const rows = [...db.projects.values()]
        .filter((p) => ids.has(p.id.toLowerCase()) && p.status === 'active')
        .map((p) => ({ id: p.id }));
      return { rows };
    }
    if (sql.startsWith('INSERT INTO board_publication_deployments')) {
      const deploymentId = String(params[0]);
      const prev = db.deployments.get(deploymentId);
      const row = {
        id: prev?.id ?? crypto.randomUUID(),
        deployment_id: deploymentId,
        source_id: String(params[1]),
        connector_principal_id: String(params[2]),
        broker_service_id: params[3] ? String(params[3]) : null,
        enabled: Boolean(params[4]),
        policy_generation: prev ? prev.policy_generation + 1 : 1,
        authz_generation: prev ? prev.authz_generation + 1 : 1,
        approved_project_ids: [...(params[5] as string[])],
        compartment_map: JSON.parse(String(params[6])),
        capability_ttl_seconds: Number(params[7]),
        grant_ttl_seconds: Number(params[8]),
        last_successful_sync_at: prev?.last_successful_sync_at ?? null,
      };
      db.deployments.set(deploymentId, row);
      return { rows: [{ ...row }] };
    }
    if (sql.startsWith('UPDATE board_publication_deployments SET enabled = FALSE')) {
      const dep = db.deployments.get(String(params[0]));
      if (!dep) return { rows: [] };
      dep.enabled = false;
      dep.policy_generation += 1;
      dep.authz_generation += 1;
      return { rows: [{ ...dep }] };
    }
    if (sql.startsWith('UPDATE board_publication_deployments SET last_successful_sync_at')) {
      const dep = db.deployments.get(String(params[0]));
      if (dep) dep.last_successful_sync_at = new Date().toISOString();
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE board_publication_nonces SET expires_at = NOW()')) {
      for (const n of db.nonces.values()) {
        if (n.deployment_id === String(params[0]) && n.expires_at.getTime() > Date.now()) {
          n.expires_at = new Date(Date.now() - 1000);
        }
      }
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO board_publication_nonces')) {
      db.nonces.set(String(params[0]), {
        nonce: String(params[0]),
        deployment_id: String(params[1]),
        expires_at: new Date(String(params[2])),
        consumed_at: null,
      });
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE board_publication_nonces SET consumed_at = NOW()')) {
      const entry = db.nonces.get(String(params[0]));
      if (!entry || entry.deployment_id !== String(params[1]) || entry.consumed_at !== null || entry.expires_at.getTime() <= Date.now()) {
        return { rows: [] };
      }
      entry.consumed_at = new Date();
      return { rows: [{ nonce: entry.nonce }] };
    }
    if (sql.includes('FROM board_publication_heads') && sql.includes('WHERE deployment_id = $1 AND object_kind = $2 AND object_id = $3::uuid')) {
      const key = `${params[0]}:${params[1]}:${String(params[2]).toLowerCase()}`;
      const head = db.heads.get(key);
      return { rows: head ? [{ ...head }] : [] };
    }
    if (sql.includes('FROM board_publication_heads h WHERE h.deployment_id = $1')) {
      const depId = String(params[0]);
      const limit = Number(params[1]);
      const rows = [...db.heads.values()]
        .filter((h) => h.deployment_id === depId)
        .slice(0, limit)
        .map((h) => {
          const led = db.ledger.find(
            (l) => l.deployment_id === h.deployment_id && l.object_kind === h.object_kind && l.object_id === h.object_id && l.decision_seq === h.last_decision_seq,
          );
          return { ...h, outbox_state: led?.outbox_state ?? 'acked' };
        });
      return { rows };
    }
    if (sql.startsWith('INSERT INTO board_publication_ledger')) {
      const entry = {
        id: crypto.randomUUID(),
        deployment_id: String(params[0]),
        object_kind: String(params[1]),
        object_id: String(params[2]).toLowerCase(),
        decision_seq: Number(params[3]),
        decision: String(params[4]),
        project_id: params[5] ? String(params[5]).toLowerCase() : null,
        compartment_id: params[6] ? String(params[6]).toLowerCase() : null,
        source_revision: String(params[7]),
        payload_digest: params[8] ? String(params[8]) : null,
        policy_generation: Number(params[9]),
        removal_reason: params[10] ? String(params[10]) : null,
        signed_decision: String(params[11]),
        outbox_state: 'pending',
        created_at: new Date().toISOString(),
      };
      db.ledger.push(entry);
      return { rows: [{ ...entry }] };
    }
    if (sql.startsWith('INSERT INTO board_publication_heads')) {
      const key = `${params[0]}:${params[1]}:${String(params[2]).toLowerCase()}`;
      const head = {
        deployment_id: String(params[0]),
        object_kind: String(params[1]),
        object_id: String(params[2]).toLowerCase(),
        last_decision_seq: Number(params[3]),
        last_decision: String(params[4]),
        project_id: params[5] ? String(params[5]).toLowerCase() : null,
        compartment_id: params[6] ? String(params[6]).toLowerCase() : null,
        source_revision: String(params[7]),
        payload_digest: params[8] ? String(params[8]) : null,
        policy_generation: Number(params[9]),
        updated_at: new Date().toISOString(),
      };
      db.heads.set(key, head);
      return { rows: [{ ...head }] };
    }
    if (sql.startsWith('SELECT * FROM board_publication_ledger WHERE deployment_id = $1 AND object_kind = $2')) {
      const hit = db.ledger.find(
        (l) => l.deployment_id === params[0] && l.object_kind === params[1] && l.object_id === String(params[2]).toLowerCase() && l.decision_seq === Number(params[3]),
      );
      return { rows: hit ? [{ ...hit }] : [] };
    }
    if (sql.startsWith('SELECT * FROM board_publication_ledger WHERE deployment_id = $1 AND decision_seq > $2')) {
      const rows = db.ledger
        .filter((l) => l.deployment_id === params[0] && l.decision_seq > Number(params[1]))
        .sort((a, b) => a.decision_seq - b.decision_seq)
        .slice(0, Number(params[2]));
      return { rows: rows.map((r) => ({ ...r })) };
    }
    if (sql.startsWith('UPDATE board_publication_ledger SET outbox_state = \'acked\'')) {
      const ids = new Set((params[1] as string[]).map((x) => x.toLowerCase()));
      const acked: Array<{ id: string }> = [];
      for (const l of db.ledger) {
        if (l.deployment_id === params[0] && ids.has(l.id.toLowerCase()) && l.outbox_state === 'pending') {
          l.outbox_state = 'acked';
          acked.push({ id: l.id });
        }
      }
      return { rows: acked };
    }
    if (sql.includes('FROM tasks t LEFT JOIN phases ph ON ph.id = t.phase_id')) {
      const t = db.tasks.get(String(params[0]).toLowerCase());
      if (!t) return { rows: [] };
      const ph = t.phase_id ? db.phases.get(t.phase_id) : null;
      const p = t.project_id ? db.projects.get(t.project_id) : null;
      return {
        rows: [{
          ...t,
          phase_exists: Boolean(ph),
          phase_project_id: ph?.project_id ?? null,
          phase_restricted_access: Boolean(ph?.restricted_access),
          project_status: p?.status ?? null,
          project_visibility: p?.visibility ?? null,
          project_owner_principal_id: p?.owner_principal_id ?? null,
        }],
      };
    }
    if (sql.includes('FROM task_dependencies d LEFT JOIN tasks other')) {
      const id = String(params[0]).toLowerCase();
      const rows = db.taskDependencies
        .filter((d) => d.task_id === id || d.depends_on_task_id === id)
        .map((d) => {
          const otherId = d.task_id === id ? d.depends_on_task_id : d.task_id;
          const other = db.tasks.get(otherId);
          if (!other) return { src_id: d.task_id, dst_id: d.depends_on_task_id, other_id: null };
          const oph = other.phase_id ? db.phases.get(other.phase_id) : null;
          const op = other.project_id ? db.projects.get(other.project_id) : null;
          return {
            ...other,
            other_id: other.id,
            phase_exists: Boolean(oph),
            phase_project_id: oph?.project_id ?? null,
            phase_restricted_access: Boolean(oph?.restricted_access),
            project_status: op?.status ?? null,
            project_visibility: op?.visibility ?? null,
            project_owner_principal_id: op?.owner_principal_id ?? null,
          };
        });
      return { rows };
    }
    if (sql.includes('FROM task_references tr LEFT JOIN tasks rt')) {
      const id = String(params[0]).toLowerCase();
      const rows = db.taskReferences
        .filter((tr) => tr.unlinked_at === null && ['task', 'report', 'phase'].includes(tr.kind) && (tr.task_id === id || tr.target_id === id))
        .map((tr) => {
          const rtId = tr.kind === 'task' ? (tr.task_id === id ? tr.target_id : tr.task_id) : null;
          const rt = rtId ? db.tasks.get(rtId) : null;
          const rtph = rt?.phase_id ? db.phases.get(rt.phase_id) : null;
          const rtp = rt?.project_id ? db.projects.get(rt.project_id) : null;
          const rr = tr.kind === 'report' && tr.target_id ? db.reports.get(tr.target_id) : null;
          const rrp = rr?.project_id ? db.projects.get(rr.project_id) : null;
          const rp = tr.kind === 'phase' && tr.target_id ? db.phases.get(tr.target_id) : null;
          return {
            kind: tr.kind,
            source_task_id: tr.task_id,
            target_id: tr.target_id,
            ref_task_id: rt?.id ?? null,
            rt_archived_at: rt?.archived_at ?? null,
            rt_status: rt?.status ?? null,
            rt_project_id: rt?.project_id ?? null,
            rt_phase_id: rt?.phase_id ?? null,
            rt_visibility: rt?.visibility ?? null,
            rt_restricted_access: rt?.restricted_access ?? null,
            rt_phase_exists: Boolean(rtph),
            rt_phase_project_id: rtph?.project_id ?? null,
            rt_phase_restricted_access: Boolean(rtph?.restricted_access),
            rt_project_status: rtp?.status ?? null,
            rt_project_visibility: rtp?.visibility ?? null,
            rt_project_owner_principal_id: rtp?.owner_principal_id ?? null,
            ref_report_id: rr?.id ?? null,
            rr_deleted_at: rr?.deleted_at ?? null,
            rr_status: rr?.status ?? null,
            rr_visibility: rr?.visibility ?? null,
            rr_project_id: rr?.project_id ?? null,
            rr_auto_promoted: rr?.auto_promoted ?? null,
            rr_source_task_id: rr?.source_task_id ?? null,
            rr_tier: rr?.source_outpost_visibility_tier ?? null,
            rr_updated_at: rr?.updated_at ?? null,
            rr_project_status: rrp?.status ?? null,
            ref_phase_id: rp?.id ?? null,
            ref_phase_project_id: rp?.project_id ?? null,
            ref_phase_restricted_access: Boolean(rp?.restricted_access),
          };
        });
      return { rows };
    }
    if (sql.includes('FROM reports r LEFT JOIN projects p ON p.id = r.project_id')) {
      const r = db.reports.get(String(params[0]).toLowerCase());
      if (!r) return { rows: [] };
      const p = r.project_id ? db.projects.get(r.project_id) : null;
      return { rows: [{ ...r, project_status: p?.status ?? null, project_visibility: p?.visibility ?? null }] };
    }
    if (sql.includes('FROM task_references WHERE kind = \'report\' AND target_id = $1::uuid AND unlinked_at IS NULL')) {
      const rid = String(params[0]).toLowerCase();
      return {
        rows: db.taskReferences
          .filter((tr) => tr.kind === 'report' && tr.target_id === rid && tr.unlinked_at === null)
          .map((tr) => ({ task_id: tr.task_id })),
      };
    }
    if (sql.includes('FROM tasks t LEFT JOIN phases ph ON ph.id = t.phase_id LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ANY($1::uuid[])') || sql.includes('WHERE t.id = ANY($1::uuid[])')) {
      const ids = (params[0] as string[]).map((x) => x.toLowerCase());
      const rows = ids
        .map((id) => db.tasks.get(id))
        .filter(Boolean)
        .map((t) => {
          const ph = t.phase_id ? db.phases.get(t.phase_id) : null;
          const p = t.project_id ? db.projects.get(t.project_id) : null;
          return {
            ...t,
            phase_exists: Boolean(ph),
            phase_project_id: ph?.project_id ?? null,
            phase_restricted_access: Boolean(ph?.restricted_access),
            project_status: p?.status ?? null,
            project_visibility: p?.visibility ?? null,
            project_owner_principal_id: p?.owner_principal_id ?? null,
          };
        });
      return { rows };
    }
    if (sql.startsWith('SELECT id::text AS id FROM tasks WHERE id = $1::uuid')) {
      const t = db.tasks.get(String(params[0]).toLowerCase());
      if (!t || t.archived_at !== null || t.status === 'archived') return { rows: [] };
      return { rows: [{ id: t.id }] };
    }
    if (sql.includes('FROM reports WHERE id = $1::uuid AND deleted_at IS NULL')) {
      const r = db.reports.get(String(params[0]).toLowerCase());
      if (!r || r.deleted_at !== null || r.status === 'archived') return { rows: [] };
      return { rows: [{ ...r }] };
    }
    if (sql.includes('FROM projects WHERE id = $1::uuid AND status = \'active\' AND NOT is_hidden')) {
      const p = db.projects.get(String(params[0]).toLowerCase());
      if (!p || p.status !== 'active' || Boolean(p.is_hidden)) return { rows: [] };
      return { rows: [{ id: p.id }] };
    }
    if (sql.includes('FROM projects WHERE id = $1::uuid')) {
      const p = db.projects.get(String(params[0]).toLowerCase());
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql.includes('FROM phases WHERE project_id = $1::uuid')) {
      const pid = String(params[0]).toLowerCase();
      const rows = [...db.phases.values()]
        .filter((ph) => ph.project_id === pid)
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || a.id.localeCompare(b.id));
      return { rows };
    }
    if (sql.includes('FROM project_charters WHERE project_id = $1::uuid')) {
      const ch = db.projectCharters.get(String(params[0]).toLowerCase());
      return { rows: ch ? [{ ...ch }] : [] };
    }
    throw new Error(`Unhandled SQL in synthetic test DB: ${sql}`);
  };

  mockQuery.mockImplementation(execQuery);
  mockConnect.mockImplementation(async () => ({ query: execQuery, release: jest.fn() }));
}

describe('Task 778bb8e5 — Board-to-RelayBrain v2 publication & current-read gate', () => {
  const savedEnv = { ...process.env };
  let db: SyntheticDbState;
  let pubKey: string;
  let brokerKey: string;
  let currentAuthReq: Partial<AuthRequest>;
  let allowedReaderTaskIds: Set<string>;
  let allowedReaderReportIds: Set<string>;
  let allowedReaderProjectIds: Set<string>;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/.well-known', knowledgeJwksRouter);
    app.use('/board-publication', (req, _res, next) => {
      Object.assign(req, currentAuthReq);
      next();
    }, boardPublicationRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = savedEnv;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    resetBoardPublicationRateLimiterForTests();
    pubKey = makeEd25519Base64();
    brokerKey = makeEd25519Base64();
    process.env.RELAYHALL_BOARD_PUBLICATION_KEYS = JSON.stringify({ 'bp-pub-1': pubKey });
    process.env.RELAYHALL_BOARD_PUBLICATION_ACTIVE_KEY = 'bp-pub-1';
    process.env.RELAYHALL_BOARD_PUBLICATION_RETIRED_KEYS = '';
    process.env.RELAYHALL_BOARD_BROKER_KEYS = JSON.stringify({ 'bp-brk-1': brokerKey });
    process.env.RELAYHALL_BOARD_BROKER_ACTIVE_KEY = 'bp-brk-1';
    process.env.RELAYHALL_BOARD_BROKER_RETIRED_KEYS = '';

    db = createSyntheticDb();
    wireSyntheticDb(db);
    allowedReaderTaskIds = new Set([TASK_OK, TASK_MOVE_CANDIDATE]);
    allowedReaderReportIds = new Set([REPORT_OK]);
    allowedReaderProjectIds = new Set([PROJECT_A]);

    mockFilterAuthorized.mockImplementation(async (_req, _action, items, resourceOf) => {
      return items.filter((item: any) => {
        const res = resourceOf(item);
        if (res.type === 'task') return allowedReaderTaskIds.has(String(res.id).toLowerCase());
        if (res.type === 'report') return allowedReaderReportIds.has(String(res.id).toLowerCase());
        if (res.type === 'project') return allowedReaderProjectIds.has(String(res.id).toLowerCase());
        return false;
      });
    });
    mockFilterVisibleReports.mockImplementation(async (_req, reports) =>
      reports.filter((r: any) => allowedReaderReportIds.has(String(r.id).toLowerCase())),
    );
    mockNarrowReportAnswer.mockImplementation(async (_req, report) => report);
    mockStepUpConsume.mockResolvedValue({ tokenId: 'stepup-1', method: 'password' });
    mockAuditRecord.mockResolvedValue({ id: 'audit-1' });

    currentAuthReq = {
      principal: { id: ADMIN_ID, handle: 'admin-user', kind: 'human', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['root'],
      authorizationActor: {
        principalId: ADMIN_ID,
        handle: 'admin-user',
        role: 'admin',
        scopes: ['root'],
        authenticated: true,
        authMethod: 'session',
      },
    };
  });

  async function callJson(method: string, path: string, body?: unknown): Promise<{ status: number; headers: Headers; json: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, headers: res.headers, json: (await res.json()) as any };
  }

  function activatePilot(deploymentId = 'dep-pilot-1', approvedProjects = [PROJECT_A]) {
    const compartmentMap: Record<string, string> = {};
    for (const p of approvedProjects) compartmentMap[p] = p;
    db.deployments.set(deploymentId, {
      id: crypto.randomUUID(),
      deployment_id: deploymentId,
      source_id: SOURCE_ID,
      connector_principal_id: CONNECTOR_ID,
      broker_service_id: BROKER_ID,
      enabled: true,
      policy_generation: 1,
      authz_generation: 1,
      approved_project_ids: approvedProjects,
      compartment_map: compartmentMap,
      capability_ttl_seconds: 30,
      grant_ttl_seconds: 5,
      last_successful_sync_at: null,
    });
  }

  it('keeps existing deployments inactive (off) by default, never advertises v1, and serves public-only JWKS', async () => {
    const status = await callJson('GET', '/board-publication/status');
    expect(status.status).toBe(200);
    expect(status.json).toMatchObject({
      protocolVersion: 2,
      audience: 'project',
      releaseAuthorization: 'current',
      enabled: false,
      state: 'off',
      activeDeployments: 0,
    });

    // Version 1 is unadvertised; unconfigured/inactive deployments answer 404.
    const contract = await callJson('POST', '/board-publication/contract?deploymentId=dep-pilot-1');
    expect(contract.status).toBe(404);
    expect(contract.json.protocolVersion).not.toBe(1);

    // Public JWKS exposes EdDSA public keys only (never private `d` scalar).
    const pubJwks = await callJson('GET', '/.well-known/board-publication-jwks');
    const brkJwks = await callJson('GET', '/.well-known/board-broker-jwks');
    expect(pubJwks.status).toBe(200);
    expect(brkJwks.status).toBe(200);
    expect(pubJwks.json.keys).toHaveLength(1);
    expect(brkJwks.json.keys).toHaveLength(1);
    expect(pubJwks.json.keys[0].d).toBeUndefined();
    expect(brkJwks.json.keys[0].d).toBeUndefined();
    expect(pubJwks.json.keys[0].kid).toBe('bp-pub-1');
    expect(brkJwks.json.keys[0].kid).toBe('bp-brk-1');

    // Note: scopeMap routes are explicitly classified without leaking to root accidentally.
    expect(requiredScopeFor('POST', '/board-publication/contract')).toBe('services:read');
    expect(requiredScopeFor('POST', '/board-publication/broker/get')).toBe('knowledge-contents:read');
    expect(requiredScopeFor('GET', '/board-publication/deployments/dep-pilot-1/processing-items')).toBe('authenticated');
  });

  it('enforces separate publication vs broker signing authorities and strict capability/grant bounds', () => {
    const { token: capToken } = signBoardPublicationCapability({
      issuer: 'https://core.example.test',
      sourceId: SOURCE_ID,
      deploymentId: 'dep-pilot-1',
      connectorPrincipalId: CONNECTOR_ID,
      policyGeneration: 1,
      approvedProjects: [{ projectId: PROJECT_A, compartmentId: PROJECT_A }],
      ttlSeconds: 999, // clamped to 30s
    });
    const capClaims = verifyBoardPublicationCapability(capToken, {
      issuer: 'https://core.example.test',
      sourceId: SOURCE_ID,
      deploymentId: 'dep-pilot-1',
      connectorPrincipalId: CONNECTOR_ID,
    });
    expect(capClaims.exp - capClaims.iat).toBe(BOARD_PUBLICATION_CAPABILITY_MAX_TTL_SECONDS);

    // A publication capability cannot verify as a broker grant, and a shared key fails closed.
    const digest = computeCanonicalRequestDigest({
      operation: 'get',
      ref: `task:${TASK_OK}`,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
    });
    expect(() =>
      verifyBoardBrokerGrant(capToken, {
        issuer: 'https://core.example.test',
        audience: BROKER_ID,
        deploymentId: 'dep-pilot-1',
        sourceId: SOURCE_ID,
        operation: 'get',
        requestDigest: digest,
      }),
    ).toThrow(BoardPublicationSignerError);

    const { token: grantToken } = signBoardBrokerGrant({
      issuer: 'https://core.example.test',
      audience: BROKER_ID,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      operation: 'get',
      callerPrincipalId: READER_ID,
      requestDigest: digest,
      authorizedPairs: [{
        kind: 'task',
        objectId: TASK_OK,
        projectId: PROJECT_A,
        compartmentId: PROJECT_A,
        sourceRevision: 'rev1',
      }],
      authzGeneration: 1,
      ttlSeconds: 120, // clamped to 5s
    });
    const grantClaims = verifyBoardBrokerGrant(grantToken, {
      issuer: 'https://core.example.test',
      audience: BROKER_ID,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      operation: 'get',
      requestDigest: digest,
    });
    expect(grantClaims.exp - grantClaims.iat).toBe(BOARD_BROKER_GRANT_MAX_TTL_SECONDS);

    // Sharing private key material between publication and broker authorities fails closed.
    process.env.RELAYHALL_BOARD_BROKER_KEYS = JSON.stringify({ 'bp-brk-1': pubKey });
    expect(() => boardPublicationSigningConfigured() && publicJwksForAuthority('broker')).not.toThrow();
    expect(() =>
      signBoardPublicationCapability({
        issuer: 'https://core.example.test',
        sourceId: SOURCE_ID,
        deploymentId: 'dep-pilot-1',
        connectorPrincipalId: CONNECTOR_ID,
        policyGeneration: 1,
        approvedProjects: [],
      }),
    ).toThrow(/distinct Ed25519 key material/);
  });

  it('decides publication eligibility from unfiltered live authority rows, links, and phases', async () => {
    activatePilot('dep-pilot-1', [PROJECT_A]);
    const config = (await new BoardPublicationService().getDeployment('dep-pilot-1'))!;

    const okTask = await evaluateObjectPublicationEligibility('task', TASK_OK, config);
    expect(okTask.eligible).toBe(true);
    if (okTask.eligible) {
      expect(okTask.projectId).toBe(PROJECT_A);
      expect(okTask.compartmentId).toBe(PROJECT_A);
      expect(okTask.projection).not.toHaveProperty('taskStream');
      expect(okTask.projection).not.toHaveProperty('credentials');
    }

    const okReport = await evaluateObjectPublicationEligibility('report', REPORT_OK, config);
    expect(okReport.eligible).toBe(true);

    const negatives: Array<[ 'task' | 'report', string, RegExp ]> = [
      ['task', TASK_RESTRICTED, /restricted_task/],
      ['task', TASK_RESTRICTED_PHASE, /restricted_phase/],
      ['task', TASK_MISSING_PHASE, /missing_phase/],
      ['task', TASK_OTHER_PROJECT, /project_not_approved/],
      ['task', TASK_ARCHIVED, /archived/],
      ['task', TASK_MISSING_DEP, /missing_dependency_target/],
      ['task', TASK_WITH_REF, /restricted_or_cross_project_ref_report/],
      ['report', REPORT_PRIVATE, /non_default_visibility/],
      ['report', REPORT_ASSIGNED_ONLY, /assigned_only_promotion/],
      ['report', REPORT_RESTRICTED_LINK, /restricted_or_cross_project_linked_task/],
      ['report', REPORT_MISSING_LINK, /missing_linked_task_target/],
      ['report', REPORT_CROSS_PROJECT_LINK, /restricted_or_cross_project_linked_task/],
      ['report', REPORT_REVERSE_REF_RESTRICTED, /restricted_or_cross_project_linked_task/],
    ];
    for (const [kind, id, pattern] of negatives) {
      const outcome = await evaluateObjectPublicationEligibility(kind, id, config);
      expect(outcome.eligible).toBe(false);
      if (!outcome.eligible) expect(outcome.reason).toMatch(pattern);
    }
  });

  it('issues v2 capability to registered connector, records move withdrawals before republish, and signs withdrawals after delete', async () => {
    activatePilot('dep-pilot-1', [PROJECT_A, PROJECT_B]);

    // Connector principal can request v2 contract and point decisions.
    currentAuthReq = {
      principal: { id: CONNECTOR_ID, handle: 'board-pub-connector', kind: 'service', status: 'active' } as any,
      authMethod: 'principal_api_key',
      scopes: ['services:read'],
      authorizationActor: {
        principalId: CONNECTOR_ID,
        handle: 'board-pub-connector',
        role: 'agent',
        scopes: ['services:read'],
        authenticated: true,
        authMethod: 'principal_api_key',
      },
    };
    const contract = await callJson('POST', '/board-publication/contract?deploymentId=dep-pilot-1');
    expect(contract.status).toBe(200);
    expect(contract.json.protocolVersion).toBe(2);
    expect(contract.json.approvedProjects).toHaveLength(2);
    const capToken = contract.json.capabilityToken as string;

    // Publish TASK_MOVE_CANDIDATE in PROJECT_A.
    const pub1 = await callJson(
      'POST',
      `/board-publication/decisions/task/${TASK_MOVE_CANDIDATE}?deploymentId=dep-pilot-1&capability=${encodeURIComponent(capToken)}`,
    );
    expect(pub1.status).toBe(200);
    expect(pub1.json.boardPublication.decision).toBe('publish');
    expect(pub1.json.boardPublication.projectId).toBe(PROJECT_A);
    expect(pub1.json.boardPublication.decisionSeq).toBe(1);

    // Move task to PROJECT_B -> emits withdrawal for PROJECT_A at seq 2, then publish for PROJECT_B at seq 3.
    const taskRow = db.tasks.get(TASK_MOVE_CANDIDATE);
    taskRow.project_id = PROJECT_B;
    taskRow.phase_id = null;
    const moved = await callJson(
      'POST',
      `/board-publication/decisions/task/${TASK_MOVE_CANDIDATE}?deploymentId=dep-pilot-1&capability=${encodeURIComponent(capToken)}`,
    );
    expect(moved.status).toBe(200);
    expect(moved.json.boardPublication.decision).toBe('publish');
    expect(moved.json.boardPublication.projectId).toBe(PROJECT_B);
    expect(moved.json.boardPublication.decisionSeq).toBe(3);

    const ledgerEntries = db.ledger.filter((l) => l.object_id === TASK_MOVE_CANDIDATE);
    expect(ledgerEntries.map((l) => [l.decision_seq, l.decision, l.project_id, l.removal_reason])).toEqual([
      [1, 'publish', PROJECT_A, null],
      [2, 'withdraw', PROJECT_A, 'moved'],
      [3, 'publish', PROJECT_B, null],
    ]);

    // Hard-delete the task: authenticated point-decision route still returns a signed withdrawal (not a bare 404).
    db.tasks.delete(TASK_MOVE_CANDIDATE);
    const deleted = await callJson(
      'POST',
      `/board-publication/decisions/task/${TASK_MOVE_CANDIDATE}?deploymentId=dep-pilot-1&capability=${encodeURIComponent(capToken)}`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.json.boardPublication.decision).toBe('withdraw');
    expect(deleted.json.boardPublication.projectId).toBe(PROJECT_B);
    expect(deleted.json.boardPublication.removalReason).toBe('not_found');
    const claims = verifyBoardPublicationDecision(deleted.json.boardPublication.signedDecision, {
      sourceId: SOURCE_ID,
      deploymentId: 'dep-pilot-1',
    });
    expect(claims.decision).toBe('withdraw');
    expect(claims.decisionSeq).toBe(4);
  });

  it('enforces idempotent replay, rejects stale/conflicting decisionSeq, and bounds resync + rate limits', async () => {
    activatePilot('dep-pilot-1', [PROJECT_A]);
    const service = new BoardPublicationService();
    const { token: dec1 } = signBoardPublicationDecision({
      issuer: 'https://core.example.test',
      sourceId: SOURCE_ID,
      deploymentId: 'dep-pilot-1',
      connectorPrincipalId: CONNECTOR_ID,
      policyGeneration: 1,
      kind: 'task',
      objectId: TASK_OK,
      decision: 'publish',
      decisionSeq: 5,
      projectId: PROJECT_A,
      compartmentId: PROJECT_A,
      sourceRevision: 'rev-5',
      payloadDigest: 'dig-5',
    });

    const head = { decisionSeq: 5, decision: 'publish' as const, projectId: PROJECT_A, sourceRevision: 'rev-5', payloadDigest: 'dig-5' };
    expect(service.verifyAndOrderDecisionForCommit(dec1, { sourceId: SOURCE_ID, deploymentId: 'dep-pilot-1', existingHead: head }).status).toBe('idempotent');
    expect(() =>
      service.verifyAndOrderDecisionForCommit(dec1, {
        sourceId: SOURCE_ID,
        deploymentId: 'dep-pilot-1',
        existingHead: { ...head, payloadDigest: 'different-digest' },
      }),
    ).toThrow(BoardPublicationError);
    expect(() =>
      service.verifyAndOrderDecisionForCommit(dec1, {
        sourceId: SOURCE_ID,
        deploymentId: 'dep-pilot-1',
        existingHead: { ...head, decisionSeq: 6 },
      }),
    ).toThrow(BoardPublicationError);

    // Reconcile enforces page <= 100 and batch <= 25 and preserves cursor on expired capability.
    const cap = await callJson('POST', '/board-publication/contract?deploymentId=dep-pilot-1');
    const capToken = cap.json.capabilityToken as string;

    const tooManyRefs = Array.from({ length: BOARD_PUBLICATION_BATCH_MAX + 1 }, () => ({ kind: 'task', objectId: TASK_OK }));
    const overBatch = await callJson('POST', '/board-publication/reconcile', {
      deploymentId: 'dep-pilot-1',
      capabilityToken: capToken,
      knownRefs: tooManyRefs,
    });
    expect(overBatch.status).toBe(400);

    const overPage = await callJson('POST', '/board-publication/reconcile', {
      deploymentId: 'dep-pilot-1',
      capabilityToken: capToken,
      limit: BOARD_PUBLICATION_PAGE_MAX + 1,
    });
    expect(overPage.status).toBe(400);

    const expiredCap = signBoardPublicationCapability({
      issuer: 'https://core.example.test',
      sourceId: SOURCE_ID,
      deploymentId: 'dep-pilot-1',
      connectorPrincipalId: CONNECTOR_ID,
      policyGeneration: 1,
      approvedProjects: [{ projectId: PROJECT_A, compartmentId: PROJECT_A }],
      nowSeconds: Math.floor(Date.now() / 1000) - 120,
      ttlSeconds: 30,
    }).token;
    const expiredResync = await callJson('POST', '/board-publication/reconcile', {
      deploymentId: 'dep-pilot-1',
      capabilityToken: expiredCap,
      knownRefs: [{ kind: 'task', objectId: TASK_OK }],
    });
    expect(expiredResync.status).toBe(403);
    expect(db.ledger).toHaveLength(0);

    // Rate limit enforcement.
    for (let i = 0; i < BOARD_PUBLICATION_RATE_LIMIT_PER_MIN; i += 1) {
      enforceDeploymentRateLimit('dep-rate-test', BOARD_PUBLICATION_RATE_LIMIT_PER_MIN, 1_000_000);
    }
    expect(() => enforceDeploymentRateLimit('dep-rate-test', BOARD_PUBLICATION_RATE_LIMIT_PER_MIN, 1_000_500)).toThrow(BoardPublicationError);
  });

  it('enforces current-reader recheck, nonce single-use, late-revocation final egress gate, and rollback denial', async () => {
    activatePilot('dep-pilot-1', [PROJECT_A]);
    const service = new BoardPublicationService();
    const published = await service.evaluateAndRecordPointDecision({
      deploymentId: 'dep-pilot-1',
      kind: 'task',
      objectId: TASK_OK,
      issuer: 'https://core.example.test',
    });
    expect(published.entry.decision).toBe('publish');

    // Authorized reader receives approved projection with Cache-Control: private, no-store.
    currentAuthReq = {
      principal: { id: READER_ID, handle: 'reader-1', kind: 'human', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['knowledge-contents:read', 'tasks:read', 'reports:read'],
      authorizationActor: {
        principalId: READER_ID,
        handle: 'reader-1',
        role: 'user',
        scopes: ['knowledge-contents:read', 'tasks:read', 'reports:read'],
        authenticated: true,
        authMethod: 'session',
      },
    };
    const okGet = await callJson('POST', '/board-publication/broker/get', {
      deploymentId: 'dep-pilot-1',
      kind: 'task',
      objectId: TASK_OK,
    });
    expect(okGet.status).toBe(200);
    expect(okGet.headers.get('cache-control')).toBe('private, no-store');
    expect(okGet.json.projection.id).toBe(TASK_OK);

    // Reader lacking knowledge-contents:read or revoked from object is denied cleanly.
    allowedReaderTaskIds.delete(TASK_OK);
    const revokedGet = await callJson('POST', '/board-publication/broker/get', {
      deploymentId: 'dep-pilot-1',
      kind: 'task',
      objectId: TASK_OK,
    });
    expect(revokedGet.status).toBe(403);
    expect(revokedGet.json.refused).toBe('not_authorized');

    // Late revocation race: grant minted at authzGeneration 1, then mutation bumps authzGeneration to 2 before final gate.
    allowedReaderTaskIds.add(TASK_OK);
    const reqDigest = computeCanonicalRequestDigest({
      operation: 'get',
      ref: `task:${TASK_OK}`,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      projection: Object.keys(published.projection!).sort(),
      limit: 1,
    });
    const { token: raceGrant, claims: raceClaims } = signBoardBrokerGrant({
      issuer: 'https://core.example.test',
      audience: BROKER_ID,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      operation: 'get',
      callerPrincipalId: READER_ID,
      requestDigest: reqDigest,
      authorizedPairs: [{
        kind: 'task',
        objectId: TASK_OK,
        projectId: PROJECT_A,
        compartmentId: PROJECT_A,
        sourceRevision: published.entry.sourceRevision,
      }],
      authzGeneration: 1,
    });
    db.nonces.set(raceClaims.nonce, {
      nonce: raceClaims.nonce,
      deployment_id: 'dep-pilot-1',
      expires_at: new Date(raceClaims.exp * 1000),
      consumed_at: null,
    });

    // Simulate concurrent authority mutation advancing authz_generation before final egress gate.
    db.deployments.get('dep-pilot-1').authz_generation = 2;
    const raceOutcome = await service.verifyGrantConsumeNonceAndFinalGate(currentAuthReq as AuthRequest, {
      grantToken: raceGrant,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      brokerAudience: BROKER_ID,
      kind: 'task',
      objectId: TASK_OK,
      requestDigest: reqDigest,
      issuer: 'https://core.example.test',
    });
    expect(raceOutcome).toEqual({ ok: false, refused: 'not_authorized' });

    // Nonce replay with aligned generation is still refused because nonce was consumed above.
    db.deployments.get('dep-pilot-1').authz_generation = 1;
    const replayOutcome = await service.verifyGrantConsumeNonceAndFinalGate(currentAuthReq as AuthRequest, {
      grantToken: raceGrant,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      brokerAudience: BROKER_ID,
      kind: 'task',
      objectId: TASK_OK,
      requestDigest: reqDigest,
      issuer: 'https://core.example.test',
    });
    expect(replayOutcome).toEqual({ ok: false, refused: 'not_authorized' });

    // Stale policyGeneration in broker grant fails closed at the final egress gate.
    db.deployments.get('dep-pilot-1').authz_generation = 1;
    db.deployments.get('dep-pilot-1').policy_generation = 2;
    const { token: stalePolicyGrant, claims: stalePolicyClaims } = signBoardBrokerGrant({
      issuer: 'https://core.example.test',
      audience: BROKER_ID,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      operation: 'get',
      callerPrincipalId: READER_ID,
      requestDigest: reqDigest,
      authorizedPairs: [{
        kind: 'task',
        objectId: TASK_OK,
        projectId: PROJECT_A,
        compartmentId: PROJECT_A,
        sourceRevision: published.entry.sourceRevision,
      }],
      authzGeneration: 1,
      policyGeneration: 1,
    });
    db.nonces.set(stalePolicyClaims.nonce, {
      nonce: stalePolicyClaims.nonce,
      deployment_id: 'dep-pilot-1',
      expires_at: new Date(stalePolicyClaims.exp * 1000),
      consumed_at: null,
    });
    const stalePolicyOutcome = await service.verifyGrantConsumeNonceAndFinalGate(currentAuthReq as AuthRequest, {
      grantToken: stalePolicyGrant,
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      brokerAudience: BROKER_ID,
      kind: 'task',
      objectId: TASK_OK,
      requestDigest: reqDigest,
      issuer: 'https://core.example.test',
    });
    expect(stalePolicyOutcome).toEqual({ ok: false, refused: 'not_authorized' });
    db.deployments.get('dep-pilot-1').policy_generation = 1;

    // Rollback disables egress and invalidates active nonces while keeping retained heads fenced.
    currentAuthReq = {
      principal: { id: ADMIN_ID, handle: 'admin-user', kind: 'human', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['root'],
      authorizationActor: {
        principalId: ADMIN_ID,
        handle: 'admin-user',
        role: 'admin',
        scopes: ['root'],
        authenticated: true,
        authMethod: 'session',
      },
    };
    const rb = await callJson('POST', '/board-publication/deployments/dep-pilot-1/rollback', { stepUpToken: 'rhsu_ok' });
    expect(rb.status).toBe(200);
    expect(rb.json.deployment.enabled).toBe(false);

    const postRollback = await callJson('POST', '/board-publication/broker/get', {
      deploymentId: 'dep-pilot-1',
      kind: 'task',
      objectId: TASK_OK,
    });
    expect(postRollback.status).toBe(403);
    expect(postRollback.json.refused).toBe('not_authorized');
  });

  it('keeps shared status aggregate-only and gates item-level processing view behind admin login session + deployment scope', async () => {
    activatePilot('dep-pilot-1', [PROJECT_A]);
    activatePilot('dep-pilot-2', [PROJECT_B]);
    const service = new BoardPublicationService();
    await service.evaluateAndRecordPointDecision({
      deploymentId: 'dep-pilot-1',
      kind: 'task',
      objectId: TASK_OK,
      issuer: 'https://core.example.test',
    });

    // Shared status route never returns item IDs or titles.
    const status = await callJson('GET', '/board-publication/status');
    expect(status.status).toBe(200);
    expect(JSON.stringify(status.json)).not.toContain(TASK_OK);
    expect(status.json.activeDeployments).toBe(2);

    // Bearer token is refused on the distinct item-level processing route.
    currentAuthReq = {
      principal: { id: ADMIN_ID, handle: 'admin-bearer', kind: 'service', status: 'active' } as any,
      authMethod: 'principal_api_key',
      scopes: ['services:read', 'authenticated'],
      authorizationActor: {
        principalId: ADMIN_ID,
        handle: 'admin-bearer',
        role: 'admin',
        scopes: ['services:read', 'authenticated'],
        authenticated: true,
        authMethod: 'principal_api_key',
      },
    };
    const bearerItems = await callJson('GET', '/board-publication/deployments/dep-pilot-1/processing-items');
    expect(bearerItems.status).toBe(403);
    expect(bearerItems.json.code).toBe('ADMIN_SESSION_REQUIRED');

    // Non-admin user login session is refused.
    currentAuthReq = {
      principal: { id: READER_ID, handle: 'reader-1', kind: 'human', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['tasks:read'],
      authorizationActor: {
        principalId: READER_ID,
        handle: 'reader-1',
        role: 'user',
        scopes: ['tasks:read'],
        authenticated: true,
        authMethod: 'session',
      },
    };
    const userItems = await callJson('GET', '/board-publication/deployments/dep-pilot-1/processing-items');
    expect(userItems.status).toBe(403);

    // Admin login session receives only items for dep-pilot-1 that pass live reader recheck.
    currentAuthReq = {
      principal: { id: ADMIN_ID, handle: 'admin-user', kind: 'human', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['root'],
      authorizationActor: {
        principalId: ADMIN_ID,
        handle: 'admin-user',
        role: 'admin',
        scopes: ['root'],
        authenticated: true,
        authMethod: 'session',
      },
    };
    const adminItems = await callJson('GET', '/board-publication/deployments/dep-pilot-1/processing-items');
    expect(adminItems.status).toBe(200);
    expect(adminItems.json.deploymentId).toBe('dep-pilot-1');
    expect(adminItems.json.items).toHaveLength(1);
    expect(adminItems.json.items[0].objectId).toBe(TASK_OK);

    // Cross-deployment dep-pilot-2 does not leak dep-pilot-1 items.
    const crossItems = await callJson('GET', '/board-publication/deployments/dep-pilot-2/processing-items');
    expect(crossItems.status).toBe(200);
    expect(crossItems.json.items).toEqual([]);
  });

  it('rejects mismatched compartment configuration and enforces bounded load reconciliation', async () => {
    const mismatch = await callJson('PUT', '/board-publication/deployments/dep-new', {
      sourceId: SOURCE_ID,
      connectorPrincipalId: CONNECTOR_ID,
      enabled: true,
      approvedProjectIds: [PROJECT_A],
      compartmentMap: { [PROJECT_A]: PROJECT_B },
      stepUpToken: 'rhsu_ok',
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.code).toBe('COMPARTMENT_MISMATCH');

    const valid = await callJson('PUT', '/board-publication/deployments/dep-load', {
      sourceId: SOURCE_ID,
      connectorPrincipalId: CONNECTOR_ID,
      brokerServiceId: BROKER_ID,
      enabled: true,
      approvedProjectIds: [PROJECT_A],
      compartmentMap: { [PROJECT_A]: PROJECT_A },
      stepUpToken: 'rhsu_ok',
    });
    expect(valid.status).toBe(200);
    expect(valid.json.deployment.enabled).toBe(true);

    // Bounded load test: 100 ledger entries reconciled across pages of 25 without loss or over-cap.
    const cap = await callJson('POST', '/board-publication/contract?deploymentId=dep-load');
    for (let i = 1; i <= 100; i += 1) {
      const oid = `eeee${String(i).padStart(4, '0')}-eeee-4eee-8eee-eeeeeeeeeeee`;
      const { token } = signBoardPublicationDecision({
        issuer: 'https://core.example.test',
        sourceId: SOURCE_ID,
        deploymentId: 'dep-load',
        connectorPrincipalId: CONNECTOR_ID,
        policyGeneration: 1,
        kind: 'task',
        objectId: oid,
        decision: 'withdraw',
        decisionSeq: i,
        projectId: null,
        compartmentId: null,
        sourceRevision: `rev-${i}`,
        payloadDigest: null,
        removalReason: 'not_found',
      });
      db.ledger.push({
        id: crypto.randomUUID(),
        deployment_id: 'dep-load',
        object_kind: 'task',
        object_id: oid,
        decision_seq: i,
        decision: 'withdraw',
        project_id: null,
        compartment_id: null,
        source_revision: `rev-${i}`,
        payload_digest: null,
        policy_generation: 1,
        removal_reason: 'not_found',
        signed_decision: token,
        outbox_state: 'pending',
        created_at: new Date().toISOString(),
      });
    }

    let cursor = 0;
    const seen = new Set<number>();
    for (let page = 0; page < 4; page += 1) {
      const resync = await callJson('POST', '/board-publication/reconcile', {
        deploymentId: 'dep-load',
        capabilityToken: cap.json.capabilityToken,
        afterSeq: cursor,
        limit: 25,
      });
      expect(resync.status).toBe(200);
      expect(resync.json.decisions).toHaveLength(25);
      expect(resync.json.truncated).toBe(page < 3);
      for (const d of resync.json.decisions) seen.add(d.decision.decisionSeq);
      cursor = resync.json.nextCursorSeq;
    }
    expect(seen.size).toBe(100);
    expect(cursor).toBe(100);
  });

  it('keeps estate stats channel aggregate-only and preserves note/document statistics when Board publication is off', async () => {
    // Inactive / unavailable Board publication status leaves note/document estate stats intact.
    const status = await callJson('GET', '/board-publication/status');
    expect(status.status).toBe(200);
    expect(status.json.state).toBe('off');

    const aggregateOnlyEstate = validateEstateStatsResponse({
      protocol_version: 2,
      audience: 'estate',
      broker: { reachable: false, asOf: null },
      digestion: { available: true, digested: 12, working: 1, reviewPaused: 0, failed: 0 },
    });
    expect(aggregateOnlyEstate).not.toBeNull();
    expect(aggregateOnlyEstate?.digestion.available).toBe(true);

    // Any item-level payload key on the shared estate channel fails closed (returns null).
    const rejectedItemLeak = validateEstateStatsResponse({
      protocol_version: 2,
      audience: 'estate',
      broker: { reachable: false, asOf: null },
      items: [{ id: TASK_OK, title: 'Leak' }],
    });
    expect(rejectedItemLeak).toBeNull();
  });

  it('RH-20: aggregates Task subtasks from subtasks table ordered by index without selecting non-existent t.subtasks column', async () => {
    activatePilot('dep-pilot-1', [PROJECT_A]);
    const config = (await new BoardPublicationService().getDeployment('dep-pilot-1'))!;
    mockQuery.mockClear();

    const outcome = await evaluateObjectPublicationEligibility('task', TASK_OK, config);
    expect(outcome.eligible).toBe(true);
    if (outcome.eligible && outcome.projection.kind === 'task') {
      expect(outcome.projection.subtasks).toEqual([{ text: 'Step 1', status: 'empty' }]);
    }

    const taskSelectSql = mockQuery.mock.calls
      .map((c) => String(c[0] ?? '').replace(/\s+/g, ' ').trim())
      .find((sql) => sql.includes('FROM tasks t LEFT JOIN phases ph ON ph.id = t.phase_id'));
    expect(taskSelectSql).toBeDefined();
    expect(taskSelectSql).not.toMatch(/\bt\.subtasks\b/);
    expect(taskSelectSql).toContain(
      "COALESCE((SELECT jsonb_agg(jsonb_build_object('text', s.title, 'status', s.status) ORDER BY s.index) FROM subtasks s WHERE s.task_id = t.id), '[]'::jsonb) AS subtasks",
    );
  });

  it('publishes approved project metadata with non-archived phases, charter, and broker get checks (RB-12)', async () => {
    activatePilot('dep-pilot-1', [PROJECT_A]);
    const dep = {
      deploymentId: 'dep-pilot-1',
      sourceId: SOURCE_ID,
      connectorPrincipalId: CONNECTOR_ID,
      brokerServiceId: BROKER_ID,
      enabled: true,
      policyGeneration: 1,
      authzGeneration: 1,
      approvedProjectIds: [PROJECT_A],
      compartmentMap: { [PROJECT_A]: PROJECT_A },
      capabilityTtlSeconds: 30,
      grantTtlSeconds: 5,
    };
    db.phases.set('22222222-2222-4222-8222-dddddddd0009', {
      id: '22222222-2222-4222-8222-dddddddd0009',
      project_id: PROJECT_A,
      name: 'Archived Phase',
      goal: 'Old goal that must not publish',
      status: 'archived',
      position: 2,
      restricted_access: false,
      revision: '22222222-2222-4222-8222-dddddddd9999',
      created_at: '2026-12-13T08:00:00.000Z',
      updated_at: '2026-12-13T08:00:00.000Z',
    });

    const out = await evaluateObjectPublicationEligibility('project', PROJECT_A, dep);
    expect(out.eligible).toBe(true);
    if (!out.eligible || out.projection.kind !== 'project') throw new Error('expected eligible project projection');
    expect(out.projection).toMatchObject({
      kind: 'project',
      id: PROJECT_A,
      projectId: PROJECT_A,
      compartmentId: PROJECT_A,
      name: 'Project Alpha',
      description: 'Alpha description',
      goal: 'Ship Alpha goal',
      status: 'active',
    });
    expect(out.projection.phases).toEqual([
      { id: PHASE_OK, name: 'Phase One', goal: 'Complete milestone 1', status: 'in-progress', position: 0 },
    ]);
    expect(out.projection.charter).toMatchObject({
      content: '# Alpha Charter\n\nApproved operating rules.',
      contentHash: 'hash-alpha-charter-v1',
      version: 1,
    });

    // Editing a phase or charter bumps sourceRevision even when projects.updated_at is unchanged.
    const revBefore = out.sourceRevision;
    db.projectCharters.set(PROJECT_A, {
      ...db.projectCharters.get(PROJECT_A),
      content: '# Alpha Charter v2\n\nUpdated charter.',
      content_hash: 'hash-alpha-charter-v2',
      version: 2,
      revision: '44444444-4444-4444-8444-aaaaaaaa0002',
      updated_at: '2026-12-14T12:00:00.000Z',
    });
    const outCharter = await evaluateObjectPublicationEligibility('project', PROJECT_A, dep);
    expect(outCharter.eligible).toBe(true);
    if (!outCharter.eligible) throw new Error('expected eligible after charter update');
    expect(outCharter.sourceRevision).not.toBe(revBefore);

    // Unapproved, hidden, or archived projects refuse cleanly.
    expect(await evaluateObjectPublicationEligibility('project', PROJECT_UNAPPROVED, dep)).toMatchObject({
      eligible: false,
      reason: 'project_not_approved',
    });
    db.projects.get(PROJECT_A).is_hidden = true;
    expect(await evaluateObjectPublicationEligibility('project', PROJECT_A, dep)).toMatchObject({
      eligible: false,
      reason: 'hidden_project',
    });
    db.projects.get(PROJECT_A).is_hidden = false;
    db.projects.get(PROJECT_A).status = 'archived';
    expect(await evaluateObjectPublicationEligibility('project', PROJECT_A, dep)).toMatchObject({
      eligible: false,
      reason: 'archived',
    });
    db.projects.get(PROJECT_A).status = 'active';

    // Point decision -> broker get requires projects:read and current reader project access.
    const cap = await callJson('POST', '/board-publication/contract?deploymentId=dep-pilot-1');
    expect(cap.status).toBe(200);
    const pt = await callJson('POST', `/board-publication/decisions/project/${PROJECT_A}`, {
      deploymentId: 'dep-pilot-1',
      capabilityToken: cap.json.capabilityToken,
    });
    expect(pt.status).toBe(200);
    expect(pt.json.boardPublication.decision).toBe('publish');
    expect(pt.json.projection.kind).toBe('project');

    const expectedRev = pt.json.boardPublication.sourceRevision;
    currentAuthReq = {
      principal: { id: READER_ID, handle: 'reader', kind: 'human', status: 'active' } as any,
      authMethod: 'session',
      scopes: ['knowledge-contents:read', 'projects:read'],
      authorizationActor: {
        principalId: READER_ID,
        handle: 'reader',
        role: 'user',
        scopes: ['knowledge-contents:read', 'projects:read'],
        authenticated: true,
        authMethod: 'session',
      },
    };
    const brokerOk = await callJson('POST', '/board-publication/broker/get', {
      deploymentId: 'dep-pilot-1',
      kind: 'project',
      objectId: PROJECT_A,
      expectedRevision: expectedRev,
    });
    expect(brokerOk.status).toBe(200);
    expect(brokerOk.json.ok).toBe(true);
    expect(brokerOk.json.projection.kind).toBe('project');

    allowedReaderProjectIds.delete(PROJECT_A);
    const brokerDenied = await callJson('POST', '/board-publication/broker/get', {
      deploymentId: 'dep-pilot-1',
      kind: 'project',
      objectId: PROJECT_A,
      expectedRevision: expectedRev,
    });
    expect(brokerDenied.status).toBe(403);
    expect(brokerDenied.json.refused).toBe('not_authorized');
  });
});
