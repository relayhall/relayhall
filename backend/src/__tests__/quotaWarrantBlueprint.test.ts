/**
 * F7-QUOTA S3 (card 5908f92c; design v1.1 sections 1.2, 2.3, 3.2, 4 and 7): the pure half of the Warrant and Blueprint
 * slice. A Warrant's agentQuota is validated by the override bounds and keys (C1), compared by the limit each key
 * resolves to (the AZ-A13 direction), and raised above the deployment default by an administrator only (C1). The
 * Blueprint schema rh.blueprint/1.3 carries the role-profile quota suggestion (C4), which is only ever a pre-fill.
 * The run rate counts the minting Connector's Agents of the last 24 hours (3.2).
 *
 * The same rules are measured against PostgreSQL and the production router in quotaWarrantBlueprintLive.test.ts.
 */
import {
  QuotaResolver, RUN_DAILY_COUNT_SQL, quotaConfig, runDailyRefusalDetail, runDailyStanding,
} from '../services/QuotaResolver';
import {
  QuotaOverrideError, admissibleAgentQuota, agentQuotaRaises, storedAgentQuota,
} from '../services/QuotaOverrideService';
import { WarrantError, creationAgentQuota } from '../services/WarrantService';
import { agentQuotaMove, EDITABLE_FIELDS } from '../services/AuthorityEditExecutor';
import {
  BLUEPRINT_QUOTA_MAXIMA, BLUEPRINT_SCHEMAS, BlueprintError, blueprintQuotaSuggestion, storedQuotaSuggestion, validateBlueprintDocument,
} from '../utils/blueprintDocument';

const resolver = new QuotaResolver(quotaConfig({} as NodeJS.ProcessEnv));

const codeOf = (fn: () => unknown): string | null => {
  try { fn(); return null; } catch (err) { return (err as { code?: string }).code ?? 'THREW'; }
};

describe('agentQuota validation (design 2.3, C1): the override bounds and keys', () => {
  test('the counted quotas pass and come back canonical (QUOTA_KEYS order)', () => {
    const value = admissibleAgentQuota({ run_daily: 3, request_pending: 2 }, resolver);
    expect(Object.entries(value)).toEqual([['request_pending', 2], ['run_daily', 3]]);
    expect(admissibleAgentQuota(null, resolver)).toEqual({});
    expect(admissibleAgentQuota({}, resolver)).toEqual({});
    expect(admissibleAgentQuota({ request_pending: 0 }, resolver)).toEqual({ request_pending: 0 });
  });

  test('an unknown key is UNKNOWN_FIELD, naming the field', () => {
    let caught: QuotaOverrideError | null = null;
    try { admissibleAgentQuota({ request_pending: 1, tokens: 5 }, resolver); } catch (err) { caught = err as QuotaOverrideError; }
    expect([caught?.status, caught?.code, caught?.detail]).toEqual([422, 'UNKNOWN_FIELD', { field: 'agentQuota.tokens' }]);
  });

  test('a value above the bound is QUOTA_OVERRIDE_OUT_OF_BOUNDS; a malformed value or shape is QUOTA_OVERRIDE_INVALID', () => {
    expect(codeOf(() => admissibleAgentQuota({ request_pending: 51 }, resolver))).toBe('QUOTA_OVERRIDE_OUT_OF_BOUNDS');
    expect(codeOf(() => admissibleAgentQuota({ request_daily: 501 }, resolver))).toBe('QUOTA_OVERRIDE_OUT_OF_BOUNDS');
    expect(codeOf(() => admissibleAgentQuota({ run_daily: 501 }, resolver))).toBe('QUOTA_OVERRIDE_OUT_OF_BOUNDS');
    for (const bad of [-1, 1.5, '3', null, true]) {
      expect(codeOf(() => admissibleAgentQuota({ request_pending: bad }, resolver))).toBe('QUOTA_OVERRIDE_INVALID');
    }
    for (const shape of [[], 'x', 3, true]) expect(codeOf(() => admissibleAgentQuota(shape, resolver))).toBe('QUOTA_OVERRIDE_INVALID');
  });

  test('a quota the core does not count yet (the knowledge ceilings, S4) is QUOTA_NOT_ENFORCED', () => {
    expect(codeOf(() => admissibleAgentQuota({ knowledge_proposals_daily: 1 }, resolver))).toBe('QUOTA_NOT_ENFORCED');
    expect(codeOf(() => admissibleAgentQuota({ knowledge_commits_daily: 1 }, resolver))).toBe('QUOTA_NOT_ENFORCED');
  });

  test('a stored value reads back canonical, and a malformed stored value reads as no values', () => {
    expect(storedAgentQuota('{"run_daily":4,"request_daily":9}')).toEqual({ request_daily: 9, run_daily: 4 });
    expect(storedAgentQuota({ request_pending: -1, request_daily: 'x' })).toEqual({});
    expect(storedAgentQuota(null)).toEqual({});
  });
});

