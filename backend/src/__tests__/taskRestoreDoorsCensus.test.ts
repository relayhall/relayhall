/**
 * Card RF-5 (E757, E700): restore is one human act, whatever door sends it.
 *
 * `POST /tasks/:id/unarchive` (T4) is not the only way out of Archived: the
 * generic edit takes any status, `relayhall_task_move` and the CLI's `move`
 * send it, and the batch edit loops the same writer. Every one of those doors
 * must meet the check T4 meets, and the human-act catalogue must name each one,
 * so a bearer gets the standard refusal with the request hint.
 *
 * Nothing here is a hand-written door list. Both sides come from definitions:
 *   - the WRITERS are derived from the TaskManagerDB source: `updateTask` and
 *     every method that reaches it with a status the caller chose (a call whose
 *     only status is the literal 'archived' is the archive direction);
 *   - the REST DOORS are derived from the routers the registry mounts: every
 *     route whose handler reaches a writer that way;
 *   - the MCP DOORS are derived from the registry: every tool that, given a
 *     non-archived status, dispatches to one of those REST doors;
 *   - the CATALOGUE side is HUMAN_ACT_CATALOGUE, read through the same matcher
 *     the refusal interceptor uses.
 * A new door that can leave Archived, with no restore row, turns this red.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const dispatched: Array<Record<string, unknown>> = [];
jest.mock('../mcp/inProcess', () => ({
  dispatchInProcess: jest.fn(async (input: Record<string, unknown>) => {
    dispatched.push(input);
    return { status: 200, body: { success: true, task: { id: TASK, status: 'todo' } }, headers: {} };
  }),
}));

// The write-point check, observed at its seam: the lock is taken before the
// row is read, and the restore check runs on what the locked row says.
jest.mock('../db/connection', () => ({ pool: { query: jest.fn(async () => ({ rows: [] })), connect: jest.fn() } }));
const archiveCheck = jest.fn(async () => {
  const { ForbiddenFault } = jest.requireActual('../utils/httpErrors');
  throw new ForbiddenFault('Archiving and restoring require a current human Account with Task WRITE', 'TASK_ARCHIVE_FORBIDDEN');
});
jest.mock('../services/TaskArchiveAuthority', () => ({ assertHumanTaskArchiveAuthority: (...args: unknown[]) => archiveCheck(...(args as [])) }));
jest.mock('../services/AccountControlService', () => ({
  ...jest.requireActual('../services/AccountControlService'),
  taskAccountControl: jest.fn(async () => null),
}));

// eslint-disable-next-line import/first
import { MCP_TOOLS } from '../mcp/registry';
// eslint-disable-next-line import/first
import { taskManagerDB } from '../services/TaskManagerDB';
// eslint-disable-next-line import/first
import { PROTECTED_ROUTE_REGISTRATIONS } from '../routeRegistry';
// eslint-disable-next-line import/first
import {
  HUMAN_ACT_CATALOGUE,
  buildHumanActRefusal,
  enrichBearerRefusalBody,
  matchHumanActForRefusal,
  type HumanActEntry,
} from '../utils/humanActs';

const TASK = '33333333-3333-4333-8333-333333333333';
const SRC = path.join(__dirname, '..');
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);
const TASK_STATUSES_OUT_OF_ARCHIVE = ['ideas', 'todo', 'in-progress', 'review', 'stuck', 'completed'];

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isTypeAssertionExpression(current)) {
    current = current.expression;
  }
  return current;
}

/** True when a writer call can carry a status the caller chose (anything but the literal 'archived'). */
function callCanLeaveArchive(callee: string, call: ts.CallExpression): boolean {
  if (call.arguments.some((arg) => ts.isIdentifier(arg) && arg.text === 'RESTORE_ARCHIVE')) return true;
  if (callee !== 'updateTask') return true;
  const updates = call.arguments[1];
  if (!updates) return false;
  const shape = unwrap(updates);
  if (!ts.isObjectLiteralExpression(shape)) return true;
  for (const property of shape.properties) {
    if (ts.isSpreadAssignment(property)) return true;
    const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null;
    if (name !== 'status') continue;
    if (ts.isShorthandPropertyAssignment(property)) return true;
    if (ts.isPropertyAssignment(property)) {
      const value = unwrap(property.initializer);
      return !(ts.isStringLiteral(value) && value.text === 'archived');
    }
    return true;
  }
  return false;
}

