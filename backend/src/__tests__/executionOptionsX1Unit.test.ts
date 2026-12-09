/**
 * Execution Options v3.8 Slice X1 — unit tests & §4.1 writer census.
 *
 * Covers:
 *   - Q10a switch: no compile-time constant any more (card ad038133 round 2, B5 / design C4); the
 *     database row is the one source, threaded as a required parameter (census below).
 *   - §3.2 convention (`model` & `effort` only, NEVER `reasoningEffort`; unit overrides Connector).
 *   - §4.2 effective values & never filling descriptor defaults into stored/effective fields.
 *   - §4.3 board effort estimate bounded to Connector's offered efforts (none if none offered).
 *   - §4.1 block -> run field copy, sent-vs-held rule (§18 row 12), and conflict warnings.
 *   - §4.4 / §3.5 / §8.2 keep-or-clear on Connector change (personality ALWAYS kept; Warrant -> Auto).
 *   - §4.1 writer census over all `backend/src/services/` & `backend/src/routes/` writers of
 *     `tasks.model`, `tasks.thinking_budget`, `tasks.execution_profile`, `task_role_profiles`,
 *     and `scope_default_role_profiles`.
 */
import fs from 'fs';
import path from 'path';
import * as executionOptionsPolicyModule from '../utils/executionOptionsPolicy';
import {
  computeEffectiveRoleExecution,
  estimateEffortForConnector,
  inspectDescriptorConvention,
  readExecutionChoicesEnforced,
  reconcileOnConnectorChange,
  resolveBlockAndRunFieldCopy,
} from '../utils/executionOptionsPolicy';
import { validateConnectorProfile, ProfileValidationError } from '../utils/executionProfile';
import type { ServiceDescriptor } from '../utils/serviceDescriptor';

const CONVENTION_DESCRIPTOR: ServiceDescriptor = {
  options: [
    {
      key: 'model',
      type: 'enum',
      default: 'gpt-5',
      values: [{ value: 'gpt-5' }, { value: 'claude-sonnet-4' }],
    },
    {
      key: 'effort',
      type: 'enum',
      default: 'medium',
      values: [{ value: 'medium' }, { value: 'high' }],
    },
    {
      key: 'sandbox',
      type: 'enum',
      default: 'read-only',
      values: [{ value: 'read-only' }, { value: 'workspace-write' }],
    },
    {
      key: 'verbose',
      type: 'boolean',
    },
  ],
  units: [
    {
      unitRef: 'unit-override',
      title: 'Override Unit',
      kind: 'workflow',
      roles: ['implementer'],
      inputs: [
        {
          key: 'model',
          type: 'enum',
          values: [{ value: 'unit-only-model' }],
        },
        {
          key: 'effort',
          type: 'enum',
          values: [{ value: 'xhigh' }],
        },
      ],
    },
    {
      unitRef: 'verifier-only',
      title: 'Verifier Unit',
      kind: 'workflow',
      roles: ['verifier'],
    },
  ],
};

const NON_CONVENTION_DESCRIPTOR: ServiceDescriptor = {
  options: [
    {
      key: 'reasoningEffort',
      type: 'enum',
      values: [{ value: 'low' }, { value: 'high' }],
    },
  ],
};

