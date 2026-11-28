/**
 * CLI step-up design §7.1 / §8, slice CS-1: migration 174 against a REAL
 * migrated PostgreSQL.
 *
 * What it proves, on stored rows:
 *   * the file is replay-safe: running it again changes no constraint, column
 *     or index;
 *   * `audit_events` admits `cli_session` only in its full shape (transport
 *     `cli`, a hand-off id, a requester) and admits transport `cli` only on a
 *     `cli_session` row; every pre-174 shape still writes, with NULL in the
 *     three new columns; the closed set is still closed;
 *   * `cli_handoffs` makes a broken lifecycle unrepresentable (an approved row
 *     without its approver session, an act without its binding, a read with
 *     one, a non-loopback redirect, a malformed challenge or hash);
 *   * `step_up_tokens.handoff_id` names a real hand-off, and a hand-off whose
 *     step-up rows exist cannot be deleted out from under them;
 *   * the requester flag lives only on an `api_key` credential.
 *
 * It FAILS — never skips — without `RELAYHALL_TEST_DB_URL`
 * (`npm run test:cli-handoffs-schema`). It writes principals, credentials, a
 * login session, hand-offs, step-up tokens and audit rows, inside transactions
 * it rolls back, except for the audit rows (the ledger is append-only), which
 * carry the run's own marker.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { replayInRolledBackTransaction, setAsideRowsOnlyLaterMigrationsAdmit } from './support/migrationReplay';

const TEST_DB_URL = process.env.RELAYHALL_TEST_DB_URL;
if (!TEST_DB_URL) {
  throw new Error(
    'RELAYHALL_TEST_DB_URL is not set. The CLI hand-off schema gate measures constraints on stored rows '
    + 'against a REAL PostgreSQL and refuses to skip. Create a disposable database, load database/init.sql, '
    + 'run npm run migrate, and set RELAYHALL_TEST_DB_URL to it.',
  );
}
const parsed = new URL(TEST_DB_URL);
const TEST_DB_NAME = decodeURIComponent(parsed.pathname.slice(1));
const localFixture = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
  && /test|contract|fixture/i.test(TEST_DB_NAME) && !/^clawboard(?:_|$)/i.test(TEST_DB_NAME);
const ciFixture = process.env.CI === 'true' && parsed.hostname === 'postgres' && TEST_DB_NAME === 'relayhall_ci';
if (!localFixture && !ciFixture) {
  throw new Error('The CLI hand-off schema gate writes: point RELAYHALL_TEST_DB_URL at a local disposable test database or the CI service database.');
}

Object.assign(process.env, {
  DB_HOST: parsed.hostname,
  DB_PORT: parsed.port || '5432',
  DB_NAME: TEST_DB_NAME,
  DB_USER: decodeURIComponent(parsed.username),
  DB_PASSWORD: decodeURIComponent(parsed.password),
  NODE_ENV: 'test',
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pool } = require('../db/connection');

const MIGRATION = fs.readFileSync(path.join(__dirname, '../migrations/174_cli_handoffs.sql'), 'utf8');
const RUN = crypto.randomBytes(4).toString('hex');
const hex64 = () => crypto.randomBytes(32).toString('hex');
const CHALLENGE = crypto.createHash('sha256').update('verifier').digest('base64url');

interface Client { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>; release: () => void }

async function inRolledBack<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client: Client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await work(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** Run one statement under a savepoint and answer the constraint it broke, if any. */
async function violation(client: Client, text: string, params: unknown[] = []): Promise<string | null> {
  await client.query('SAVEPOINT probe');
  try {
    await client.query(text, params);
    await client.query('RELEASE SAVEPOINT probe');
    return null;
  } catch (error: any) {
    await client.query('ROLLBACK TO SAVEPOINT probe');
    return String(error?.constraint ?? error?.code ?? 'error');
  }
}