/** Writers: updateTask, then every TaskManagerDB method reaching a writer with a caller-chosen status (fixpoint). */
function deriveWriters(): Set<string> {
  const source = parse(path.join(SRC, 'services', 'TaskManagerDB.ts'));
  const methods = new Map<string, ts.MethodDeclaration>();
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === 'TaskManagerDB') {
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) methods.set(member.name.text, member);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!methods.has('updateTask')) throw new Error('TaskManagerDB.updateTask is not where the census looks');
  const writers = new Set<string>(['updateTask']);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, method] of methods) {
      if (writers.has(name)) continue;
      let reaches = false;
      const walk = (node: ts.Node): void => {
        if (reaches) return;
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
          && writers.has(node.expression.name.text) && callCanLeaveArchive(node.expression.name.text, node)) {
          reaches = true;
          return;
        }
        ts.forEachChild(node, walk);
      };
      walk(method);
      if (reaches) { writers.add(name); grew = true; }
    }
  }
  return writers;
}

/** Local names this file binds to the exported `taskManagerDB` singleton. */
function taskManagerAliases(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!/(^|\/)TaskManagerDB$/.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if ((element.propertyName?.text ?? element.name.text) === 'taskManagerDB') names.add(element.name.text);
      }
    }
  }
  return names;
}

interface WriterCall { file: string; line: number; writer: string; node: ts.CallExpression }

function writerCallsIn(source: ts.SourceFile, root: ts.Node, writers: Set<string>, aliases: Set<string>): WriterCall[] {
  const found: WriterCall[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression) && aliases.has(node.expression.expression.text)
      && writers.has(node.expression.name.text) && callCanLeaveArchive(node.expression.name.text, node)) {
      found.push({
        file: path.relative(SRC, source.fileName).split(path.sep).join('/'),
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        writer: node.expression.name.text,
        node,
      });
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return found;
}

/** Router variable → import file, and the mount path the registry gives it. */
function registryMounts(): Array<{ mount: string; file: string }> {
  const source = parse(path.join(SRC, 'routeRegistry.ts'));
  const files = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !statement.moduleSpecifier.text.startsWith('./') || !statement.importClause) continue;
    const base = path.join(SRC, statement.moduleSpecifier.text);
    const file = [`${base}.ts`, path.join(base, 'index.ts')].find((candidate) => fs.existsSync(candidate));
    if (!file) continue;
    if (statement.importClause.name) files.set(statement.importClause.name.text, file);
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) files.set(element.name.text, file);
    }
  }
  const mounts: Array<{ mount: string; file: string }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'PROTECTED_ROUTE_REGISTRATIONS'
      && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      for (const element of node.initializer.elements) {
        if (!ts.isObjectLiteralExpression(element)) continue;
        let mount: string | null = null;
        let router: string | null = null;
        for (const property of element.properties) {
          if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
          if (property.name.text === 'path' && ts.isStringLiteral(property.initializer)) mount = property.initializer.text;
          if (property.name.text === 'router' && ts.isIdentifier(property.initializer)) router = property.initializer.text;
        }
        const file = router ? files.get(router) : undefined;
        if (!mount || !file) throw new Error(`registration ${mount ?? '?'} (${router ?? '?'}) does not resolve to a source file`);
        mounts.push({ mount, file });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return mounts;
}

interface Door { method: string; route: string; writer: string; site: string }

/** Every `file:line` writer call a mounted route reaches (directly or through a local helper). */
const ROUTE_REACHED_SITES = new Set<string>();

