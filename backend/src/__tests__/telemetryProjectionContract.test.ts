/**
 * RH-TW1c (card `50e74c1d`) — THE PROJECTION IS NARROWED, BOUNDED, AND SPEAKS
 * ONLY THE SHIPPED VOCABULARY.
 *
 * This suite measures the parts that are decidable without a database: the
 * narrowing a caller gets, the SQL every projection method issues, the bounds
 * it cannot be argued out of, and the two pure state derivations. The parts
 * that are NOT decidable here — whether the narrowing actually withholds
 * another Account's rows, and whether a replayed batch moves the numbers —
 * are measured against a real PostgreSQL through the production router in
 * `telemetryProjectionAuthorization.test.ts`, which fails rather than skips
 * without one. Neither suite can stand in for the other and both are gates.
 *
 * ── THE FOUR CLAIMS ──
 *
 * 1. WHO SEES WHAT. `root` — the A12.1 sentinel, and only the sentinel — reads
 *    every source. Everyone else, ADMINISTRATORS INCLUDED, reads their own
 *    Account subtree. The administrator case has its own assertion because it
 *    is the one a reader is most likely to assume goes the other way: the
 *    work plane does give administrators a blanket arm
 *    (`AuthorizationService.sqlCondition`), and this surface deliberately does
 *    not, following owner ruling `623632b0` option (a) for disclosure-shaped
 *    reads.
 *
 * 2. THE NARROWING REACHES THE SQL. It is not enough that a scope exists: it
 *    has to appear in every statement. So the methods are run against a
 *    recording pool and EVERY statement they issue is inspected — not a
 *    sampled one — for the narrowing conjunct and its bound parameter. If a
 *    fifth query is added later without the narrowing, this goes red because
 *    it examines the statements the run actually produced.
 *
 * 3. THE BOUNDS ARE NARROW-ONLY. A request may ask for less and can never ask
 *    for more, because the ceiling is a module constant `clampBound` takes a
 *    minimum against.
 *
 * 4. THE VOCABULARY IS THE SHIPPED ONE. The chip words are the C7 words, the
 *    staleness window is the SHIPPED constant by IDENTITY rather than by an
 *    equal-looking copy, and the session vocabulary is a subset of the labels
 *    the UI already paints.
 */
import { readFileSync } from 'fs';
import path from 'path';
import { MAX_CHAIN_DEPTH } from '../services/DelegationService';
import {
  TELEMETRY_PROJECTION_DEFAULT_ROWS,
  TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS,
  TELEMETRY_PROJECTION_MAX_ROWS,
  TELEMETRY_PROJECTION_MAX_WINDOW_DAYS,
  TELEMETRY_PRESENCE_STATES,
  TELEMETRY_SESSION_STATES,
  TELEMETRY_TIMELINE_MAX_EVENTS,
  REPORTED_USAGE_DEADLINE_MS,
  TelemetryProjectionService,
  ALL_TOKENS_CACHE_ADDITIVE_ADAPTERS,
  ALL_TOKENS_CACHE_IN_INPUT_TRANSLATIONS,
  ALL_TOKENS_KNOWN_PROVIDERS,
  clampBound,
  derivePresenceState,
  deriveSessionState,
  statedEfforts,
  ceilUtcHour,
  decodeSessionCursor,
  encodeSessionCursor,
} from '../services/TelemetryProjectionService';
import { TELEMETRY_REASONING_EFFORTS } from '../types/TelemetryEnvelope';
import { decodeOtlpJson, decodeOtlpProtobuf } from '../utils/otlp/otlpDecode';
import {
  OTLP_ATTRIBUTE_PROFILE,
  OTLP_TRANSLATIONS,
  otlpProductOf,
  translateOtlpItem,
} from '../services/otlp/otlpTranslation';
import { applyTelemetryPolicy } from '../services/TelemetryPolicyEngine';
import { validateTelemetryEnvelope } from '../utils/telemetryEnvelopeValidator';
import { loadOtlpFixtures } from './support/otlpFixtures';
import {
  describeTelemetryReadScope,
  renderTelemetryScopeSql,
  telemetryReadScopeFor,
  type TelemetryReadScope,
} from '../services/TelemetryReadScope';
import { TELEMETRY_COARSE_STATUSES, TELEMETRY_STALE_MS } from '../services/TelemetryService';
import { ALL_SCOPES, requiredScopeFor } from '../utils/scopeMap';
import { isTelemetryPseudonym, TELEMETRY_PSEUDONYM_PREFIX } from '../utils/telemetryPepper';
import { statsScopeFromOwn } from '../services/StatsAudience';
import type { AuthorizationActor } from '../services/AuthorizationService';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '22222222-2222-4222-8222-222222222222';
const AGENT = '33333333-3333-4333-8333-333333333333';

function link(principalId: string, kind: string, extra: Record<string, unknown> = {}): any {
  return {
    principalId, kind, role: null, parentPrincipalId: null, boundTaskId: null,
    legacyIdentity: false, ownExpression: null, ...extra,
  };
}

function actor(over: Partial<AuthorizationActor> = {}): AuthorizationActor {
  return {
    principalId: ACCOUNT, handle: 'someone', role: 'user', scopes: ['services:read'],
    authenticated: true, delegation: null, ...over,
  } as AuthorizationActor;
}

// ─────────────────────── a pool that only records ───────────────────────────

interface Statement { text: string; params: unknown[] }

function recordingPool(rowsFor: (text: string) => Record<string, unknown>[] = () => []) {
  const statements: Statement[] = [];
  const pool = {
    async query(text: string, params: unknown[] = []) {
      statements.push({ text, params });
      return { rows: rowsFor(text) };
    },
  };
  return { statements, service: new TelemetryProjectionService(pool as never) };
}

const PRODUCT = 'claude-code';

/**
 * The ONE marker every read of `session_events` carries, because
 * `envelopeRead` is the only place the clause is written. Splitting a rendered
 * statement on it turns "every read" from a count into a list of reads that
 * can each be asked its own question.
 */
const READ_MARKER = 'FROM session_events e';

function readsOf(sql: string): string[] {
  return sql.split(READ_MARKER).slice(1);
}

/** The point route's key is a TRIPLE; a partial one does not type-check. */
function key(sessionRef: string) {
  return { sessionRef, connectorId: CONNECTOR, sourceProduct: PRODUCT };
}

const ROOT: TelemetryReadScope = { kind: 'root' };
const OWN: TelemetryReadScope = { kind: 'account', accountId: ACCOUNT };

// ────────────────────────────── claim 1 ─────────────────────────────────────

describe('who sees what — the scope a caller is given', () => {
  test('the root SENTINEL, and nothing else, reads every source', () => {
    expect(telemetryReadScopeFor(actor({ scopes: ['root'] }))).toEqual({ kind: 'root' });
    // The sentinel is read from `scopes`, exactly where
    // AuthorizationService.sqlCondition reads it. A handle spelled 'root' is
    // not the sentinel.
    expect(telemetryReadScopeFor(actor({ handle: 'root', scopes: ['services:read'] })))
      .toEqual({ kind: 'account', accountId: ACCOUNT });
  });

  test('an ADMINISTRATOR is narrowed to its own Account, not given the estate', () => {
    for (const role of ['admin', 'administrator', 'operator', 'orchestrator', 'owner']) {
      expect(telemetryReadScopeFor(actor({ role, scopes: ['services:read'] })))
        .toEqual({ kind: 'account', accountId: ACCOUNT });
    }
  });

  test('an Account-plane caller is its own Account; a delegated one takes the head of its chain', () => {
    expect(telemetryReadScopeFor(actor())).toEqual({ kind: 'account', accountId: ACCOUNT });
    expect(telemetryReadScopeFor(actor({
      principalId: AGENT,
      delegation: { links: [link(AGENT, 'agent'), link(CONNECTOR, 'service'), link(ACCOUNT, 'human')] },
    }))).toEqual({ kind: 'account', accountId: ACCOUNT });
  });

  test('a legacy identity takes its own id, never a chain head it was never resolved against', () => {
    expect(telemetryReadScopeFor(actor({
      principalId: CONNECTOR,
      delegation: { links: [link(CONNECTOR, 'service', { legacyIdentity: true }), link(ACCOUNT, 'human')] },
    }))).toEqual({ kind: 'account', accountId: CONNECTOR });
  });

  test('REFUSES rather than widens: unauthenticated, or authenticated with no Account', () => {
    expect(telemetryReadScopeFor(actor({ authenticated: false, scopes: ['root'] }))).toBeNull();
    expect(telemetryReadScopeFor(actor({ principalId: null }))).toBeNull();
  });

  test('the union has no member that means "everything I could not narrow"', () => {
    // The widest value is `root`, and only the sentinel produces it. Over a
    // matrix of callers that are NOT the sentinel, no input yields one.
    const nonSentinel: AuthorizationActor[] = [
      actor(),
      actor({ role: 'admin' }),
      actor({ scopes: [] }),
      actor({ scopes: null }),
      actor({ scopes: ['services:read', 'tasks:read', 'audit:read'] }),
      actor({ principalId: AGENT, delegation: { links: [link(AGENT, 'agent'), link(ACCOUNT, 'human')] } }),
    ];
    for (const who of nonSentinel) {
      expect(telemetryReadScopeFor(who)).not.toEqual({ kind: 'root' });
    }
  });

  test('the loggable label never carries an Account id for the root arm', () => {
    expect(describeTelemetryReadScope(ROOT)).toBe('root');
    expect(describeTelemetryReadScope(OWN)).toBe(`account:${ACCOUNT}`);
  });
});

// ────────────────────────────── claim 2 ─────────────────────────────────────

