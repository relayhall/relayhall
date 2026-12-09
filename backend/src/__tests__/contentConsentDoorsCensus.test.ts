import fs from 'fs';
import path from 'path';

const SRC_ROOT = path.resolve(__dirname, '..');

type DoorRouteClass =
  | 'RUN_DOOR_GATED'
  | 'NON_RUN_ARM_OR_PARK'
  | 'MID_RUN_HEARTBEAT_OR_RELEASE'
  | 'NON_TASK_OR_READ_ONLY';

interface RegisteredDoorRoute {
  file: string;
  snippet: string;
  classification: DoorRouteClass;
  note: string;
}

const DOOR_ROUTE_REGISTER: readonly RegisteredDoorRoute[] = [
  {
    file: 'connectorHolds.ts',
    snippet: "router.post('/:id/release', async (req: AuthRequest, res: Response) => {",
    classification: 'MID_RUN_HEARTBEAT_OR_RELEASE',
    note: 'Connector hold release is a custody exit, never a run-start door',
  },
  {
    file: 'delegation.ts',
    snippet: "router.post('/agent-mints', idempotent('agent.mint.request'), async (req: AuthRequest, res: Response): Promise<void> => {",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates via AgentMintService.assertTaskMintable in WarrantService.mintUnderWarrant, ApprovalService.request, ApprovalService.sessionMint',
  },
  {
    file: 'delegation.ts',
    snippet: "router.post('/agent-mints/:approvalId/collect', idempotent('agent.mint.collect'), async (req: AuthRequest, res: Response): Promise<void> => {",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates via AgentMintService.assertTaskMintable in ApprovalService.collect',
  },
  {
    file: 'delegation.ts',
    snippet: "router.get('/agent-mints/:approvalId', async (req: AuthRequest, res: Response): Promise<void> => {",
    classification: 'NON_TASK_OR_READ_ONLY',
    note: 'Read-only status check of an approval request',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.get('/:id/native-executions',pollReadCache('task-native-executions', { groups: ['board'] }),handle(req=>nativeExecutionService.list(req.params.id,requestActor(req))));",
    classification: 'NON_TASK_OR_READ_ONLY',
    note: 'Read-only listing of native executions',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.post('/:id/native-executions',handle(req=>nativeExecutionService.open(req.params.id,req.body,requestActor(req))));",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates via assertTaskRoleConfirmedWithin(client, taskId, implementer) in NativeExecutionService.open',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: 'nativeExecutionsRouter.post(`/:id/native-executions/:executionId/${action}`,handle(req=>nativeExecutionService.act(req.params.id,req.params.executionId,action,req.body,requestActor(req))));',
    classification: 'RUN_DOOR_GATED',
    note: 'authorize-launch gates via assertTaskRoleConfirmedWithin; heartbeat/attest/close/cancel/reconcile stay unheld mid-run/custody',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.post('/:id/native-executions/generations',handle(req=>nativeExecutionService.reserveGeneration(req.params.id,req.body,requestActor(req))));",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates via assertTaskRoleConfirmedWithin(client, taskId, implementer) in NativeExecutionService.reserveGeneration',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.get('/:id/native-executions/generations/:generationId',handle(req=>nativeExecutionService.readGeneration(req.params.id,req.params.generationId,requestActor(req))));",
    classification: 'NON_TASK_OR_READ_ONLY',
    note: 'Read-only generation state lookup',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.post('/:id/native-executions/generations/:generationId/consume',handle(req=>nativeExecutionService.consumeGeneration(req.params.id,req.params.generationId,req.body,requestActor(req))));",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates via assertTaskRoleConfirmedWithin(client, taskId, implementer) in NativeExecutionService.consumeGeneration',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.post('/:id/native-executions/generations/:generationId/publication-intent',handle(req=>nativeExecutionService.publishGenerationIntent(req.params.id,req.params.generationId,req.body,requestActor(req))));",
    classification: 'MID_RUN_HEARTBEAT_OR_RELEASE',
    note: 'Custody/publication intent record during or after generation execution',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.post('/:id/native-executions/quarantine/dry-run',handle(req=>nativeExecutionService.quarantineImport(req.params.id,req.body,requestActor(req),true)));",
    classification: 'MID_RUN_HEARTBEAT_OR_RELEASE',
    note: 'Custody quarantine dry-run never starts a run',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.post('/:id/native-executions/quarantine',handle(req=>nativeExecutionService.quarantineImport(req.params.id,req.body,requestActor(req),false)));",
    classification: 'MID_RUN_HEARTBEAT_OR_RELEASE',
    note: 'Custody quarantine import never starts a run',
  },
  {
    file: 'nativeExecutions.ts',
    snippet: "nativeExecutionsRouter.get('/:id/native-executions/quarantine/:quarantineId',handle(req=>nativeExecutionService.readQuarantine(req.params.id,req.params.quarantineId,requestActor(req))));",
    classification: 'NON_TASK_OR_READ_ONLY',
    note: 'Read-only quarantine lookup',
  },
  {
    file: 'phases.ts',
    snippet: "router.post('/:id/brief', async (req: Request, res: Response): Promise<void> => {",
    classification: 'NON_TASK_OR_READ_ONLY',
    note: 'Phase-level brief compilation (not Task brief / run start)',
  },
  {
    file: 'principals.ts',
    snippet: "router.post('/me/brief', async (req: AuthRequest, res: Response): Promise<void> => {",
    classification: 'NON_TASK_OR_READ_ONLY',
    note: 'Session bootstrap brief (not Task brief / run start)',
  },
  {
    file: 'projects.ts',
    snippet: "router.post('/:id/brief', async (req: Request, res: Response): Promise<void> => {",
    classification: 'NON_TASK_OR_READ_ONLY',
    note: 'Project-level brief compilation (not Task brief / run start)',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/orchestration/:id/claim', async (req: Request, res: Response): Promise<void> => {",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates via assertTaskRoleConfirmedWithin(client, input.taskId, implementer) in TaskOrchestrationService.claimReadyTask',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/orchestration/:id/lease/:leaseId/heartbeat', async (req: Request, res: Response): Promise<void> => {",
    classification: 'MID_RUN_HEARTBEAT_OR_RELEASE',
    note: 'Active-lease heartbeat must continue running mid-run',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/orchestration/:id/lease/:leaseId/release', async (req: Request, res: Response): Promise<void> => {",
    classification: 'MID_RUN_HEARTBEAT_OR_RELEASE',
    note: 'Active-lease release ends run fingerprints',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/:id/arm', async (req: Request, res: Response): Promise<void> => {",
    classification: 'NON_RUN_ARM_OR_PARK',
    note: 'CC-3 §3.3 explicit rule: arming stays allowed while unconfirmed',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/:id/rearm', async (req: Request, res: Response): Promise<void> => {",
    classification: 'NON_RUN_ARM_OR_PARK',
    note: 'CC-3 §3.3 explicit rule: re-arming stays allowed while unconfirmed',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/:id/brief', async (req: Request, res: Response): Promise<void> => {",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates via taskContentConsentService.resolveBriefContentGate in handleCompiledBrief',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/:id/claim', async (req: Request, res: Response): Promise<void> => {",
    classification: 'RUN_DOOR_GATED',
    note: 'Gates both empty-body and expectedAssignmentEpoch forms via assertTaskRoleConfirmedWithin in TaskManagerDB.decideClaim',
  },
  {
    file: 'tasks.ts',
    snippet: "router.post('/:id/release', async (req: Request, res: Response): Promise<void> => {",
    classification: 'MID_RUN_HEARTBEAT_OR_RELEASE',
    note: 'Task claim release ends run fingerprints',
  },
];

