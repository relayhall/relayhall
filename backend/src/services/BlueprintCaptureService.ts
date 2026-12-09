import { randomUUID } from 'crypto';
import { pool } from '../db/connection';
import { authorizationRepository } from './AuthorizationRepository';
import { BlueprintRegistryService, requireBlueprintScope, type BlueprintReader } from './BlueprintRegistryService';
import { taskManagerDB } from './TaskManagerDB';
import {
  BLUEPRINT_FORBIDDEN_LITERAL_SHAPES,
  BLUEPRINT_SCHEMA,
  BLUEPRINT_SCHEMA_V1_1,
  BLUEPRINT_SCHEMA_V1_2,
  BlueprintError,
  blueprintDigest,
  currentBlueprintLimits,
  type BlueprintDocument,
} from '../utils/blueprintDocument';
import type { ServiceDescriptor, UnitRole } from '../utils/serviceDescriptor';
import { blueprintReferenceRegistry } from './BlueprintReferenceRegistry';

const unavailable = (): never => { throw new BlueprintError(404, 'BLUEPRINT_CAPTURE_NOT_FOUND', 'The Phase and its complete readable work are unavailable'); };
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Capture is a caller-filtered snapshot. A restricted member refuses the whole
 * capture: returning only visible members would silently change the workflow. */