function deriveRestDoors(writers: Set<string>): Door[] {
  const doors: Door[] = [];
  for (const { mount, file } of registryMounts()) {
    const source = parse(file);
    const aliases = taskManagerAliases(source);
    if (!aliases.size) continue;
    // Local helpers that reach a writer, so a handler calling one counts too.
    const helpers = new Map<string, ts.Node>();
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) helpers.set(statement.name.text, statement);
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.initializer
            && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
            helpers.set(declaration.name.text, declaration.initializer);
          }
        }
      }
    }
    const reachingHelpers = new Set<string>();
    let grew = true;
    while (grew) {
      grew = false;
      for (const [name, body] of helpers) {
        if (reachingHelpers.has(name)) continue;
        let reaches = writerCallsIn(source, body, writers, aliases).length > 0;
        const walk = (node: ts.Node): void => {
          if (reaches) return;
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && reachingHelpers.has(node.expression.text)) reaches = true;
          ts.forEachChild(node, walk);
        };
        if (!reaches) walk(body);
        if (reaches) { reachingHelpers.add(name); grew = true; }
      }
    }
    for (const name of reachingHelpers) {
      for (const call of writerCallsIn(source, helpers.get(name)!, writers, aliases)) ROUTE_REACHED_SITES.add(`${call.file}:${call.line}`);
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && HTTP_METHODS.has(node.expression.name.text) && node.arguments.length >= 2
        && ts.isStringLiteral(node.arguments[0])) {
        const routePath = (node.arguments[0] as ts.StringLiteral).text;
        const route = `${mount}${routePath === '/' ? '' : routePath}`;
        const method = node.expression.name.text.toUpperCase();
        for (const handler of node.arguments.slice(1)) {
          for (const call of writerCallsIn(source, handler, writers, aliases)) {
            doors.push({ method, route, writer: call.writer, site: `${call.file}:${call.line}` });
            ROUTE_REACHED_SITES.add(`${call.file}:${call.line}`);
          }
          const walk = (inner: ts.Node): void => {
            if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && reachingHelpers.has(inner.expression.text)) {
              doors.push({ method, route, writer: `helper ${inner.expression.text}`, site: path.relative(SRC, file) });
            }
            ts.forEachChild(inner, walk);
          };
          walk(handler);
        }
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return doors;
}

/** Callers of a writer with a caller-chosen status anywhere in the backend source that no mounted route reaches. */
function nonRouteWriterCalls(writers: Set<string>): WriterCall[] {
  const out: WriterCall[] = [];
  const walkDir = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'migrations') continue;
        walkDir(full);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        const source = parse(full);
        const aliases = taskManagerAliases(source);
        if (aliases.size) out.push(...writerCallsIn(source, source, writers, aliases));
      }
    }
  };
  walkDir(SRC);
  return out.filter((call) => !ROUTE_REACHED_SITES.has(`${call.file}:${call.line}`));
}

/** The catalogue rows that name a restore. */
function restoreRows(): HumanActEntry[] {
  return HUMAN_ACT_CATALOGUE.filter((row) => row.targetType === 'task.archive' && row.defaultChange?.operation === 'restore');
}

function templateOf(pathname: string): string {
  return pathname.replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:id');
}

const WRITERS = deriveWriters();
const REST_DOORS = deriveRestDoors(WRITERS);

