import crypto from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';

const mockPoolQuery = jest.fn();
const mockClientQuery = jest.fn();
const mockClientRelease = jest.fn();
const mockPoolConnect = jest.fn(async () => ({
  query: mockClientQuery,
  release: mockClientRelease,
}));
const mockCreateTask = jest.fn();
const mockUpdateTask = jest.fn();
const mockAuditRecord = jest.fn(async (..._args: unknown[]) => undefined);
const mockRecordChange = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('../db/connection', () => ({
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
    connect: () => mockPoolConnect(),
  },
}));

jest.mock('../services/TaskManagerDB', () => ({
  taskManagerDB: {
    createTask: (...args: unknown[]) => mockCreateTask(...args),
    updateTask: (...args: unknown[]) => mockUpdateTask(...args),
  },
}));

jest.mock('../services/AuditService', () => ({
  auditService: {
    record: (...args: unknown[]) => mockAuditRecord(...args),
  },
}));

jest.mock('../services/TaskHistoryService', () => ({
  taskHistoryService: {
    recordChange: (...args: unknown[]) => mockRecordChange(...args),
  },
}));

import {
  ForgeSecurityAlertService,
  alertMeetsMinSeverity,
  mapForgeAlertToPriority,
  normalizeCodeScanningAlert,
  normalizeDependabotAlert,
  normalizeMinSeverity,
  normalizeSecretScanningAlert,
  parseWebhookEventPayload,
  resolveNextPaginationLink,
  validateReadOnlyAlertToken,
  verifyGithubWebhookSignature,
} from '../services/ForgeSecurityAlertService';
import { ConflictFault } from '../utils/httpErrors';
import { encryptCredentialSecret } from '../utils/credentialCrypto';
import forgeSecurityAlertsRoutes, { forgeSecurityAlertsWebhookRouter } from '../routes/forgeSecurityAlerts';
import { registerForgeSecurityAlertSchedules } from '../utils/forgeSecurityAlertSchedule';
import { requiredScopeFor } from '../utils/scopeMap';

const KEY_B64 = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex').toString('base64');
const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const PRINCIPAL_ID = '33333333-3333-4333-8333-333333333333';
const TASK_ID = '44444444-4444-4444-8444-444444444444';