export class BlueprintCaptureService {
  constructor(private readonly registry: BlueprintRegistryService) {}
  async capture(caller: BlueprintReader, input: { phaseId: string; projectId?: string; name?: string; key?: string }) {
    requireBlueprintScope(caller, 'blueprints:write');
    if (!caller.actor.principalId) {
      throw new BlueprintError(403, 'PRINCIPAL_REQUIRED', 'A resolved Principal is required');
    }
    if (!input || typeof input.phaseId !== 'string' || !UUID.test(input.phaseId)
      || input.projectId !== undefined && (typeof input.projectId !== 'string' || !UUID.test(input.projectId))
      || input.name !== undefined && typeof input.name !== 'string' || input.key !== undefined && typeof input.key !== 'string') {
      throw new BlueprintError(422, 'BLUEPRINT_CAPTURE_INPUT_INVALID', 'Select a Phase and provide a text name/key');
    }
    const client = await pool.connect();
    let document: BlueprintDocument;
    const omittedUnitInputs: Array<{
      taskKey: string;
      role: UnitRole;
      unitRef: string;
      key: string;
      type: string;
      label?: string;
    }> = [];
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const scope = authorizationRepository.listScope(caller.actor, 'phase', 'read');
      const condition = scope.render(2);
      const phase = (await client.query(`SELECT ph.* FROM ${scope.from} WHERE ph.id=$1 AND ${condition.sql}`,
        [input.phaseId, ...condition.params])).rows[0];
      if (!phase || input.projectId && phase.project_id !== input.projectId) return unavailable();
      if (!(await authorizationRepository.authorizedIds(caller.actor, 'project', [phase.project_id], 'read', client)).has(phase.project_id)) return unavailable();
      const project = (await client.query('SELECT name,description,goal FROM projects WHERE id=$1', [phase.project_id])).rows[0];
      const rows = (await client.query('SELECT id FROM tasks WHERE phase_id=$1 ORDER BY created_at,id LIMIT $2',
        [phase.id, currentBlueprintLimits().tasks + 1])).rows;
      if (rows.length > currentBlueprintLimits().tasks) throw new BlueprintError(422, 'BLUEPRINT_CAPTURE_TOO_LARGE', 'The Phase exceeds the Blueprint Task limit');
      const ids = rows.map(row => row.id);
      const readable = await authorizationRepository.authorizedIds(caller.actor, 'task', ids, 'read', client);
      if (readable.size !== ids.length) return unavailable();
      const keys = new Map<string, string>(ids.map((id, index) => [id, 'task-' + (index + 1)]));
      const name = input.name?.trim() || phase.name;
      document = {
        schemaVersion: BLUEPRINT_SCHEMA,
        blueprint: { key: input.key || 'captured-' + randomUUID().replace(/-/g, '').slice(0, 12), name,
          version: 1, summary: '', description: '', tags: [], provenance: caller.actor.role === 'agent' ? 'agent-drafted' : 'human-authored' },
        parameters: [{ key: 'project_name', label: 'New Project name', promptText: 'New Project name', type: 'string', required: true }],
        references: [], target: { mode: 'new-project', allowExisting: true, project: { name: '{{project_name}}',
          ...(project.description ? { description: project.description } : {}), ...(project.goal ? { goal: project.goal } : {}) } },
        phases: [{ key: 'phase-1', name: phase.name, ...(phase.goal ? { goal: phase.goal } : {}), position: 0, status: 'todo' }],
        tasks: [], humanGates: [], dependencies: [], reports: [],
      };
      const descriptorCache = new Map<string, ServiceDescriptor>();
      let needsV1_1 = false;
      let needsV1_2 = false;
      let unitInputParamSeq = 0;
      const CREDENTIAL_WORD = /(?:password|secret|token|api[ _-]?key|private[ _-]?key|credential|passphrase)/i;
      const captureUnitInputs = (
        descriptor: ServiceDescriptor | undefined,
        unitRef: string | undefined,
        role: UnitRole,
        taskKey: string,
      ): Record<string, string> | undefined => {
        if (!descriptor || !unitRef) return undefined;
        const unit = (descriptor.units ?? []).find((u) => u.unitRef === unitRef);
        if (!unit || !unit.inputs || unit.inputs.length === 0) return undefined;
        const capturedInputs: Record<string, string> = {};
        const usedKeys = new Set<string>(document.parameters.map((p) => String(p.key)));
        for (const decl of unit.inputs) {
          if (decl.type !== 'string') {
            omittedUnitInputs.push({
              taskKey,
              role,
              unitRef,
              key: decl.key,
              type: decl.type,
              ...(decl.label ? { label: decl.label } : {}),
            });
            continue;
          }
          if (document.parameters.length >= currentBlueprintLimits().parameters) continue;
          unitInputParamSeq += 1;
          const rawCandidate = `${taskKey}_${role}_${decl.key}`.toLowerCase().replace(/[^a-z0-9_]/g, '_');
          let paramKey = /^[a-z][a-z0-9_]{0,63}$/.test(rawCandidate) && !CREDENTIAL_WORD.test(rawCandidate)
            ? rawCandidate
            : `unit_input_${unitInputParamSeq}`;
          while (usedKeys.has(paramKey)) {
            unitInputParamSeq += 1;
            paramKey = `unit_input_${unitInputParamSeq}`;
          }
          usedKeys.add(paramKey);
          const isPortableLabel = (value: unknown): value is string =>
            typeof value === 'string'
            && value.length > 0
            && value.length <= 1000
            && !CREDENTIAL_WORD.test(value)
            && !/\{\{|\}\}/.test(value)
            && !Object.values(BLUEPRINT_FORBIDDEN_LITERAL_SHAPES).some((pattern) => pattern.test(value));
          const safeLabel = isPortableLabel(decl.label)
            ? decl.label
            : `Unit input ${unitInputParamSeq}`;
          const safePrompt = isPortableLabel(decl.help)
            ? decl.help
            : `Value for ${safeLabel}`;
          document.parameters.push({
            key: paramKey,
            label: safeLabel,
            promptText: safePrompt,
            type: 'string',
            required: true,
          });
          capturedInputs[decl.key] = `{{${paramKey}}}`;
        }
        return Object.keys(capturedInputs).length > 0 ? capturedInputs : undefined;
      };
      const addReference = async (kind: string, id: string, taskKey: string, service?: string, descriptorVersion?: number) => {
        const reference = await blueprintReferenceRegistry.capture(kind, id, caller, client, service);
        if (kind==='service' && descriptorVersion !== undefined) {
          const pinned=(await client.query('SELECT version,descriptor FROM service_descriptor_versions WHERE service_id=$1 AND version=$2 AND retired_at IS NULL',[id,descriptorVersion])).rows[0];
          if (!pinned) throw new BlueprintError(422,'BLUEPRINT_CAPTURE_REFERENCE_UNAVAILABLE','The Task Connector descriptor pin is unavailable','executionProfile');
          reference.minVersion=pinned.version;reference.descriptor=pinned.descriptor;
          descriptorCache.set(`${id}:${pinned.version}`, pinned.descriptor as ServiceDescriptor);
        }
        const prior = document.references.find(row => row.kind === reference.kind && row.name === reference.name && row.service === reference.service);
        if (prior && (prior.minVersion!==reference.minVersion || blueprintDigest(prior.descriptor ?? null)!==blueprintDigest(reference.descriptor ?? null))) {
          throw new BlueprintError(422,'BLUEPRINT_CAPTURE_REFERENCE_CONFLICT','Tasks require different versions of the same portable function; align their pins before capture','references');
        }
        if (prior) prior.usedBy = [...new Set([...(prior.usedBy || []), taskKey])];
        else document.references.push({ ...reference, requirement: 'required', usedBy: [taskKey] });
        return reference.name as string;
      };
      for (const id of ids) {
        const task = await taskManagerDB.getTask(id, client);
        if (!task) return unavailable();
        const key = keys.get(id)!;
        const captured: Record<string, any> = { key, title: task.title, phase: 'phase-1', status: 'todo',
          description: task.description, priority: task.priority, tags: task.tags,
          subtasks: task.subtasks.map(subtask => ({ text: subtask.text })), references: [] };
        for (const field of ['definitionOfDone', 'successCriteria', 'constraints', 'thinking', 'notes'] as const) {
          if (task[field] !== undefined && task[field] !== null) captured[field] = task[field];
        }
        captured.defaults = {};
        if (task.model) captured.defaults.model = task.model;
        if (task.maxRetries !== undefined) captured.defaults.maxRetries = task.maxRetries;
        if (task.personalityId) captured.defaults.personality = await addReference('personality', task.personalityId, key);
        for (const [role, principal] of [['shepherd', task.shepherdPrincipalId], ['verifier', task.verifierPrincipalId]]) {
          if (principal) {
            const name = await addReference('principal', principal, key);
            captured.roles = { ...captured.roles, [role!]: name };
          }
        }
        if (task.executionProfile) {
          const service = await addReference('service', task.executionProfile.serviceId, key, undefined, task.executionProfile.descriptorVersion);
          const rawEpUnitRef = (task.executionProfile as { unitRef?: unknown }).unitRef;
          const epUnitRef = typeof rawEpUnitRef === 'string' && rawEpUnitRef
            ? rawEpUnitRef
            : undefined;
          const pinnedDesc = descriptorCache.get(`${task.executionProfile.serviceId}:${task.executionProfile.descriptorVersion}`);
          const unitInputs = captureUnitInputs(pinnedDesc, epUnitRef, 'implementer', key);
          if (epUnitRef || unitInputs) needsV1_2 = true;
          captured.defaults.executionProfile = {
            service,
            ...(epUnitRef ? { unitRef: epUnitRef } : {}),
            ...(unitInputs ? { unitInputs } : {}),
            options: task.executionProfile.options,
            ...(task.executionProfile.parameters ? { parameters: task.executionProfile.parameters } : {}),
          };
        }
        if (task.roleProfiles) {
          for (const rpRole of ['shepherd', 'verifier'] as const) {
            const rp = task.roleProfiles[rpRole];
            if (!rp || (!rp.serviceId && !rp.unitRef)) continue;
            needsV1_1 = true;
            const rpServiceName = rp.serviceId
              ? await addReference('service', rp.serviceId, key, undefined, rp.descriptorVersion ?? undefined)
              : undefined;
            const rpDesc = rp.serviceId && rp.descriptorVersion != null
              ? descriptorCache.get(`${rp.serviceId}:${rp.descriptorVersion}`)
              : undefined;
            const rpUnitRef = typeof rp.unitRef === 'string' && rp.unitRef ? rp.unitRef : undefined;
            const rpUnitInputs = captureUnitInputs(rpDesc, rpUnitRef, rpRole, key);
            if (rpUnitRef || rpUnitInputs) needsV1_2 = true;
            const rpEntry: Record<string, any> = {
              ...(rpServiceName ? { service: rpServiceName } : {}),
              ...(rpUnitRef ? { unitRef: rpUnitRef } : {}),
              ...(rpUnitInputs ? { unitInputs: rpUnitInputs } : {}),
              ...(rp.model ? { model: rp.model } : {}),
              ...(rp.effort ? { effort: rp.effort } : {}),
              ...(rpServiceName && ((rp.options && Object.keys(rp.options).length > 0) || rpUnitRef || rpUnitInputs)
                ? {
                    executionProfile: {
                      service: rpServiceName,
                      ...(rpUnitRef ? { unitRef: rpUnitRef } : {}),
                      ...(rpUnitInputs ? { unitInputs: rpUnitInputs } : {}),
                      options: rp.options ?? {},
                      ...(rp.parameters ? { parameters: rp.parameters } : {}),
                    },
                  }
                : {}),
            };
            if (Object.keys(rpEntry).length > 0) {
              captured.roleProfiles = { ...(captured.roleProfiles ?? {}), [rpRole]: rpEntry };
            }
          }
        }
        if (task.legacyExecutionProfile) throw new BlueprintError(422, 'BLUEPRINT_CAPTURE_UNSUPPORTED', 'Replace the legacy execution profile before capture', 'executionProfile');
        for (const dependency of task.dependsOn || []) if (keys.has(dependency)) document.dependencies.push({ task: key, dependsOn: keys.get(dependency)! });
        const references = (await client.query('SELECT kind,target_id,target_uri,label,metadata FROM task_references WHERE task_id=$1 ORDER BY id', [id])).rows;
        for (const reference of references) {
          if (reference.kind === 'session' || reference.kind === 'knowledge-document') continue; // Session state and knowledge documents are deliberately never portable.
          if (reference.kind === 'task' && keys.has(reference.target_id)) continue;
          const kind = reference.metadata?.capabilityKind || reference.kind;
          captured.references.push(await addReference(kind, kind==='tool' ? reference.metadata?.toolName || reference.label : reference.target_id || reference.target_uri, key, reference.metadata?.service || (kind==='tool' ? reference.target_id : undefined)));
        }
        for (const link of task.links || []) {
          if (link.type === 'session') continue;
          const match = /^(?:\/dashboard)?\/reports\/([0-9a-f-]{36})$/i.exec(link.url);
          if (link.type === 'report' && match) captured.references.push(await addReference('report', match[1], key));
          else throw new BlueprintError(422, 'BLUEPRINT_CAPTURE_UNSUPPORTED', 'Convert the Task link to a named registry reference before capture', 'links');
        }
        captured.references = [...new Set(captured.references)];
        document.tasks.push(captured);
      }
      // Bound proof evidence belongs to references, never raw runtime rows.
      for (const reference of document.references) if (reference.descriptor) {
        reference.descriptorSha256 = blueprintDigest(reference.descriptor); delete reference.descriptor;
      }
      if (needsV1_2) document.schemaVersion = BLUEPRINT_SCHEMA_V1_2;
      else if (needsV1_1) document.schemaVersion = BLUEPRINT_SCHEMA_V1_1;
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
    const saved = await this.registry.save(caller, document!);
    return omittedUnitInputs.length > 0 ? { ...saved, omittedUnitInputs } : saved;
  }
}