describe('RF-5 census: every door out of Archived is a catalogued restore', () => {
  it('derives the writers from TaskManagerDB, the archive-only direction excluded', () => {
    // Anchors, so the derivation cannot quietly come back empty.
    expect(WRITERS.has('updateTask')).toBe(true);
    expect(WRITERS.has('unarchiveTask')).toBe(true);
    expect(WRITERS.has('unarchiveTaskWithin')).toBe(true);
    // archiveTask only ever passes status 'archived': not a way out.
    expect(WRITERS.has('archiveTask')).toBe(false);
    expect(WRITERS.has('archiveTaskWithin')).toBe(false);
  });

  it('reads every registration the server mounts (the AST census and the runtime list agree)', () => {
    const resolved = registryMounts();
    expect(resolved.map((entry) => entry.mount)).toEqual(PROTECTED_ROUTE_REGISTRATIONS.map((entry) => entry.path));
  });

  it('derives the REST doors from the registry mounts, generic, batch and unarchive among them', () => {
    const keys = new Set(REST_DOORS.map((door) => `${door.method} ${door.route}`));
    expect(keys.has('PATCH /tasks/:id')).toBe(true);
    expect(keys.has('PATCH /tasks/batch')).toBe(true);
    expect(keys.has('POST /tasks/:id/unarchive')).toBe(true);
    expect(keys.has('POST /tasks/:id/archive')).toBe(false);
  });

  it('names every REST door in a restore row of the human-act catalogue', () => {
    const rows = restoreRows();
    const uncatalogued = [...new Set(REST_DOORS.map((door) => `${door.method} ${door.route}`))]
      .filter((key) => !rows.some((row) => `${row.method} ${row.route}` === key));
    expect(uncatalogued).toEqual([]);
  });

  it('every restore row is a door the routes actually have (no stale row)', () => {
    const keys = new Set(REST_DOORS.map((door) => `${door.method} ${door.route}`));
    expect(restoreRows().map((row) => `${row.method} ${row.route}`).filter((key) => !keys.has(key))).toEqual([]);
  });

  it('the interceptor resolves a restore refusal on each single-row door to its restore row', () => {
    for (const row of restoreRows()) {
      if (row.conditional === 'per_id_result') continue;
      const route = row.route.replace(':id', TASK);
      const body = row.route === '/tasks/:id' ? { status: 'todo' } : {};
      const matched = matchHumanActForRefusal({ method: row.method, path: route, status: 403, code: 'TASK_ARCHIVE_FORBIDDEN', reqBody: body });
      expect({ door: `${row.method} ${row.route}`, actId: matched?.entry.actId }).toEqual({ door: `${row.method} ${row.route}`, actId: row.actId });
    }
    // The archive direction on the same route keeps its own row.
    const archive = matchHumanActForRefusal({ method: 'PATCH', path: `/tasks/${TASK}`, status: 403, code: 'TASK_ARCHIVE_FORBIDDEN', reqBody: { status: 'archived' } });
    expect(archive?.entry.defaultChange).toEqual({ operation: 'archive' });
  });

  it('derives the MCP doors from the registry: every tool that sends a non-archived status to a REST door', async () => {
    const doorKeys = new Set(REST_DOORS.map((door) => `${door.method} ${door.route}`));
    const mcpDoors = new Set<string>();
    for (const tool of MCP_TOOLS) {
      const properties = ((tool.inputSchema as any)?.properties ?? {}) as Record<string, any>;
      const statusValues: string[] = Array.isArray(properties.status?.enum)
        ? properties.status.enum.filter((value: string) => value !== 'archived') : [];
      const attempts: Array<Record<string, unknown>> = statusValues.length
        ? statusValues.map((status) => ({ status }))
        : [{}];
      for (const extra of attempts) {
        const args: Record<string, unknown> = { ...extra };
        for (const key of ((tool.inputSchema as any)?.required ?? []) as string[]) {
          if (args[key] === undefined) args[key] = TASK;
        }
        dispatched.length = 0;
        try {
          await tool.handler(args, { authorization: 'Bearer rh_dev_keyid01.secretsecretsecretsecret', toolName: tool.name } as any);
        } catch { /* a tool that refuses these placeholder args sends nothing */ }
        for (const sent of dispatched) {
          const key = `${String(sent.method).toUpperCase()} ${templateOf(String(sent.path).split('?')[0])}`;
          if (!doorKeys.has(key)) continue;
          // A door whose writer is the generic `updateTask` leaves Archived only
          // when the body names a status; a restore writer (unarchive) always does.
          const body = (sent.body ?? {}) as Record<string, any>;
          const named = [body.status, body.updates?.status].some((value) => typeof value === 'string' && value !== 'archived');
          const statusFree = REST_DOORS.some((door) => `${door.method} ${door.route}` === key && door.writer !== 'updateTask');
          if (named || statusFree) mcpDoors.add(`${tool.name} -> ${key}`);
        }
      }
    }
    expect([...mcpDoors]).toEqual(expect.arrayContaining([
      'relayhall_task_move -> PATCH /tasks/:id',
      'relayhall_task_restore -> POST /tasks/:id/unarchive',
    ]));
    const rows = restoreRows();
    const uncatalogued = [...mcpDoors].filter((door) => !rows.some((row) => door.endsWith(`-> ${row.method} ${row.route}`)));
    expect(uncatalogued).toEqual([]);
  });

  it('derives the CLI doors from the CLI source: its move and unarchive verbs reach catalogued restore doors', () => {
    const cli = fs.readFileSync(path.join(SRC, '..', '..', 'cli', 'relayhall'), 'utf8');
    const doorKeys = new Set(REST_DOORS.map((door) => `${door.method} ${door.route}`));
    const reached = new Set<string>();
    for (const match of cli.matchAll(/api\(\s*"(GET|POST|PUT|PATCH|DELETE)",\s*f?"(\/tasks[^"?]*)"/g)) {
      const key = `${match[1]} ${match[2].replace(/\{[^}]+\}/g, ':id')}`;
      if (doorKeys.has(key)) reached.add(key);
    }
    expect([...reached]).toEqual(expect.arrayContaining(['PATCH /tasks/:id', 'POST /tasks/:id/unarchive']));
    const rows = restoreRows();
    expect([...reached].filter((key) => !rows.some((row) => `${row.method} ${row.route}` === key))).toEqual([]);
  });

  it('every non-route caller of a writer is the decider-run change target or the internal reviewer', () => {
    // A change-request apply runs the writer as the DECIDER, so the decider
    // meets the same check a direct restore meets. The internal reviewer moves
    // only Review Tasks, as a system actor that the check refuses on an
    // archived row. Any other caller is a new door and turns this red.
    const reasons: Record<string, string> = {
      'services/TaskChangeTargets.ts': 'task.archive restore apply: unarchiveTaskWithin as the decider',
      'services/TaskReviewerService.ts': 'internal reviewer verdict on a Review Task',
      'services/ForgeSecurityAlertService.ts':
        'Task 3112669b: upstream alert sync auto-closes open tasks (status !== archived) and reopens strictly status === completed tasks as SYSTEM_INTAKE_REVIEWER_ACTOR; never restores archived tasks',
    };
    const calls = nonRouteWriterCalls(WRITERS).filter((call) => call.file !== 'services/TaskManagerDB.ts');
    expect(calls.filter((call) => !reasons[call.file]).map((call) => `${call.file}:${call.line} ${call.writer}`)).toEqual([]);
    // Both exempt callers really are there (the list cannot outlive its callers).
    expect(new Set(calls.map((call) => call.file))).toEqual(new Set(Object.keys(reasons)));
    expect(calls.find((call) => call.file === 'services/TaskChangeTargets.ts')?.writer).toBe('unarchiveTaskWithin');
  });
});