describe('the narrowing reaches the SQL — every statement, not a sample', () => {
  function usagePool(query: jest.Mock, idleCount = 4, totalCount = 4) {
    const release = jest.fn();
    const connect = jest.fn().mockResolvedValue({ query, release });
    return { service: new TelemetryProjectionService({ connect, idleCount, totalCount, waitingCount: 0, options: { max: 4 } } as never), release, connect };
  }

  test('reported usage scopes the exact key, preserves measured zero and flags omitted models', async () => {
    const session = key('rhp_reported_fixture');
    const windowStart = new Date('2026-12-05T00:00:00.000Z');
    const models = Array.from({ length: 65 }, (_, index) => `fixture-model-${index}`);
    const query = jest.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockResolvedValueOnce({ rows: [{
      connector_id: session.connectorId, source_product: session.sourceProduct, session_ref: session.sessionRef,
      observed_events: '3', token_events: '1', reported_input_tokens: '0', reported_output_tokens: null,
      reported_cached_read_tokens: '17', reported_reasoning_tokens: '6', model_call_duration_ms: '0',
      reported_all_unknown: '0', unknown_all_convention_events: '1',
      reported_models: models, requested_models: ['sample-requested-model'],
    }] }).mockResolvedValueOnce({});
    const { service, release, connect } = usagePool(query, 0, 0);
    const result = await service.reportedUsage(OWN, [session], windowStart);
    expect([...result!.values()]).toEqual([expect.objectContaining({
      observedEvents: 3, tokenEvents: 1, inputTokens: 0, outputTokens: null, cachedReadTokens: 17,
      reasoningTokens: 6, modelCallDurationMs: 0, allTokensUnknownConvention: 0, allTokensUnknownConventionEvents: 1,
      models: models.slice(0, 64), requestedModels: ['sample-requested-model'], modelsTruncated: true,
    })]);
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'BEGIN READ ONLY', "SET LOCAL statement_timeout = '650ms'; SET LOCAL jit = off", expect.stringContaining('e.account_id = $3'), 'COMMIT',
    ]);
    const [sql, params] = query.mock.calls[2];
    expect(sql).toContain('e.observed_at >= $2');
    expect(sql).toContain('e.session_ref = k.session_ref');
    expect(sql).not.toContain('k.session_ref IS NULL');
    expect(params).toEqual([
      JSON.stringify([{ connector_id: session.connectorId, source_product: session.sourceProduct, session_ref: session.sessionRef }]),
      windowStart, ACCOUNT,
    ]);
    expect(release).toHaveBeenCalledWith(false);
    await expect(service.reportedUsage(OWN, [], windowStart)).resolves.toEqual(new Map());
    expect(connect).toHaveBeenCalledTimes(1);
  });

  test('only complete session batches require a direct reference match', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const { service } = usagePool(query);
    const first = key('rhp_first_fixture');
    const second = key('rhp_second_fixture');
    const pair = { connectorId: CONNECTOR, sourceProduct: PRODUCT };
    await service.reportedUsage(ROOT, [first, second], null);
    await service.reportedUsage(OWN, [first, pair], null);
    await service.reportedUsage(OWN, [pair], null);
    const [[sessions, sessionParams], [mixed, mixedParams], [source]] =
      query.mock.calls.filter(([sql]) => sql.includes(READ_MARKER));
    expect(sessions).toContain('e.session_ref = k.session_ref');
    expect(sessions).not.toContain('k.session_ref IS NULL');
    expect(sessionParams).toHaveLength(2);
    expect(sessionParams[1]).toBeNull();
    expect(mixed).toContain('(k.session_ref IS NULL OR e.session_ref = k.session_ref)');
    expect(mixed).toContain('e.account_id = $3');
    expect(mixedParams[2]).toBe(ACCOUNT);
    expect(source).not.toContain('e.session_ref = k.session_ref');
    expect(source).toContain('e.account_id = $3');
  });

  test('optional usage sheds at the idle bound and rolls back a cancelled statement', async () => {
    const query = jest.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('fixture statement budget'), { code: '57014' }))
      .mockResolvedValueOnce({});
    const saturated = usagePool(query, 0);
    await expect(saturated.service.reportedUsage(OWN, [key('rhp_reported_fixture')], null)).resolves.toBeNull();
    expect(saturated.connect).not.toHaveBeenCalled();

    const { service, release } = usagePool(query);
    await expect(service.reportedUsage(OWN, [key('rhp_reported_fixture')], null)).resolves.toBeNull();
    expect(query.mock.calls.at(-1)).toEqual(['ROLLBACK']);
    expect(release.mock.calls).toEqual([[false]]);
  });

  test('optional deadline destroys a stalled connection and cannot publish late results', async () => {
    jest.useFakeTimers();
    try {
      let complete!: (rows: { rows: never[] }) => void;
      const pending = new Promise<{ rows: never[] }>((resolve) => { complete = resolve; });
      const query = jest.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockReturnValueOnce(pending);
      const { service, release } = usagePool(query);
      const result = service.reportedUsage(OWN, [key('rhp_reported_fixture')], null);
      await jest.advanceTimersByTimeAsync(REPORTED_USAGE_DEADLINE_MS);
      await expect(result).resolves.toBeNull();
      expect(release.mock.calls).toEqual([[true]]);
      complete({ rows: [] });
      await Promise.resolve();
      await Promise.resolve();
      expect(query.mock.calls).toHaveLength(3);
      expect(release).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });

  test('rendering: root is TRUE with no parameter; an Account binds exactly one', () => {
    expect(renderTelemetryScopeSql(ROOT, 'e.account_id', 7)).toEqual({ sql: 'TRUE', params: [] });
    expect(renderTelemetryScopeSql(OWN, 'e.account_id', 7))
      .toEqual({ sql: 'e.account_id = $7', params: [ACCOUNT] });
  });

  test('EVERY statement of EVERY surface carries the conjunct and binds the Account', async () => {
    const { statements, service } = recordingPool();
    await service.presence(OWN);
    await service.sessions(OWN);
    await service.session(OWN, key(`${TELEMETRY_PSEUDONYM_PREFIX}${'a'.repeat(27)}`));
    await service.stats(statsScopeFromOwn(OWN), OWN);

    // Non-vacuity: the run must actually have issued statements, or an
    // assertion over an empty list would pass by saying nothing.
    expect(statements.length).toBeGreaterThanOrEqual(4);
    for (const statement of statements) {
      expect(statement.text).toMatch(/e\.account_id = \$\d+/);
      expect(statement.params).toContain(ACCOUNT);
      // And the envelope discriminator, so a projection can never read the
      // migration-055 hermes rows that carry no principal binding at all.
      expect(statement.text).toContain('e.schema_version IS NOT NULL');
    }
  });

  test('there is exactly ONE read of session_events in the whole module, and it narrows', () => {
    // THE CONTROL THAT STOPS THE REGRESS, and the reason it is a fact about
    // the SOURCE rather than a count over rendered SQL.
    //
    // Round 1 asked whether each STATEMENT contained the conjunct somewhere; a
    // narrowed outer group with an unnarrowed LATERAL satisfied it, and review
    // `f4c56960` found exactly that. Round 2's replacement counted reads
    // against narrowings per statement; review `a4a748d5` (MAJOR) broke it by
    // moving both narrowings onto one read — the counts still balanced. Each
    // control was a census of the reads, and each round found a hole in the
    // census rather than in the product. A third census would have been the
    // third of those.
    //
    // So the census is off the assertion path. `FROM session_events` is
    // written ONCE, inside `envelopeRead`, which cannot render without the
    // envelope discriminator and the caller's narrowing. Redistribution has
    // nothing left to redistribute: there is one WHERE clause for the whole
    // module. Comments are stripped first, because this file's own prose names
    // the table and would otherwise make the assertion unwritable.
    const source = readFileSync(
      path.join(__dirname, '..', 'services', 'TelemetryProjectionService.ts'), 'utf8');
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|--)/.test(line))
      .join('\n');
    const occurrences = code.match(/session_events/g) ?? [];
    expect({ occurrences: occurrences.length, marker: code.includes("'FROM session_events e',") })
      .toEqual({ occurrences: 1, marker: true });
    // Non-vacuity: the stripper must not have eaten the module. If it had, the
    // count above would be 0 and this catches the direction where it is 1
    // because everything else vanished.
    expect(code).toContain('export class TelemetryProjectionService');
  });

  test('EVERY read carries the narrowing as its FIRST conjunct — measured per read', async () => {
    // The rendered half of the same claim, and positional rather than counted.
    // Each statement is split at the ONE read marker; every fragment after the
    // first is one read, and each must OPEN with the discriminator and the
    // narrowing. A predicate duplicated onto a neighbouring read cannot help
    // here, because a read is judged by what its own WHERE clause starts with.
    const { statements, service } = recordingPool();
    await service.presence(OWN);
    await service.sessions(OWN);
    await service.session(OWN, key(`${TELEMETRY_PSEUDONYM_PREFIX}${'f'.repeat(27)}`));
    await service.stats(statsScopeFromOwn(OWN), OWN);
    expect(statements.length).toBeGreaterThanOrEqual(4);
    for (const statement of statements) {
      const reads = readsOf(statement.text);
      // Non-vacuity: a statement that read the table zero times would satisfy
      // a loop over its reads by saying nothing.
      expect({ sql: statement.text.slice(0, 60), reads: reads.length > 0 })
        .toEqual({ sql: statement.text.slice(0, 60), reads: true });
      for (const [index, read] of reads.entries()) {
        expect({
          statement: statement.text.slice(0, 60),
          read: index,
          opens: /^\s*WHERE e\.schema_version IS NOT NULL\s+AND e\.account_id = \$\d+/.test(read),
        }).toEqual({ statement: statement.text.slice(0, 60), read: index, opens: true });
      }
    }
  });

  test('a correlated read carries the WHOLE group key — asked of EACH read, not the statement', async () => {
    // The second half of the round-1 blocker: a LATERAL correlated on the
    // Connector but not the product (or on the pseudonym but not the
    // Connector) reads a neighbouring group's rows even inside one Account.
    //
    // Round 2 (`a4a748d5`, MAJOR) showed the previous form of this asked the
    // WHOLE statement for two occurrences of each member, which all four
    // predicates duplicated into ONE lateral satisfy. It is now asked of each
    // correlated read separately.
    const { statements, service } = recordingPool();
    await service.sessions(OWN);
    const [sessions] = statements;
    const correlated = readsOf(sessions.text).slice(1);
    // Phase pick + windowed models stay lateral on the 50 page rows; efforts
    // use parallelizable BOOL_OR flags in `grouped` (eliminating the efforts lateral).
    expect(correlated).toHaveLength(2);
    for (const [index, read] of correlated.entries()) {
      const carries = ['e.session_ref = g.session_ref', 'e.connector_id = g.connector_id',
        'e.source_product = g.source_product']
        .filter((member) => read.includes(member));
      expect({ read: index, carries: carries.length }).toEqual({ read: index, carries: 3 });
    }
  });

  test('the Account is in no GROUP BY of any statement — it narrows, it does not key', async () => {
    // Review `a4a748d5`, both BLOCKERs, as one assertion. Putting `account_id`
    // in the grouping key split a re-parented Connector's single advertised
    // identity into rows nothing public could tell apart, and made
    // `stats.totals` disagree with the list it sits above.
    const { statements, service } = recordingPool();
    await service.presence(OWN);
    await service.sessions(OWN);
    await service.session(OWN, key(`${TELEMETRY_PSEUDONYM_PREFIX}${'b'.repeat(27)}`));
    await service.stats(statsScopeFromOwn(OWN), OWN);
    const grouped = statements.flatMap((statement) => statement.text.match(/GROUP BY [^\n]*/g) ?? []);
    // Non-vacuity: there ARE grouping clauses to inspect.
    expect(grouped.length).toBeGreaterThanOrEqual(3);
    for (const clause of grouped) expect(clause).not.toContain('account_id');
  });

  test('the frame arm asks about the Connector CHAIN HEAD, at the ratified depth', async () => {
    // Review `a4a748d5` (BLOCKER): the arm joined on `p.parent_principal_id =
    // g.account_id`, which is the chain head only for a one-hop chain, while
    // write attribution takes the head of the authenticated chain. The arm is
    // now the caller's OWN narrowing rendered against the head of a recursive
    // walk, and the walk's depth is the resolver's constant BY IDENTITY.
    /** The frame arm's ON clause, whatever it is, read out of the statement. */
    const frameArm = (sql: string): string => (sql.match(/\) fr ON ([^\n]*)/) ?? [, ''])[1].trim();

    const own = recordingPool();
    await own.service.presence(OWN);
    const [scoped] = own.statements;
    // EQUALS, not contains: the old one-hop test is gone rather than joined by
    // something better, and this is the assertion that says so.
    expect(frameArm(scoped.text)).toBe('connector_head.head_principal_id = $2');
    expect(scoped.text).toContain(`WHERE c.depth < ${MAX_CHAIN_DEPTH}`);
    expect(scoped.text).not.toContain('= g.account_id');

    // And root's arm is the same rendering of the same scope: TRUE.
    const root = recordingPool();
    await root.service.presence(ROOT);
    expect(frameArm(root.statements[0].text)).toBe('TRUE');
  });

  test('the point route binds all THREE members of the key, in both statements', async () => {
    const ref = `${TELEMETRY_PSEUDONYM_PREFIX}${'g'.repeat(27)}`;
    const head = {
      session_ref: ref, connector_id: CONNECTOR, account_id: ACCOUNT, source_product: PRODUCT,
      started_at: new Date(), last_seen_at: new Date(), event_count: 1, error_count: 0,
      input_tokens: 0, output_tokens: 0, requests: 0, models: [], connector_handle: 'c', last_phase: 'running',
    };
    const { statements, service } = recordingPool((text) => (/WITH grouped/.test(text) ? [head] : []));
    await service.session(OWN, key(ref));
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.params.slice(0, 3)).toEqual([ref, CONNECTOR, PRODUCT]);
      expect(statement.text).toContain('e.connector_id = $2');
      expect(statement.text).toContain('e.source_product = $3');
    }
  });

  test('the model set is WINDOWED and ORDERED before it is capped', async () => {
    const { statements, service } = recordingPool();
    await service.sessions(OWN);
    const MODELS_SUBQUERY = /SELECT e\.payload->'model'->>'resolved' AS model([\s\S]*?)\) m/;
    const between = MODELS_SUBQUERY.exec(statements[0].text);
    expect(between).not.toBeNull();
    const models = between![1];
    expect(models).toContain('e.observed_at >= $1');
    expect(models).toMatch(/ORDER BY e\.observed_at DESC, e\.event_id DESC\s+LIMIT \d+/);
  });

  test('S-D2: the effort set is derived via single-pass parallelizable BIT_OR mask over the closed list in grouped', async () => {
    const { statements, service } = recordingPool();
    await service.sessions(OWN);
    expect(statements[0].text).toContain('AS efforts');
    expect(statements[0].text).toContain('AS effort_mask');
    expect(statements[0].text).toContain('e.observed_at >= $1');
    for (const effort of TELEMETRY_REASONING_EFFORTS) {
      expect(statements[0].text).toContain(`WHEN '${effort}' THEN`);
    }
  });

  test('S-D2: the effort mix is merged into one narrowed, windowed, capped summary read keyed by the TRIPLE', async () => {
    const { statements, service } = recordingPool();
    await service.stats(statsScopeFromOwn(OWN), OWN);
    const mix = statements.find((statement) => /efforts_mix AS/.test(statement.text));
    expect(mix).toBeDefined();
    expect(readsOf(mix!.text)).toHaveLength(1);
    expect(mix!.text).toContain('GROUP BY e.session_ref, e.connector_id, e.source_product');
    expect(mix!.text).toContain('e.observed_at >= $1');
    expect(mix!.text).toContain(`LIMIT ${TELEMETRY_REASONING_EFFORTS.length + 1}`);
    expect(mix!.params).toContain(ACCOUNT);
  });

  test('S-D3: All tokens keys on source.adapter and model.provider across every projection read', async () => {
    const ref = `${TELEMETRY_PSEUDONYM_PREFIX}${'z'.repeat(27)}`;
    const head = {
      session_ref: ref, connector_id: CONNECTOR, source_product: PRODUCT,
      started_at: new Date(), last_seen_at: new Date(), event_count: 1, error_count: 0,
      input_tokens: 0, output_tokens: 0, requests: 0, all_tokens: 0, all_tokens_unknown_convention: 0,
      models: [], efforts: [], connector_handle: 'c', last_phase: 'running',
    };
    const { statements, service } = recordingPool((text) => (/WITH grouped/.test(text) && /e\.session_ref = \$1/.test(text) ? [head] : []));
    await service.sessions(OWN);
    await service.session(OWN, key(ref));
    await service.stats(statsScopeFromOwn(OWN), OWN);

    // Telemetry design v3 section 2.3 (BL-5, E961): google joins the known providers, and the
    // Antigravity transcript adapter is cache-ADDITIVE for every model it runs.
    expect(ALL_TOKENS_KNOWN_PROVIDERS).toEqual(['anthropic', 'openai', 'google']);
    expect(ALL_TOKENS_CACHE_ADDITIVE_ADAPTERS).toEqual(['antigravity-transcript']);
    expect(ALL_TOKENS_CACHE_IN_INPUT_TRANSLATIONS).toEqual(['otlp.openinference', 'otlp.genai']);
    for (const translation of ALL_TOKENS_CACHE_IN_INPUT_TRANSLATIONS) {
      expect(OTLP_TRANSLATIONS).toContain(translation);
    }
    expect(ALL_TOKENS_CACHE_IN_INPUT_TRANSLATIONS).not.toContain('otlp.claude-code');

    const computing = statements.filter((statement) => /AS all_tokens_unknown_convention/.test(statement.text));
    // sessions(), session() header + timeline, and stats() merged summary + merged modelMix.
    expect(computing).toHaveLength(5);
    const usage = (field: string) => `e.payload->'usage'->>'${field}'`;
    // The ORDER is the contract (M-AGY-3): the cache-in-input arm FIRST, so an OTel GenAI or
    // OpenInference row stays inclusive even when its provider is google; the additive arm second,
    // keyed on the anthropic provider OR the antigravity-transcript adapter (every model it runs).
    const armsPattern = /WHEN e\.payload->'source'->>'adapter' IN \('otlp\.openinference', 'otlp\.genai'\)\n\s+THEN ([^\n]*)\n\s+WHEN e\.payload->'model'->>'provider' = 'anthropic' OR e\.payload->'source'->>'adapter' IN \('antigravity-transcript'\)\n\s+THEN ([^\n]*)\n\s+ELSE ([^\n]*) END\)/;
    const unknownPattern = /WHEN e\.payload->'source'->>'adapter' IN \('otlp\.openinference', 'otlp\.genai', 'antigravity-transcript'\) OR e\.payload->'model'->>'provider' IN \('anthropic', 'openai', 'google'\)\n\s+THEN 0 ELSE ([^\n]*) END\)/;

    for (const statement of computing) {
      const arms = armsPattern.exec(statement.text);
      expect(arms).not.toBeNull();
      // GenAI and OpenInference arm: input + output only (cache reads sit inside input by convention).
      expect(arms![1]).toContain(usage('input_tokens'));
      expect(arms![1]).toContain(usage('output_tokens'));
      expect(arms![1]).not.toContain('cached_');
      // Other anthropic rows (Claude Code, connector ring, native): input + output + cache read + cache write.
      expect(arms![2]).toContain(usage('input_tokens'));
      expect(arms![2]).toContain(usage('output_tokens'));
      expect(arms![2]).toContain(usage('cached_read_tokens'));
      expect(arms![2]).toContain(usage('cached_write_tokens'));
      // Else arm (openai and any other row): input + output.
      expect(arms![3]).toContain(usage('input_tokens'));
      expect(arms![3]).toContain(usage('output_tokens'));
      expect(arms![3]).not.toContain('cached_');

      const unknown = unknownPattern.exec(statement.text);
      expect(unknown).not.toBeNull();
      expect(unknown![1]).toContain(usage('input_tokens'));
      expect(unknown![1]).toContain(usage('output_tokens'));
      expect(unknown![1]).not.toContain('cached_');
    }
  });

  test('S-D2: a value off the closed list is never shown; "not stated" is always its own row', async () => {
    expect(statedEfforts(['high', 'turbo', 'low', 'low', null, 7])).toEqual(['low', 'high']);
    expect(statedEfforts(null)).toEqual([]);
    const { service } = recordingPool((text) => (/efforts_mix AS/.test(text)
      ? [
          { row_kind: 'effort', effort: 'xhigh', effort_sessions: 2 },
          { row_kind: 'effort', effort: 'turbo', effort_sessions: 9 },
          { row_kind: 'effort', effort: 'low', effort_sessions: '3' },
        ]
      : []));
    const stats = await service.stats(statsScopeFromOwn(OWN), OWN);
    expect(stats.effortMix).toEqual([
      { effort: 'low', sessions: 3 }, { effort: 'xhigh', sessions: 2 }, { effort: null, sessions: 0 },
    ]);
    const ref = `${TELEMETRY_PSEUDONYM_PREFIX}${'h'.repeat(27)}`;
    const head = {
      session_ref: ref, connector_id: CONNECTOR, source_product: PRODUCT,
      started_at: new Date(), last_seen_at: new Date(), event_count: 2, error_count: 0,
      input_tokens: 10, output_tokens: 5, requests: 1, all_tokens: 40, all_tokens_unknown_convention: 0,
      models: [], efforts: ['max', 'bogus'], connector_handle: 'c', last_phase: 'running',
    };
    const events = [
      { event_id: '1', observed_at: new Date(), event_kind: 'usage', reasoning_effort: 'medium', all_tokens: '40', all_tokens_unknown_convention: '0' },
      { event_id: '2', observed_at: new Date(), event_kind: 'usage', reasoning_effort: 'ultra', all_tokens: null, all_tokens_unknown_convention: null },
    ];
    const detail = (await recordingPool((text) => (/WITH grouped/.test(text) ? [head] : events)).service.session(OWN, key(ref)))!;
    expect(detail.session.efforts).toEqual(['max']);
    expect([detail.session.allTokens, detail.session.allTokensUnknownConvention]).toEqual([40, 0]);
    expect(detail.events.map((event) => [event.reasoningEffort, event.allTokens])).toEqual([['medium', 40], [null, null]]);
  });

  test('the estate-wide totals count the COMPOSITE grain, not the pseudonym', async () => {
    const { statements, service } = recordingPool();
    await service.stats(statsScopeFromOwn(OWN), OWN);
    const totals = statements.find((statement) => /AS sessions/.test(statement.text))!;
    expect(totals.text).toContain('GROUP BY e.session_ref, e.connector_id, e.source_product');
    expect(totals.text).toContain('COUNT(*) FILTER (WHERE c.session_ref IS NOT NULL)                   AS sessions');
    expect(totals.text).toContain('COUNT(DISTINCT (c.connector_id, c.source_product))                  AS sources');
    // And the defect it replaces is gone rather than merely joined: a bare
    // pseudonym count would collapse two Connectors' sessions into one.
    expect(totals.text).not.toMatch(/COUNT\(DISTINCT e\.session_ref\)/);
  });

  test('under root the Account id is bound NOWHERE, and the conjunct is the literal TRUE', async () => {
    const { statements, service } = recordingPool();
    await service.presence(ROOT);
    await service.sessions(ROOT);
    await service.stats(statsScopeFromOwn(ROOT), ROOT);
    expect(statements.length).toBeGreaterThanOrEqual(3);
    for (const statement of statements) {
      expect(statement.params).not.toContain(ACCOUNT);
      expect(statement.text).not.toMatch(/e\.account_id = \$\d+/);
      expect(statement.text).toContain('AND TRUE');
    }
  });

  test('the point route asks the SAME narrowed question of the head and of the timeline', async () => {
    // A head that narrows and a timeline that does not would leak another
    // Account's events through a session reference that answered 404 on its
    // own row. Both statements are inspected, and both must narrow.
    const ref = `${TELEMETRY_PSEUDONYM_PREFIX}${'b'.repeat(27)}`;
    const { statements, service } = recordingPool((text) => (
      /WITH grouped/.test(text)
        ? [{
          session_ref: ref, connector_id: CONNECTOR, source_product: 'claude-code',
          started_at: new Date(), last_seen_at: new Date(), event_count: 1, error_count: 0,
          input_tokens: 0, output_tokens: 0, requests: 0, models: [], connector_handle: 'c', last_phase: 'running',
        }]
        : []
    ));
    const detail = await service.session(OWN, key(ref));
    expect(detail).not.toBeNull();
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.text).toMatch(/e\.account_id = \$\d+/);
      expect(statement.params).toEqual(expect.arrayContaining([ref, ACCOUNT]));
    }
  });

  test('a session outside the scope and one that does not exist are the SAME answer: null', async () => {
    const { service } = recordingPool(() => []);
    await expect(service.session(OWN, key(`${TELEMETRY_PSEUDONYM_PREFIX}${'c'.repeat(27)}`))).resolves.toBeNull();
  });
});