function discoverDoorRoutes(): Array<{ file: string; snippet: string }> {
  const routesDir = path.join(SRC_ROOT, 'routes');
  const rxRoute = /(?:router|Router)\.(?:get|post|put|patch|delete)\(/;
  const rxWord = /claim|brief|mint|arm|rearm|native-execution|wake|lease/i;
  const found: Array<{ file: string; snippet: string }> = [];
  for (const name of fs.readdirSync(routesDir).sort()) {
    if (!name.endsWith('.ts')) continue;
    const lines = fs.readFileSync(path.join(routesDir, name), 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (rxRoute.test(trimmed) && rxWord.test(trimmed)) {
        found.push({ file: name, snippet: trimmed });
      }
    }
  }
  return found;
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

describe('CC-3 Doors Census: every run-start door holds while unconfirmed (a4226e05)', () => {
  it('classifies every matching route handler in backend/src/routes/*.ts 1-to-1', () => {
    const discovered = discoverDoorRoutes().map((r) => `${r.file} :: ${r.snippet}`);
    const registered = DOOR_ROUTE_REGISTER.map((r) => `${r.file} :: ${r.snippet}`);
    expect(discovered).toEqual(registered);
  });

  it('covers every WakeKind in WAKE_KINDS: decision non-run, all 8 task wake kinds gated in ConnectorWakeService', () => {
    const protocolSrc = fs.readFileSync(path.join(SRC_ROOT, 'utils/connectorWakeProtocol.ts'), 'utf8');
    const wakeSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/ConnectorWakeService.ts'), 'utf8');

    const kindsMatch = protocolSrc.match(/WAKE_KINDS\s*=\s*\[([\s\S]*?)\]\s*as const/);
    expect(kindsMatch).not.toBeNull();
    const kinds = [...kindsMatch![1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(kinds).toEqual([
      'implement', 'verify', 'stuck', 'decision',
      'armable', 'possibly_stalled', 'review_waiting', 'orchestrate', 'guidance',
    ]);

    const taskWakeKinds = kinds.filter((k) => k !== 'decision');
    expect(taskWakeKinds).toHaveLength(8);
    for (const kind of taskWakeKinds) {
      expect(wakeSrc).toContain(`'${kind}'`);
    }
    expect(wakeSrc).toContain('unconfirmedRolesForTask');
    expect(wakeSrc.match(/unconfirmedRolesForTask\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(wakeSrc.match(/isImplementWakeUnconfirmed\(/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(wakeSrc).not.toMatch(/kind\s*===\s*'decision'[\s\S]{0,120}unconfirmedRolesForTask/);
  });

  it('verifies TaskManagerDB.decideClaim & TaskOrchestrationService.claimReadyTask gate while arm/rearm/heartbeat stay unheld', () => {
    const taskMgrSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/TaskManagerDB.ts'), 'utf8');
    const orchSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/TaskOrchestrationService.ts'), 'utf8');

    expect(taskMgrSrc).toContain("await taskContentConsentService.assertTaskRoleConfirmedWithin(client, taskId, 'implementer')");
    expect(taskMgrSrc).toContain('FROM task_run_content_fingerprints');
    expect(taskMgrSrc).toContain('ended_at IS NULL');

    const createFn = taskMgrSrc.slice(taskMgrSrc.indexOf('async createTask('), taskMgrSrc.indexOf('async decideClaim('));
    expect(createFn).not.toContain('assertTaskRoleConfirmedWithin');
    const rearmFn = taskMgrSrc.slice(taskMgrSrc.indexOf('async rearmTask('));
    expect(rearmFn.slice(0, 1200)).not.toContain('assertTaskRoleConfirmedWithin');

    const claimFn = orchSrc.slice(orchSrc.indexOf('async claimReadyTask('), orchSrc.indexOf('async heartbeatLease('));
    expect(claimFn).toContain("await taskContentConsentService.assertTaskRoleConfirmedWithin(client, input.taskId, 'implementer')");
    const heartbeatFn = orchSrc.slice(orchSrc.indexOf('async heartbeatLease('), orchSrc.indexOf('async releaseLease('));
    expect(heartbeatFn).not.toContain('assertTaskRoleConfirmedWithin');
    const expireFn = norm(orchSrc.slice(orchSrc.indexOf('async expireActiveLeases(')));
    expect(expireFn).toContain('UPDATE task_run_content_fingerprints SET ended_at = NOW()');
  });

  it('verifies all 5 Agent mint doors call AgentMintService.assertTaskMintable which checks unconfirmedRolesForTask', () => {
    const mintSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/AgentMintService.ts'), 'utf8');
    const warrantSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/WarrantService.ts'), 'utf8');
    const approvalSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/ApprovalService.ts'), 'utf8');

    const assertFn = mintSrc.slice(mintSrc.indexOf('async assertTaskMintable('), mintSrc.indexOf('async assertWriterSlotFree('));
    expect(assertFn).toContain('unconfirmedRolesForTask');
    expect(assertFn).toContain("'TASK_CONTENT_UNCONFIRMED'");
    expect(norm(assertFn)).toContain('{ taskId: normalizedTaskId, role: first.role }');

    expect(warrantSrc.slice(warrantSrc.indexOf('async mintUnderWarrant('))).toContain('agentMintService.assertTaskMintable(');
    const bounds: Array<[string, string | null]> = [
      ['async request(', 'async decide('],
      ['async decide(', 'async collect('],
      ['async collect(', 'async sessionMint('],
      ['async sessionMint(', null],
    ];
    for (const [methodName, endName] of bounds) {
      const start = approvalSrc.indexOf(methodName);
      const end = endName ? approvalSrc.indexOf(endName) : start + 6000;
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      expect(approvalSrc.slice(start, end)).toContain('agentMintService.assertTaskMintable(');
    }
  });

  it('verifies NativeExecutionService entry doors gate while mid-run custody/close calls do not, and handleCompiledBrief uses resolveBriefContentGate', () => {
    const nativeSrc = fs.readFileSync(path.join(SRC_ROOT, 'services/NativeExecutionService.ts'), 'utf8');
    const tasksRouteSrc = fs.readFileSync(path.join(SRC_ROOT, 'routes/tasks.ts'), 'utf8');

    const openFn = nativeSrc.slice(nativeSrc.indexOf('async open('), nativeSrc.indexOf('async act('));
    expect(openFn).toContain("assertTaskRoleConfirmedWithin(client,taskId,'implementer')");

    const actFn = norm(nativeSrc.slice(nativeSrc.indexOf('async act('), nativeSrc.indexOf('private deployment(')));
    expect(actFn).toContain("if(action==='authorize-launch') { await taskContentConsentService.assertTaskRoleConfirmedWithin(client,taskId,'implementer');");
    expect(actFn.match(/assertTaskRoleConfirmedWithin/g)).toHaveLength(1);

    const reserveFn = nativeSrc.slice(nativeSrc.indexOf('async reserveGeneration('), nativeSrc.indexOf('async readGeneration('));
    expect(reserveFn).toContain("assertTaskRoleConfirmedWithin(client,taskId,'implementer')");

    const consumeFn = nativeSrc.slice(nativeSrc.indexOf('async consumeGeneration('), nativeSrc.indexOf('async publishGenerationIntent('));
    expect(consumeFn).toContain("assertTaskRoleConfirmedWithin(client,taskId,'implementer')");

    const briefHandler = tasksRouteSrc.slice(tasksRouteSrc.indexOf('async function handleCompiledBrief('), tasksRouteSrc.indexOf("router.post('/:id/brief'"));
    expect(briefHandler).toContain('taskContentConsentService.resolveBriefContentGate(consentCallerOf(req), task.id)');
  });
});