describe('RF-5 the write point: a bearer status move locks the row and meets the restore check when it is archived', () => {
  const BEARER = { principalId: '44444444-4444-4444-8444-444444444444', handle: 'conn', role: 'agent', authMethod: 'principal_api_key' } as any;
  function clientFor(currentStatus: string): { client: any; sql: string[] } {
    const sql: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => {
        sql.push(String(text));
        if (/^SELECT \* FROM tasks WHERE id = \$1/.test(String(text))) {
          return { rows: [{ id: TASK, status: currentStatus, archived_at: currentStatus === 'archived' ? new Date() : null, updated_at: new Date() }] };
        }
        throw new Error('stop after the authority decision');
      }),
    };
    return { client, sql };
  }
  const run = async (client: any, status: string): Promise<unknown> => taskManagerDB.updateTask(
    TASK, { status } as any, BEARER, undefined, { client, source: 'ordinary', actor: BEARER, afterCommit: () => undefined } as any,
  ).then(() => 'resolved', (error: any) => error?.code ?? error?.message);

  beforeEach(() => archiveCheck.mockClear());

  it('refuses every status out of Archived with the restore check, under FOR UPDATE', async () => {
    for (const status of TASK_STATUSES_OUT_OF_ARCHIVE) {
      const { client, sql } = clientFor('archived');
      expect({ status, outcome: await run(client, status) }).toEqual({ status, outcome: 'TASK_ARCHIVE_FORBIDDEN' });
      expect(sql[0]).toMatch(/^SELECT \* FROM tasks WHERE id = \$1 FOR UPDATE$/);
    }
    expect(archiveCheck).toHaveBeenCalledTimes(TASK_STATUSES_OUT_OF_ARCHIVE.length);
  });

  it('does not run the restore check for a status move of a live Task', async () => {
    const { client } = clientFor('todo');
    expect(await run(client, 'in-progress')).toBe('stop after the authority decision');
    expect(archiveCheck).not.toHaveBeenCalled();
  });
});