// ────────────────────────────── claim 3 ─────────────────────────────────────

describe('the bounds are narrow-only', () => {
  test('clampBound lowers and never raises', () => {
    expect(clampBound(10, 50, 200)).toBe(10);
    expect(clampBound(5000, 50, 200)).toBe(200);
    expect(clampBound(undefined, 50, 200)).toBe(50);
    expect(clampBound('nonsense', 50, 200)).toBe(50);
    expect(clampBound(-1, 50, 200)).toBe(50);
    expect(clampBound(0, 50, 200)).toBe(50);
    expect(clampBound(Number.POSITIVE_INFINITY, 50, 200)).toBe(50);
    expect(clampBound(Number.NaN, 50, 200)).toBe(50);
  });

  test('the defaults sit under their ceilings, so a default is never itself an escape', () => {
    expect(TELEMETRY_PROJECTION_DEFAULT_ROWS).toBeLessThanOrEqual(TELEMETRY_PROJECTION_MAX_ROWS);
    expect(TELEMETRY_PROJECTION_DEFAULT_WINDOW_DAYS).toBeLessThanOrEqual(TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
  });

  test('an over-wide request is clamped in the STATEMENT, not merely in a variable', async () => {
    const { statements, service } = recordingPool();
    await service.presence(OWN, { limit: 10_000, windowDays: 10_000 });
    const grouped = statements[0];
    expect(grouped.params).toContain(TELEMETRY_PROJECTION_MAX_ROWS);
    const windowStart = grouped.params[0] as Date;
    const days = Math.round((Date.now() - windowStart.getTime()) / 86_400_000);
    expect(days).toBe(TELEMETRY_PROJECTION_MAX_WINDOW_DAYS);
  });

  test('every statement is window-bounded, and every ROW-RETURNING one is row-bounded too', async () => {
    const { statements, service } = recordingPool();
    await service.presence(OWN);
    await service.sessions(OWN);
    await service.stats(statsScopeFromOwn(OWN), OWN);
    expect(statements.length).toBeGreaterThanOrEqual(3);
    for (const statement of statements) {
      // The window applies to all of them, aggregates included.
      expect(statement.text).toContain('e.observed_at >= $1');
      // A LIMIT belongs on a statement that returns ROWS. The totals query
      // returns exactly one aggregate row, and capping it would not bound the
      // scan — it would make the total WRONG, which is a worse failure than an
      // unbounded one. Its bounds are the window and the narrowing, and they
      // are asserted above. Everything that returns a row SET is capped.
      // Classified by what the statement RETURNS, not by a string that
      // happened to appear only in the aggregate. Round-1 review `f4c56960`
      // Q7 caught the previous version excluding any statement containing
      // `COUNT(DISTINCT e.session_ref)` — which silently exempted `presence`,
      // a genuinely row-returning surface, from the LIMIT requirement. The
      // marker is now the row cap's own placeholder, which only a statement
      // that returns a row SET is given.
      const returnsRowSet = /GROUP BY/.test(statement.text) && !/^\s*SELECT COUNT\(\*\)/m.test(statement.text);
      if (returnsRowSet) expect(statement.text).toMatch(/LIMIT/);
    }
    // Non-vacuity: at least one statement WAS classified as row-returning, so
    // the branch above is not silently skipped for every input.
    expect(statements.some((s) => /GROUP BY/.test(s.text) && /LIMIT/.test(s.text))).toBe(true);
  });

  test('the timeline is capped and the cap is reported rather than silently applied', async () => {
    const ref = `${TELEMETRY_PSEUDONYM_PREFIX}${'d'.repeat(27)}`;
    const head = {
      session_ref: ref, connector_id: CONNECTOR, source_product: 'claude-code',
      started_at: new Date(), last_seen_at: new Date(), event_count: 9_999, error_count: 0,
      input_tokens: 0, output_tokens: 0, requests: 0, models: [], connector_handle: 'c', last_phase: 'running',
    };
    // One more row than the limit: the service must trim to the limit AND say
    // it trimmed, because a silently short timeline reads as a complete one.
    const events = Array.from({ length: 4 }, (_, i) => ({
      event_id: String(i), observed_at: new Date(), source_occurred_at: null, event_kind: 'turn',
    }));
    const { service } = recordingPool((text) => (/WITH grouped/.test(text) ? [head] : events));
    const detail = await service.session(OWN, key(ref), { events: 3 });
    expect(detail!.events).toHaveLength(3);
    expect(detail!.truncated).toBe(true);
    expect(TELEMETRY_TIMELINE_MAX_EVENTS).toBeGreaterThan(0);
  });
});

// ────────────────────────────── claim 4 ─────────────────────────────────────

describe('the vocabulary is the shipped one', () => {
  test('the presence words ARE the shipped C7 words plus the derived one', () => {
    // The pushed half is the shipped constant itself, not a copy that happens
    // to read the same.
    for (const pushed of TELEMETRY_COARSE_STATUSES) {
      expect(TELEMETRY_PRESENCE_STATES).toContain(pushed);
    }
    expect([...TELEMETRY_PRESENCE_STATES]).toEqual(['active', 'idle', 'stale']);
    // No chip-vocabulary extension is smuggled in: design §10.1 makes that a
    // declared C7 revision with its own review, and this card declares none.
    expect(TELEMETRY_PRESENCE_STATES).toHaveLength(3);
  });

  test('the session words are a SUBSET of the labels the shipped UI already paints', () => {
    const painted = ['active', 'idle', 'stale', 'orphan', 'finished', 'unknown', 'none'];
    for (const state of TELEMETRY_SESSION_STATES) expect(painted).toContain(state);
    expect([...TELEMETRY_SESSION_STATES]).toEqual(['active', 'idle', 'stale', 'finished']);
  });

  test('presence: age outranks the last thing a source said', () => {
    const now = 1_000_000_000;
    // Fresh.
    expect(derivePresenceState(now, now - 1_000, 'running')).toBe('active');
    expect(derivePresenceState(now, now - 1_000, 'waiting')).toBe('idle');
    expect(derivePresenceState(now, now - 1_000, null)).toBe('active');
    // Silent: every phase collapses to stale, including a `running` one — a
    // source that died mid-run is not active, and that is the whole purpose
    // of a derived window.
    for (const phase of ['running', 'waiting', 'started', null]) {
      expect(derivePresenceState(now, now - TELEMETRY_STALE_MS, phase)).toBe('stale');
    }
    // The boundary is inclusive, exactly as `livenessForTask` computes it.
    expect(derivePresenceState(now, now - TELEMETRY_STALE_MS + 1, 'running')).toBe('active');
  });

  test('the staleness window is the SHIPPED constant, by identity', () => {
    // Not "equals 540000": that would pass against a private copy that had
    // drifted to the same number by luck. The default parameter IS the import.
    const now = 1_000_000_000;
    expect(derivePresenceState(now, now - TELEMETRY_STALE_MS, 'running')).toBe('stale');
    expect(derivePresenceState(now, now - TELEMETRY_STALE_MS + 1, 'running')).not.toBe('stale');
    expect(TELEMETRY_STALE_MS).toBe(9 * 60_000);
  });

  test('session: a terminal phase outranks age, so a finished session never rots into stale', () => {
    const now = 1_000_000_000;
    for (const phase of ['completed', 'failed', 'cancelled']) {
      expect(deriveSessionState(now, now - 1_000, phase)).toBe('finished');
      expect(deriveSessionState(now, now - 10 * TELEMETRY_STALE_MS, phase)).toBe('finished');
    }
    expect(deriveSessionState(now, now - 10 * TELEMETRY_STALE_MS, 'running')).toBe('stale');
    expect(deriveSessionState(now, now - 1_000, 'waiting')).toBe('idle');
    expect(deriveSessionState(now, now - 1_000, 'running')).toBe('active');
  });
});

// ───────────────────── the ceiling, and what did not change ─────────────────

describe('the scope-map ceiling', () => {
  test('the four read routes ride services:read — an EXISTING scope', () => {
    expect(requiredScopeFor('GET', '/telemetry/presence')).toBe('services:read');
    expect(requiredScopeFor('GET', '/telemetry/sessions')).toBe('services:read');
    expect(requiredScopeFor('GET', `/telemetry/sessions/${TELEMETRY_PSEUDONYM_PREFIX}${'e'.repeat(27)}`))
      .toBe('services:read');
    expect(requiredScopeFor('GET', '/telemetry/stats')).toBe('services:read');
    // Spelling-immune, like every other rule in the table.
    expect(requiredScopeFor('GET', '/telemetry/PRESENCE')).toBe('services:read');
    expect(requiredScopeFor('GET', '/telemetry/stats/')).toBe('services:read');
  });

  test('NO telemetry:read was minted, and the ingest family is untouched', () => {
    expect((ALL_SCOPES as string[]).includes('telemetry:read')).toBe(false);
    expect(requiredScopeFor('POST', '/telemetry/frames')).toBe('telemetry:write');
    expect(requiredScopeFor('POST', '/telemetry/events')).toBe('telemetry:write');
  });

  test('everything else in the family still fails closed to root, WRITES to the new paths included', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(requiredScopeFor(method, '/telemetry/presence')).toBe('root');
      expect(requiredScopeFor(method, '/telemetry/sessions')).toBe('root');
      expect(requiredScopeFor(method, '/telemetry/stats')).toBe('root');
    }
    expect(requiredScopeFor('GET', '/telemetry')).toBe('root');
    expect(requiredScopeFor('GET', '/telemetry/frames')).toBe('root');
    // One segment deeper than the point route is not the point route.
    expect(requiredScopeFor('GET', '/telemetry/sessions/abc/events')).toBe('root');
  });
});