async function seed(client: Client) {
  const account = await client.query(
    `INSERT INTO principals (kind, handle, display_name, status, role) VALUES ('human', $1, $1, 'active', 'editor') RETURNING id`,
    [`cs1-account-${RUN}`],
  );
  const accountId = account.rows[0].id;
  const connector = await client.query(
    `INSERT INTO principals (kind, handle, display_name, status, role, parent_principal_id, purpose, own_expression)
     VALUES ('service', $1, $1, 'active', 'user', $2, 'CS-1 schema drill connector', $3::jsonb) RETURNING id`,
    [`cs1-connector-${RUN}`, accountId, JSON.stringify({ scopes: 'parent', objects: 'parent' })],
  );
  const connectorId = connector.rows[0].id;
  const key = await client.query(
    `INSERT INTO principal_credentials (principal_id, credential_type, key_id, secret_hash, label)
     VALUES ($1, 'api_key', $2, $3, 'cs1 key') RETURNING id`,
    [connectorId, `k${RUN}`, hex64()],
  );
  const password = await client.query(
    `INSERT INTO principal_credentials (principal_id, credential_type, secret_hash, label)
     VALUES ($1, 'password', $2, 'cs1 password') RETURNING id`,
    [accountId, '$2b$04$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234'],
  );
  const session = await client.query(
    `INSERT INTO auth_sessions (principal_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 hour') RETURNING id`,
    [accountId, hex64()],
  );
  return {
    accountId, connectorId,
    keyId: key.rows[0].id, passwordId: password.rows[0].id, sessionId: session.rows[0].id,
  };
}

function handoffInsert(fields: Record<string, unknown>): { text: string; params: unknown[] } {
  const columns = Object.keys(fields);
  return {
    text: `INSERT INTO cli_handoffs (${columns.join(', ')}) VALUES (${columns.map((_c, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    params: columns.map((c) => fields[c]),
  };
}

function actHandoff(s: Awaited<ReturnType<typeof seed>>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'act', registry_act: 'grant.revoke', method: 'DELETE', route: '/grants/00000000-0000-4000-8000-000000000001',
    body: JSON.stringify({}), body_sha256: hex64(), action: 'grant.revoke', target_id: '00000000-0000-4000-8000-000000000001',
    code_challenge: CHALLENGE, redirect_uri: 'http://127.0.0.1:53111/relayhall-cli/callback', pairing_phrase_sha256: hex64(),
    requested_by_principal_id: s.connectorId, requested_by_credential_id: s.keyId, requester_account_id: s.accountId,
    ...overrides,
  };
}

async function catalogue(q: { query: (sql: string) => Promise<{ rows: any[] }> } = pool): Promise<string> {
  const constraints = await q.query(
    `SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid IN ('cli_handoffs'::regclass, 'audit_events'::regclass, 'step_up_tokens'::regclass, 'principal_credentials'::regclass)
      ORDER BY 1, 2`,
  );
  const columns = await q.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name IN ('cli_handoffs', 'audit_events', 'step_up_tokens', 'principal_credentials') ORDER BY 1, 2`,
  );
  const indexes = await q.query(
    `SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE tablename IN ('cli_handoffs', 'audit_events', 'step_up_tokens', 'principal_credentials') ORDER BY 1, 2`,
  );
  return JSON.stringify([constraints.rows, columns.rows, indexes.rows]);
}

afterAll(async () => {
  await pool.end();
});

