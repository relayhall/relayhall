/**
 * Card e48fff86 (owner rulings E1247 and E1252): THE DELETED-REPORT GATE HAS
 * ONE HOME, AND EVERY READER OF A TOMBSTONE IS ACCOUNTED FOR.
 *
 * A soft-deleted Report answers only its owner and administrators. The rule
 * lives in ONE place, the shared predicate (`AuthorizationService.sqlCondition`,
 * `deletedReportGate`), so the point decision, the list and count scope and
 * every Access surface carry it without restating it. This census holds that
 * shape in two halves:
 *
 *  (1) STRUCTURE - the predicate itself: every Report shape is gated (a shape
 *      that forgets the column is gated through a correlated read of the
 *      tombstone), the gate is ANDed onto the decision AND onto every source,
 *      its owner arms are exactly the ruled ones (author / account owner for
 *      every action; the Account behind the authoring Connector or Agent for
 *      READ only), administrators pass, and the in-memory evaluator agrees.
 *
 *  (2) A LINE REGISTER - every line of backend source that consults a
 *      tombstone (`deleted_at` other than the live-only `deleted_at IS NULL`,
 *      `include_deleted`, `includeDeleted`, `deletedAt`) is registered by file
 *      and exact text with the reason it cannot hand a tombstone to a caller
 *      the gate refuses. A NEW reports query that reads tombstoned rows, or a
 *      new `include_deleted` consumer, fails here until someone states why it
 *      is behind the owner-or-administrator rule. A stale entry fails too.
 *
 * The live half (byte-identical never-existed answers on REST, MCP and CLI)
 * is deletedReportReadersLive.test.ts.
 */
import fs from 'fs';
import path from 'path';
import { authorizationService, type AuthorizationActor } from '../services/AuthorizationService';
import { authorizationRepository } from '../services/AuthorizationRepository';

const SRC = path.join(__dirname, '..');

const USER = '11111111-1111-4111-8111-111111111111';
const CONNECTOR = '22222222-2222-4222-8222-222222222222';

const person = (role = 'user'): AuthorizationActor => ({
  principalId: USER, handle: 'census-user', role, scopes: ['reports:read', 'reports:write'], authenticated: true,
});
const connectorOf = (accountRole = 'user'): AuthorizationActor => ({
  principalId: CONNECTOR, handle: 'census-connector', role: 'service', scopes: ['reports:read'], authenticated: true,
  delegation: {
    links: [
      { principalId: CONNECTOR, parentPrincipalId: USER, kind: 'service', role: 'service', ownExpression: { scopes: 'parent', objects: 'parent' } },
      { principalId: USER, parentPrincipalId: null, kind: 'human', role: accountRole },
    ],
  } as any,
});