describe('Execution Options v3.8 X1 — policy & unit invariants', () => {
  // Repaired by name (card ad038133 round 2, B5 / design C4). Was: 'Q10a: EXECUTION_CHOICES_ENFORCED is a
  // compile-time false constant regardless of env'. Reason: X3 shipped the owner's database toggle, and a
  // constant meant switching it on refused nothing. Kept: the switch never reads process.env.
  it('Q10a: the switch is the database row (no compile-time constant), never process.env', async () => {
    expect((executionOptionsPolicyModule as Record<string, unknown>).EXECUTION_CHOICES_ENFORCED).toBeUndefined();
    expect((executionOptionsPolicyModule as Record<string, unknown>).isExecutionChoicesEnforced).toBeUndefined();
    expect((executionOptionsPolicyModule as Record<string, unknown>).isExecutionChoicesEnforcedAsync).toBeUndefined();
    const prev = process.env.EXECUTION_CHOICES_ENFORCED;
    process.env.EXECUTION_CHOICES_ENFORCED = 'true';
    try {
      const row = (enforced: boolean) => ({
        query: async () => ({ rows: [{ execution_choices_enforced: enforced, updated_by_principal_id: null, updated_at: null }] }),
      });
      expect(await readExecutionChoicesEnforced(row(false) as any)).toBe(false);
      expect(await readExecutionChoicesEnforced(row(true) as any)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.EXECUTION_CHOICES_ENFORCED;
      else process.env.EXECUTION_CHOICES_ENFORCED = prev;
    }
  });

  it('ad038133 B5 / C4: validateScalarAgainst honours the flag it is given (OFF keeps a not-offered model/effort, ON refuses it by name)', async () => {
    const { normalizeConnectorProfileOptions } = await import('../utils/executionProfile');
    const off = normalizeConnectorProfileOptions({ options: { model: 'not-offered', effort: 'not-offered' } }, 'svc-1', 1, CONVENTION_DESCRIPTOR, { executionChoicesEnforced: false });
    expect(off.options).toMatchObject({ model: 'not-offered', effort: 'not-offered' });
    expect(() => normalizeConnectorProfileOptions({ options: { model: 'not-offered' } }, 'svc-1', 1, CONVENTION_DESCRIPTOR, { executionChoicesEnforced: true }))
      .toThrow(expect.objectContaining({ status: 422, code: 'MODEL_NOT_OFFERED' }));
    expect(() => normalizeConnectorProfileOptions({ options: { effort: 'not-offered' } }, 'svc-1', 1, CONVENTION_DESCRIPTOR, { executionChoicesEnforced: true }))
      .toThrow(expect.objectContaining({ status: 422, code: 'EFFORT_NOT_OFFERED' }));
    // An offered value passes either way.
    expect(normalizeConnectorProfileOptions({ options: { model: 'gpt-5' } }, 'svc-1', 1, CONVENTION_DESCRIPTOR, { executionChoicesEnforced: true }).options.model).toBe('gpt-5');
  });

  it('ad038133 B5 / C4 census: every caller of the switch-governed checks passes the flag from a database read, never a literal; one reader of the switch remains', () => {
    const srcRoot = path.resolve(__dirname, '..');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === '__tests__' || ent.name === 'migrations' || ent.name === 'node_modules') continue;
          walk(p);
        } else if (ent.name.endsWith('.ts')) files.push(p);
      }
    };
    walk(srcRoot);
    const GOVERNED = ['validateConnectorProfile', 'normalizeConnectorProfileOptions', 'validateEntryMap', 'validateScalarAgainst', 'recordExecutionChoiceWouldRefuseAudit'];
    const DB_READ = /readExecutionChoicesEnforced\((client|pool|q|queryable)\)|context\.executionChoicesEnforced\(\)/;
    const PASS_THROUGH = /(^|[\s,(])(normOpts\.)?executionChoicesEnforced\s*(,|$)/;
    const calls: Array<{ file: string; fn: string; line: number; ok: boolean; args: string }> = [];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      for (const fn of GOVERNED) {
        const re = new RegExp(`(?<![\\w.])(function\\s+)?${fn}\\(`, 'g');
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null) {
          if (m[1]) continue; // the declaration itself
          let depth = 1;
          let i = m.index + m[0].length;
          for (; i < src.length && depth > 0; i += 1) {
            if (src[i] === '(') depth += 1;
            else if (src[i] === ')') depth -= 1;
          }
          const args = src.slice(m.index + m[0].length, i - 1);
          const rel = path.relative(srcRoot, file).replace(/\\/g, '/');
          const literal = /executionChoicesEnforced\s*:\s*(true|false)\b/.test(args);
          const fromDb = DB_READ.test(args);
          const passThrough = rel === 'utils/executionProfile.ts' && PASS_THROUGH.test(args);
          calls.push({ file: rel, fn, line: src.slice(0, m.index).split('\n').length, ok: !literal && (fromDb || passThrough), args: args.slice(0, 160) });
        }
      }
    }
    // The callers C4 names at df6a1231 are all still here (so this census cannot pass vacuously).
    const named = new Set(calls.map((c) => `${c.file}:${c.fn}`));
    for (const expected of [
      'routes/tasks.ts:validateConnectorProfile',
      'services/BlueprintInstantiationService.ts:validateConnectorProfile',
      'services/BlueprintSetupService.ts:validateConnectorProfile',
      'services/VerifierProfileConnector.ts:validateConnectorProfile',
      'services/TaskRoleProfileService.ts:validateConnectorProfile',
      'services/BlueprintPlanService.ts:normalizeConnectorProfileOptions',
      'services/TaskExecutionChangeTargets.ts:normalizeConnectorProfileOptions',
      'services/TaskRoleProfileService.ts:normalizeConnectorProfileOptions',
      'utils/executionProfile.ts:normalizeConnectorProfileOptions',
      'utils/executionProfile.ts:validateEntryMap',
      'utils/executionProfile.ts:validateScalarAgainst',
      'services/TaskManagerDB.ts:recordExecutionChoiceWouldRefuseAudit',
      'services/TaskRoleProfileService.ts:recordExecutionChoiceWouldRefuseAudit',
    ]) {
      expect(named.has(expected)).toBe(true);
    }
    expect(calls.length).toBeGreaterThanOrEqual(18);
    expect(calls.filter((c) => !c.ok)).toEqual([]);

    // One reader: the settings service's isEnforced is called from readExecutionChoicesEnforced only.
    const readers: string[] = [];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const n = (src.match(/executionChoicesSettingsService\.isEnforced\(/g) ?? []).length;
      for (let k = 0; k < n; k += 1) readers.push(path.relative(srcRoot, file).replace(/\\/g, '/'));
    }
    expect(readers).toEqual(['utils/executionOptionsPolicy.ts']);
    const policySrc = fs.readFileSync(path.join(srcRoot, 'utils', 'executionOptionsPolicy.ts'), 'utf8');
    expect(policySrc).not.toMatch(/EXECUTION_CHOICES_ENFORCED\s*=/);
  });

  it('§3.2 & §18 rows 1,3: convention recognizes model & effort only, unit wins, reasoningEffort ignored', () => {
    const connConv = inspectDescriptorConvention(CONVENTION_DESCRIPTOR);
    expect(connConv.followsModelConvention).toBe(true);
    expect(connConv.followsEffortConvention).toBe(true);
    expect(connConv.offeredModels).toEqual(['gpt-5', 'claude-sonnet-4']);
    expect(connConv.offeredEfforts).toEqual(['medium', 'high']);

    const unitConv = inspectDescriptorConvention(CONVENTION_DESCRIPTOR, 'unit-override');
    expect(unitConv.modelSource).toBe('unit');
    expect(unitConv.effortSource).toBe('unit');
    expect(unitConv.offeredModels).toEqual(['unit-only-model']);
    expect(unitConv.offeredEfforts).toEqual(['xhigh']);

    const nonConv = inspectDescriptorConvention(NON_CONVENTION_DESCRIPTOR);
    expect(nonConv.followsModelConvention).toBe(false);
    expect(nonConv.followsEffortConvention).toBe(false);
    expect(nonConv.offeredModels).toBeNull();
    expect(nonConv.offeredEfforts).toBeNull();

    // Non-enum model/effort in stored descriptor does not follow convention (§18 row 3).
    const stringModelDesc: ServiceDescriptor = {
      options: [{ key: 'model', type: 'string' }, { key: 'effort', type: 'string' }],
    };
    const stringConv = inspectDescriptorConvention(stringModelDesc);
    expect(stringConv.followsModelConvention).toBe(false);
    expect(stringConv.followsEffortConvention).toBe(false);
  });

  it('§4.2 & §5.3: effective values filter unoffered choices without filling defaults; Person holder reads empty', () => {
    // Unoffered model & effort read effective null; offered option stays; defaults never injected.
    const eff = computeEffectiveRoleExecution({
      role: 'implementer',
      hasConnector: true,
      isPersonHolder: false,
      descriptor: CONVENTION_DESCRIPTOR,
      heldModel: 'retired-model',
      heldEffort: 'low',
      heldOptions: { sandbox: 'workspace-write', surprise: 'stale' },
      heldParameters: null,
    });
    expect(eff.model).toBeNull();
    expect(eff.effort).toBeNull();
    expect(eff.options).toEqual({ sandbox: 'workspace-write' });

    // No held values -> never injects descriptor defaults ('gpt-5', 'medium', 'read-only').
    const emptyEff = computeEffectiveRoleExecution({
      role: 'implementer',
      hasConnector: true,
      isPersonHolder: false,
      descriptor: CONVENTION_DESCRIPTOR,
      heldModel: null,
      heldEffort: null,
      heldOptions: {},
      heldParameters: null,
    });
    expect(emptyEff).toEqual({ model: null, effort: null, options: {}, parameters: null });

    // Person holder keeps stored values greyed out as not effective (§5.3 E1342).
    const personEff = computeEffectiveRoleExecution({
      role: 'verifier',
      hasConnector: false,
      isPersonHolder: true,
      descriptor: null,
      heldModel: 'gpt-5',
      heldEffort: 'high',
      heldOptions: {},
      heldParameters: null,
    });
    expect(personEff).toEqual({ model: null, effort: null, options: {}, parameters: null });

    // Unassigned worker ("Anyone", §5.2) passes board catalog values through.
    const anyoneEff = computeEffectiveRoleExecution({
      role: 'implementer',
      hasConnector: false,
      isPersonHolder: false,
      descriptor: null,
      heldModel: 'any-catalog-model',
      heldEffort: 'low',
      heldOptions: {},
      heldParameters: null,
    });
    expect(anyoneEff).toEqual({ model: 'any-catalog-model', effort: 'low', options: {}, parameters: null });
  });

  it('§4.3: board effort estimate picks only among Connector offered efforts, or null when none offered', () => {
    expect(estimateEffortForConnector('low', CONVENTION_DESCRIPTOR)).toEqual({
      thinking: 'medium',
      thinkingAutoEstimated: true,
    });
    expect(estimateEffortForConnector('xhigh', CONVENTION_DESCRIPTOR)).toEqual({
      thinking: 'high',
      thinkingAutoEstimated: true,
    });
    expect(estimateEffortForConnector('high', NON_CONVENTION_DESCRIPTOR)).toEqual({
      thinking: null,
      thinkingAutoEstimated: false,
    });
  });

  it('§4.1 & §18 rows 8,12: copies block model/effort when sent != held; warns + skips copy on conflict', () => {
    // 1. Sent block model & effort copy to run fields.
    const copied = resolveBlockAndRunFieldCopy({
      role: 'implementer',
      descriptor: CONVENTION_DESCRIPTOR,
      heldRunModel: null,
      heldRunEffort: null,
      heldBlockOptions: {},
      writtenBlockOptions: { model: 'gpt-5', effort: 'high' },
      hasBlockOptionsInWrite: true,
    });
    expect(copied.copyModelToRun).toBe(true);
    expect(copied.resolvedModel).toBe('gpt-5');
    expect(copied.copyEffortToRun).toBe(true);
    expect(copied.resolvedEffort).toBe('high');
    expect(copied.warnings).toEqual([]);

    // 2. Re-sending held value (not changed) is NOT treated as sent (§18 row 12).
    const unchanged = resolveBlockAndRunFieldCopy({
      role: 'implementer',
      descriptor: CONVENTION_DESCRIPTOR,
      heldRunModel: 'claude-sonnet-4',
      heldRunEffort: 'medium',
      heldBlockOptions: { model: 'gpt-5', effort: 'high' },
      writtenBlockOptions: { model: 'gpt-5', effort: 'high', verbose: true },
      hasBlockOptionsInWrite: true,
    });
    expect(unchanged.copyModelToRun).toBe(false);
    expect(unchanged.copyEffortToRun).toBe(false);
    expect(unchanged.warnings).toEqual([]);

    // 3. Conflict between sent block & sent run field warns & skips copying for that save (§4.1).
    const conflict = resolveBlockAndRunFieldCopy({
      role: 'implementer',
      descriptor: CONVENTION_DESCRIPTOR,
      heldRunModel: null,
      heldRunEffort: null,
      heldBlockOptions: {},
      writtenBlockOptions: { model: 'gpt-5', effort: 'high' },
      hasBlockOptionsInWrite: true,
      writtenRunModel: 'claude-sonnet-4',
      hasRunModelInWrite: true,
      writtenRunEffort: 'medium',
      hasRunEffortInWrite: true,
    });
    expect(conflict.copyModelToRun).toBe(false);
    expect(conflict.copyEffortToRun).toBe(false);
    expect(conflict.warnings.map((w) => w.code)).toEqual([
      'PROFILE_MODEL_CONFLICT',
      'PROFILE_EFFORT_CONFLICT',
    ]);

    // 4. Unoffered model/effort warns + audits when switch is off (§9).
    const unoffered = resolveBlockAndRunFieldCopy({
      role: 'implementer',
      descriptor: CONVENTION_DESCRIPTOR,
      heldRunModel: null,
      heldRunEffort: null,
      heldBlockOptions: {},
      writtenRunModel: 'unoffered-model',
      hasRunModelInWrite: true,
      writtenRunEffort: 'low',
      hasRunEffortInWrite: true,
    });
    expect(unoffered.warnings.map((w) => w.code)).toEqual(['MODEL_NOT_OFFERED', 'EFFORT_NOT_OFFERED']);
    expect(unoffered.wouldRefuseAudits.map((a) => a.code)).toEqual(['MODEL_NOT_OFFERED', 'EFFORT_NOT_OFFERED']);
  });

  it('§3.5, §4.4, §8.2: keep-or-clear keeps compatible values & ALWAYS keeps personality; resets Warrant to Auto', () => {
    const rec = reconcileOnConnectorChange({
      role: 'implementer',
      newDescriptor: CONVENTION_DESCRIPTOR,
      oldState: {
        model: 'gpt-5',            // offered by new -> KEPT
        effort: 'low',             // NOT offered -> CLEARED
        personalityId: 'pers-1',   // ALWAYS KEPT (§3.5 E1355)
        unitRef: 'verifier-only',  // declared only for verifier role -> CLEARED for implementer
        options: { sandbox: 'workspace-write', legacyFlag: true },
        parameters: null,
        warrantId: 'warrant-1',
      },
      warrantResetToAuto: true,
    });
    expect(rec.model).toBe('gpt-5');
    expect(rec.effort).toBeNull();
    expect(rec.personalityId).toBe('pers-1');
    expect(rec.unitRef).toBeNull();
    expect(rec.options).toEqual({ sandbox: 'workspace-write' });
    expect(rec.cleared.map((c) => `${c.field}${c.key ? `.${c.key}` : ''}`)).toEqual([
      'unitRef',
      'options.legacyFlag',
      'effort',
      'executionWarrantId',
    ]);
  });

  it('§18 row 8: explicit null or empty string in executionProfile options is absent and never refused', async () => {
    await expect(
      validateConnectorProfile({
        serviceId: '',
      }, null, false),
    ).rejects.toBeInstanceOf(ProfileValidationError);

    // Direct unit check on normalizeConnectorProfileOptions with null/empty option values.
    const { normalizeConnectorProfileOptions } = await import('../utils/executionProfile');
    const normalized = normalizeConnectorProfileOptions(
      { options: { model: '', effort: null, verbose: true } },
      'svc-1',
      1,
      CONVENTION_DESCRIPTOR, { executionChoicesEnforced: false }
    );
    expect(normalized.options).toEqual({ verbose: true });
  });

  it('§4.1 Writer Census: every writer of model, thinking_budget, task_role_profiles, or scope_default_role_profiles goes through audited paths', () => {
    const backendSrc = path.resolve(__dirname, '..');
    const dirs = ['services', 'routes'].map((d) => path.join(backendSrc, d));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
      }
    };
    for (const d of dirs) walk(d);

    // Registered writers of tasks(model|thinking_budget|execution_profile), task_role_profiles, or scope_default_role_profiles:
    const REGISTERED_WRITER_FILES = new Set([
      'services/TaskManagerDB.ts',
      'services/TaskRoleProfileService.ts',
      'services/VerifierProfileConnector.ts',
      'services/AccessVehicleService.ts',
      'services/ConnectorSelectabilityClearingService.ts',
    ]);

    const hits: Array<{ file: string; line: number; text: string }> = [];
    const writeSqlPattern = /(?:INSERT\s+INTO|UPDATE)\s+(?:task_role_profiles|scope_default_role_profiles)\b|(?:INSERT\s+INTO|UPDATE)\s+tasks\b[\s\S]{0,400}?\b(?:model|thinking_budget|execution_profile)\b/gi;
    for (const full of files) {
      const rel = path.relative(backendSrc, full).replace(/\\/g, '/');
      const content = fs.readFileSync(full, 'utf8');
      let match: RegExpExecArray | null;
      writeSqlPattern.lastIndex = 0;
      while ((match = writeSqlPattern.exec(content)) !== null) {
        const line = content.slice(0, match.index).split('\n').length;
        hits.push({ file: rel, line, text: match[0].replace(/\s+/g, ' ').slice(0, 100) });
      }
    }

    const unregistered = hits.filter((h) => !REGISTERED_WRITER_FILES.has(h.file));
    expect(unregistered).toEqual([]);
    expect(hits.length).toBeGreaterThanOrEqual(8);

    // Every registered copy-bearing file must invoke the shared §4.1 policy helpers.
    for (const file of ['services/TaskManagerDB.ts', 'services/TaskRoleProfileService.ts']) {
      const content = fs.readFileSync(path.join(backendSrc, file), 'utf8');
      expect(content).toContain('resolveBlockAndRunFieldCopy');
      expect(content).toContain('reconcileOnConnectorChange');
    }
    const verifierFollow = fs.readFileSync(path.join(backendSrc, 'services/VerifierProfileConnector.ts'), 'utf8');
    expect(verifierFollow).toContain('reconcileOnConnectorChange');
  });
});