describe('RF-5 standard refusal blocks for restore through the generic and batch edits', () => {
  const bearer = (method: string, url: string, body: unknown): any => ({
    method, baseUrl: '', path: url, url, body, authMethod: 'principal_api_key',
  });

  it('PATCH /tasks/:id with a non-archived status names T14 and files a restore', () => {
    for (const status of TASK_STATUSES_OUT_OF_ARCHIVE) {
      const body = { success: false, code: 'TASK_ARCHIVE_FORBIDDEN', error: 'Archiving and restoring require a current human Account with Task WRITE' };
      enrichBearerRefusalBody(bearer('PATCH', `/tasks/${TASK}`, { status }), 403, body);
      expect(body).toMatchObject({
        standard: 'BEARER_ACT_REQUIRES_SESSION',
        actId: 'T14',
        file: { targetType: 'task.archive', targetId: TASK, change: { operation: 'restore' } },
      });
    }
  });

  it('PATCH /tasks/:id with status archived still names T10 (archive)', () => {
    const body = { success: false, code: 'TASK_ARCHIVE_FORBIDDEN', error: 'x' };
    enrichBearerRefusalBody(bearer('PATCH', `/tasks/${TASK}`, { status: 'archived' }), 403, body);
    expect(body).toMatchObject({ actId: 'T10', file: { change: { operation: 'archive' } } });
  });

  it('PATCH /tasks/batch rows refused by the archive check name T15 for a restore and T11 for an archive', () => {
    const restore = { results: [{ id: TASK, success: false, error: 'TASK_UPDATE_FAILED', code: 'TASK_ARCHIVE_FORBIDDEN' }] };
    enrichBearerRefusalBody(bearer('PATCH', '/tasks/batch', { ids: [TASK], updates: { status: 'todo' } }), 422, restore);
    expect(restore.results[0]).toMatchObject({ actId: 'T15', file: { targetType: 'task.archive', targetId: TASK, change: { operation: 'restore' } } });

    const archive = { results: [{ id: TASK, success: false, error: 'TASK_UPDATE_FAILED', code: 'TASK_ARCHIVE_FORBIDDEN' }] };
    enrichBearerRefusalBody(bearer('PATCH', '/tasks/batch', { ids: [TASK], updates: { status: 'archived' } }), 422, archive);
    expect(archive.results[0]).toMatchObject({ actId: 'T11', file: { change: { operation: 'archive' } } });
  });

  it('T14 and T15 build fileable task.archive restore blocks', () => {
    for (const actId of ['T14', 'T15']) {
      expect(buildHumanActRefusal(actId)).toMatchObject({ actId, file: { targetType: 'task.archive', change: { operation: 'restore' } } });
    }
  });
});