describe('the raise rule (design 4, C1)', () => {
  test('a value above the default that is new or higher is a raise; the default, lower values and an unlimited default are not', () => {
    expect(agentQuotaRaises({}, { request_pending: 6 }, resolver)).toEqual(['request_pending']);
    expect(agentQuotaRaises({}, { request_pending: 5, request_daily: 20 }, resolver)).toEqual([]);
    expect(agentQuotaRaises({}, { request_pending: 0 }, resolver)).toEqual([]);
    expect(agentQuotaRaises({}, { run_daily: 500 }, resolver)).toEqual([]); // run_daily's default is unlimited
    expect(agentQuotaRaises({ request_pending: 9 }, { request_pending: 7 }, resolver)).toEqual([]); // lowering stays allowed
    expect(agentQuotaRaises({ request_pending: 7 }, { request_pending: 9 }, resolver)).toEqual(['request_pending']);
    expect(agentQuotaRaises({ request_pending: 7 }, { request_pending: 7, request_daily: 21 }, resolver)).toEqual(['request_daily']);
  });

  test('creation: a non-administrator above the default is QUOTA_RAISE_NEEDS_ADMINISTRATOR; root and an administrator pass', () => {
    let caught: WarrantError | null = null;
    try { creationAgentQuota({ request_pending: 6 }, { isRoot: false, administrator: false }); } catch (err) { caught = err as WarrantError; }
    expect(caught).toBeInstanceOf(WarrantError);
    expect([caught?.status, caught?.code, caught?.detail]).toEqual([403, 'QUOTA_RAISE_NEEDS_ADMINISTRATOR', { quotas: ['request_pending'] }]);
    expect(creationAgentQuota({ request_pending: 6 }, { isRoot: false, administrator: true })).toEqual({ request_pending: 6 });
    expect(creationAgentQuota({ request_pending: 6 }, { isRoot: true })).toEqual({ request_pending: 6 });
    expect(creationAgentQuota({ request_pending: 5, run_daily: 2 }, { isRoot: false })).toEqual({ request_pending: 5, run_daily: 2 });
    expect(creationAgentQuota(undefined, { isRoot: false })).toEqual({});
  });

  test('creation: the bounds and keys refuse as WarrantErrors with the override codes', () => {
    const warrantCode = (raw: unknown): string | null => {
      try { creationAgentQuota(raw, { isRoot: true }); return null; } catch (err) {
        expect(err).toBeInstanceOf(WarrantError);
        return (err as WarrantError).code;
      }
    };
    expect([warrantCode({ nope: 1 }), warrantCode({ request_pending: 51 }), warrantCode({ knowledge_commits_daily: 1 })])
      .toEqual(['UNKNOWN_FIELD', 'QUOTA_OVERRIDE_OUT_OF_BOUNDS', 'QUOTA_NOT_ENFORCED']);
  });
});

describe('the AZ-A13 field (design 4): agentQuota is editable in place and classified by what each key resolves to', () => {
  test('agentQuota is one of the warrant\'s editable fields', () => {
    expect(EDITABLE_FIELDS.warrant).toContain('agentQuota');
  });

  test('same, down, up, and a change of representation only narrows', () => {
    expect(agentQuotaMove({ request_pending: 2 }, { request_pending: 2 })).toBe('same');
    expect(agentQuotaMove(undefined, {})).toBe('same');
    expect(agentQuotaMove({}, { request_pending: 2 })).toBe('down'); // 5 -> 2
    expect(agentQuotaMove({ request_pending: 2 }, {})).toBe('up'); // 2 -> back to 5
    expect(agentQuotaMove({}, { request_pending: 9 })).toBe('up');
    expect(agentQuotaMove({}, { run_daily: 3 })).toBe('down'); // unlimited -> 3
    expect(agentQuotaMove({ run_daily: 3 }, {})).toBe('up'); // 3 -> unlimited
    expect(agentQuotaMove({}, { request_pending: 5 })).toBe('down'); // the default named explicitly
    expect(agentQuotaMove({ request_pending: 2, request_daily: 30 }, { request_pending: 3, request_daily: 10 })).toBe('up'); // mixed
  });
});

describe('the run rate (design 3.2)', () => {
  test('the count is the minting principal\'s Agents of the last 24 hours, whatever the door', () => {
    const sql = RUN_DAILY_COUNT_SQL.replace(/\s+/g, ' ');
    expect(sql).toContain('FROM principals WHERE parent_principal_id = $1::uuid');
    expect(sql).toContain("kind = 'agent'");
    expect(sql).toContain("created_at > NOW() - INTERVAL '24 hours'");
  });

  test('used >= limit is exceeded; the refusal body names quota, limit, used, window and source', async () => {
    const db = (used: number, override: number | null) => ({
      query: async (text: string) => {
        if (text.includes('principal_quota_overrides')) {
          return { rows: override === null ? [] : [{ quota: 'run_daily', limit_value: override, source: 'manual', source_ref: null, reason: 'r',
            set_by: null, set_at: new Date().toISOString(), expires_at: null, revision: 'x', live: true }] };
        }
        if (text.includes('FROM principals p JOIN warrants')) return { rows: [] };
        return { rows: [{ used }] };
      },
    });
    const unlimited = await runDailyStanding('p', db(40, null), resolver);
    expect([unlimited.exceeded, unlimited.limit.limit]).toEqual([false, null]);
    const atLimit = await runDailyStanding('p', db(2, 2), resolver);
    expect(atLimit.exceeded).toBe(true);
    expect(runDailyRefusalDetail(atLimit)).toEqual({ quota: 'run_daily', limit: 2, used: 2, window: 'rolling 24 hours', source: 'override' });
    expect((await runDailyStanding('p', db(1, 2), resolver)).exceeded).toBe(false);
  });
});