describe('the session reference is refused by SHAPE before it reaches a query', () => {
  test('exactly the pseudonym shape, and one predicate decides it', () => {
    expect(isTelemetryPseudonym(`${TELEMETRY_PSEUDONYM_PREFIX}${'A'.repeat(27)}`)).toBe(true);
    expect(isTelemetryPseudonym(`${TELEMETRY_PSEUDONYM_PREFIX}${'A'.repeat(26)}`)).toBe(false);
    expect(isTelemetryPseudonym(`${TELEMETRY_PSEUDONYM_PREFIX}${'A'.repeat(28)}`)).toBe(false);
    expect(isTelemetryPseudonym(`x_${'A'.repeat(27)}`)).toBe(false);
    expect(isTelemetryPseudonym(`${TELEMETRY_PSEUDONYM_PREFIX}${'A'.repeat(26)}/`)).toBe(false);
    expect(isTelemetryPseudonym(`${TELEMETRY_PSEUDONYM_PREFIX}${'A'.repeat(26)}'`)).toBe(false);
    expect(isTelemetryPseudonym(null)).toBe(false);
    expect(isTelemetryPseudonym(12345)).toBe(false);
  });
});

// ─────────── short sessions, the filter and paging: the statement ───────────

/**
 * Card `0ac41d40` (owner ruling E89 (b)). What is decidable from the SQL
 * alone: WHERE the short filter sits relative to the row cut, what the counts
 * are read from, where the filters bind, and that the rule is written once.
 * Whether the rows that come back are the right ones is measured against a
 * real PostgreSQL in `telemetryProjectionAuthorization.test.ts`.
 *
 * The options are passed through a loosely typed value on purpose: this
 * block must COMPILE against a tree without the feature, so that its red
 * proof reddens on these assertions rather than on an import.
 */