function signWebhook(body: Buffer, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

async function startTestApp(): Promise<{ server: http.Server; baseUrl: string }> {
  const app = express();
  app.use('/forge-security-alerts/webhook', forgeSecurityAlertsWebhookRouter);
  app.use('/forge-security-alerts', express.json(), (req, _res, next) => {
    (req as any).principal = { id: PRINCIPAL_ID, handle: 'owner', role: 'admin', status: 'active' };
    (req as any).principalScopes = ['root'];
    next();
  }, forgeSecurityAlertsRoutes);
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe('ForgeSecurityAlertService & Intake Contract', () => {
  const originalEnv = { ...process.env };
  let service: ForgeSecurityAlertService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      RELAYHALL_CREDENTIAL_KEYS: JSON.stringify({ k1: KEY_B64 }),
      RELAYHALL_CREDENTIAL_ACTIVE_KEY: 'k1',
    };
    service = new ForgeSecurityAlertService();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('maps severity and any secret_scanning alert deterministically to RelayHall priorities', () => {
    expect(mapForgeAlertToPriority('dependabot', 'critical')).toBe('high');
    expect(mapForgeAlertToPriority('dependabot', 'high')).toBe('high');
    expect(mapForgeAlertToPriority('dependabot', 'medium')).toBe('normal');
    expect(mapForgeAlertToPriority('dependabot', 'low')).toBe('low');
    expect(mapForgeAlertToPriority('code_scanning', 'critical')).toBe('high');
    expect(mapForgeAlertToPriority('code_scanning', 'warning')).toBe('normal');
    expect(mapForgeAlertToPriority('code_scanning', 'note')).toBe('low');
    expect(mapForgeAlertToPriority('secret_scanning', 'low')).toBe('high');
    expect(mapForgeAlertToPriority('secret_scanning', 'unknown')).toBe('high');
  });

  it('strips raw secret values from secret_scanning normalization and metadata', () => {
    const leakedToken = 'ghp_SUPER_SECRET_RAW_VALUE_99999';
    const normalized = normalizeSecretScanningAlert({
      number: 77,
      state: 'open',
      secret_type: 'github_personal_access_token',
      secret_type_display_name: 'GitHub Personal Access Token',
      secret: leakedToken,
      raw_value: leakedToken,
      validity: 'active',
      html_url: 'https://github.com/acme/api/security/secret-scanning/77',
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.severity).toBe('high');
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain(leakedToken);
    expect(normalized!.metadata).toEqual({
      secretType: 'github_personal_access_token',
      secretTypeDisplayName: 'GitHub Personal Access Token',
      validity: 'active',
      resolution: null,
      pushProtectionBypassed: null,
    });
  });

  it('enforces least-privilege read-only token custody, rejects write scopes & env write tokens, and fails closed without keyset', async () => {
    expect(() => validateReadOnlyAlertToken('github_pat_ro_valid_123', { readOnlyAttested: false })).toThrow(/tokenReadOnlyAttested/i);
    expect(() => validateReadOnlyAlertToken('github_pat_ro_valid_123', {
      readOnlyAttested: true,
      scopeLabel: 'repo, security_events',
    })).toThrow(/write\/admin\/repo/i);

    expect(() => validateReadOnlyAlertToken('ghp_shared_write_token_abc123', {
      readOnlyAttested: true,
      scopeLabel: 'dependabot_alerts:read',
      env: { ...process.env, GITHUB_TOKEN: 'ghp_shared_write_token_abc123' },
    })).toThrow(/existing environment write token/i);

    delete process.env.RELAYHALL_CREDENTIAL_KEYS;
    await expect(service.createSource({
      owner: 'Acme',
      repo: 'App',
      token: 'github_pat_ro_1234567890',
      tokenReadOnlyAttested: true,
      tokenScopeLabel: 'dependabot_alerts:read',
    }, { principalId: PRINCIPAL_ID, handle: 'owner', authMethod: 'session' })).rejects.toMatchObject({
      status: 503,
      code: 'CREDENTIAL_KEYSET_UNCONFIGURED',
    });
  });

  it('encrypts read-only token and webhook secret at rest and never exposes secrets in views or routes', async () => {
    const rawRoPat = 'github_pat_readonly_alerts_987654321';
    const rawHookSecret = 'super-strong-hmac-secret-12345';

    let capturedInsertParams: unknown[] = [];
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM projects')) return { rows: [{ id: PROJECT_ID, status: 'active', owner_principal_id: PRINCIPAL_ID }] };
      if (sql.includes('INSERT INTO forge_alert_sources')) {
        capturedInsertParams = params ?? [];
        const id = String(capturedInsertParams[0]);
        return {
          rows: [{
            id,
            forge: capturedInsertParams[1],
            owner: capturedInsertParams[2],
            repo: capturedInsertParams[3],
            api_base_url: capturedInsertParams[4],
            project_id: capturedInsertParams[5],
            account_owner_principal_id: capturedInsertParams[6],
            alert_kinds: JSON.parse(String(capturedInsertParams[7])),
            min_severity: capturedInsertParams[19],
            poll_enabled: capturedInsertParams[8],
            poll_interval_seconds: capturedInsertParams[9],
            token_ciphertext: capturedInsertParams[10],
            token_key_id: capturedInsertParams[11],
            token_fingerprint: capturedInsertParams[12],
            token_read_only_attested: capturedInsertParams[13],
            token_scope_label: capturedInsertParams[14],
            webhook_enabled: capturedInsertParams[15],
            webhook_secret_ciphertext: capturedInsertParams[16],
            webhook_secret_key_id: capturedInsertParams[17],
            last_polled_at: null,
            last_poll_status: null,
            last_poll_error_code: null,
            last_webhook_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    });

    const view = await service.createSource({
      forge: 'github',
      owner: 'Acme',
      repo: 'WebApp',
      projectId: PROJECT_ID,
      token: rawRoPat,
      tokenReadOnlyAttested: true,
      tokenScopeLabel: 'dependabot_alerts:read,security_events:read',
      webhookEnabled: true,
      webhookSecret: rawHookSecret,
    }, { principalId: PRINCIPAL_ID, handle: 'owner', authMethod: 'session' });

    expect(view.owner).toBe('acme');
    expect(view.repo).toBe('webapp');
    expect(view.minSeverity).toBe('high');
    expect(view.hasToken).toBe(true);
    expect(view.hasWebhookSecret).toBe(true);
    expect(view.tokenReadOnlyAttested).toBe(true);
    expect(view.tokenFingerprintPrefix).toHaveLength(8);
    expect(JSON.stringify(view)).not.toContain(rawRoPat);
    expect(JSON.stringify(view)).not.toContain(rawHookSecret);
    expect(String(capturedInsertParams[10])).not.toContain(rawRoPat);
    expect(String(capturedInsertParams[16])).not.toContain(rawHookSecret);
  });

  it('enforces root-only authorization scope for admin REST and validates SSRF / UUID guards', async () => {
    expect(requiredScopeFor('GET', '/forge-security-alerts/sources')).toBe('root');
    expect(requiredScopeFor('POST', '/forge-security-alerts/sources')).toBe('root');
    expect(requiredScopeFor('GET', '/forge-security-alerts/alerts')).toBe('root');

    const { server, baseUrl } = await startTestApp();
    try {
      const badUuid = await fetch(`${baseUrl}/forge-security-alerts/sources/not-a-uuid`);
      expect(badUuid.status).toBe(400);
      const badUuidBody = await badUuid.json() as { code: string };
      expect(badUuidBody.code).toBe('INVALID_UUID');

      const ssrfCreate = await fetch(`${baseUrl}/forge-security-alerts/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          owner: 'acme',
          repo: 'app',
          apiBaseUrl: 'http://169.254.169.254/latest/meta-data',
          pollEnabled: false,
        }),
      });
      expect(ssrfCreate.status).toBe(422);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('deduplicates repeated deliveries across poll and webhook using (forge, owner, repo, alert_kind, alert_id)', async () => {
    const store = new Map<string, Record<string, unknown>>();
    const taskState = { status: 'todo', priority: 'normal', notes: null as string | null };

    mockCreateTask.mockImplementation(async (data: any) => {
      taskState.status = data.status ?? 'todo';
      taskState.priority = data.priority ?? 'normal';
      return { id: TASK_ID, ...data };
    });
    mockUpdateTask.mockImplementation(async (_id: string, updates: any) => {
      if (updates.status) taskState.status = updates.status;
      if (updates.priority) taskState.priority = updates.priority;
      if (updates.notes !== undefined) taskState.notes = updates.notes;
      return { id: TASK_ID, ...taskState };
    });

    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return {
          rows: [{
            id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app',
            project_id: PROJECT_ID, account_owner_principal_id: null,
            min_severity: 'medium',
          }],
        };
      }
      if (sql.includes('FROM forge_security_alerts') && sql.includes('FOR UPDATE')) {
        const key = `${params![0]}|${params![1]}|${params![2]}|${params![3]}|${params![4]}`;
        const row = store.get(key);
        return { rows: row ? [row] : [] };
      }
      if (sql.includes('INSERT INTO forge_security_alerts') && sql.includes('$15')) {
        const key = `${params![1]}|${params![2]}|${params![3]}|${params![4]}|${params![5]}`;
        const row = {
          id: '55555555-5555-4555-8555-555555555555',
          source_id: params![0], forge: params![1], owner: params![2], repo: params![3],
          alert_kind: params![4], alert_id: params![5], upstream_state: params![6],
          severity: params![7], mapped_priority: params![8], secret_type: params![9],
          title: params![10], html_url: params![11], metadata: JSON.parse(String(params![12])),
          task_id: params![13], first_seen_at: new Date().toISOString(),
          last_seen_at: new Date().toISOString(), resolved_at: null,
          last_event_source: params![14], updated_at: new Date().toISOString(),
        };
        store.set(key, row);
        return { rows: [row] };
      }
      if (sql.includes('SELECT id, status, priority, notes FROM tasks WHERE id = $1')) {
        return { rows: [{ id: TASK_ID, ...taskState }] };
      }
      if (sql.includes('SELECT id, status, notes FROM tasks WHERE id = $1')) {
        return { rows: [{ id: TASK_ID, status: taskState.status, notes: taskState.notes }] };
      }
      if (sql.includes('UPDATE forge_security_alerts')) {
        const existing = [...store.values()].find((r) => r.id === params![0]) as Record<string, any>;
        const updated: Record<string, any> = {
          ...existing,
          source_id: params![1], upstream_state: params![2], severity: params![3],
          mapped_priority: params![4], secret_type: params![5], title: params![6],
          html_url: params![7] ?? existing.html_url, metadata: JSON.parse(String(params![8])),
          task_id: params![9], last_seen_at: new Date().toISOString(),
          resolved_at: params![10], last_event_source: params![11], updated_at: new Date().toISOString(),
        };
        store.set(`${updated.forge}|${updated.owner}|${updated.repo}|${updated.alert_kind}|${updated.alert_id}`, updated);
        return { rows: [updated] };
      }
      return { rows: [] };
    });

    const mediumAlert = normalizeDependabotAlert({
      number: 42,
      state: 'open',
      security_advisory: { severity: 'medium', summary: 'Prototype pollution' },
      dependency: { package: { name: 'lodash', ecosystem: 'npm' } },
      html_url: 'https://github.com/acme/app/security/dependabot/42',
    })!;

    const first = await service.ingestNormalizedAlert(SOURCE_ID, mediumAlert, 'poll');
    expect(first.action).toBe('created');
    expect(first.taskId).toBe(TASK_ID);
    expect(mockCreateTask).toHaveBeenCalledTimes(1);
    expect(taskState.priority).toBe('normal');

    // Duplicate delivery via webhook must not create a second task
    const second = await service.ingestNormalizedAlert(SOURCE_ID, mediumAlert, 'webhook');
    expect(second.action).toBe('updated');
    expect(second.taskId).toBe(TASK_ID);
    expect(mockCreateTask).toHaveBeenCalledTimes(1);

    // Severity bump from medium -> critical escalates existing task priority to 'high'
    const escalated = normalizeDependabotAlert({
      number: 42,
      state: 'open',
      security_advisory: { severity: 'critical', summary: 'Prototype pollution' },
      dependency: { package: { name: 'lodash', ecosystem: 'npm' } },
    })!;
    await service.ingestNormalizedAlert(SOURCE_ID, escalated, 'webhook');
    expect(mockCreateTask).toHaveBeenCalledTimes(1);
    expect(taskState.priority).toBe('high');

    // Upstream closure transitions the linked RelayHall task to completed
    const fixed = normalizeDependabotAlert({
      number: 42,
      state: 'fixed',
      security_advisory: { severity: 'critical', summary: 'Prototype pollution' },
    })!;
    const closed = await service.ingestNormalizedAlert(SOURCE_ID, fixed, 'webhook');
    expect(closed.action).toBe('closed');
    expect(taskState.status).toBe('completed');
    expect(closed.alert?.resolvedAt).not.toBeNull();

    // Upstream reopen transitions completed linked task back to 'todo' without duplicating
    const reopened = normalizeDependabotAlert({
      number: 42,
      state: 'open',
      security_advisory: { severity: 'critical', summary: 'Prototype pollution' },
    })!;
    const reopenRes = await service.ingestNormalizedAlert(SOURCE_ID, reopened, 'poll');
    expect(reopenRes.action).toBe('reopened');
    expect(taskState.status).toBe('todo');
    expect(mockCreateTask).toHaveBeenCalledTimes(1);
  });

  it('gracefully records history when ConflictFault prevents auto-completion on closure', async () => {
    mockUpdateTask.mockRejectedValueOnce(new ConflictFault('Subtasks incomplete'));
    mockClientQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return { rows: [{ id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app', project_id: PROJECT_ID }] };
      }
      if (sql.includes('FROM forge_security_alerts') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: '55555555-5555-4555-8555-555555555555', source_id: SOURCE_ID,
            forge: 'github', owner: 'acme', repo: 'app', alert_kind: 'code_scanning',
            alert_id: '9', upstream_state: 'open', severity: 'high', mapped_priority: 'high',
            secret_type: null, title: 'SQL injection', html_url: null, metadata: {},
            task_id: TASK_ID, first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
            resolved_at: null, last_event_source: 'poll', updated_at: new Date().toISOString(),
          }],
        };
      }
      if (sql.includes('SELECT id, status, notes FROM tasks WHERE id = $1')) {
        return { rows: [{ id: TASK_ID, status: 'in-progress', notes: null }] };
      }
      if (sql.includes('UPDATE forge_security_alerts')) {
        return {
          rows: [{
            id: '55555555-5555-4555-8555-555555555555', source_id: SOURCE_ID,
            forge: 'github', owner: 'acme', repo: 'app', alert_kind: 'code_scanning',
            alert_id: '9', upstream_state: 'dismissed', severity: 'high', mapped_priority: 'high',
            secret_type: null, title: 'SQL injection', html_url: null, metadata: {},
            task_id: TASK_ID, first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
            resolved_at: new Date().toISOString(), last_event_source: 'webhook', updated_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    });

    const alert = normalizeCodeScanningAlert({ number: 9, state: 'dismissed', rule: { severity: 'error', id: 'js/sql' } })!;
    const res = await service.ingestNormalizedAlert(SOURCE_ID, alert, 'webhook');
    expect(res.action).toBe('closed');
    expect(mockRecordChange).toHaveBeenCalledWith(
      TASK_ID,
      expect.any(String),
      'upstream_alert_resolution',
      'open',
      'dismissed',
      'forge-security-alert-intake',
      null,
      expect.anything(),
    );
  });

  it('verifies HMAC-SHA256 webhooks over raw bytes, stays disabled by default, and rejects bad signatures', async () => {
    const secret = 'webhook-hmac-secret-value-0001';
    const encrypted = encryptCredentialSecret(secret, `${SOURCE_ID}:webhook`);

    let webhookEnabled = false;
    mockPoolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return {
          rows: [{
            id: SOURCE_ID,
            forge: 'github',
            owner: 'acme',
            repo: 'app',
            webhook_enabled: webhookEnabled,
            webhook_secret_ciphertext: encrypted.ciphertext,
            webhook_secret_key_id: encrypted.encryptionKeyId,
          }],
        };
      }
      return { rows: [] };
    });

    const bodyCompact = Buffer.from(JSON.stringify({
      action: 'created',
      repository: { full_name: 'acme/app' },
      alert: {
        number: 101,
        state: 'open',
        secret_type: 'aws_access_key_id',
        secret: 'AKIAIOSFODNN7EXAMPLE',
      },
    }), 'utf8');
    // Same parsed JSON, different whitespace -> HMAC verified against original compact bytes MUST reject spaced bytes!
    const bodySpaced = Buffer.from(bodyCompact.toString('utf8').replace(':', ': '), 'utf8');
    expect(verifyGithubWebhookSignature(bodyCompact, signWebhook(bodyCompact, secret), secret)).toBe(true);
    expect(verifyGithubWebhookSignature(bodySpaced, signWebhook(bodyCompact, secret), secret)).toBe(false);

    const { server, baseUrl } = await startTestApp();
    try {
      // Disabled by default -> fail-closed 404
      const disabledRes = await fetch(`${baseUrl}/forge-security-alerts/webhook/${SOURCE_ID}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'secret_scanning_alert',
          'X-Hub-Signature-256': signWebhook(bodyCompact, secret),
        },
        body: bodyCompact,
      });
      expect(disabledRes.status).toBe(404);

      webhookEnabled = true;

      // Missing signature -> 401
      const missingSig = await fetch(`${baseUrl}/forge-security-alerts/webhook/${SOURCE_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'ping' },
        body: JSON.stringify({ zen: 'keep calm' }),
      });
      expect(missingSig.status).toBe(401);

      // Whitespace-altered bytes with signature from compact bytes -> 401
      const tamperedRes = await fetch(`${baseUrl}/forge-security-alerts/webhook/${SOURCE_ID}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'secret_scanning_alert',
          'X-Hub-Signature-256': signWebhook(bodyCompact, secret),
        },
        body: bodySpaced,
      });
      expect(tamperedRes.status).toBe(401);

      // Repository mismatch -> 422
      const wrongRepoBody = Buffer.from(JSON.stringify({
        action: 'created',
        repository: { full_name: 'evil/other' },
        alert: { number: 101, state: 'open', secret_type: 'aws_access_key_id' },
      }), 'utf8');
      const wrongRepoRes = await fetch(`${baseUrl}/forge-security-alerts/webhook/${SOURCE_ID}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'secret_scanning_alert',
          'X-Hub-Signature-256': signWebhook(wrongRepoBody, secret),
        },
        body: wrongRepoBody,
      });
      expect(wrongRepoRes.status).toBe(422);

      // Valid signed secret_scanning_alert webhook creates high-priority task and strips secret
      mockCreateTask.mockResolvedValue({ id: TASK_ID });
      mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
          return { rows: [{ id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app', project_id: PROJECT_ID }] };
        }
        if (sql.includes('FROM forge_security_alerts') && sql.includes('FOR UPDATE')) return { rows: [] };
        if (sql.includes('INSERT INTO forge_security_alerts')) {
          return {
            rows: [{
              id: '66666666-6666-4666-8666-666666666666', source_id: params![0],
              forge: params![1], owner: params![2], repo: params![3],
              alert_kind: params![4], alert_id: params![5], upstream_state: params![6],
              severity: params![7], mapped_priority: params![8], secret_type: params![9],
              title: params![10], html_url: params![11], metadata: JSON.parse(String(params![12])),
              task_id: params![13], first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
              resolved_at: null, last_event_source: params![14], updated_at: new Date().toISOString(),
            }],
          };
        }
        return { rows: [] };
      });

      const validRes = await fetch(`${baseUrl}/forge-security-alerts/webhook/${SOURCE_ID}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'secret_scanning_alert',
          'X-Hub-Signature-256': signWebhook(bodyCompact, secret),
        },
        body: bodyCompact,
      });
      expect(validRes.status).toBe(200);
      const validJson = await validRes.json() as any;
      expect(validJson.action).toBe('created');
      expect(validJson.alert.mappedPriority).toBe('high');
      expect(JSON.stringify(validJson)).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(JSON.stringify(mockCreateTask.mock.calls[0][0])).not.toContain('AKIAIOSFODNN7EXAMPLE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('polls Dependabot, CodeQL, and Secret Scanning endpoints cleanly and reconciles closed alerts', async () => {
    const roToken = 'github_pat_readonly_poller_xyz789';
    const enc = encryptCredentialSecret(roToken, SOURCE_ID);

    const openAlertsInDb = [
      {
        id: '77777777-7777-4777-8777-777777777777',
        source_id: SOURCE_ID,
        forge: 'github',
        owner: 'acme',
        repo: 'app',
        alert_kind: 'dependabot',
        alert_id: '5',
        upstream_state: 'open',
        severity: 'high',
        mapped_priority: 'high',
        secret_type: null,
        title: '[Dependabot] Old alert #5',
        html_url: null,
        metadata: {},
        task_id: TASK_ID,
        first_seen_at: new Date().toISOString(),
        last_seen_at: new Date().toISOString(),
        resolved_at: null,
        last_event_source: 'poll',
        updated_at: new Date().toISOString(),
      },
    ];

    mockPoolQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return {
          rows: [{
            id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app',
            api_base_url: 'https://api.github.com', project_id: PROJECT_ID,
            alert_kinds: ['dependabot', 'code_scanning', 'secret_scanning'],
            poll_enabled: true, poll_interval_seconds: 300,
            token_ciphertext: enc.ciphertext, token_key_id: enc.encryptionKeyId,
            token_read_only_attested: true,
          }],
        };
      }
      if (sql.includes('SELECT alert_id FROM forge_security_alerts') && params?.[1] === 'dependabot') {
        return { rows: [{ alert_id: '5' }] };
      }
      if (sql.includes('SELECT alert_id FROM forge_security_alerts')) {
        return { rows: [] };
      }
      return { rows: [] };
    });

    mockCreateTask.mockResolvedValue({ id: '88888888-8888-4888-8888-888888888888' });
    mockUpdateTask.mockResolvedValue({ id: TASK_ID, status: 'completed' });
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return { rows: [{ id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app', project_id: PROJECT_ID }] };
      }
      if (sql.includes('FROM forge_security_alerts') && sql.includes('FOR UPDATE')) {
        const hit = params?.[4] === '5' ? openAlertsInDb[0] : undefined;
        return { rows: hit ? [hit] : [] };
      }
      if (sql.includes('SELECT id, status, notes FROM tasks WHERE id = $1')) {
        return { rows: [{ id: TASK_ID, status: 'todo', notes: null }] };
      }
      if (sql.includes('INSERT INTO forge_security_alerts')) {
        return {
          rows: [{
            id: '99999999-9999-4999-8999-999999999999', source_id: params![0],
            forge: params![1], owner: params![2], repo: params![3],
            alert_kind: params![4], alert_id: params![5], upstream_state: params![6],
            severity: params![7], mapped_priority: params![8], secret_type: params![9],
            title: params![10], html_url: params![11], metadata: JSON.parse(String(params![12])),
            task_id: params![13], first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
            resolved_at: null, last_event_source: params![14], updated_at: new Date().toISOString(),
          }],
        };
      }
      if (sql.includes('UPDATE forge_security_alerts')) {
        return {
          rows: [{
            ...openAlertsInDb[0],
            upstream_state: params![2],
            resolved_at: params![10],
          }],
        };
      }
      return { rows: [] };
    });

    const deliverCalls: Array<{ url: string; method?: string; auth?: string }> = [];
    const deliverFn = jest.fn(async (req: any) => {
      deliverCalls.push({ url: req.url, method: req.method, auth: req.headers?.Authorization });
      if (req.url.includes('/dependabot/alerts?')) {
        return { ok: true, status: 200, errorCode: null, error: null, bodyText: '[]' };
      }
      if (req.url.includes('/dependabot/alerts/5')) {
        return {
          ok: true,
          status: 200,
          errorCode: null,
          error: null,
          bodyText: JSON.stringify({ number: 5, state: 'fixed', security_advisory: { severity: 'high', summary: 'Old alert #5' } }),
        };
      }
      if (req.url.includes('/code-scanning/alerts?')) {
        return {
          ok: true,
          status: 200,
          errorCode: null,
          error: null,
          bodyText: JSON.stringify([{
            number: 12,
            state: 'open',
            rule: { id: 'js/xss', security_severity_level: 'high', description: 'Reflected XSS' },
            tool: { name: 'CodeQL' },
            most_recent_instance: { location: { path: 'src/app.ts', start_line: 18 } },
          }]),
        };
      }
      if (req.url.includes('/secret-scanning/alerts?')) {
        return {
          ok: true,
          status: 200,
          errorCode: null,
          error: null,
          bodyText: JSON.stringify([{ number: 33, state: 'open', secret_type: 'slack_api_token', secret: 'xoxb-never-stored' }]),
        };
      }
      return { ok: false, status: 404, errorCode: 'HTTP_404', error: 'HTTP 404', bodyText: '' };
    });

    const result = await service.pollSource(SOURCE_ID, { deliverFn });
    expect(result.status).toBe('ok');
    expect(result.createdTasks).toBe(2);
    expect(result.closedTasks).toBe(1);
    expect(deliverCalls.every((c) => c.method === 'GET' && c.auth === `Bearer ${roToken}`)).toBe(true);
    expect(mockUpdateTask).toHaveBeenCalledWith(
      TASK_ID,
      expect.objectContaining({ status: 'completed' }),
      expect.objectContaining({ role: 'reviewer', authMethod: 'system', principalId: null }),
      expect.any(Function),
      expect.any(Object),
    );
  });

  it('registers scheduled poller sweep and handles webhook action overrides', async () => {
    const callbacks: Array<() => void> = [];
    const pollDueSources = jest.fn(async () => 2);
    const onFailure = jest.fn();
    registerForgeSecurityAlertSchedules({ pollDueSources, onFailure }, (fn) => {
      callbacks.push(fn);
      return { unref: () => {} };
    });
    expect(callbacks).toHaveLength(1);
    callbacks[0]();
    await Promise.resolve();
    expect(pollDueSources).toHaveBeenCalledTimes(1);

    const parsed = parseWebhookEventPayload('dependabot_alert', {
      action: 'dismissed',
      repository: { full_name: 'Acme/App' },
      alert: { number: 300, security_advisory: { severity: 'low', summary: 'Ignored' } },
    });
    expect(parsed.kind).toBe('alert');
    if (parsed.kind === 'alert') {
      expect(parsed.alert.upstreamState).toBe('dismissed');
      expect(parsed.repositoryFullName).toBe('acme/app');
    }
  });

  it('validates minSeverity defaults/thresholds, suppresses lower-severity noise in poll and webhook, and always admits secret_scanning', async () => {
    expect(normalizeMinSeverity(undefined)).toBe('high');
    expect(normalizeMinSeverity('critical')).toBe('critical');
    expect(() => normalizeMinSeverity('urgent')).toThrow(/minSeverity must be one of/i);

    expect(alertMeetsMinSeverity('dependabot', 'low', 'high')).toBe(false);
    expect(alertMeetsMinSeverity('dependabot', 'medium', 'high')).toBe(false);
    expect(alertMeetsMinSeverity('dependabot', 'high', 'high')).toBe(true);
    expect(alertMeetsMinSeverity('code_scanning', 'warning', 'high')).toBe(false);
    expect(alertMeetsMinSeverity('code_scanning', 'warning', 'medium')).toBe(true);
    expect(alertMeetsMinSeverity('secret_scanning', 'high', 'critical')).toBe(true);

    const roToken = 'github_pat_readonly_threshold_123';
    const enc = encryptCredentialSecret(roToken, SOURCE_ID);
    const webhookSecret = 'threshold-hmac-secret-value-0001';
    const webhookEnc = encryptCredentialSecret(webhookSecret, `${SOURCE_ID}:webhook`);

    mockPoolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return {
          rows: [{
            id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app',
            api_base_url: 'https://api.github.com', project_id: PROJECT_ID,
            alert_kinds: ['dependabot', 'code_scanning', 'secret_scanning'],
            min_severity: 'critical',
            poll_enabled: true, poll_interval_seconds: 300,
            token_ciphertext: enc.ciphertext, token_key_id: enc.encryptionKeyId,
            token_read_only_attested: true,
            webhook_enabled: true,
            webhook_secret_ciphertext: webhookEnc.ciphertext,
            webhook_secret_key_id: webhookEnc.encryptionKeyId,
          }],
        };
      }
      return { rows: [] };
    });

    mockCreateTask.mockResolvedValue({ id: TASK_ID });
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return {
          rows: [{
            id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app',
            project_id: PROJECT_ID, min_severity: 'critical',
          }],
        };
      }
      if (sql.includes('FROM forge_security_alerts') && sql.includes('FOR UPDATE')) return { rows: [] };
      if (sql.includes('INSERT INTO forge_security_alerts')) {
        return {
          rows: [{
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', source_id: params![0],
            forge: params![1], owner: params![2], repo: params![3],
            alert_kind: params![4], alert_id: params![5], upstream_state: params![6],
            severity: params![7], mapped_priority: params![8], secret_type: params![9],
            title: params![10], html_url: params![11], metadata: JSON.parse(String(params![12])),
            task_id: params![13], first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
            resolved_at: null, last_event_source: params![14], updated_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    });

    const deliverFn = jest.fn(async (req: any) => {
      if (req.url.includes('/dependabot/alerts?')) {
        return {
          ok: true, status: 200, errorCode: null, error: null,
          bodyText: JSON.stringify([
            { number: 1, state: 'open', security_advisory: { severity: 'medium', summary: 'Medium vuln' } },
            { number: 2, state: 'open', security_advisory: { severity: 'high', summary: 'High vuln' } },
            { number: 3, state: 'open', security_advisory: { severity: 'critical', summary: 'Critical RCE' } },
          ]),
        };
      }
      if (req.url.includes('/code-scanning/alerts?')) {
        return {
          ok: true, status: 200, errorCode: null, error: null,
          bodyText: JSON.stringify([
            { number: 11, state: 'open', rule: { id: 'js/warn', severity: 'warning', description: 'Code warning' } },
          ]),
        };
      }
      if (req.url.includes('/secret-scanning/alerts?')) {
        return {
          ok: true, status: 200, errorCode: null, error: null,
          bodyText: JSON.stringify([
            { number: 21, state: 'open', secret_type: 'github_pat', secret: 'ghp_omit_me' },
          ]),
        };
      }
      return { ok: true, status: 200, errorCode: null, error: null, bodyText: '[]' };
    });

    const pollRes = await service.pollSource(SOURCE_ID, { deliverFn });
    expect(pollRes.fetchedCount).toBe(5);
    // Only critical Dependabot #3 + secret_scanning #21 create tasks (medium #1, high #2, warning #11 suppressed).
    expect(pollRes.createdTasks).toBe(2);
    expect(pollRes.filteredBelowThresholdCount).toBe(3);

    // Webhook for below-threshold Dependabot low alert is also suppressed without creating a task.
    const lowHookBody = Buffer.from(JSON.stringify({
      action: 'created',
      repository: { full_name: 'acme/app' },
      alert: { number: 99, state: 'open', security_advisory: { severity: 'low', summary: 'Low noise' } },
    }), 'utf8');
    const hookRes = await service.handleInboundWebhook(
      SOURCE_ID,
      signWebhook(lowHookBody, webhookSecret),
      'dependabot_alert',
      lowHookBody,
    );
    expect(hookRes.handled).toBe(true);
    expect(hookRes.action).toBe('ignored_below_threshold');
    expect(hookRes.taskId).toBeNull();
    expect(mockCreateTask).toHaveBeenCalledTimes(2);
  });

  it('validates GitHub Link pagination headers strictly against source origin, prefix, and alert endpoint', () => {
    const base = 'https://api.github.com';
    const nextByRepo = 'https://api.github.com/repos/Acme/App/dependabot/alerts?state=open&per_page=100&after=cur2';
    expect(resolveNextPaginationLink(`<${nextByRepo}>; rel="next"`, base, 'acme', 'app', 'dependabot/alerts')).toEqual({
      status: 'ok',
      url: nextByRepo,
    });

    const nextByNumericId = 'https://api.github.com/repositories/4242/dependabot/alerts?state=open&per_page=100&after=cur3';
    expect(resolveNextPaginationLink(`<https://api.github.com/prev>; rel="prev", <${nextByNumericId}>; rel="next"`, base, 'acme', 'app', 'dependabot/alerts')).toEqual({
      status: 'ok',
      url: nextByNumericId,
    });

    const gheNext = 'https://ghe.example.com/api/v3/repos/acme/app/dependabot/alerts?after=cur4';
    expect(resolveNextPaginationLink(`<${gheNext}>; rel="next"`, 'https://ghe.example.com/api/v3', 'acme', 'app', 'dependabot/alerts')).toEqual({
      status: 'ok',
      url: gheNext,
    });

    expect(resolveNextPaginationLink('<https://api.github.com/repos/acme/app/dependabot/alerts>; rel="prev"', base, 'acme', 'app', 'dependabot/alerts')).toEqual({
      status: 'none',
    });

    for (const badLink of [
      '<https://evil.example/repos/acme/app/dependabot/alerts?after=1>; rel="next"',
      '<http://api.github.com/repos/acme/app/dependabot/alerts?after=1>; rel="next"',
      '<https://token:secret@api.github.com/repos/acme/app/dependabot/alerts?after=1>; rel="next"',
      '<https://api.github.com/repos/other/repo/dependabot/alerts?after=1>; rel="next"',
      '<https://api.github.com/repos/acme/app/code-scanning/alerts?after=1>; rel="next"',
      '<https://api.github.com/user/keys>; rel="next"',
      '<https://ghe.example.com/repos/acme/app/dependabot/alerts?after=1>; rel="next"',
    ]) {
      expect(
        resolveNextPaginationLink(
          badLink,
          badLink.includes('ghe.example.com') ? 'https://ghe.example.com/api/v3' : base,
          'acme',
          'app',
          'dependabot/alerts',
        ),
      ).toEqual({ status: 'invalid' });
    }
  });

  it('polls Dependabot alerts without page= and follows same-origin Link rel="next" cursor pages', async () => {
    const roToken = 'github_pat_readonly_cursor_123';
    const enc = encryptCredentialSecret(roToken, SOURCE_ID);

    mockPoolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return {
          rows: [{
            id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app',
            api_base_url: 'https://api.github.com', project_id: PROJECT_ID,
            alert_kinds: ['dependabot'], min_severity: 'high',
            poll_enabled: true, poll_interval_seconds: 300,
            token_ciphertext: enc.ciphertext, token_key_id: enc.encryptionKeyId,
            token_read_only_attested: true,
          }],
        };
      }
      return { rows: [] };
    });

    let taskSeq = 0;
    mockCreateTask.mockImplementation(async () => ({ id: `88888888-8888-4888-8888-88888888880${++taskSeq}` }));
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return { rows: [{ id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app', project_id: PROJECT_ID }] };
      }
      if (sql.includes('FROM forge_security_alerts') && sql.includes('FOR UPDATE')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO forge_security_alerts')) {
        return {
          rows: [{
            id: `99999999-9999-4999-8999-99999999990${taskSeq}`, source_id: params![0],
            forge: params![1], owner: params![2], repo: params![3],
            alert_kind: params![4], alert_id: params![5], upstream_state: params![6],
            severity: params![7], mapped_priority: params![8], secret_type: params![9],
            title: params![10], html_url: params![11], metadata: JSON.parse(String(params![12])),
            task_id: params![13], first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
            resolved_at: null, last_event_source: params![14], updated_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    });

    const requestedUrls: string[] = [];
    const cursorUrl = 'https://api.github.com/repositories/98765/dependabot/alerts?state=open&per_page=100&after=Y3Vyc29yMg%3D%3D';
    const deliverFn = jest.fn(async (req: any) => {
      requestedUrls.push(req.url);
      if (req.url === 'https://api.github.com/repos/acme/app/dependabot/alerts?state=open&per_page=100') {
        return {
          ok: true,
          status: 200,
          errorCode: null,
          error: null,
          headers: {
            link: `<${cursorUrl}>; rel="next"`,
          },
          bodyText: JSON.stringify([
            { number: 101, state: 'open', security_advisory: { severity: 'high', summary: 'Page 1 vuln' } },
          ]),
        };
      }
      if (req.url === cursorUrl) {
        return {
          ok: true,
          status: 200,
          errorCode: null,
          error: null,
          headers: {
            link: '<https://api.github.com/repositories/98765/dependabot/alerts?state=open&per_page=100>; rel="prev"',
          },
          bodyText: JSON.stringify([
            { number: 102, state: 'open', security_advisory: { severity: 'critical', summary: 'Page 2 vuln' } },
          ]),
        };
      }
      return { ok: false, status: 400, errorCode: 'HTTP_400', error: 'Unexpected page= parameter', bodyText: '' };
    });

    const result = await service.pollSource(SOURCE_ID, { deliverFn });
    expect(result.status).toBe('ok');
    expect(result.errorCode).toBeNull();
    expect(result.fetchedCount).toBe(2);
    expect(result.createdTasks).toBe(2);
    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/acme/app/dependabot/alerts?state=open&per_page=100',
      cursorUrl,
    ]);
    expect(requestedUrls.every((u) => !/[?&]page=/.test(u))).toBe(true);
  });

  it('rejects malicious cross-origin Link pagination URLs without following them or closing alerts', async () => {
    const roToken = 'github_pat_readonly_evil_link_123';
    const enc = encryptCredentialSecret(roToken, SOURCE_ID);

    mockPoolQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return {
          rows: [{
            id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app',
            api_base_url: 'https://api.github.com', project_id: PROJECT_ID,
            alert_kinds: ['dependabot'], min_severity: 'high',
            poll_enabled: true, poll_interval_seconds: 300,
            token_ciphertext: enc.ciphertext, token_key_id: enc.encryptionKeyId,
            token_read_only_attested: true,
          }],
        };
      }
      return { rows: [] };
    });

    mockCreateTask.mockResolvedValue({ id: '88888888-8888-4888-8888-888888888899' });
    mockClientQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM forge_alert_sources WHERE id = $1')) {
        return { rows: [{ id: SOURCE_ID, forge: 'github', owner: 'acme', repo: 'app', project_id: PROJECT_ID }] };
      }
      if (sql.includes('FROM forge_security_alerts') && sql.includes('FOR UPDATE')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO forge_security_alerts')) {
        return {
          rows: [{
            id: '99999999-9999-4999-8999-999999999998', source_id: params![0],
            forge: params![1], owner: params![2], repo: params![3],
            alert_kind: params![4], alert_id: params![5], upstream_state: params![6],
            severity: params![7], mapped_priority: params![8], secret_type: params![9],
            title: params![10], html_url: params![11], metadata: JSON.parse(String(params![12])),
            task_id: params![13], first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString(),
            resolved_at: null, last_event_source: params![14], updated_at: new Date().toISOString(),
          }],
        };
      }
      return { rows: [] };
    });

    const requestedUrls: string[] = [];
    const deliverFn = jest.fn(async (req: any) => {
      requestedUrls.push(req.url);
      return {
        ok: true,
        status: 200,
        errorCode: null,
        error: null,
        headers: {
          link: '<https://evil.example/steal-token>; rel="next"',
        },
        bodyText: JSON.stringify([
          { number: 201, state: 'open', security_advisory: { severity: 'high', summary: 'Valid alert' } },
        ]),
      };
    });

    const result = await service.pollSource(SOURCE_ID, { deliverFn });
    expect(result.status).toBe('error');
    expect(result.errorCode).toBe('INVALID_PAGINATION_LINK');
    expect(requestedUrls).toEqual([
      'https://api.github.com/repos/acme/app/dependabot/alerts?state=open&per_page=100',
    ]);
    expect(requestedUrls.some((u) => u.includes('evil.example'))).toBe(false);
    // Reconciliation query must NOT run when pagination ended abnormally.
    expect(mockPoolQuery.mock.calls.some(([sql]) => String(sql).includes('SELECT alert_id FROM forge_security_alerts'))).toBe(false);
  });
});
