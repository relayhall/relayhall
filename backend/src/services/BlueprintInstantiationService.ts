import { taskReportLinkService } from './TaskReportLinkService';
import { validateConnectorProfile } from '../utils/executionProfile';
import { readExecutionChoicesEnforced } from '../utils/executionOptionsPolicy';
import {
  connectorSelectabilityService,
  serviceIdForPrincipal,
  type NamingRole,
} from './ConnectorSelectabilityService';
import type { AuthorizedProjectTarget } from '../middleware/sharedAuthorization';
import type { PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../db/connection';
import { runCreationTransaction } from '../db/creationTransaction';
import type { TaskActor } from './TaskHistoryService';
import { BlueprintRegistryService, BlueprintReader, requireBlueprintScope, blueprintNotFound } from './BlueprintRegistryService';
import { authorizationRepository } from './AuthorizationRepository';
import { buildBlueprintPlan, enforceBlueprintPlan, blueprintRequestHash, BlueprintPlanContext } from './BlueprintPlanService';
import { validateBlueprintValues, blueprintDigest, blueprintQuotaSuggestion, BlueprintError, type BlueprintDocument } from '../utils/blueprintDocument';
import { projectService } from './ProjectService';
import { phaseService } from './PhaseService';
import { taskManagerDB, type CreateTaskReceipt } from './TaskManagerDB';
import { taskElementService } from './TaskElementService';
import { reportManager } from './ReportManager';
import { blueprintProvenanceService } from './BlueprintProvenanceService';
import { auditService } from './AuditService';

type Row = Record<string, any>;
export interface BlueprintInstantiationInput {
  target: { mode: 'new-project' | 'existing-project'; project?: string };
  parameterValues: Row;
}
export interface BlueprintCreationCaller extends BlueprintReader { taskActor: TaskActor }
export type BlueprintPlanContextFactory = (caller: BlueprintCreationCaller,
  target: BlueprintPlanContext['target'], client?: PoolClient) => BlueprintPlanContext;

/** No request version selector: the locked parent supplies the published head,
 * while a committed retry pins its original version. Registry/ledger SQL lives
 * here; object SQL remains behind the ordinary canonical writers. */
export class BlueprintInstantiationService {
  constructor(private readonly registry: BlueprintRegistryService, private readonly context: BlueprintPlanContextFactory) {}

  private validateInput(input: BlueprintInstantiationInput): void {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['target','parameterValues'].includes(key))
      || !input.target || typeof input.target !== 'object' || Array.isArray(input.target)
      || Object.keys(input.target).some(key => !['mode','project'].includes(key))
      || !['new-project','existing-project'].includes(input.target.mode)
      || input.target.mode === 'existing-project' && (typeof input.target.project !== 'string' || !input.target.project)
      || input.target.mode === 'new-project' && input.target.project !== undefined) {
      throw new BlueprintError(422, 'BLUEPRINT_INPUT_INVALID', 'A target mode and parameterValues are required');
    }
  }
  private async target(identifier: string, caller: BlueprintReader, client?: PoolClient, lock = false): Promise<Row> {
    const scope = authorizationRepository.listScope(caller.actor, 'project', 'read'); const condition = scope.render(2);
    const result = await (client ?? pool).query(`SELECT p.id,p.status FROM ${scope.from}
      WHERE (p.id::text=$1 OR p.name=$1) AND ${condition.sql} ORDER BY p.id LIMIT 2${lock ? ' FOR UPDATE OF p' : ''}`, [identifier,...condition.params]);
    if (result.rows.length !== 1) throw new BlueprintError(404, 'PROJECT_NOT_FOUND', 'Project not found');
    return result.rows[0];
  }
  private activeTarget(target: Row): void {
    if (target.status === 'archived') throw new BlueprintError(409, 'PROJECT_ARCHIVED', 'Project is archived');
  }
  private requirePublished(version: Row | undefined): asserts version is Row {
    if (!version || version.status !== 'published') throw new BlueprintError(409, 'BLUEPRINT_NOT_PUBLISHED', 'Blueprint has no published version');
  }
  async preview(identifier: string, input: BlueprintInstantiationInput, caller: BlueprintCreationCaller) {
    requireBlueprintScope(caller, 'blueprints:use'); this.validateInput(input);
    const target = input.target.mode === 'existing-project' ? await this.target(input.target.project!, caller) : null;
    const parent = await this.registry.resolve(identifier, caller, 'use');
    const version = (await pool.query('SELECT * FROM blueprint_versions WHERE id=$1', [parent.published_version_id])).rows[0];
    this.requirePublished(version);
    const plan = await buildBlueprintPlan(version.document, input.parameterValues, this.registry.bodyConfiguration,
      this.context(caller, { mode: input.target.mode, projectId: target?.id ?? uuidv4() }));
    return { blueprint: { id: parent.id, key: parent.key, version: version.version }, plan, targetArchived: target?.status === 'archived' };
  }
  async instantiate(identifier: string, input: BlueprintInstantiationInput, key: unknown, caller: BlueprintCreationCaller) {
    // This check precedes even connection acquisition.
    if (typeof key !== 'string' || key.length < 16 || key.length > 128) throw new BlueprintError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header of 16..128 characters is required');
    requireBlueprintScope(caller, 'blueprints:use'); this.validateInput(input);
    if (!caller.actor.principalId || caller.taskActor.principalId !== caller.actor.principalId || caller.audit.principalId !== caller.actor.principalId) throw new BlueprintError(403, 'PRINCIPAL_REQUIRED', 'A single resolved caller is required');
    let admittedBlueprintId: string | undefined;
    // READ COMMITTED (owner ruling E679): the creator act takes FOR SHARE on the caller's
    // principal chain and re-reads it under those locks. Under a REPEATABLE READ snapshot
    // an asynchronous last-seen write to one of those rows is a 40001 refusal, and the
    // re-read would be stale. Every canonical writer here already runs this way when
    // called alone. The graph lock, the Blueprint row lock and the target row lock
    // serialize what the plan depends on; atomicity is the transaction's, not the snapshot's.
    return runCreationTransaction(pool, caller.taskActor, async transaction => {
      const client = transaction.client;
      const target = input.target.mode === 'existing-project' ? await this.target(input.target.project!, caller, client, true) : null;
      if (target) this.activeTarget(target);
      // Parent row lock serializes publish and retry-key contenders before
      // either can create rows; no process-local idempotency lock is used.
      const parent = await this.registry.resolve(identifier, caller, 'use', client, true);
      admittedBlueprintId = parent.id;
      const existing = (await client.query('SELECT * FROM blueprint_instantiation_requests WHERE caller=$1 AND blueprint_id=$2 AND idempotency_key=$3', [caller.actor.principalId,parent.id,key])).rows[0];
      const versionId = existing?.blueprint_version_id ?? parent.published_version_id;
      if (!versionId) this.requirePublished(undefined);
      const version = (await client.query('SELECT * FROM blueprint_versions WHERE id=$1 AND blueprint_id=$2', [versionId,parent.id])).rows[0];
      if (!version) return blueprintNotFound();
      const document = version.document as BlueprintDocument;
      // Runtime credential screening and defaults precede hash/substitution.
      const values = validateBlueprintValues(document, input.parameterValues, input.target.mode);
      const canonicalTarget = { mode: input.target.mode, ...(target ? { projectId: target.id } : {}) };
      const hash = blueprintRequestHash(version.id, canonicalTarget, values);
      if (existing) {
        if (hash !== existing.request_hash) throw new BlueprintError(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used with different input');
        const root = await this.target(existing.response_snapshot.projectId, caller, client, true);
        this.activeTarget(root);
        return existing.response_snapshot;
      }
      this.requirePublished(version);
      const allocatedProjectId = target?.id ?? uuidv4();
      const plan = await buildBlueprintPlan(document, values, this.registry.bodyConfiguration, this.context(caller, { ...canonicalTarget, projectId: allocatedProjectId }, client));
      enforceBlueprintPlan(plan);
      // The same descriptor validator as the manual task route runs before
      // any canonical object write, after invoke authority is admitted.
      const pendingSelectionsByTask = new Map<string, Array<{ role: NamingRole; serviceId: string }>>();
      for (const task of plan.tasks) {
        const queued: Array<{ role: NamingRole; serviceId: string }> = [];
        const checkBpNaming = async (role: NamingRole, serviceId: string): Promise<'allow' | 'on_approval'> => {
          const ev = await connectorSelectabilityService.evaluateNaming(client, {
            targetType: 'task',
            targetId: null,
            role,
            serviceId,
            actor: caller.actor,
            authMethod: caller.taskActor.authMethod,
            auditActor: caller.audit,
          });
          if (!ev.isConnector) return 'allow';
          if (ev.outcome === 'conceal_nonexistent') {
            throw new BlueprintError(422, 'BLUEPRINT_REFERENCE_UNRESOLVED', `Unresolved ${role} reference on task ${task.key}`);
          }
          if (ev.outcome === 'needs_approval') {
            queued.push({ role, serviceId: ev.service.id });
            return 'on_approval';
          }
          return 'allow';
        };
        if (task.executionProfile) {
          task.executionProfile = await validateConnectorProfile(task.executionProfile, caller.actor, await readExecutionChoicesEnforced(client));
          if ((await checkBpNaming('implementer', task.executionProfile.serviceId)) === 'on_approval') {
            task.executionProfile = null;
          }
        }
        if (task.roles?.shepherdPrincipalId) {
          const sSvc = await serviceIdForPrincipal(client, task.roles.shepherdPrincipalId);
          if (sSvc && (await checkBpNaming('shepherd', sSvc)) === 'on_approval') {
            task.roles.shepherdPrincipalId = null;
            task.__suppressInheritedShepherd = true;
          }
        }
        if (!task.isHumanGate && task.roles?.verifierPrincipalId) {
          const vSvc = await serviceIdForPrincipal(client, task.roles.verifierPrincipalId);
          if (vSvc && (await checkBpNaming('verifier', vSvc)) === 'on_approval') {
            task.roles.verifierPrincipalId = null;
            task.__suppressInheritedVerifier = true;
          }
        }
        if (task.roleProfiles && typeof task.roleProfiles === 'object') {
          for (const r of ['implementer', 'shepherd', 'verifier'] as const) {
            const rp = task.roleProfiles[r];
            if (rp?.serviceId && !queued.some((q) => q.role === r)) {
              if ((await checkBpNaming(r, String(rp.serviceId))) === 'on_approval') {
                task.roleProfiles[r] = { ...rp, serviceId: null, descriptorVersion: null, unitRef: null, options: {}, parameters: null };
              }
            }
          }
        }
        if (queued.length > 0) pendingSelectionsByTask.set(task.key, queued);
      }
      const created: { projectId: string; phases: Record<string,string>; tasks: Record<string,string>; reports: Record<string,string> } = {
        projectId: target?.id ?? '', phases: {}, tasks: {}, reports: {},
      };
      if (plan.project) {
        const project = await projectService.create({ name: plan.project.name, description: plan.project.description, goal: plan.project.goal },
          { authorization: caller.actor, principalId: caller.actor.principalId, authMethod: caller.taskActor.authMethod, scopes: caller.actor.scopes, audit: caller.audit }, transaction, allocatedProjectId);
        created.projectId = project.id;
      }
      for (const phase of plan.phases) {
        created.phases[phase.key] = (await phaseService.create({ projectId: created.projectId, name: phase.name, goal: phase.goal, position: phase.position, status: phase.status }, transaction)).id;
      }
      // E1190 S3 (delta v2 C7): the create's warnings reach the instantiation result.
      const createReceipt: CreateTaskReceipt = { warnings: [] };
      // Runner identity S1 (design v0.2 A-1 row 6): the instance id is allocated before the steps are
      // created, so a step created armed records the instantiation that started it (basis blueprint).
      const instantiationId = uuidv4();
      const profileWarnings: Array<Record<string, unknown>> = [];
      const projectTarget: AuthorizedProjectTarget = async (projectIdentifier, queryable) => {
        if (projectIdentifier !== created.projectId) return null;
        const allowed = await authorizationRepository.authorizedIds(caller.actor, 'project', [created.projectId], 'read', queryable);
        return allowed.has(created.projectId) ? created.projectId : null;
      };
      for (const task of plan.tasks) {
        const sanitizedRoleProfiles = task.roleProfiles ?? undefined;
        const createdTask = await taskManagerDB.createTask({ title: task.title, description: task.description,
          definitionOfDone: task.definitionOfDone, successCriteria: task.successCriteria, notes: task.notes, constraints: task.constraints, status: task.status ?? 'todo', priority: task.priority ?? 'normal',
          project: created.projectId, phaseId: task.phaseId ?? created.phases[task.phaseKey] ?? null, autoStart: Boolean(task.defaults?.autoStart),
          tags: task.tags ?? [], thinking: task.thinking ?? task.defaults?.effort, model: task.defaults?.model, maxRetries: task.defaults?.maxRetries,
          ...(task.defaults?.maxRunRetries !== undefined ? { maxRunRetries: task.defaults.maxRunRetries } : {}),
          creatorSource: 'blueprint',
          ...(task.roles?.shepherdPrincipalId ? { shepherdPrincipalId: task.roles.shepherdPrincipalId } : {}),
          ...(task.roles?.accountOwnerPrincipalId ? { accountOwnerPrincipalId: task.roles.accountOwnerPrincipalId } : {}),
          ...(task.roles?.intendedAssigneePrincipalId ? { intendedAssigneePrincipalId: task.roles.intendedAssigneePrincipalId } : {}),
          // E1113 Cond 5: Blueprint tasks[].roles.verifier follows Q2(b) default-only rule via createTask.
          ...(!task.isHumanGate && task.roles?.verifierPrincipalId ? { verifierPrincipalId: task.roles.verifierPrincipalId } : {}),
          ...(sanitizedRoleProfiles ? { roleProfiles: sanitizedRoleProfiles } : {}),
          personalityId: task.personalityId, // Execution defaults are staged; setup is a separate explicit act.
          // Section 6.8 (E462 S4b): decided in the create's transaction for this caller.
          ...(task.verificationNone ? { verificationNone: true } : {}),
          subtasks: (task.subtasks || []).map((subtask: Row, index: number) => ({ text: subtask.text, completed: false, status: 'empty', index })),
        } as any, caller.taskActor, projectTarget, transaction, createReceipt,
        // E1190 S3 (delta v2 D3): a human gate's Verifier is a person assigned below.
        {
          ...(task.isHumanGate && task.roles?.verifierPrincipalId ? { skipInheritedVerifierConnector: true as const } : {}),
          ...(task.__suppressInheritedShepherd ? { suppressInheritedShepherd: true as const } : {}),
          ...(task.__suppressInheritedVerifier ? { suppressInheritedVerifier: true as const } : {}),
          blueprintInstantiationId: instantiationId,
        });
        created.tasks[task.key] = createdTask.id;
        for (const pending of pendingSelectionsByTask.get(task.key) ?? []) {
          const approvalId = await connectorSelectabilityService.fileSelectionProposalInTx(client, {
            targetType: 'task',
            targetId: createdTask.id,
            role: pending.role,
            serviceId: pending.serviceId,
            beforeServiceId: null,
            requesterPrincipalId: caller.actor.principalId!,
            requestingCredentialId: caller.taskActor.credentialId ?? null,
            authMethod: caller.taskActor.authMethod,
            actor: caller.audit,
          });
          (created as any).pendingApprovals = [...((created as any).pendingApprovals ?? []), {
            taskId: createdTask.id,
            localKey: task.key,
            role: pending.role,
            approvalId,
          }];
        }
        for (const warning of createReceipt.warnings.splice(0)) {
          if (warning.code === 'DEFAULT_VERIFIER_PROFILE_MISMATCH') profileWarnings.push({ ...warning, taskKey: task.key });
        }
      }
      for (const edge of plan.dependencies) await taskManagerDB.addDependency(created.tasks[edge.task], created.tasks[edge.dependsOn], caller.taskActor, transaction);
      for (const task of plan.tasks) {
        const assignments = task.isHumanGate && task.roles.verifierPrincipalId
          ? { verifierPrincipalId: task.roles.verifierPrincipalId }
          : {};
        if (Object.keys(assignments).length) {
          const outcome = await taskManagerDB.assignTaskRoles(created.tasks[task.key], assignments, caller.audit, transaction, caller.actor);
          if (outcome !== 'updated') throw new BlueprintError(422, 'BLUEPRINT_ROLE_ASSIGNMENT_REFUSED', 'Task role assignment could not be completed');
        }
        for (const reference of task.references || []) await taskElementService.createReference(created.tasks[task.key],
          { kind: ['skill','report'].includes(reference.kind) || reference.kind.startsWith('plugin:') ? reference.kind : 'reference',
            ...((reference.kind === 'plugin' || reference.kind.startsWith('plugin:')) ? { targetUri: `urn:relayhall:${reference.kind}:${reference.name}` } : { targetId: reference.id }), label: reference.name,
            metadata: { capabilityKind: reference.kind, ...(reference.serviceName ? {service:reference.serviceName} : {}), version: reference.version ?? null } },
          { principalId: caller.actor.principalId!, handle: caller.actor.handle, authorization: caller.actor }, transaction);
      }
      for (const report of plan.reports) {
        created.reports[report.key] = (await reportManager.create({ title: report.title, summary: report.summary, content: report.content,
          tags: report.tags ?? [], project_id: created.projectId, task_ids: report.tasks.map((key: string) => created.tasks[key]),
          author: caller.actor.handle, author_actor_id: caller.actor.handle, author_principal_id: caller.actor.principalId }, transaction)).id;
        // Card f3322b25 (E767, design section 2.1 W7): a Report this call
        // created, on Tasks this call created, is exempt from the door's
        // standing checks (the caller is their author) but still writes the
        // live row I2 requires.
        for (const taskKey of new Set<string>(report.tasks)) {
          await taskReportLinkService.writeLink(transaction.client, { id: created.tasks[taskKey], project_id: created.projectId, owner_principal_id: null },
            created.reports[report.key], { principalId: caller.actor.principalId!, handle: caller.actor.handle, authorization: caller.actor }, 'blueprint', false);
        }
      }
      await blueprintProvenanceService.stamp(transaction, { key: parent.key, version: version.version,
        contentSha256: version.content_sha256, identitySha256: version.identity_sha256, instantiationId },
      { project: plan.project ? created.projectId : undefined, phases: Object.values(created.phases), tasks: Object.values(created.tasks), reports: Object.values(created.reports) });
      const executionDefaults = plan.tasks.filter(task => task.executionProfile).map(task => ({
        taskId: created.tasks[task.key], localKey: task.key, projectId: created.projectId,
        phaseId: task.phaseId ?? created.phases[task.phaseKey] ?? null,
        executionProfile: task.executionProfile,
        ...(task._unitInputSources ? { unitInputSources: task._unitInputSources } : {}),
      }));
      const quotaSuggestion = blueprintQuotaSuggestion(document);
      const response = { status: 201, instantiationId, ...created, blueprint: { key: parent.key, version: version.version },
        executionSetup: { required: executionDefaults.length > 0, taskCount: executionDefaults.length },
        warnings: [...plan.references.filter(reference => reference.outcome === 'missing-optional'), ...(plan.warnings ?? []), ...profileWarnings],
        // F7-QUOTA C4: a 1.3 document's role-profile quota suggestion, kept on the receipt so setup reads it
        // as instance data. Only a pre-fill; absent for an older document, so those receipts are unchanged.
        ...(Object.keys(quotaSuggestion).length > 0 ? { quotaSuggestion } : {}) };
      const projection = Object.fromEntries(document.parameters.map(parameter => [parameter.key, { type: parameter.type, sha256: blueprintDigest(values[parameter.key] ?? null) }]));
      await client.query(`INSERT INTO blueprint_instantiations(id,blueprint_id,blueprint_version_id,root_project_id,actor_principal_id,parameter_values,parameter_projection,reference_outcomes,response_snapshot,execution_defaults)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [instantiationId,parent.id,version.id,created.projectId,caller.actor.principalId,values,projection,JSON.stringify(plan.references),response,JSON.stringify(executionDefaults)]);
      await client.query(`INSERT INTO blueprint_instantiation_requests(caller,blueprint_id,idempotency_key,blueprint_version_id,request_hash,response_snapshot,instantiation_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [caller.actor.principalId,parent.id,key,version.id,hash,response,instantiationId]);
      await auditService.record({ action: 'blueprint.instantiate', actor: caller.audit, resourceType: 'blueprint', resourceId: parent.id,
        metadata: { version: version.version, instantiationId, counts: plan.counts } }, client);
      return response;
    }, 'blueprint', { dependencyGraphWrite: true, isolation: 'read-committed' }).catch(async error => {
      // This diagnostic survives the rolled-back creation transaction. It
      // carries no supplied values, partial object IDs or elevated identity.
      if (admittedBlueprintId && error instanceof BlueprintError && error.code === 'BLUEPRINT_AUTHORITY_REQUIRED') {
        await auditService.record({ action: 'blueprint.instantiate_refused', outcome: 'denied', actor: caller.audit,
          resourceType: 'blueprint', resourceId: admittedBlueprintId,
          metadata: { reason: 'missing-authority', createdIds: [] } });
      }
      throw error;
    });
  }
}