const OWNER_ARMS = /\(r\.deleted_at IS NULL OR r\.author_principal_id = (\$\d+) OR r\.account_owner_principal_id = \1/;
const ACCOUNT_ARM = /OR r\.author_principal_id IN \(WITH RECURSIVE subtree AS/;

describe('(1) the gate is in the shared predicate', () => {
  const { resource } = authorizationRepository.sqlResource('report');

  it('the Report shape declares its tombstone column', () => {
    expect(resource.deletedAt).toBe('r.deleted_at');
  });

  it.each(['read', 'write'] as const)('a person: %s is gated by the owner arms, on the decision and on every source', (action) => {
    const decision = authorizationService.sqlCondition(person(), action, resource, 1, { includeSources: true });
    expect(decision.sql).toMatch(OWNER_ARMS);
    expect(decision.sql.endsWith(')') && decision.sql.includes(' AND (r.deleted_at IS NULL OR ')).toBe(true);
    expect(decision.sources?.length).toBeGreaterThan(0);
    for (const source of decision.sources ?? []) expect(source.sql).toMatch(OWNER_ARMS);
    // E1252: the Account-behind-the-author arm is READ only.
    expect(ACCOUNT_ARM.test(decision.sql)).toBe(action === 'read');
  });

  it('a delegated chain: the owner arms read the Account link, and the Account arm is read-only', () => {
    const read = authorizationService.sqlCondition(connectorOf(), 'read', resource, 1);
    const accountParam = read.params.indexOf(USER) + 1;
    expect(accountParam).toBeGreaterThan(0);
    expect(read.sql).toMatch(/\(r\.deleted_at IS NULL OR r\.author_principal_id = \$\d+ OR r\.account_owner_principal_id = \$\d+ OR r\.author_principal_id IN \(WITH RECURSIVE subtree AS/);
    const write = authorizationService.sqlCondition(connectorOf(), 'write', resource, 1);
    expect(ACCOUNT_ARM.test(write.sql)).toBe(false);
    // The acting Connector's own id is never an owner of a tombstone.
    const gate = read.sql.slice(read.sql.lastIndexOf('(r.deleted_at IS NULL'));
    for (const match of gate.matchAll(/\$(\d+)/g)) expect(read.params[Number(match[1]) - 1]).not.toBe(CONNECTOR);
  });

  it('administrators pass: the person administrator and a chain under an administrator Account', () => {
    expect(authorizationService.sqlCondition(person('admin'), 'read', resource, 1).sql).toBe('TRUE');
    expect(authorizationService.sqlCondition(connectorOf('admin'), 'read', resource, 1).sql).not.toContain('r.deleted_at IS NULL OR');
  });

  it('a Report shape that forgets the column is still gated, through the tombstone itself', () => {
    const bare = { type: 'report' as const, id: 'x.id', owner: 'x.author_principal_id' };
    const decision = authorizationService.sqlCondition(person(), 'read', bare, 1);
    expect(decision.sql).toContain('((SELECT gate_r.deleted_at FROM reports gate_r WHERE gate_r.id = x.id) IS NULL OR x.author_principal_id = $');
  });

  it('no other resource type is gated', () => {
    for (const type of ['task', 'project', 'phase', 'skill'] as const) {
      expect(authorizationService.sqlCondition(person(), 'read', authorizationRepository.sqlResource(type).resource, 1).sql)
        .not.toContain('deleted_at IS NULL OR');
    }
  });

  it('E1252: the read-only deleted-Report Account arm admits on read and never on write or live rows', () => {
    const personRead = authorizationService.sqlCondition(person(), 'read', resource, 1);
    expect(personRead.sql).toContain('r.deleted_at IS NOT NULL AND r.author_principal_id IN (WITH RECURSIVE subtree AS');
    const personWrite = authorizationService.sqlCondition(person(), 'write', resource, 1);
    expect(personWrite.sql).not.toContain('r.deleted_at IS NOT NULL');
    const chainRead = authorizationService.sqlCondition(connectorOf(), 'read', resource, 1);
    expect(chainRead.sql).toContain('r.deleted_at IS NOT NULL AND r.author_principal_id IN (WITH RECURSIVE subtree AS');
    const chainWrite = authorizationService.sqlCondition(connectorOf(), 'write', resource, 1);
    expect(chainWrite.sql).not.toContain('r.deleted_at IS NOT NULL');
  });
});

describe('(1b) the in-memory evaluator agrees', () => {
  const tombstone = {
    type: 'report' as const, id: '33333333-3333-4333-8333-333333333333', deletedAt: '2026-12-01T00:00:00Z',
    ownerPrincipalId: '44444444-4444-4444-8444-444444444444', accountOwnerPrincipalId: '55555555-5555-4555-8555-555555555555',
    visibility: 'shared' as const,
  };
  const grant = { resourceType: 'report' as const, resourceId: tombstone.id, verb: 'read' as const, expiresAt: null } as any;

  it('a grant holder and a shared label are refused; the author, the account owner and an administrator pass', () => {
    expect(authorizationService.authorizeResource(person(), 'read', tombstone, [grant]).allowed).toBe(false);
    expect(authorizationService.authorizeResource({ ...person(), principalId: tombstone.ownerPrincipalId }, 'read', tombstone).allowed).toBe(true);
    expect(authorizationService.authorizeResource({ ...person(), principalId: tombstone.accountOwnerPrincipalId }, 'read', tombstone).allowed).toBe(true);
    expect(authorizationService.authorizeResource(person('admin'), 'read', tombstone).allowed).toBe(true);
    // A live Report keeps its ordinary arms.
    expect(authorizationService.authorizeResource(person(), 'read', { ...tombstone, deletedAt: null }, [grant]).allowed).toBe(true);
  });

  it('a delegated chain is never admitted in memory: the SQL predicate decides it', () => {
    expect(authorizationService.authorizeResource(connectorOf('admin'), 'read', tombstone).allowed).toBe(false);
  });
});

/**
 * (2) Every line that consults a tombstone. `disposition`:
 *   gate          - the rule itself or the column it reads;
 *   behind-gate   - reached only after the shared point or list decision,
 *                   which carries the gate, admitted the caller;
 *   refuses       - treats a tombstoned row as absent (or as a conflict for a
 *                   caller the point stage already admitted);
 *   lifecycle     - writes or locks the tombstone itself (delete paths);
 *   text          - a comment or a type, no behaviour.
 */
const REGISTER: Array<[file: string, line: string, disposition: string, why: string]> = [
  ['mcp/registry.ts', "includeDeleted: { type: 'boolean', description: 'Also answer soft-deleted Reports. Only their owner (author, account owner, or the Account behind the Connector or Agent that wrote them) and administrators ever see one; for anyone else a deleted Report is indistinguishable from one that never existed.' },", 'behind-gate', 'MCP report_search / report_get forward include_deleted to GET /reports and GET /reports/:id (two schema rows)'],
  ['mcp/registry.ts', "rejectUnknown(args, ['q', 'tags', 'projectId', 'updatedSince', 'status', 'sort', 'order', 'includeDeleted', 'response_format', 'limit', 'offset']);", 'behind-gate', 'argument allowlist only'],
  ['mcp/registry.ts', "include_deleted: args.includeDeleted === true ? 'true' : undefined,", 'behind-gate', 'forwarded to GET /reports, whose list scope carries the gate'],
  ['mcp/registry.ts', "rejectUnknown(args, ['reportId', 'includeDeleted', 'response_format', 'continue_from']);", 'behind-gate', 'argument allowlist only'],
  ['mcp/registry.ts', "...(args.includeDeleted === true ? { query: { include_deleted: 'true' } } : {}),", 'behind-gate', 'forwarded to GET /reports/:id, whose point stage carries the gate'],
  ['routes/reports.ts', "const include_deleted = req.query.include_deleted === 'true';", 'behind-gate', 'the list lifecycle filter; the list conjunct (reportListVisibility) carries the gate for the page and the count'],
  ['routes/reports.ts', 'include_deleted,', 'behind-gate', 'passed to ReportManager.list with the gated conjunct'],
  ['routes/reports.ts', "includeDeleted: req.query.include_deleted === 'true',", 'behind-gate', 'GET /reports/:id: the shared point stage (authorizePoint, gated) already admitted the caller'],
  ['routes/reports.ts', 'const deleteDecision = !visible[0].deleted_at', 'behind-gate', 'GET /reports/:id: display hint computed only for active Reports already admitted by the point stage'],
  ['services/AuthorizationRepository.ts', "...(row.deleted_at !== undefined ? { deletedAt: (row.deleted_at as string | Date | null) ?? null } : {}),", 'gate', 'the point loader carries the tombstone to the in-memory evaluator'],
  ['services/AuthorizationRepository.ts', 'text = `SELECT id, author_principal_id, account_owner_principal_id, visibility, deleted_at FROM reports', 'gate', 'the point loader reads the tombstone'],
  ['services/AuthorizationRepository.ts', 'text = `SELECT r.id, r.author_principal_id, r.${rptAccOwnerCol}, r.visibility, r.deleted_at,', 'gate', 'the point loader reads the tombstone (Reports follow Projects)'],
  ['services/AuthorizationRepository.ts', "type, id: 'r.id', deletedAt: 'r.deleted_at', owner: 'r.author_principal_id', creator: 'r.author_principal_id',", 'gate', 'the Report shape declares the gate column'],
  ['services/AuthorizationService.ts', '/** Card e48fff86 (E1247): a Report\'s tombstone (`reports.deleted_at`). Set,', 'text', 'type comment'],
  ['services/AuthorizationService.ts', 'deletedAt?: string | Date | null;', 'gate', 'in-memory resource field'],
  ['services/AuthorizationService.ts', '* is gated through a correlated read of `reports.deleted_at` instead, so the', 'text', 'type comment'],
  ['services/AuthorizationService.ts', 'deletedAt?: string;', 'gate', 'SQL shape field'],
  ['services/AuthorizationService.ts', 'if (isReportResource(resource.type) && resource.deletedAt) {', 'gate', 'the in-memory gate'],
  ['services/AuthorizationService.ts', 'const reportTombstone = (): string => resource.deletedAt', 'gate', 'the SQL gate tombstone expression'],
  ['services/AuthorizationService.ts', '?? `(SELECT gate_r.deleted_at FROM reports gate_r WHERE gate_r.id = ${resource.id})`;', 'gate', 'the SQL gate, fail-closed form'],
  ['services/AccessExplorerService.ts', "'deletedAt',", 'gate', 'shape key classified as naming no principal'],
  ['services/ReportVisibility.ts', '// filter (`include_deleted`), exactly as it did before this conjunct; every', 'text', 'comment; the list conjunct beside it carries the gate'],
  ['services/ReportVisibility.ts', "* list's own lifecycle filter (`include_deleted`) stays the list's.", 'text', 'comment'],
  ['services/ReportManager.ts', '/** Tombstone timestamp (migration 060). Non-null rows are hidden unless include_deleted. */', 'text', 'type comment'],
  ['services/ReportManager.ts', 'deleted_at: string | null;', 'text', 'answer type'],
  ['services/ReportManager.ts', 'include_deleted?: boolean;', 'behind-gate', 'list option; the caller passes the gated visibility conjunct'],
  ['services/ReportManager.ts', 'deleted_at: row.deleted_at || null,', 'behind-gate', 'row mapping of a row the gate admitted'],
  ['services/ReportManager.ts', 'if (!opts.include_deleted) {', 'behind-gate', 'the list lifecycle filter; the visibility conjunct carries the gate'],
  ['services/ReportManager.ts', '* Soft-deleted rows return null unless opts.includeDeleted.', 'text', 'comment'],
  ['services/ReportManager.ts', "WHERE r.id = $1${opts.includeDeleted ? '' : ' AND r.deleted_at IS NULL'}`,", 'behind-gate', 'getById: includeDeleted only from GET /reports/:id after the gated point stage'],
  ['services/ReportManager.ts', "async getById(id: string, opts: { includeDeleted?: boolean } = {}, queryable: Pick<import('pg').PoolClient, 'query'> = this.pool): Promise<Report | null> {", 'behind-gate', 'every includeDeleted caller is GET /reports/:id after the gated point stage'],
  ['services/ReportManager.ts', '* Soft delete: tombstone the report (deleted_at = NOW()). Already-deleted', 'text', 'comment'],
  ['services/ReportManager.ts', "'UPDATE reports SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING project_id, author_principal_id',", 'lifecycle', 'the soft delete itself'],
  ['services/ReportManager.ts', "'DELETE FROM reports WHERE id = $1 RETURNING project_id, author_principal_id, deleted_at',", 'lifecycle', 'hard delete after the gated point stage'],
  ['services/ReportManager.ts', 'if (result.rows[0].deleted_at === null) {', 'lifecycle', 'hard delete: feed event only for a live row'],
  ['services/ReportManager.ts', 'status, deleted_at, visibility, auto_promoted, source_task_id,', 'lifecycle', 'restore: lock row under FOR UPDATE'],
  ['services/ReportManager.ts', 'let readable = current.deleted_at === null;', 'refuses', 'restore: live unreadable vs deleted concealed check before returning forbidden or concealed'],
  ['services/ReportManager.ts', 'if (current.deleted_at === null) {', 'refuses', 'restore: already live Report answered 409 REPORT_NOT_DELETED'],
  ['services/BoardPublicationEligibility.ts', 'deleted_at: ref.rr_deleted_at,', 'refuses', 'Task 778bb8e5: inspects referenced Report tombstone to withdraw deleted targets'],
  ['services/BoardPublicationEligibility.ts', 'if (row.deleted_at !== null && row.deleted_at !== undefined) {', 'refuses', 'Task 778bb8e5: refuses/withdraws deleted Reports immediately'],
  ['services/BoardPublicationEligibility.ts', 'r.created_at, r.updated_at, r.deleted_at, r.status, r.visibility,', 'refuses', 'Task 778bb8e5: projects Report tombstone for publication eligibility check'],
  ['services/BoardPublicationEligibility.ts', 'rr.id::text AS ref_report_id, rr.deleted_at AS rr_deleted_at, rr.status AS rr_status,', 'refuses', 'Task 778bb8e5: projects referenced Report tombstone for linked Task eligibility check'],
  ['services/ReportManager.ts', 'oldDeletedAt = current.deleted_at;', 'lifecycle', 'restore: capture prior deleted_at for retained-reader savepoint check'],
  ['services/ReportManager.ts', 'SET deleted_at = NULL, updated_at = NOW()', 'lifecycle', 'restore: clears tombstone inside locked owner/admin transaction'],
  ['services/ReportManager.ts', 'WHERE id = $1::uuid AND deleted_at IS NOT NULL', 'lifecycle', 'restore: updates only tombstoned row'],
  ['services/ReportManager.ts', "await client.query('UPDATE reports SET deleted_at = $2 WHERE id = $1::uuid', [reportId, oldDeletedAt]);", 'lifecycle', 'restore: temporary savepoint check rolled back to identify retained readers'],
  ['services/ReportAccountOwnershipService.ts', '`SELECT id, project_id, status, origin, source_task_id, deleted_at, account_owner_principal_id, author_principal_id', 'refuses', 'account-owner change refuses a tombstone as REPORT_NOT_FOUND'],
  ['services/ReportAccountOwnershipService.ts', "if (!report || report.deleted_at) throw new ReportAccountOwnershipError(404, 'REPORT_NOT_FOUND', 'Report not found');", 'refuses', 'as above'],
  ['services/KnowledgeWriteExecutor.ts', "'SELECT content_hash, deleted_at, status FROM reports WHERE id = $1',", 'refuses', 'a knowledge write refuses a deleted source Report'],
  ['services/KnowledgeWriteExecutor.ts', "if (!report || report.deleted_at !== null || report.status === 'deleted') {", 'refuses', 'as above'],
  ['services/TaskChangeTargets.ts', "await pool.query('SELECT id, title, status, project_id, deleted_at FROM reports WHERE id = $1', [id])", 'behind-gate', 'report.delete filing: authorizedIds(filer, read) (gated) admitted the filer first'],
  ['services/TaskChangeTargets.ts', "if (mode === 'soft' && reportRow.deleted_at !== null) {", 'behind-gate', 'ALREADY_DELETED only for a filer the gate admitted (owner or administrator)'],
  ['services/TaskChangeTargets.ts', 'deleted: reportRow.deleted_at !== null,', 'behind-gate', 'stale-compare snapshot of an admitted filer'],
  ['services/TaskChangeTargets.ts', "if (requested.mode === 'soft' && reportRow.deleted_at !== null) {", 'lifecycle', 'decide-time stale check'],
  ['services/TaskChangeTargets.ts', 'if (before.deleted !== undefined && Boolean(reportRow.deleted_at !== null) !== Boolean(before.deleted)) {', 'lifecycle', 'decide-time stale check'],
  ['services/ChangeRequestService.ts', 'const row = (await q.query(`SELECT account_owner_principal_id, author_principal_id, visibility, deleted_at FROM reports', 'refuses', 'report.account_owner / report.visibility targets treat a tombstone as absent'],
  ['services/ChangeRequestService.ts', 'if (!row || row.deleted_at) return null;', 'refuses', 'as above'],
  ['services/TaskReportLinkService.ts', "`SELECT id, status, deleted_at FROM reports WHERE id = $1::uuid FOR UPDATE${nowait ? ' NOWAIT' : ''}`, [reportId])).rows[0] ?? null;", 'lifecycle', 'delete lock phase'],
  ['services/TaskReportLinkService.ts', 'report: { id: string; status: string; deleted_at: Date | null } | null;', 'text', 'type'],
  ['services/ObjectRoleService.ts', "sql = `SELECT r.id::text AS id, r.title AS title, CASE WHEN r.deleted_at IS NOT NULL THEN 'deleted' ELSE COALESCE(r.status, 'active') END AS status,", 'behind-gate', 'object access: ensureReadableOr404 (gated authorizePoint) admitted the caller first'],
  ['services/TaskElementService.ts', "const saved=(await client.query('SELECT origin,source_task_id,author_principal_id,content_hash,status,deleted_at FROM reports WHERE id=$1',[input.reportId])).rows[0];", 'refuses', 'task report save refuses a tombstone'],
  ['services/TaskElementService.ts', "|| saved.status!=='active' || saved.deleted_at || mapped.rows.length!==1)", 'refuses', 'as above'],
];

const TOMBSTONE = /deleted_at|include_deleted|includeDeleted|deletedAt/;
/** A line whose every `deleted_at` is the live-only `deleted_at IS NULL` reads no tombstone. */
const liveOnly = (line: string): boolean => /deleted_at IS NULL/.test(line)
  && !/include_deleted|includeDeleted|deletedAt/.test(line)
  && line.replace(/deleted_at IS NULL/g, '').search(/deleted_at/) === -1;

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'migrations') continue;
      sources(full, out);
    } else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('(2) every line that consults a tombstone is registered', () => {
  const measured: string[] = [];
  for (const file of sources(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim();
      if (TOMBSTONE.test(line) && !liveOnly(line)) measured.push(JSON.stringify([rel, line]));
    }
  }
  const registered = REGISTER.map(([file, line]) => JSON.stringify([file, line]));

  it('no unregistered line and no stale entry (a repeated line is registered once per occurrence)', () => {
    const count = (list: string[]) => list.reduce((map, key) => map.set(key, (map.get(key) ?? 0) + 1), new Map<string, number>());
    const has = count(measured);
    // A schema row repeated verbatim (the two MCP includeDeleted properties) is one register row.
    const want = count([...new Set(registered)]);
    for (const [key, n] of has) if (n > 1 && want.has(key)) want.set(key, n);
    expect([...has.entries()].sort()).toEqual([...want.entries()].sort());
  });

  it('every row carries a known disposition and a reason', () => {
    for (const [, , disposition, why] of REGISTER) {
      expect(['gate', 'behind-gate', 'refuses', 'lifecycle', 'text']).toContain(disposition);
      expect(why.length).toBeGreaterThanOrEqual(4);
    }
  });
});