// ── Blueprint schema rh.blueprint/1.3 (C4) ──────────────────────────────────

const CONFIGURATION = { limit: 1024 * 1024 };
function documentOf(schemaVersion: string, roleProfile: Record<string, unknown>): any {
  return {
    schemaVersion,
    blueprint: { key: 'quota-suggestion', name: 'Quota suggestion', version: 1, summary: '', description: '', tags: [], provenance: 'human-authored' },
    parameters: [], references: [], target: { mode: 'new-project', project: { name: 'Quota' } }, phases: [],
    tasks: [{ key: 'work', title: 'Work', roleProfiles: { implementer: roleProfile } }],
    humanGates: [], reports: [], dependencies: [],
  };
}
const refusedField = (doc: unknown): string | null => {
  try { validateBlueprintDocument(doc, CONFIGURATION); return null; } catch (err) {
    expect(err).toBeInstanceOf(BlueprintError);
    return (err as BlueprintError).field ?? null;
  }
};

describe('rh.blueprint/1.3: the role-profile quota suggestion (C4)', () => {
  test('1.3 is a supported schema, added after 1.2', () => {
    expect([...BLUEPRINT_SCHEMAS]).toEqual(['rh.blueprint/1.0', 'rh.blueprint/1.1', 'rh.blueprint/1.2', 'rh.blueprint/1.3']);
  });

  test('a 1.3 document with roleProfiles.<role>.quota validates', () => {
    const validated = validateBlueprintDocument(documentOf('rh.blueprint/1.3', { quota: { request_pending: 2, run_daily: 10 } }), CONFIGURATION);
    expect(validated.tasks[0].roleProfiles.implementer.quota).toEqual({ request_pending: 2, run_daily: 10 });
  });

  test('the same field under 1.0, 1.1 or 1.2 is refused', () => {
    for (const older of ['rh.blueprint/1.0', 'rh.blueprint/1.1', 'rh.blueprint/1.2']) {
      expect(refusedField(documentOf(older, { quota: { request_pending: 2 } }))).toBe('tasks.0.roleProfiles.implementer.quota');
    }
  });

  test('an unknown key, a value out of the shipped bounds, or a placeholder is refused at validation', () => {
    expect(refusedField(documentOf('rh.blueprint/1.3', { quota: { tokens: 2 } }))).toBe('tasks.0.roleProfiles.implementer.quota.tokens');
    expect(refusedField(documentOf('rh.blueprint/1.3', { quota: { request_pending: BLUEPRINT_QUOTA_MAXIMA.request_pending + 1 } })))
      .toBe('tasks.0.roleProfiles.implementer.quota.request_pending');
    expect(refusedField(documentOf('rh.blueprint/1.3', { quota: { request_daily: -1 } }))).toBe('tasks.0.roleProfiles.implementer.quota.request_daily');
    expect(refusedField(documentOf('rh.blueprint/1.3', { quota: { run_daily: '{{runs}}' } }))).toBe('tasks.0.roleProfiles.implementer.quota.run_daily');
    expect(refusedField(documentOf('rh.blueprint/1.3', { quota: [] }))).toBe('tasks.0.roleProfiles.implementer.quota');
  });

  test('1.3 admits what 1.2 admits (unitInputs)', () => {
    expect(refusedField(documentOf('rh.blueprint/1.3', { service: 'svc', unitRef: 'build', unitInputs: { mode: 'fast' } }))).toBeNull();
  });

  test('the suggestion is the per-quota lowest value across Tasks and roles; an older document carries none', () => {
    const doc = documentOf('rh.blueprint/1.3', { quota: { request_pending: 3, run_daily: 10 } });
    doc.tasks.push({ key: 'more', title: 'More', roleProfiles: { verifier: { quota: { request_pending: 2, request_daily: 7 } } } });
    expect(blueprintQuotaSuggestion(doc)).toEqual({ request_pending: 2, run_daily: 10, request_daily: 7 });
    expect(blueprintQuotaSuggestion({ ...doc, schemaVersion: 'rh.blueprint/1.2' })).toEqual({});
    expect(blueprintQuotaSuggestion(null)).toEqual({});
  });

  test('a stored suggestion reads back only known keys within the bounds', () => {
    expect(storedQuotaSuggestion({ request_pending: 2, run_daily: -1, tokens: 3, request_daily: 1.5 })).toEqual({ request_pending: 2 });
    expect(storedQuotaSuggestion({ knowledge_commits_daily: 401 })).toEqual({});
    expect(storedQuotaSuggestion(undefined)).toEqual({});
  });
});