describe('short sessions, the filter and paging — the statement (card 0ac41d40)', () => {
  /** One CTE's body, read out of a statement by its name. */
  const cte = (sql: string, name: string): string | null => {
    const match = new RegExp(`\\b${name} AS \\(([\\s\\S]*?)\\n {7}\\)`).exec(sql);
    return match ? match[1] : null;
  };
  const listWith = async (options: Record<string, unknown>, scope: TelemetryReadScope = OWN) => {
    const { statements, service } = recordingPool();
    await service.sessions(scope, options as never);
    return statements[0];
  };

  test('the short filter sits in the PAGE, ahead of its ORDER BY, its LIMIT and its OFFSET (and offset > 0 skips tally)', async () => {
    const firstPageStmt = await listWith({ limit: 7, offset: 0 });
    const page1 = cte(firstPageStmt.text, 'page');
    expect(page1).not.toBeNull();
    const at = (sql: string, pattern: RegExp): number => sql.search(pattern);
    const order = {
      filter: at(page1!, /WHERE \$\d+::boolean OR NOT c\.is_short/),
      orderBy: at(page1!, /ORDER BY/),
      limit: at(page1!, /LIMIT \$\d+/),
      offset: at(page1!, /OFFSET \$\d+/),
    };
    expect(Object.values(order).every((position) => position >= 0)).toBe(true);
    expect(order.filter < order.orderBy && order.orderBy < order.limit && order.limit < order.offset).toBe(true);
    expect(page1).toContain('FROM classified c');
    const limitParam1 = Number(/LIMIT \$(\d+)/.exec(page1!)![1]);
    const offsetParam1 = Number(/OFFSET \$(\d+)/.exec(page1!)![1]);
    const includeParam1 = Number(/WHERE \$(\d+)::boolean/.exec(page1!)![1]);
    expect({
      limit: firstPageStmt.params[limitParam1 - 1],
      offset: firstPageStmt.params[offsetParam1 - 1],
      includeShort: firstPageStmt.params[includeParam1 - 1],
    }).toEqual({ limit: 7, offset: 0, includeShort: false });

    // On offset > 0, `tally` is omitted (no full-window COUNT) and LIMIT uses (limit + 1) lookahead.
    const nextPageStmt = await listWith({ limit: 7, offset: 3 });
    expect(cte(nextPageStmt.text, 'tally')).toBeNull();
    const page2 = cte(nextPageStmt.text, 'page');
    expect(page2).not.toBeNull();
    expect(page2).toMatch(/LIMIT \(\$\d+::int \+ 1\)/);
    const limitParam2 = Number(/LIMIT \(\$(\d+)::int \+ 1\)/.exec(page2!)![1]);
    const offsetParam2 = Number(/OFFSET \$(\d+)/.exec(page2!)![1]);
    const includeParam2 = Number(/WHERE \$(\d+)::boolean/.exec(page2!)![1]);
    expect({
      limit: nextPageStmt.params[limitParam2 - 1],
      offset: nextPageStmt.params[offsetParam2 - 1],
      includeShort: nextPageStmt.params[includeParam2 - 1],
    }).toEqual({ limit: 7, offset: 3, includeShort: false });
  });

  test('the counts read the UNLIMITED classified set, in the same statement as the page', async () => {
    const statement = await listWith({ limit: 7 });
    const tally = cte(statement.text, 'tally');
    expect(tally).not.toBeNull();
    expect(tally).toContain('FROM classified c');
    expect(tally).toMatch(/FILTER \(WHERE c\.is_short\)\s+AS short_count/);
    expect(tally).not.toMatch(/\b(LIMIT|OFFSET)\b/);
    // And the statement is still a ROW-RETURNING one under the bound control
    // above: no line of it opens with an aggregate count that would exempt it
    // from the row cap.
    expect(statement.text).not.toMatch(/^\s*SELECT COUNT\(\*\)/m);
  });

  test('the rule is written ONCE, and the list and the Stats split both use it', async () => {
    const source = readFileSync(
      path.join(__dirname, '..', 'services', 'TelemetryProjectionService.ts'), 'utf8');
    expect((source.match(/AS is_short/g) ?? []).length).toBe(1);

    const { statements, service } = recordingPool();
    await service.sessions(OWN);
    await service.stats(statsScopeFromOwn(OWN), OWN);
    const classifying = statements.filter((statement) => /AS is_short/.test(statement.text));
    // The list's statement and the Stats split.
    expect(classifying).toHaveLength(2);
    for (const statement of classifying) {
      expect(statement.text).toContain('e.observed_at >= $1');
      expect(statement.text).toMatch(/BOOL_OR\(e\.event_kind = 'model_call'/);
    }
  });

  test('the filters bind as PARAMETERS on the grouping read, after the narrowing', async () => {
    const statement = await listWith({ connectorId: CONNECTOR, sourceProduct: PRODUCT });
    const [grouping] = readsOf(statement.text);
    expect(grouping).toMatch(/^\s*WHERE e\.schema_version IS NOT NULL\s+AND e\.account_id = \$\d+/);
    const connector = /AND e\.connector_id = \$(\d+)/.exec(grouping);
    const product = /AND e\.source_product = \$(\d+)/.exec(grouping);
    expect(connector).not.toBeNull();
    expect(product).not.toBeNull();
    expect(statement.params[Number(connector![1]) - 1]).toBe(CONNECTOR);
    expect(statement.params[Number(product![1]) - 1]).toBe(PRODUCT);
    // Never spliced into the text.
    expect(statement.text).not.toContain(CONNECTOR);
    expect(statement.text).not.toContain(`'${PRODUCT}'`);
    // And without a filter there is no filter predicate on the grouping read.
    const [unfiltered] = readsOf((await listWith({})).text);
    expect(unfiltered).not.toMatch(/AND e\.connector_id = \$\d+/);
  });

  test('includeShort is a bound boolean and only `true` sets it', async () => {
    const include = (statement: { text: string; params: unknown[] }): unknown => {
      const match = /WHERE \$(\d+)::boolean OR NOT c\.is_short/.exec(statement.text);
      return match ? statement.params[Number(match[1]) - 1] : 'absent';
    };
    expect(include(await listWith({ includeShort: true }))).toBe(true);
    expect(include(await listWith({}))).toBe(false);
    expect(include(await listWith({ includeShort: 'true' }))).toBe(false);
  });

  test('the order is TOTAL: last seen, then the whole identity, byte-wise', async () => {
    const statement = await listWith({});
    const order = 'last_seen_at DESC, c.connector_id, c.source_product COLLATE "C", c.session_ref COLLATE "C"';
    expect(cte(statement.text, 'page')).toContain(`ORDER BY c.${order}`);
    expect(statement.text).toMatch(/ORDER BY g\.last_seen_at DESC, g\.connector_id, g\.source_product COLLATE "C", g\.session_ref COLLATE "C"\s*$/);
  });

  test('an offset is a whole number of rows or 0, never an error and never a widening', async () => {
    const offsetOf = async (offset: unknown): Promise<unknown> => {
      const statement = await listWith({ offset });
      const page = cte(statement.text, 'page');
      const match = page ? /OFFSET \$(\d+)/.exec(page) : null;
      return match ? statement.params[Number(match[1]) - 1] : 'absent';
    };
    expect(await offsetOf(50)).toBe(50);
    expect(await offsetOf(2.7)).toBe(2);
    expect(await offsetOf('100')).toBe(100);
    for (const junk of [-1, 0, 'nonsense', undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect({ junk: String(junk), offset: await offsetOf(junk) }).toEqual({ junk: String(junk), offset: 0 });
    }
    expect(await offsetOf(1e300)).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('an EMPTY page still reports its counts, and the last page has no next offset', async () => {
    const counts = { short_count: 4, listed_total: 0, session_ref: null };
    const { service } = recordingPool(() => [counts]);
    const empty = await service.sessions(OWN, { offset: 0 } as never) as any;
    expect({ sessions: empty.sessions, hiddenCount: empty.hiddenCount, shortCount: empty.shortCount, nextOffset: empty.nextOffset })
      .toEqual({ sessions: [], hiddenCount: 4, shortCount: 4, nextOffset: null });

    const shown = await recordingPool(() => [counts]).service.sessions(OWN, { includeShort: true } as never) as any;
    expect({ hiddenCount: shown.hiddenCount, shortCount: shown.shortCount })
      .toEqual({ hiddenCount: 0, shortCount: 4 });
  });
});
// ─────────────── S-D3: rendered SQL against every translation ───────────────

describe('S-D3: All tokens contract across every translation and connector envelope', () => {
  const NUMERIC_RE = /^-?[0-9]+(\.[0-9]+)?([eE][-+]?[0-9]+)?$/;
  const USAGE_KEYS = ['input_tokens', 'output_tokens', 'cached_read_tokens', 'cached_write_tokens'] as const;

  let prevPeppers: string | undefined;
  let prevActive: string | undefined;

  beforeAll(() => {
    prevPeppers = process.env.RELAYHALL_TELEMETRY_PEPPERS;
    prevActive = process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
    process.env.RELAYHALL_TELEMETRY_PEPPERS = JSON.stringify({ t: Buffer.alloc(32, 9).toString('base64') });
    process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = 't';
  });

  afterAll(() => {
    if (prevPeppers === undefined) delete process.env.RELAYHALL_TELEMETRY_PEPPERS;
    else process.env.RELAYHALL_TELEMETRY_PEPPERS = prevPeppers;
    if (prevActive === undefined) delete process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER;
    else process.env.RELAYHALL_TELEMETRY_ACTIVE_PEPPER = prevActive;
  });

  /**
   * Collapse the exact `jsonNumber("e.payload->'usage'->>'<k>'")` SQL idiom into
   * `__USAGE_<k>__` only when it matches character-for-character, then evaluate
   * the rendered SQL expression with PostgreSQL three-valued boolean semantics
   * (`true | false | null`) and zero `eval` / `Function`.
   */
  function collapseJsonNumbers(sqlExpr: string): string {
    let out = sqlExpr;
    for (const field of USAGE_KEYS) {
      const jsonPath = `e.payload->'usage'->>'${field}'`;
      const exactCast = `CASE WHEN (${jsonPath}) ~ '^-?[0-9]+(\\.[0-9]+)?([eE][-+]?[0-9]+)?$' THEN (${jsonPath})::numeric ELSE NULL END`;
      out = out.split(exactCast).join(`__USAGE_${field}__`);
    }
    return out;
  }

  type SqlToken =
    | { kind: 'kw'; value: string }
    | { kind: 'str'; value: string }
    | { kind: 'num'; value: number }
    | { kind: 'usage'; field: string }
    | { kind: 'path'; first: string; second: string }
    | { kind: 'sym'; value: string };

  function tokenizeSql(expr: string): SqlToken[] {
    const tokens: SqlToken[] = [];
    let i = 0;
    while (i < expr.length) {
      if (/\s/.test(expr[i])) { i += 1; continue; }
      const usageMatch = /^__USAGE_([a-z_]+)__/.exec(expr.slice(i));
      if (usageMatch) {
        tokens.push({ kind: 'usage', field: usageMatch[1] });
        i += usageMatch[0].length;
        continue;
      }
      const pathMatch = /^e\.payload->'([a-z_]+)'->>'([a-z_]+)'/.exec(expr.slice(i));
      if (pathMatch) {
        tokens.push({ kind: 'path', first: pathMatch[1], second: pathMatch[2] });
        i += pathMatch[0].length;
        continue;
      }
      if (expr[i] === "'") {
        const end = expr.indexOf("'", i + 1);
        if (end < 0) throw new Error(`unterminated SQL literal in ${expr}`);
        tokens.push({ kind: 'str', value: expr.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
      if (/[0-9]/.test(expr[i])) {
        const numMatch = /^[0-9]+/.exec(expr.slice(i))!;
        tokens.push({ kind: 'num', value: Number(numMatch[0]) });
        i += numMatch[0].length;
        continue;
      }
      if ('(),+='.includes(expr[i])) {
        tokens.push({ kind: 'sym', value: expr[i] });
        i += 1;
        continue;
      }
      const wordMatch = /^[A-Za-z_]+/.exec(expr.slice(i));
      if (wordMatch) {
        tokens.push({ kind: 'kw', value: wordMatch[0].toUpperCase() });
        i += wordMatch[0].length;
        continue;
      }
      throw new Error(`unexpected SQL syntax at ${JSON.stringify(expr.slice(i, i + 30))}`);
    }
    return tokens;
  }

  function sqlOr(a: boolean | null, b: boolean | null): boolean | null {
    if (a === true || b === true) return true;
    if (a === false && b === false) return false;
    return null;
  }

  function sqlAnd(a: boolean | null, b: boolean | null): boolean | null {
    if (a === false || b === false) return false;
    if (a === true && b === true) return true;
    return null;
  }

  function evaluateRenderedSql(rawSqlExpr: string, payload: Record<string, any>): number | null {
    const tokens = tokenizeSql(collapseJsonNumbers(rawSqlExpr));
    let pos = 0;
    const peek = () => tokens[pos];
    const take = () => tokens[pos++];
    const expectKw = (kw: string) => {
      const t = take();
      if (!t || t.kind !== 'kw' || t.value !== kw) throw new Error(`expected keyword ${kw}, got ${JSON.stringify(t)}`);
    };
    const expectSym = (sym: string) => {
      const t = take();
      if (!t || t.kind !== 'sym' || t.value !== sym) throw new Error(`expected symbol ${sym}, got ${JSON.stringify(t)}`);
    };

    const readJsonText = (first: string, second: string): string | null => {
      const parent = payload?.[first];
      if (!parent || typeof parent !== 'object') return null;
      const value = parent[second];
      if (value === null || value === undefined) return null;
      return String(value);
    };

    const readUsageNumber = (field: string): number | null => {
      const raw = readJsonText('usage', field);
      if (raw === null || !NUMERIC_RE.test(raw)) return null;
      return Number(raw);
    };

    function parseScalar(): number | string | null {
      let left = parseAtom();
      while (peek()?.kind === 'sym' && (peek() as { kind: 'sym'; value: string }).value === '+') {
        take();
        const right = parseAtom();
        if (left === null || right === null) left = null;
        else left = Number(left) + Number(right);
      }
      return left;
    }

    function parseAtom(): number | string | null {
      const t = peek();
      if (!t) throw new Error('unexpected end of SQL expression');
      if (t.kind === 'sym' && t.value === '(') {
        take();
        const inner = parseScalar();
        expectSym(')');
        return inner;
      }
      if (t.kind === 'num') { take(); return t.value; }
      if (t.kind === 'str') { take(); return t.value; }
      if (t.kind === 'kw' && t.value === 'NULL') { take(); return null; }
      if (t.kind === 'usage') { take(); return readUsageNumber(t.field); }
      if (t.kind === 'path') { take(); return readJsonText(t.first, t.second); }
      if (t.kind === 'kw' && t.value === 'COALESCE') {
        take();
        expectSym('(');
        const values: Array<number | string | null> = [parseScalar()];
        while (peek()?.kind === 'sym' && (peek() as { kind: 'sym'; value: string }).value === ',') {
          take();
          values.push(parseScalar());
        }
        expectSym(')');
        return values.find((v) => v !== null) ?? null;
      }
      if (t.kind === 'kw' && t.value === 'CASE') {
        take();
        const branches: Array<{ cond: boolean | null; val: number | string | null }> = [];
        while (peek()?.kind === 'kw' && (peek() as { kind: 'kw'; value: string }).value === 'WHEN') {
          take();
          const cond = parseBool();
          expectKw('THEN');
          const val = parseScalar();
          branches.push({ cond, val });
        }
        let elseVal: number | string | null = null;
        if (peek()?.kind === 'kw' && (peek() as { kind: 'kw'; value: string }).value === 'ELSE') {
          take();
          elseVal = parseScalar();
        }
        expectKw('END');
        for (const branch of branches) {
          if (branch.cond === true) return branch.val;
        }
        return elseVal;
      }
      throw new Error(`unexpected SQL atom ${JSON.stringify(t)}`);
    }

    function parseBool(): boolean | null {
      let left = parseAnd();
      while (peek()?.kind === 'kw' && (peek() as { kind: 'kw'; value: string }).value === 'OR') {
        take();
        left = sqlOr(left, parseAnd());
      }
      return left;
    }

    function parseAnd(): boolean | null {
      let left = parsePredicate();
      while (peek()?.kind === 'kw' && (peek() as { kind: 'kw'; value: string }).value === 'AND') {
        take();
        left = sqlAnd(left, parsePredicate());
      }
      return left;
    }

    function parsePredicate(): boolean | null {
      const lhs = parseScalar();
      const op = peek();
      if (op?.kind === 'sym' && op.value === '=') {
        take();
        const rhs = parseScalar();
        if (lhs === null || rhs === null) return null;
        return lhs === rhs;
      }
      if (op?.kind === 'kw' && op.value === 'IN') {
        take();
        expectSym('(');
        const members: Array<number | string | null> = [parseScalar()];
        while (peek()?.kind === 'sym' && (peek() as { kind: 'sym'; value: string }).value === ',') {
          take();
          members.push(parseScalar());
        }
        expectSym(')');
        if (lhs === null) return null;
        if (members.includes(lhs)) return true;
        return members.includes(null) ? null : false;
      }
      if (op?.kind === 'kw' && op.value === 'IS') {
        take();
        expectKw('NOT');
        expectKw('NULL');
        return lhs !== null;
      }
      throw new Error(`unexpected SQL predicate operator ${JSON.stringify(op)}`);
    }

    const result = parseScalar();
    if (pos !== tokens.length) throw new Error(`unconsumed SQL tokens starting at ${JSON.stringify(tokens[pos])}`);
    return result === null ? null : Number(result);
  }

  async function extractRenderedExpressions() {
    const ref = `${TELEMETRY_PSEUDONYM_PREFIX}${'y'.repeat(27)}`;
    const head = {
      session_ref: ref, connector_id: CONNECTOR, source_product: PRODUCT,
      started_at: new Date(), last_seen_at: new Date(), event_count: 1, error_count: 0,
      input_tokens: 0, output_tokens: 0, requests: 0, all_tokens: 0, all_tokens_unknown_convention: 0,
      models: [], efforts: [], connector_handle: 'c', last_phase: 'running',
    };
    const { statements, service } = recordingPool((text) => (/WITH grouped/.test(text) && /e\.session_ref = \$1/.test(text) ? [head] : []));
    await service.sessions(OWN);
    await service.session(OWN, key(ref));
    await service.stats(statsScopeFromOwn(OWN), OWN);

    const extractColumnExpr = (sql: string, alias: string): string | null => {
      const m = new RegExp(`\\s+AS\\s+${alias}\\b`).exec(sql);
      if (!m) return null;
      let depth = 0;
      let inStr = false;
      for (let i = m.index - 1; i >= 0; i -= 1) {
        const ch = sql[i];
        if (ch === "'") inStr = !inStr;
        else if (!inStr) {
          if (ch === ')') depth += 1;
          else if (ch === '(') depth -= 1;
          else if (ch === ',' && depth === 0) {
            return sql.slice(i + 1, m.index).trim();
          }
        }
      }
      return null;
    };

    const unwrapSum = (colExpr: string | null): string | null => {
      if (!colExpr || !colExpr.startsWith('COALESCE(SUM(')) return null;
      const suffix = /\),\s*0\)$/.exec(colExpr);
      if (!suffix) return null;
      return colExpr.slice('COALESCE(SUM('.length, suffix.index).trim();
    };

    const sumExprs = (sql: string) => ({
      all: unwrapSum(extractColumnExpr(sql, 'all_tokens')),
      unknown: unwrapSum(extractColumnExpr(sql, 'all_tokens_unknown_convention')),
    });

    const sumSites = statements.filter((s) => /COALESCE\(SUM\(\(CASE WHEN/.test(s.text));
    // sessions(), session() header, stats() merged summary, stats() merged modelMix.
    expect(sumSites).toHaveLength(4);
    const first = sumExprs(sumSites[0].text);
    expect(first.all).not.toBeNull();
    expect(first.unknown).not.toBeNull();
    for (const site of sumSites.slice(1)) {
      expect(sumExprs(site.text)).toEqual(first);
    }

    const timelineSql = statements.find((s) => /AS context_utilization/.test(s.text))!.text;
    const eventAll = extractColumnExpr(timelineSql, 'all_tokens');
    const eventUnknown = extractColumnExpr(timelineSql, 'all_tokens_unknown_convention');
    expect(eventAll).not.toBeNull();
    expect(eventUnknown).not.toBeNull();
    expect(eventAll!).toContain(first.all!);
    expect(eventUnknown!).toContain(first.unknown!);

    return {
      sumRow: (record: Record<string, any>) => [
        evaluateRenderedSql(first.all!, record),
        evaluateRenderedSql(first.unknown!, record),
      ],
      eventRow: (record: Record<string, any>) => [
        evaluateRenderedSql(eventAll!, record),
        evaluateRenderedSql(eventUnknown!, record),
      ],
    };
  }

  function oTelAttrs(entries: Record<string, string | number | undefined>) {
    return Object.entries(entries)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => ({
        key: k,
        value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v },
      }));
  }

  function storeOtlpJson(signal: 'traces' | 'logs' | 'metrics', body: Record<string, unknown>) {
    const decoded = decodeOtlpJson(signal, body);
    expect(decoded.items).toHaveLength(1);
    const [item] = decoded.items;
    const product = otlpProductOf(item);
    expect(product).toBeTruthy();
    const translated = translateOtlpItem(item, product!);
    if (!translated.ok) throw new Error(`unexpected refusal: ${translated.code} ${translated.message}`);
    const valid = validateTelemetryEnvelope(translated.envelope, { identity: 'content_hash' });
    if (!valid.ok) throw new Error(`invalid translated envelope: ${valid.field} ${valid.message}`);
    const policy = applyTelemetryPolicy(0, translated.envelope, {
      observedAt: new Date('2026-11-14T12:00:00.000Z'),
      attributeAllowlist: OTLP_ATTRIBUTE_PROFILE,
    });
    return { translation: translated.translation, record: policy.record };
  }

  function storeNativeEnvelope(envelope: Record<string, unknown>) {
    const valid = validateTelemetryEnvelope(envelope);
    if (!valid.ok) throw new Error(`invalid native envelope: ${valid.field} ${valid.message}`);
    return applyTelemetryPolicy(0, valid.envelope, { observedAt: new Date('2026-11-14T12:00:00.000Z') }).record;
  }

  test('otlp.claude-code: recorded captures and Anthropic cache read/write count once on top of input + output', async () => {
    const { sumRow, eventRow } = await extractRenderedExpressions();
    const claudeLogs = loadOtlpFixtures()
      .filter((f) => f.producer === 'claude-code' && f.signal === 'logs')
      .flatMap((f) => [...(f.json ? decodeOtlpJson(f.signal, f.json) : decodeOtlpProtobuf(f.signal, f.body)).items]);
    const apiRequests = claudeLogs.filter((item) => {
      const ev = item.attributes.get('event.name')?.value;
      return ev?.kind === 'string' && ev.value === 'api_request';
    });
    expect(apiRequests.length).toBeGreaterThanOrEqual(4);
    for (const item of apiRequests) {
      const translated = translateOtlpItem(item, otlpProductOf(item)!);
      if (!translated.ok) throw new Error(translated.message);
      const record = applyTelemetryPolicy(0, translated.envelope, {
        observedAt: new Date('2026-11-14T12:00:00.000Z'),
        attributeAllowlist: OTLP_ATTRIBUTE_PROFILE,
      }).record;
      expect(record.source.adapter).toBe('otlp.claude-code');
      expect(record.model.provider).toBe('anthropic');
      const expected = Number(record.usage.input_tokens ?? 0)
        + Number(record.usage.output_tokens ?? 0)
        + Number(record.usage.cached_read_tokens ?? 0)
        + Number(record.usage.cached_write_tokens ?? 0);
      expect(sumRow(record)).toEqual([expected, 0]);
      expect(eventRow(record)).toEqual([expected, 0]);
    }

    // Explicit non-zero cache read AND cache write on an otlp.claude-code api_request.
    const crafted = storeOtlpJson('logs', {
      resourceLogs: [{
        resource: { attributes: oTelAttrs({ 'service.name': 'claude-code', 'service.version': '2.0.0' }) },
        scopeLogs: [{
          logRecords: [{
            timeUnixNano: '1763121600000000000',
            attributes: oTelAttrs({
              'event.name': 'api_request',
              'session.id': 'sess-cc-1',
              model: 'claude-opus-5',
              input_tokens: 100,
              output_tokens: 20,
              cache_read_tokens: 50,
              cache_creation_tokens: 30,
            }),
          }],
        }],
      }],
    });
    expect(crafted.translation).toBe('otlp.claude-code');
    expect([crafted.record.source.adapter, crafted.record.model.provider]).toEqual(['otlp.claude-code', 'anthropic']);
    expect(sumRow(crafted.record)).toEqual([200, 0]);
    expect(eventRow(crafted.record)).toEqual([200, 0]);
  });

  test('otlp.openinference: counts input + output whatever the provider, never double-counting Anthropic cache reads', async () => {
    const { sumRow, eventRow } = await extractRenderedExpressions();
    for (const provider of ['anthropic', 'openai', 'vertexai', undefined]) {
      const { translation, record } = storeOtlpJson('traces', {
        resourceSpans: [{
          resource: { attributes: oTelAttrs({ 'service.name': 'custom-agent' }) },
          scopeSpans: [{
            spans: [{
              traceId: '0102030405060708090a0b0c0d0e0f10',
              spanId: '0102030405060708',
              name: 'ChatAnthropic',
              startTimeUnixNano: '1763121600000000000',
              endTimeUnixNano: '1763121601000000000',
              status: { code: 1 },
              attributes: oTelAttrs({
                'openinference.span.kind': 'LLM',
                'llm.provider': provider,
                'llm.model_name': 'claude-sonnet-5',
                'llm.token_count.prompt': 100,
                'llm.token_count.completion': 20,
                'llm.token_count.prompt_details.cache_read': 50,
                'llm.token_count.prompt_details.cache_write': 30,
              }),
            }],
          }],
        }],
      });
      expect(translation).toBe('otlp.openinference');
      expect(record.source.adapter).toBe('otlp.openinference');
      expect(record.model.provider).toBe(provider);
      expect([record.usage.cached_read_tokens, record.usage.cached_write_tokens]).toEqual([50, 30]);
      // Prompt already contains cache reads under OpenInference: 100 + 20 = 120, unknown = 0.
      expect([provider ?? null, ...sumRow(record)]).toEqual([provider ?? null, 120, 0]);
      expect([provider ?? null, ...eventRow(record)]).toEqual([provider ?? null, 120, 0]);
    }
  });

  test('otlp.genai: spans and delta token histograms count input + output whatever the provider, never double-counting Anthropic cache reads', async () => {
    const { sumRow, eventRow } = await extractRenderedExpressions();
    for (const provider of ['anthropic', 'openai', 'gcp.vertex_ai', undefined]) {
      const { translation, record } = storeOtlpJson('traces', {
        resourceSpans: [{
          resource: { attributes: oTelAttrs({ 'service.name': 'genai-service' }) },
          scopeSpans: [{
            spans: [{
              traceId: '1102030405060708090a0b0c0d0e0f10',
              spanId: '1102030405060708',
              name: 'chat claude-sonnet-5',
              startTimeUnixNano: '1763121600000000000',
              endTimeUnixNano: '1763121601000000000',
              status: { code: 1 },
              attributes: oTelAttrs({
                'gen_ai.operation.name': 'chat',
                'gen_ai.provider.name': provider,
                'gen_ai.response.model': 'claude-sonnet-5',
                'gen_ai.usage.input_tokens': 100,
                'gen_ai.usage.output_tokens': 20,
                'gen_ai.usage.cache_read.input_tokens': 50,
                'gen_ai.usage.cache_creation.input_tokens': 30,
              }),
            }],
          }],
        }],
      });
      expect(translation).toBe('otlp.genai');
      expect(record.source.adapter).toBe('otlp.genai');
      expect(record.model.provider).toBe(provider);
      expect([record.usage.cached_read_tokens, record.usage.cached_write_tokens]).toEqual([50, 30]);
      expect([provider ?? null, ...sumRow(record)]).toEqual([provider ?? null, 120, 0]);
      expect([provider ?? null, ...eventRow(record)]).toEqual([provider ?? null, 120, 0]);
    }

    // Delta gen_ai.client.token.usage histogram (with anthropic and with no provider).
    for (const provider of ['anthropic', undefined]) {
      const { translation, record } = storeOtlpJson('metrics', {
        resourceMetrics: [{
          resource: { attributes: oTelAttrs({ 'service.name': 'genai-service' }) },
          scopeMetrics: [{
            metrics: [{
              name: 'gen_ai.client.token.usage',
              histogram: {
                aggregationTemporality: 1,
                dataPoints: [{
                  timeUnixNano: '1763121600000000000',
                  count: '2',
                  sum: 60,
                  attributes: oTelAttrs({
                    'gen_ai.token.type': 'input',
                    'gen_ai.provider.name': provider,
                  }),
                }],
              },
            }],
          }],
        }],
      });
      expect(translation).toBe('otlp.genai');
      expect(record.source.adapter).toBe('otlp.genai');
      expect(sumRow(record)).toEqual([60, 0]);
      expect(eventRow(record)).toEqual([60, 0]);
    }
  });

  test('connector ring, codex, native anthropic, NULL-adapter safety, unknown providers and tokenless rows', async () => {
    const { sumRow, eventRow } = await extractRenderedExpressions();
    // Pin the connector ring's adapter and provider constants directly from cli/relayhall_connector_ring.py.
    const ringSource = readFileSync(
      path.join(__dirname, '..', '..', '..', 'cli', 'relayhall_connector_ring.py'), 'utf8');
    expect(ringSource).toContain('TELEMETRY_ADAPTER = "relayhall-connector-ring"');
    expect(ringSource).toMatch(/TELEMETRY_PROVIDER\s*=\s*\{\s*"claude-code":\s*"anthropic",\s*"codex":\s*"openai",\s*"hermes":\s*"hermes",\s*"antigravity":\s*"antigravity"\s*\}/);

    const ringAnthropic = storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.1',
      event_id: 'ring-cc-1',
      occurred_at: '2026-11-14T12:00:00.000Z',
      source: { product: 'claude-code', adapter: 'relayhall-connector-ring', adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested' },
      correlation: { session_id: 'sess-ring-cc' },
      kind: 'usage',
      phase: 'completed',
      model: { provider: 'anthropic', resolved: 'claude-opus-5', reasoning_effort: 'high' },
      usage: { input_tokens: 100, output_tokens: 20, cached_read_tokens: 50, cached_write_tokens: 30, requests: 1 },
      outcome: { status: 'ok' },
    });
    expect(sumRow(ringAnthropic)).toEqual([200, 0]);
    expect(eventRow(ringAnthropic)).toEqual([200, 0]);

    const ringOpenAi = storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.1',
      event_id: 'ring-cx-1',
      occurred_at: '2026-11-14T12:00:00.000Z',
      source: { product: 'codex', adapter: 'relayhall-connector-ring', adapter_version: '1.0.0', mechanism: 'push', support_level: 'tested' },
      correlation: { session_id: 'sess-ring-cx' },
      kind: 'usage',
      phase: 'completed',
      model: { provider: 'openai', resolved: 'gpt-6', reasoning_effort: 'low' },
      usage: { input_tokens: 100, output_tokens: 10, cached_read_tokens: 40, requests: 1 },
      outcome: { status: 'ok' },
    });
    expect(sumRow(ringOpenAi)).toEqual([110, 0]);
    expect(eventRow(ringOpenAi)).toEqual([110, 0]);

    const codexOtlp = storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.1',
      event_id: 'otlp-cx-1',
      occurred_at: '2026-11-14T12:00:00.000Z',
      source: { product: 'codex', adapter: 'otlp.codex', adapter_version: '1.0.0', mechanism: 'push', support_level: 'experimental' },
      correlation: { session_id: 'sess-otlp-cx' },
      kind: 'model_call',
      phase: 'completed',
      model: { provider: 'openai', resolved: 'gpt-6', reasoning_effort: 'medium' },
      usage: { input_tokens: 100, output_tokens: 10, cached_read_tokens: 40, requests: 1 },
      outcome: { status: 'ok' },
    });
    expect(sumRow(codexOtlp)).toEqual([110, 0]);
    expect(eventRow(codexOtlp)).toEqual([110, 0]);

    // SQL three-valued NULL safety: if source.adapter is NULL on a stored row,
    // `NULL IN ('otlp.openinference', 'otlp.genai')` is UNKNOWN, so the second
    // WHEN branch (`provider = 'anthropic'`) MUST still fire and `NULL OR TRUE`
    // in ALL_TOKENS_UNKNOWN MUST still yield TRUE (0 unknown).
    expect(sumRow({
      source: { adapter: null },
      model: { provider: 'anthropic' },
      usage: { input_tokens: 100, output_tokens: 20, cached_read_tokens: 50, cached_write_tokens: 30 },
    })).toEqual([200, 0]);

    // Non-GenAI / non-OpenInference unknown provider or missing provider -> input + output, all unknown.
    const unknownVendor = storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.0',
      event_id: 'other-1',
      occurred_at: '2026-11-14T12:00:00.000Z',
      source: { product: 'custom', adapter: 'custom-adapter', adapter_version: '1.0.0', mechanism: 'push', support_level: 'experimental' },
      correlation: { session_id: 'sess-other' },
      kind: 'usage',
      phase: 'completed',
      model: { provider: 'acme', resolved: 'acme-1' },
      usage: { input_tokens: 5, output_tokens: 5, cached_read_tokens: 9, requests: 1 },
      outcome: { status: 'ok' },
    });
    expect(sumRow(unknownVendor)).toEqual([10, 10]);
    expect(eventRow(unknownVendor)).toEqual([10, 10]);
    expect(sumRow({
      source: { adapter: 'custom-adapter' },
      model: { provider: null },
      usage: { input_tokens: 5, output_tokens: 5 },
    })).toEqual([10, 10]);

    // A row with no token figures at all: null on timeline events, 0 in SUM aggregates.
    const sessionStart = storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.0',
      event_id: 'sess-start-1',
      occurred_at: '2026-11-14T12:00:00.000Z',
      source: { product: 'claude-code', adapter: 'otlp.claude-code', adapter_version: '1.0.0', mechanism: 'push', support_level: 'experimental' },
      correlation: { session_id: 'sess-cc-start' },
      kind: 'session',
      phase: 'started',
      outcome: { status: 'ok' },
    });
    expect(sumRow(sessionStart)).toEqual([0, 0]);
    expect(eventRow(sessionStart)).toEqual([null, null]);
  });

  test('M-AGY-3 (design v3 section 2.3): antigravity-transcript counts cache reads ON TOP of input for every model it runs, and otlp.genai google stays inclusive', async () => {
    const { sumRow, eventRow } = await extractRenderedExpressions();
    const agy = (model: string, provider: string) => storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.2',
      event_id: `agy:conv:step:${model}`,
      source: { product: 'antigravity', adapter: 'antigravity-transcript', mechanism: 'push' },
      correlation: { session_id: 'conv-agy-1' },
      kind: 'model_call',
      phase: 'completed',
      model: { provider, resolved: model, operation: 'chat' },
      usage: { input_tokens: 3688, cached_read_tokens: 15101, output_tokens: 650, requests: 1 },
    });
    // Gemini, Claude AND GPT under Antigravity: input + cache read + output, all of a known convention.
    for (const [model, provider] of [['gemini-4-argon-high', 'google'], ['claude-opus-5', 'anthropic'], ['gpt-6', 'openai']]) {
      const record = agy(model, provider);
      expect({ model, sum: sumRow(record) }).toEqual({ model, sum: [3688 + 15101 + 650, 0] });
      expect({ model, event: eventRow(record) }).toEqual({ model, event: [3688 + 15101 + 650, 0] });
    }
    // An OTel GenAI row whose provider is google keeps cache reads INSIDE input: the inclusive arm is first.
    const genai = storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.0',
      event_id: 'genai-google-1',
      source: { product: 'hermes', adapter: 'otlp.genai', mechanism: 'push' },
      correlation: { session_id: 'sess-genai-google' },
      kind: 'model_call',
      phase: 'completed',
      model: { provider: 'google', resolved: 'gemini-pro' },
      usage: { input_tokens: 100, cached_read_tokens: 40, output_tokens: 10, requests: 1 },
    });
    expect(sumRow(genai)).toEqual([110, 0]);
    // A native google row that is not Antigravity: input + output, of a KNOWN convention now.
    const nativeGoogle = storeNativeEnvelope({
      schema_version: 'rh.ai.telemetry/1.0',
      event_id: 'native-google-1',
      source: { product: 'hermes', adapter: 'custom-adapter', mechanism: 'push' },
      correlation: { session_id: 'sess-native-google' },
      kind: 'model_call',
      phase: 'completed',
      model: { provider: 'google', resolved: 'gemini-pro' },
      usage: { input_tokens: 100, cached_read_tokens: 40, output_tokens: 10, requests: 1 },
    });
    expect(sumRow(nativeGoogle)).toEqual([110, 0]);
  });
});

