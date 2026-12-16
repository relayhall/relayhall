/**
 * Machinery queue 9b761f09 (row 2086767): the Access Explorer verdict's
 * statement timeout.
 *
 * The product value is 5 s. The live suite asks for a longer budget through
 * VERDICT_TEST_TIMEOUT_ENV so a loaded runner does not time a verdict out.
 * This suite proves the override can only lengthen the budget, and only when
 * NODE_ENV is exactly 'test': with NODE_ENV=production the timeout stays
 * 5000 ms whatever the variable says. The last block crosses the seam: it runs
 * verdict() over a recording client and reads the SET LOCAL it actually sent.
 */
import { pool } from '../db/connection';
import {
  accessExplorerService, verdictStatementTimeoutMs, VERDICT_STATEMENT_TIMEOUT_MS, VERDICT_TEST_TIMEOUT_CEILING_MS,
  VERDICT_TEST_TIMEOUT_ENV,
} from '../services/AccessExplorerService';
import type { AuthorizationActor } from '../services/AuthorizationService';

const env = (nodeEnv: string | undefined, value?: string): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {};
  if (nodeEnv !== undefined) out.NODE_ENV = nodeEnv;
  if (value !== undefined) out[VERDICT_TEST_TIMEOUT_ENV] = value;
  return out;
};

describe('verdictStatementTimeoutMs', () => {
  it('the product value is 5000 ms and the variable name is the one the live suite sets', () => {
    expect(VERDICT_STATEMENT_TIMEOUT_MS).toBe(5000);
    expect(VERDICT_TEST_TIMEOUT_ENV).toBe('RELAYHALL_TEST_ACCESS_EXPLORER_VERDICT_TIMEOUT_MS');
    expect(VERDICT_TEST_TIMEOUT_CEILING_MS).toBe(60_000);
  });

  it('defaults to 5000 ms with no override, in every NODE_ENV', () => {
    for (const nodeEnv of ['test', 'production', 'development', undefined]) {
      expect(verdictStatementTimeoutMs(env(nodeEnv))).toBe(5000);
    }
  });

  it('honours a valid override when NODE_ENV is test', () => {
    expect(verdictStatementTimeoutMs(env('test', '30000'))).toBe(30_000);
    expect(verdictStatementTimeoutMs(env('test', '5001'))).toBe(5001);
    expect(verdictStatementTimeoutMs(env('test', '60000'))).toBe(60_000);
  });

  it('ignores the override when NODE_ENV is production', () => {
    for (const value of ['30000', '60000', '5001', '1000', 'garbage']) {
      expect(verdictStatementTimeoutMs(env('production', value))).toBe(5000);
    }
  });

  it('ignores the override outside NODE_ENV=test (development, unset, a near-miss spelling)', () => {
    for (const nodeEnv of ['development', undefined, '', 'TEST', ' test', 'test ', 'tests', 'prod']) {
      expect(verdictStatementTimeoutMs(env(nodeEnv, '30000'))).toBe(5000);
    }
  });

  it('falls back to 5000 ms for an invalid value', () => {
    for (const value of ['', ' ', '30s', '30000ms', '3e4', '30000.0', '0x7530', '-30000', '+30000', ' 30000', '30000 ',
      '030000', '0', 'NaN', 'Infinity', "30000'; RESET statement_timeout; --", '999999999999']) {
      expect(verdictStatementTimeoutMs(env('test', value))).toBe(5000);
    }
  });

  it('never shortens the product value and never exceeds the ceiling', () => {
    for (const value of ['1', '100', '4999', '5000']) {
      expect(verdictStatementTimeoutMs(env('test', value))).toBe(5000);
    }
    for (const value of ['60001', '120000', '999999']) {
      expect(verdictStatementTimeoutMs(env('test', value))).toBe(5000);
    }
  });

  it('reads process.env at call time when no env is passed', () => {
    const saved = { nodeEnv: process.env.NODE_ENV, value: process.env[VERDICT_TEST_TIMEOUT_ENV] };
    try {
      process.env.NODE_ENV = 'test';
      process.env[VERDICT_TEST_TIMEOUT_ENV] = '30000';
      expect(verdictStatementTimeoutMs()).toBe(30_000);
      process.env.NODE_ENV = 'production';
      expect(verdictStatementTimeoutMs()).toBe(5000);
    } finally {
      process.env.NODE_ENV = saved.nodeEnv;
      if (saved.value === undefined) delete process.env[VERDICT_TEST_TIMEOUT_ENV];
      else process.env[VERDICT_TEST_TIMEOUT_ENV] = saved.value;
    }
  });
});