describe('migration 174 is replay-safe', () => {
  it('a second run changes no constraint, column or index', async () => {
    // Migration 199 (F8) later widens audit_events_auth_method_check with
    // gateway_obo, so replay inside a rolled-back transaction after setting aside
    // later-admitted rows and verify idempotence + schema invariance.
    await replayInRolledBackTransaction(pool, 'the replay of migration 174', async (client) => {
      await client.query('ALTER TABLE audit_events DISABLE TRIGGER trg_audit_events_no_update_delete');
      await setAsideRowsOnlyLaterMigrationsAdmit(client, '174_cli_handoffs.sql');
      await client.query('ALTER TABLE audit_events ENABLE TRIGGER trg_audit_events_no_update_delete');
      await client.query(MIGRATION);
      const once = await catalogue(client);
      await client.query(MIGRATION);
      expect(await catalogue(client)).toBe(once);
    });
  });

  it('the 087 CHECK keeps its name and only gains cli_session', async () => {
    const result = await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'audit_events'::regclass AND conname = 'audit_events_auth_method_check'`,
    );
    expect(result.rows).toHaveLength(1);
    const values = [...String(result.rows[0].def).matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
    expect(values).toEqual([
      'cli_session', 'dashboard_jwt', 'gateway_obo', 'legacy_api_key', 'local_admin', 'principal_api_key',
      'reports_read_key', 'session', 'system', 'unknown',
    ]);
  });
});

describe('audit_events: cli_session only in its full shape', () => {
  const insert = `INSERT INTO audit_events (action, actor_handle, auth_method, resource_type, metadata, transport, handoff_id, requested_by_principal_id)
                  VALUES ($1, $2, $3, 'principal', $4::jsonb, $5, $6, $7)`;

  it('every pre-174 shape still writes, with NULL in the three new columns', async () => {
    const result = await pool.query(
      `INSERT INTO audit_events (action, actor_handle, auth_method, resource_type, metadata)
       VALUES ('cs1.legacy_shape', $1, 'session', 'principal', $2::jsonb) RETURNING transport, handoff_id, requested_by_principal_id`,
      [`cs1-${RUN}`, JSON.stringify({ run: RUN })],
    );
    expect(result.rows[0]).toEqual({ transport: null, handoff_id: null, requested_by_principal_id: null });
  });

  it('admits a complete cli_session row and api/mcp transports on other kinds', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const marker = JSON.stringify({ run: RUN });
      expect(await violation(client, insert, ['cs1.cli_act', `cs1-${RUN}`, 'cli_session', marker, 'cli', crypto.randomUUID(), s.connectorId])).toBeNull();
      expect(await violation(client, insert, ['cs1.api_row', `cs1-${RUN}`, 'session', marker, 'api', null, null])).toBeNull();
      expect(await violation(client, insert, ['cs1.mcp_row', `cs1-${RUN}`, 'principal_api_key', marker, 'mcp', null, null])).toBeNull();
      // A lifecycle row of a hand-off (the requester's `rh_` start) names it without being cli.
      expect(await violation(client, insert, ['cs1.start_row', `cs1-${RUN}`, 'principal_api_key', marker, 'api', crypto.randomUUID(), s.connectorId])).toBeNull();
    });
  });

  it.each([
    ['cli_session without transport', ['cli_session', null, 'H', 'R'], 'audit_events_cli_session_shape'],
    ['cli_session on the api transport', ['cli_session', 'api', 'H', 'R'], 'audit_events_cli_session_shape'],
    ['cli_session without a hand-off id', ['cli_session', 'cli', null, 'R'], 'audit_events_cli_session_shape'],
    ['cli_session without a requester', ['cli_session', 'cli', 'H', null], 'audit_events_cli_session_shape'],
    ['transport cli on a session row', ['session', 'cli', 'H', 'R'], 'audit_events_cli_session_shape'],
    ['an unknown transport', ['session', 'ws', null, null], 'audit_events_transport_check'],
    ['an auth method outside the closed set', ['cli', null, null, null], 'audit_events_auth_method_check'],
  ])('refuses %s', async (_label, [method, transport, handoff, requester], constraint) => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const params = ['cs1.refused', `cs1-${RUN}`, method, JSON.stringify({ run: RUN }), transport,
        handoff === 'H' ? crypto.randomUUID() : null, requester === 'R' ? s.connectorId : null];
      expect(await violation(client, insert, params)).toBe(constraint);
    });
  });
});

describe('cli_handoffs: a broken lifecycle is unrepresentable', () => {
  it('admits a pending act hand-off with database-clock expiry, and a pending read hand-off', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const act = handoffInsert(actHandoff(s));
      const row = await client.query(act.text.replace('RETURNING id', 'RETURNING id, state, expires_at - created_at AS ttl'), act.params);
      expect(row.rows[0].state).toBe('pending');
      expect(row.rows[0].ttl).toMatchObject({ minutes: 5 });
      const read = handoffInsert(actHandoff(s, {
        kind: 'read', registry_act: 'approvals.read', method: 'GET', route: '/approvals',
        body: null, body_sha256: null, action: null, target_id: null, redirect_uri: null,
      }));
      expect(await violation(client, read.text, read.params)).toBeNull();
    });
  });

  it('walks pending -> approved -> exchanged -> used only with each state\'s evidence', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const act = handoffInsert(actHandoff(s));
      const id = (await client.query(act.text, act.params)).rows[0].id;
      const set = (sql: string, params: unknown[] = []) => violation(client, `UPDATE cli_handoffs SET ${sql} WHERE id = '${id}'`, params);
      expect(await set(`state = 'approved'`)).toBe('cli_handoffs_state_shape');
      expect(await set(`state = 'approved', approver_principal_id = $1, approved_at = NOW(), code_hash = $2, code_expires_at = NOW() + INTERVAL '60 seconds'`,
        [s.accountId, hex64()])).toBe('cli_handoffs_state_shape');
      expect(await set(`state = 'approved', approver_principal_id = $1, approver_session_id = $2, approved_at = NOW(), code_hash = $3, code_expires_at = NOW() + INTERVAL '60 seconds'`,
        [s.accountId, s.sessionId, hex64()])).toBeNull();
      expect(await set(`state = 'exchanged', exchanged_at = NOW()`)).toBe('cli_handoffs_state_shape');
      expect(await set(`state = 'exchanged', exchanged_at = NOW(), act_token_hash = $1, act_expires_at = NOW() + INTERVAL '120 seconds'`, [hex64()])).toBeNull();
      expect(await set(`state = 'used'`)).toBe('cli_handoffs_state_shape');
      expect(await set(`state = 'used', used_at = NOW(), outcome_status = 204`)).toBeNull();
      expect(await set(`outcome_status = 99`)).toBe('cli_handoffs_outcome_status_check');
    });
  });

  it('a closed row carries its close time', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const act = handoffInsert(actHandoff(s));
      const id = (await client.query(act.text, act.params)).rows[0].id;
      expect(await violation(client, `UPDATE cli_handoffs SET state = 'closed' WHERE id = $1`, [id])).toBe('cli_handoffs_state_shape');
      expect(await violation(client, `UPDATE cli_handoffs SET state = 'closed', closed_at = NOW() WHERE id = $1`, [id])).toBeNull();
    });
  });

  it.each([
    ['an act without its step-up binding', { action: null }, 'cli_handoffs_kind_shape'],
    ['an act without its body digest', { body_sha256: null }, 'cli_handoffs_kind_shape'],
    ['a read hand-off carrying a binding', { kind: 'read', body: null, body_sha256: null }, 'cli_handoffs_kind_shape'],
    ['an unknown kind', { kind: 'write' }, 'cli_handoffs_kind_check'],
    ['an unknown state', { state: 'done' }, 'cli_handoffs_state_check'],
    ['an unknown method', { method: 'TRACE' }, 'cli_handoffs_method_check'],
    ['a relative route', { route: 'grants/x' }, 'cli_handoffs_route_check'],
    ['a malformed registry name', { registry_act: 'Grant Revoke' }, 'cli_handoffs_registry_act_check'],
    ['a plain challenge', { code_challenge: 'verifier' }, 'cli_handoffs_code_challenge_check'],
    ['a localhost redirect', { redirect_uri: 'http://localhost:53111/relayhall-cli/callback' }, 'cli_handoffs_redirect_uri_check'],
    ['a remote redirect', { redirect_uri: 'https://evil.example.test/relayhall-cli/callback' }, 'cli_handoffs_redirect_uri_check'],
    ['another callback path', { redirect_uri: 'http://127.0.0.1:53111/elsewhere' }, 'cli_handoffs_redirect_uri_check'],
    ['an uppercase hash', { body_sha256: 'A'.repeat(64) }, 'cli_handoffs_hash_shape'],
    ['an over-long label', { client_label: 'x'.repeat(65) }, 'cli_handoffs_display_bounds'],
  ])('refuses %s', async (_label, overrides, constraint) => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const row = handoffInsert(actHandoff(s, overrides as Record<string, unknown>));
      expect(await violation(client, row.text, row.params)).toBe(constraint);
    });
  });

  it('admits the IPv6 loopback callback and the typed-back (NULL) redirect', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      for (const redirect of ['http://[::1]:53111/relayhall-cli/callback', null]) {
        const row = handoffInsert(actHandoff(s, { redirect_uri: redirect }));
        expect(await violation(client, row.text, row.params)).toBeNull();
      }
    });
  });

  it('one code and one act token belong to one hand-off', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const code = hex64();
      const approved = (extra: Record<string, unknown>) => actHandoff(s, {
        state: 'approved', approver_principal_id: s.accountId, approver_session_id: s.sessionId,
        approved_at: new Date().toISOString(), code_hash: code, code_expires_at: new Date(Date.now() + 60_000).toISOString(), ...extra,
      });
      const first = handoffInsert(approved({}));
      expect(await violation(client, first.text, first.params)).toBeNull();
      const second = handoffInsert(approved({}));
      expect(await violation(client, second.text, second.params)).toBe('ux_cli_handoffs_code_hash');
    });
  });
});

describe('step_up_tokens.handoff_id and the requester flag', () => {
  it('a step-up names a real hand-off, and its hand-off cannot be deleted from under it', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const act = handoffInsert(actHandoff(s));
      const handoffId = (await client.query(act.text, act.params)).rows[0].id;
      const token = `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at, handoff_id)
                     VALUES ($1, $2, 'grant.revoke', 'x', 'password', NOW() + INTERVAL '2 minutes', $3)`;
      expect(await violation(client, token, [hex64(), s.accountId, crypto.randomUUID()])).toBe('step_up_tokens_handoff_id_fkey');
      expect(await violation(client, token, [hex64(), s.accountId, handoffId])).toBeNull();
      expect(await violation(client, 'DELETE FROM cli_handoffs WHERE id = $1', [handoffId])).toBe('step_up_tokens_handoff_id_fkey');
      // An ordinary step-up is unchanged: no hand-off at all.
      const ordinary = await client.query(
        `INSERT INTO step_up_tokens (token_hash, principal_id, action, target_id, method, expires_at)
         VALUES ($1, $2, 'grant.revoke', 'x', 'password', NOW() + INTERVAL '2 minutes') RETURNING handoff_id`,
        [hex64(), s.accountId],
      );
      expect(ordinary.rows[0].handoff_id).toBeNull();
    });
  });

  it('the requester flag is NULL by default and only an api_key credential can carry it', async () => {
    await inRolledBack(async (client) => {
      const s = await seed(client);
      const flag = await client.query('SELECT cli_handoff_requester_at FROM principal_credentials WHERE id = $1', [s.keyId]);
      expect(flag.rows[0].cli_handoff_requester_at).toBeNull();
      expect(await violation(client, 'UPDATE principal_credentials SET cli_handoff_requester_at = NOW() WHERE id = $1', [s.keyId])).toBeNull();
      expect(await violation(client, 'UPDATE principal_credentials SET cli_handoff_requester_at = NOW() WHERE id = $1', [s.passwordId]))
        .toBe('pcred_cli_handoff_requester_api_key');
    });
  });
});