describe('telemetry design v3: the linked-session rollup and the usage breakdowns read through the one narrowed read', () => {
  const KEY = { connectorId: CONNECTOR, sourceProduct: PRODUCT, sessionRef: `${TELEMETRY_PSEUDONYM_PREFIX}${'k'.repeat(27)}` };

  test('linkedSessionSummaries: every read opens with the discriminator and the narrowing, keyed by the TRIPLE, never the Account', async () => {
    const { statements, service } = recordingPool();
    await service.linkedSessionSummaries(OWN, [KEY]);
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      const reads = readsOf(statement.text);
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        expect(/^\s*WHERE e\.schema_version IS NOT NULL\s+AND e\.account_id = \$4/.test(read)).toBe(true);
      }
      for (const clause of statement.text.match(/GROUP BY [^\n]*/g) ?? []) expect(clause).not.toContain('account_id');
      expect(statement.params.slice(0, 4)).toEqual([[CONNECTOR], [PRODUCT], [KEY.sessionRef], ACCOUNT]);
    }
    // The correlated last-phase pick carries the whole key.
    const lateral = readsOf(statements[0].text)[1];
    for (const member of ['e.session_ref = g.session_ref', 'e.connector_id = g.connector_id', 'e.source_product = g.source_product']) {
      expect(lateral).toContain(member);
    }
  });

  test('linkedSessionSummaries: no key, no statement; an over-wide key set is refused, never truncated silently', async () => {
    const { statements, service } = recordingPool();
    expect((await service.linkedSessionSummaries(OWN, [])).size).toBe(0);
    expect(statements).toHaveLength(0);
    const many = Array.from({ length: 5_001 }, (_, i) => ({ ...KEY, sessionRef: `${TELEMETRY_PSEUDONYM_PREFIX}${String(i).padStart(27, 'a')}` }));
    await expect(service.linkedSessionSummaries(OWN, many)).rejects.toThrow(/bounded key set/);
  });

  test('connectorUsageRollup: the hours and both breakdowns are narrowed first, bounded, and never grouped by the Account', async () => {
    const { statements, service } = recordingPool();
    const result = await service.connectorUsageRollup(OWN, { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-08T00:00:00Z'), limit: 10 });
    expect(statements).toHaveLength(4);
    for (const statement of statements) {
      for (const read of readsOf(statement.text)) {
        expect(/^\s*WHERE e\.schema_version IS NOT NULL\s+AND e\.account_id = \$3/.test(read)).toBe(true);
      }
      for (const clause of statement.text.match(/GROUP BY [^\n]*/g) ?? []) expect(clause).not.toContain('account_id');
      expect(statement.text).toMatch(/LIMIT \$\d+\s*$/);
    }
    expect(statements[0].text).toContain('AS all_tokens');
    expect(statements[0].text).toContain('AS duration_ms');
    expect(statements.find((s) => /e\.agent_id IS NOT NULL/.test(s.text))).toBeDefined();
    expect(result).toMatchObject({ byConnectorProductModel: [], byAgent: [], breakdownTruncated: false });
  });

  test('presence (TQ4 A): a legacy frame is withheld from an ACTIVE source and from one whose envelopes superseded it', async () => {
    const now = new Date('2026-11-21T12:00:00.000Z');
    const row = (lastSeen: Date, frameAt: Date) => ({
      connector_id: CONNECTOR, source_product: PRODUCT, account_id: ACCOUNT, last_seen_at: lastSeen,
      first_seen_at: lastSeen, event_count: 1, session_count: 1, error_count: 0, last_phase: 'running',
      frame_kind: 'heartbeat', frame_status: null, frame_received_at: frameAt,
    });
    const minutes = (n: number) => new Date(now.getTime() - n * 60_000);
    const serve = async (r: Record<string, unknown>) =>
      (await recordingPool(() => [r]).service.presence(OWN, { now }))[0].connectorFrame;
    // Active source (seen 1 minute ago) with a stale frame from days ago: no frame.
    expect(await serve(row(minutes(1), minutes(60 * 24 * 7)))).toBeNull();
    // Active source whose frame is even NEWER than its envelopes: still no frame — active wins on its own.
    expect(await serve(row(minutes(2), minutes(1)))).toBeNull();
    // Stale source, but its envelopes are newer than the frame by more than the stale window: no frame.
    expect(await serve(row(minutes(20), minutes(60)))).toBeNull();
    // A frame-only picture (frame at least as new as the envelopes, source not active): the frame stays.
    const kept = await serve(row(minutes(30), minutes(25)));
    expect(kept).not.toBeNull();
    expect(kept!.receivedAt).toBe(minutes(25).toISOString());
  });

  test('presence (97dcad3f): marks connectorRetired true when service status/retired_at or principal status is retired', async () => {
    const now = new Date('2026-12-16T12:00:00.000Z');
    const baseRow = {
      connector_id: CONNECTOR, source_product: PRODUCT, account_id: ACCOUNT,
      last_seen_at: now, first_seen_at: now, event_count: 1, session_count: 1, error_count: 0, last_phase: 'running',
      connector_principal_status: 'active', connector_service_status: 'published', connector_retired_at: null,
    };
    const serve = async (overrides: Record<string, unknown>) =>
      (await recordingPool(() => [{ ...baseRow, ...overrides }]).service.presence(OWN, { now }))[0].connectorRetired;

    expect(await serve({})).toBe(false);
    expect(await serve({ connector_principal_status: 'disabled', connector_service_status: 'published' })).toBe(false);
    expect(await serve({ connector_service_status: 'retired', connector_principal_status: 'disabled' })).toBe(true);
    expect(await serve({ connector_retired_at: now })).toBe(true);
    expect(await serve({ connector_principal_status: 'retired', connector_service_status: null })).toBe(true);
  });
});