describe('verdict() sends the resolved timeout to PostgreSQL', () => {
  const actor: AuthorizationActor = {
    principalId: '00000000-0000-4000-8000-000000000001', handle: 'timeout-probe', role: 'editor', scopes: null,
    authenticated: true,
  };
  const objectId = '00000000-0000-4000-8000-000000000002';
  let saved: { nodeEnv?: string; value?: string };

  beforeEach(() => {
    saved = { nodeEnv: process.env.NODE_ENV, value: process.env[VERDICT_TEST_TIMEOUT_ENV] };
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env.NODE_ENV = saved.nodeEnv;
    if (saved.value === undefined) delete process.env[VERDICT_TEST_TIMEOUT_ENV];
    else process.env[VERDICT_TEST_TIMEOUT_ENV] = saved.value;
  });

  async function sentSettings(): Promise<string[]> {
    const sent: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => { sent.push(text); return { rows: [{}] }; }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect').mockImplementation((async () => client) as any);
    await accessExplorerService.verdict(actor, 'task', objectId);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(sent[0]).toBe('BEGIN READ ONLY');
    expect(sent[sent.length - 1]).toBe('COMMIT');
    return sent.filter((text) => text.includes('statement_timeout'));
  }

  it('NODE_ENV=production with the override set: the statement timeout is still 5000 ms', async () => {
    process.env.NODE_ENV = 'production';
    process.env[VERDICT_TEST_TIMEOUT_ENV] = '30000';
    expect(await sentSettings()).toEqual(["SET LOCAL jit=off; SET LOCAL statement_timeout='5000ms'"]);
  });

  it('NODE_ENV=test without the override: 5000 ms', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env[VERDICT_TEST_TIMEOUT_ENV];
    expect(await sentSettings()).toEqual(["SET LOCAL jit=off; SET LOCAL statement_timeout='5000ms'"]);
  });

  it('NODE_ENV=test with the override: the longer value reaches the transaction', async () => {
    process.env.NODE_ENV = 'test';
    process.env[VERDICT_TEST_TIMEOUT_ENV] = '30000';
    expect(await sentSettings()).toEqual(["SET LOCAL jit=off; SET LOCAL statement_timeout='30000ms'"]);
  });

  it('NODE_ENV=test with an invalid override: 5000 ms', async () => {
    process.env.NODE_ENV = 'test';
    process.env[VERDICT_TEST_TIMEOUT_ENV] = "30000'; RESET statement_timeout; --";
    expect(await sentSettings()).toEqual(["SET LOCAL jit=off; SET LOCAL statement_timeout='5000ms'"]);
  });

  it('skips the source pass when every action is denied', async () => {
    const queries: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => {
        queries.push(text);
        return { rows: [{}] };
      }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect').mockImplementation((async () => client) as any);
    expect(await accessExplorerService.verdict(actor, 'task', objectId)).toEqual([]);
    const selects = queries.filter((sql) => sql.startsWith('SELECT '));
    expect(selects).toHaveLength(1);
    expect(selects[0]).not.toContain('CROSS JOIN LATERAL');
  });

  it('factors delegation-chain gates once per allowed action via LATERAL in pass 2', async () => {
    const delegatedActor: AuthorizationActor = {
      principalId: '00000000-0000-4000-8000-000000000003',
      handle: 'delegated-probe',
      role: 'user',
      scopes: [],
      authenticated: true,
      delegation: {
        links: [
          {
            principalId: '00000000-0000-4000-8000-000000000003',
            kind: 'service',
            role: 'user',
            parentPrincipalId: '00000000-0000-4000-8000-000000000001',
            boundTaskId: null,
            boundTaskRole: null,
            legacyIdentity: false,
            ownExpression: { scopes: 'parent', objects: 'parent' },
          },
          {
            principalId: '00000000-0000-4000-8000-000000000001',
            kind: 'human',
            role: 'user',
            parentPrincipalId: null,
            boundTaskId: null,
            boundTaskRole: null,
            legacyIdentity: false,
            ownExpression: null,
          },
        ],
      },
    };
    const queries: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => {
        queries.push(text);
        if (text.includes('AS decision_0') && !text.includes('CROSS JOIN LATERAL')) {
          return { rows: [{ decision_0: true }] };
        }
        if (text.includes('CROSS JOIN LATERAL')) {
          return { rows: [{ source_0: true, source_2: true }] };
        }
        return { rows: [{}] };
      }),
      release: jest.fn(),
    };
    jest.spyOn(pool, 'connect').mockImplementation((async () => client) as any);
    const result = await accessExplorerService.verdict(delegatedActor, 'task', objectId);
    expect(result).toEqual([{ action: 'read', sources: ['claimant', 'verifier'] }]);
    const selects = queries.filter((sql) => sql.startsWith('SELECT '));
    expect(selects).toHaveLength(2);
    expect(selects[0]).not.toContain('CROSS JOIN LATERAL');
    expect(selects[1]).toContain('CROSS JOIN LATERAL');
    expect((selects[1].match(/_gates\._g_0/g) ?? []).length).toBeGreaterThan(1);
    expect((selects[1].match(/AS _g_0\b/g) ?? []).length).toBe(1);
  });
});