describe('E1089 telemetry perf fast slice: merged stats, bounded concurrency, modelMixByHarness, page-1-only totals', () => {
  test('stats() issues merged SQL queries (<= 4 total) with bounded concurrency (<= 2 in-flight)', async () => {
    const statements: Array<{ text: string; params: unknown[] }> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const pool = {
      query: jest.fn(async (text: string, params: unknown[] = []) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        statements.push({ text, params });
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        if (/row_kind/.test(text)) {
          return {
            rows: [
              {
                row_kind: 'totals', events: 10, sessions: 2, sources: 2, errors: 0, requests: 5,
                input_tokens: 100, output_tokens: 50, cached_read_tokens: 10, reasoning_tokens: 0,
                tool_tokens: 0, all_tokens: 160, all_tokens_unknown_convention: 0,
                short_sessions: 1, short_events: 2,
              },
              { row_kind: 'effort', effort: 'high', effort_sessions: 1 },
            ],
          };
        }
        if (/mix_kind/.test(text)) {
          return {
            rows: [
              {
                mix_kind: 'overall', source_product: null, provider: 'anthropic', model: 'claude-opus-5',
                events: 8, input_tokens: 80, output_tokens: 40, all_tokens: 130, all_tokens_unknown_convention: 0,
              },
              {
                mix_kind: 'harness', source_product: 'claude-code', provider: 'anthropic', model: 'claude-opus-5',
                events: 5, input_tokens: 50, output_tokens: 25, all_tokens: 85, all_tokens_unknown_convention: 0,
              },
              {
                mix_kind: 'harness', source_product: 'antigravity', provider: 'anthropic', model: 'claude-opus-5',
                events: 3, input_tokens: 30, output_tokens: 15, all_tokens: 45, all_tokens_unknown_convention: 0,
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const service = new TelemetryProjectionService(pool as never);
    const stats = await service.stats(statsScopeFromOwn(OWN), OWN);

    // 4 statements total: merged summary, merged modelMix, cost, coverage (down from 6 sequential scans).
    expect(statements).toHaveLength(4);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBe(2);
    expect(stats.totals).toMatchObject({
      events: 10, sessions: 2, sources: 2, shortSessions: 1, shortSessionEvents: 2, allTokens: 160,
    });
    expect(stats.effortMix).toEqual([{ effort: 'high', sessions: 1 }, { effort: null, sessions: 0 }]);
    expect(stats.modelMix).toEqual([
      {
        provider: 'anthropic', model: 'claude-opus-5', events: 8,
        inputTokens: 80, outputTokens: 40, totalTokens: 120, allTokens: 130, allTokensUnknownConvention: 0,
      },
    ]);
    expect(stats.modelMixByHarness).toEqual([
      {
        sourceProduct: 'claude-code', provider: 'anthropic', model: 'claude-opus-5', events: 5,
        inputTokens: 50, outputTokens: 25, totalTokens: 75, allTokens: 85, allTokensUnknownConvention: 0,
      },
      {
        sourceProduct: 'antigravity', provider: 'anthropic', model: 'claude-opus-5', events: 3,
        inputTokens: 30, outputTokens: 15, totalTokens: 45, allTokens: 45, allTokensUnknownConvention: 0,
      },
    ]);
  });

  test('sessions() returns null totals and uses limit+1 lookahead on offset > 0', async () => {
    const mkRow = (idx: number) => ({
      session_ref: `${TELEMETRY_PSEUDONYM_PREFIX}${String(idx).padStart(27, 'a')}`,
      connector_id: CONNECTOR,
      source_product: 'claude-code',
      started_at: new Date('2026-11-27T10:00:00.000Z'),
      last_seen_at: new Date(`2026-11-27T10:0${idx}:00.000Z`),
      last_phase: 'completed',
      event_count: 4,
      error_count: 0,
      models: ['claude-opus-5'],
      efforts: ['high'],
      input_tokens: 10,
      output_tokens: 5,
      all_tokens: 15,
      all_tokens_unknown_convention: 0,
      requests: 1,
    });
    // 3 rows returned for limit=2 => hasMore=true, trims to 2, nextOffset=4, totals are null.
    const { service } = recordingPool(() => [mkRow(3), mkRow(2), mkRow(1)]);
    const page2 = await service.sessions(OWN, { limit: 2, offset: 2 });
    expect(page2.sessions).toHaveLength(2);
    expect(page2.total).toBeNull();
    expect(page2.hiddenCount).toBeNull();
    expect(page2.shortCount).toBeNull();
    expect(page2.nextOffset).toBe(4);
    expect(page2.offset).toBe(2);
  });
});

describe('E1114 keyset cursor codec, ceilUtcHour, and split sessionsCounts contract', () => {
  test('encodeSessionCursor / decodeSessionCursor round-trips cleanly and rejects malformed tokens', () => {
    const token = encodeSessionCursor({
      lastSeenAt: '2026-11-27T12:34:56.789Z',
      connectorId: '11111111-1111-4111-8111-111111111111',
      sourceProduct: 'claude-code',
      sessionRef: 'rhp_session_abc',
    });
    expect(decodeSessionCursor(token)).toEqual({
      v: 1,
      lastSeenAt: '2026-11-27T12:34:56.789Z',
      connectorId: '11111111-1111-4111-8111-111111111111',
      sourceProduct: 'claude-code',
      sessionRef: 'rhp_session_abc',
    });

    expect(decodeSessionCursor('')).toBeNull();
    expect(decodeSessionCursor('not-base64url!!')).toBeNull();
    expect(decodeSessionCursor(Buffer.from('{"v":2}').toString('base64url'))).toBeNull();
    expect(decodeSessionCursor(Buffer.from(JSON.stringify({
      v: 1, lastSeenAt: 'not-a-date', connectorId: '11111111-1111-4111-8111-111111111111',
      sourceProduct: 'claude-code', sessionRef: 'rhp_1',
    })).toString('base64url'))).toBeNull();
    expect(decodeSessionCursor(Buffer.from(JSON.stringify({
      v: 1, lastSeenAt: '2026-11-27T12:00:00.000Z', connectorId: 'bad-uuid',
      sourceProduct: 'claude-code', sessionRef: 'rhp_1',
    })).toString('base64url'))).toBeNull();
  });

  test('ceilUtcHour preserves exact top-of-hour instants and rounds partial hours up', () => {
    expect(ceilUtcHour(new Date('2026-11-27T12:00:00.000Z')).toISOString()).toBe('2026-11-27T12:00:00.000Z');
    expect(ceilUtcHour(new Date('2026-11-27T12:00:00.001Z')).toISOString()).toBe('2026-11-27T13:00:00.000Z');
    expect(ceilUtcHour(new Date('2026-11-27T12:45:00.000Z')).toISOString()).toBe('2026-11-27T13:00:00.000Z');
  });

  test('sessionsCounts narrows every query by account_id when scope is OWN', async () => {
    const { statements, service } = recordingPool(() => [{ short_count: 2, listed_total: 5 }]);
    const counts = await service.sessionsCounts(OWN, { includeShort: false });
    expect(counts.shortCount).toBe(2);
    expect(counts.hiddenCount).toBe(2);
    expect(counts.total).toBe(5);
    expect(statements).toHaveLength(1);
    expect(statements[0].params).toContain(ACCOUNT);
  });
});

describe('E1492 activeSessionCounts presence counter contract', () => {
  test('narrows by OWN account, excludes terminal session-kind closures, and bounds by TELEMETRY_STALE_MS', async () => {
    const now = new Date('2026-12-07T12:00:00.000Z');
    const { statements, service } = recordingPool(() => [
      { connector_id: CONNECTOR, source_product: 'claude-code', active_count: '2' },
      { connector_id: CONNECTOR, source_product: 'mcp', active_count: '1' },
    ]);
    const counts = await service.activeSessionCounts(OWN, { now });
    expect(counts.get(`${CONNECTOR}:claude-code`)).toBe(2);
    expect(counts.get(`${CONNECTOR}:mcp`)).toBe(1);
    expect(statements).toHaveLength(1);
    const [stmt] = statements;
    expect(stmt.text).toContain('e.schema_version IS NOT NULL');
    expect(stmt.text).toMatch(/e\.account_id = \$\d+/);
    expect(stmt.text).toContain('e.observed_at >= $1');
    expect(stmt.text).toContain("WHERE NOT (event_kind = 'session' AND last_phase IN ('completed', 'failed', 'cancelled'))");
    expect((stmt.params[0] as Date).getTime()).toBe(now.getTime() - TELEMETRY_STALE_MS);
    expect(stmt.params).toContain(ACCOUNT);
  });

  test('under ROOT binds no account_id and narrows with AND TRUE', async () => {
    const { statements, service } = recordingPool(() => []);
    await service.activeSessionCounts(ROOT);
    expect(statements).toHaveLength(1);
    expect(statements[0].params).not.toContain(ACCOUNT);
    expect(statements[0].text).toContain('AND TRUE');
  });
});
