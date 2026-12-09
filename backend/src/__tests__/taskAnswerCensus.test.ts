/**
 * Card 1528ae7b (V-78 B1): EVERY TASK ANSWER PASSES THROUGH ONE SERIALISER.
 *
 * A loaded Task names other Tasks in `parentId`, `dependsOn`, `blockedBy`,
 * `blockingTasks` and `dependentTasks`. `middleware/taskAnswer.ts`
 * (`narrowTaskAnswers` / `narrowTaskAnswer`, and `narrowTaskColumns` for the
 * board) removes the ones the caller may not read.
 *
 * THIS IS A TYPE-BASED CENSUS (V-86 C1). It asks the TYPE CHECKER, at the
 * answer sinks below, whether a value's TYPE carries one of those five field
 * NAMES. It does not follow values at run time, so it proves "no answer whose
 * type shows a Task relation skips the serialiser", not "no Task relation
 * reaches an answer". The live suites (detailFieldLeaksLive,
 * boardEmbedLeakLive) carry the run-time half.
 *
 * SINKS: `res.json`, `res.jsonp` (also after `res.status(n)` / `res.type(t)`),
 * `res.send`, `res.write`, `res.end`, and the idempotent receipt
 * `prepare...Response(res, client, body)`. `JSON.stringify(x)` sent through a
 * sink, directly or through a variable, is judged as `x`.
 *
 * A value in an answer (object literals walked, nested ones and spreads too)
 * is a TASK CARRIER when
 *   (a) its type reaches, within a few levels (arrays, unions and MAPS - index
 *       signatures - included), an object with one of the five fields; or
 *   (b) it is an answer property NAMED as one of the five fields (`parentId:
 *       task.parentId`): named with the root of its value, exemptible by name;
 *   (c) its type is `any`/`unknown`: it is traced to the expression it was
 *       declared with (`const result: any = task`) and judged by that; an
 *       untraceable one falls back to its NAME (ends in `task`/`tasks`, not
 *       `subtask`).
 * A carrier passes only when its value IS a call to a serialiser from
 * middleware/taskAnswer.ts (through `await`, parentheses and `as`), or a
 * `const` initialised with one. Anything else is named; exemptions are BY
 * NAME, each with its reason, and an unused one fails.
 *
 * BLIND SPOTS (stated, not hidden; none carries a Task today):
 *   - a helper whose PARAMETER is `any` (`send(res, x: any)`): the sink sees
 *     `any` with a neutral name;
 *   - `res.json(await f())` or a neutral key over `f(): Promise<any>`: the
 *     `any` has no declaration to trace. Live instance: the `handle(operation)`
 *     factories in routes/nativeReviews.ts and routes/nativeExecutions.ts
 *     (`operation: (req) => Promise<unknown>`), whose answers are opaque to
 *     this census; no Task flows through them today;
 *   - `JSON.parse(JSON.stringify(task))`: the parse returns `any`, traced to a
 *     call with no declaration;
 *   - a projection that RENAMES the field (`deps: t.dependsOn`, `parent:
 *     t.parentId`, blocker titles mapped into a new shape): the names and the
 *     type no longer say Task;
 *   - anything that answers without `res` (a renamed response object, a
 *     stream piped into it).
 *
 * READ-ADMITTED ROWS (card 55646349, V-86a): a value NAMED as a tracked
 * field also passes (b) when it is a `const` initialised from
 * `filterAuthorizedResources(req, 'read', ...)` of middleware/
 * sharedAuthorization.ts, or a `.map` / `.filter` chain over one. It is then
 * still judged by its TYPE (a), so whole Task rows stay named. Projections
 * inside the `.map` are trusted (the RENAMES blind spot below).
 *
 * THE /ws TASK STREAM (card 55646349, F1): services/websocket.ts is read in
 * SOCKET mode - its frame sinks (`deliver`, `sendToPrincipal`,
 * `sendToSocket`, `broadcast`, `broadcastToPrincipals`, raw `send`) are the
 * answers, and the one serialiser that clears a Task there is
 * `narrowTaskAnswerWithReadable` (the subscriber's own read decision). No
 * other source file sends a socket frame (by a TEXT match, below), except the
 * two Connector sockets named with what their frames carry.
 *
 * SOCKET BLIND SPOTS (V-92 C5; stated, not hidden; none carries a Task today):
 *   - the census proves the frame is BUILT by the serialiser, not that the
 *     `readable` set handed to it is the subscriber's own decision (a forged
 *     or widened set passes); the live suite parentIdLeaksLive carries that;
 *   - a frame stringified by a helper, built in two hops through variables,
 *     or assembled in a template literal: the `any`/string has no shape;
 *   - a frame typed as a `Record`/index map with a neutral key name, or a
 *     RENAMED relation field (as for routes);
 *   - a destructured sender (`const { send } = socket; send(x)`) or a
 *     socket variable outside the named set: the sender match and the sink
 *     table are by name;
 *   - a second emitter that sends raw frames in another file, under a name
 *     the sender match does not know.
 * READ-ADMITTED ROWS, likewise (V-92): the structural pass trusts the call
 * shape, so another first argument than the request, a `resourceFor` that
 * maps to another type or a fixed id, a `.map` callback returning a RAW row
 * it closes over, or a `push` of raw rows into the admitted const all pass.
 *
 * MCP: every tool reaches Tasks through the in-process REST ingress, so no
 * file under mcp/ (at any depth) may import the Task store; that is asserted
 * too.
 *
 * The census carries its own controls: run over small synthetic modules it
 * must name exactly the offending lines in them, one line per mode.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';

/** What one census run looks for, and which serialiser clears it. */
interface Kind {
  /** A value whose type has one of these properties carries the object. */
  fields: Set<string>;
  /** The serialiser calls (exported by middleware/taskAnswer.ts) that clear it. */
  serialisers: Set<string>;
  /** The name net for `any`-typed values, and its exclusions. */
  net: RegExp;
  notNet: RegExp;
}

/** Whole Tasks: their relation fields name other Tasks (V-78 B1). */
const TASK_KIND: Kind = {
  fields: new Set(['dependsOn', 'blockedBy', 'blockingTasks', 'dependentTasks', 'parentId']),
  serialisers: new Set(['narrowTaskAnswer', 'narrowTaskAnswers', 'narrowTaskColumns']),
  net: /tasks?$/i,
  notNet: /subtasks?$/i,
};

/** Whole Reports: `task_ids` names Tasks (V-78 B2). */
const REPORT_KIND: Kind = {
  fields: new Set(['task_ids']),
  serialisers: new Set(['narrowReportAnswer', 'narrowReportAnswers']),
  net: /reports?$/i,
  notNet: /^$/,
};

/** Card 55646349 (F1): the websocket Task stream's serialiser. It takes the
 *  subscriber's own read decision; a REST route never calls it. */
const SOCKET_TASK_KIND: Kind = {
  ...TASK_KIND,
  serialisers: new Set(['narrowTaskAnswerWithReadable']),
};

interface CensusResult { offenders: string[]; jsonCalls: number; wrapped: number }

interface CensusOptions {
  /** Card 55646349 (V-86a): the file that exports `filterAuthorizedResources`.
   *  A `const` initialised from its `read` call (and a `.map` / `.filter`
   *  over that const) holds rows the Task point predicate admitted, so an
   *  answer property NAMED as a tracked field passes structurally when its
   *  value is one - and is still judged by its TYPE (whole Task rows carry
   *  their own relations and stay named). Absent: no such pass. */
  authorizerFile?: string;
  /** `routes` (default): `res.*` sinks. `socket` (card 55646349, F1): the
   *  websocket frame sinks - `deliver(frame)`, `sendToPrincipal(id, frame)`,
   *  `sendToSocket(socket, frame)`, `broadcast(frame)`,
   *  `broadcastToPrincipals(ids, frame)` and a raw `send(frame)`. */
  sinks?: 'routes' | 'socket';
}

/** Card 55646349 (F1): socket frame sinks, by method name, and the argument that is the frame. */
const SOCKET_SINKS = new Map<string, number>([
  ['deliver', 0], ['sendToPrincipal', 1], ['sendToSocket', 1], ['broadcast', 0], ['broadcastToPrincipals', 1], ['send', 0],
]);

function census(files: string[], serialiserFile: string, kind: Kind, options: CensusOptions = {}): CensusResult {
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, strict: true,
    esModuleInterop: true, skipLibCheck: true, noEmit: true, resolveJsonModule: true,
  });
  const checker = program.getTypeChecker();
  const serialiser = path.resolve(serialiserFile);
  const offenders: string[] = [];
  let jsonCalls = 0;
  let wrapped = 0;

  const unwrap = (expr: ts.Expression): ts.Expression => {
    let node = expr;
    for (;;) {
      if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node)
        || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
      else return node;
    }
  };

  /** Parentheses and casts removed, `await` kept: its type is the awaited value's. */
  const stripCasts = (expr: ts.Expression): ts.Expression => {
    let node = expr;
    for (;;) {
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
        || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) node = node.expression;
      else return node;
    }
  };

  const isSerialiserCall = (expr: ts.Expression): boolean => {
    const node = unwrap(expr);
    // `promise.then((x) => serialiser(req, x))` - the last step is the serialiser.
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'then'
      && node.arguments.length === 1 && ts.isArrowFunction(node.arguments[0]) && !ts.isBlock(node.arguments[0].body)) {
      return isSerialiserCall(node.arguments[0].body);
    }
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return false;
    if (!kind.serialisers.has(node.expression.text)) return false;
    let symbol = checker.getSymbolAtLocation(node.expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declaration = symbol?.declarations?.[0];
    return Boolean(declaration && path.resolve(declaration.getSourceFile().fileName) === serialiser);
  };

  /** The initialiser of the `const` an identifier names (shorthand properties followed), else null. */
  const constInitializer = (expr: ts.Expression): ts.Expression | null => {
    const node = unwrap(expr);
    if (!ts.isIdentifier(node)) return null;
    const symbol = checker.getSymbolAtLocation(node);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    if (!declaration) return null;
    // A shorthand property's symbol is the property; follow it to the variable.
    const target = ts.isShorthandPropertyAssignment(declaration)
      ? checker.getShorthandAssignmentValueSymbol(declaration)?.valueDeclaration
      : declaration;
    if (!target || !ts.isVariableDeclaration(target) || !target.initializer) return null;
    const list = target.parent;
    if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return null;
    return target.initializer;
  };

  const isWrapped = (expr: ts.Expression): boolean => {
    if (isSerialiserCall(expr)) return true;
    const initializer = constInitializer(expr);
    return Boolean(initializer && isSerialiserCall(initializer));
  };

  /** Card 55646349 (V-86a): `filterAuthorizedResources(req, 'read', ...)` from the authorizer file. */
  const authorizer = options.authorizerFile ? path.resolve(options.authorizerFile) : null;
  const isReadAuthorizerCall = (expr: ts.Expression): boolean => {
    const node = unwrap(expr);
    if (!authorizer || !ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return false;
    if (node.expression.text !== 'filterAuthorizedResources') return false;
    const action = node.arguments[1];
    if (!action || !ts.isStringLiteralLike(action) || action.text !== 'read') return false;
    let symbol = checker.getSymbolAtLocation(node.expression);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declaration = symbol?.declarations?.[0];
    return Boolean(declaration && path.resolve(declaration.getSourceFile().fileName) === authorizer);
  };
  /** A `const` the read predicate admitted, or a `.map` / `.filter` chain over one. */
  const isAuthorizedRows = (expr: ts.Expression): boolean => {
    let node = unwrap(expr);
    while (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ['map', 'filter'].includes(node.expression.name.text)) node = unwrap(node.expression.expression);
    const initializer = constInitializer(node);
    return Boolean(initializer && isReadAuthorizerCall(initializer));
  };

  const carries = (type: ts.Type, depth: number, seen: Set<ts.Type>): boolean => {
    if (depth > 3 || seen.has(type)) return false;
    seen.add(type);
    if (type.isUnion() || type.isIntersection()) return type.types.some((member) => carries(member, depth, seen));
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      return checker.getTypeArguments(type as ts.TypeReference).some((element) => carries(element, depth, seen));
    }
    if (!(type.flags & ts.TypeFlags.Object)) return false;
    // Card ccd3939c: a MAP carries what its values carry. The board answers
    // `columns: Record<string, { items: Task[] }>`, which has no named
    // property to walk, so before this the census could not see it at all.
    const indexed = type.getStringIndexType() ?? type.getNumberIndexType();
    if (indexed && carries(indexed, depth + 1, seen)) return true;
    const properties = type.getProperties();
    if (properties.some((property) => kind.fields.has(property.getName()))) return true;
    return properties.some((property) => {
      const declaration = property.valueDeclaration ?? property.declarations?.[0];
      if (!declaration) return false;
      if (declaration.getSourceFile().isDeclarationFile) return false; // library types
      return carries(checker.getTypeOfSymbolAtLocation(property, declaration), depth + 1, seen);
    });
  };

  const OPAQUE = ts.TypeFlags.Any | ts.TypeFlags.Unknown;
  const isAnyLike = (type: ts.Type): boolean => {
    if (type.flags & OPAQUE) return true;
    return checker.isArrayType(type) && checker.getTypeArguments(type as ts.TypeReference).some((element) => Boolean(element.flags & OPAQUE));
  };

  /** Card ccd3939c (V-84 K1): the expression an `any`/`unknown` variable was
   *  declared with, so `const result: any = task` is judged as `task`. */
  const declaredFrom = (expr: ts.Expression): ts.Expression | null => {
    const node = unwrap(expr);
    if (!ts.isIdentifier(node)) return null;
    const symbol = checker.getSymbolAtLocation(node);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    const target = declaration && ts.isShorthandPropertyAssignment(declaration)
      ? checker.getShorthandAssignmentValueSymbol(declaration)?.valueDeclaration
      : declaration;
    return target && ts.isVariableDeclaration(target) && target.initializer ? target.initializer : null;
  };

  /** The leftmost identifier of a value (`visibleDependsOn.map(...)` -> `visibleDependsOn`). */
  const rootName = (expr: ts.Expression): string => {
    let node: ts.Node = unwrap(expr);
    for (;;) {
      if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) node = node.expression;
      else if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) node = node.left;
      else break;
    }
    return ts.isIdentifier(node) ? node.text : node.getText().slice(0, 40);
  };

  const check = (expr: ts.Expression, name: string, where: string, depth = 0): void => {
    if (isWrapped(expr)) { wrapped += 1; return; }
    // V-86 C1: an answer property NAMED as a tracked field (`parentId:
    // task.parentId`, `dependsOn: ids`) carries the relation itself, whatever
    // its value's type. No serialiser can clear a bare field, so it is named
    // (or exempted by name, with its reason).
    // Card 55646349 (V-86a): unless its value is rows the read predicate
    // admitted (a `const` from `filterAuthorizedResources(req, 'read', ...)`,
    // or a `.map` / `.filter` over one); that value is still judged by its
    // type below, so whole Task rows carrying their own relations are named.
    if (kind.fields.has(name) && !isAuthorizedRows(expr)) { offenders.push(`${where} ${name} (field) <- ${rootName(expr)}`); return; }
    const node = unwrap(expr);
    if (ts.isObjectLiteralExpression(node)) { walk(node, where); return; }
    if (ts.isConditionalExpression(node)) { check(node.whenTrue, name, where, depth); check(node.whenFalse, name, where, depth); return; }
    const type = checker.getTypeAtLocation(stripCasts(expr));
    if (carries(type, 0, new Set())) { offenders.push(`${where} ${name}`); return; }
    if (!isAnyLike(type)) return;
    const source = depth < 4 ? declaredFrom(expr) : null;
    if (source) {
      const before = offenders.length;
      check(source, name, where, depth + 1);
      if (offenders.length > before) return;
      // A traced source that is itself opaque falls through to the name net.
      if (!isAnyLike(checker.getTypeAtLocation(stripCasts(source)))) return;
    }
    if (kind.net.test(name) && !kind.notNet.test(name)) offenders.push(`${where} ${name} (any)`);
  };

  const walk = (literal: ts.ObjectLiteralExpression, where: string): void => {
    for (const property of literal.properties) {
      if (ts.isPropertyAssignment(property)) check(property.initializer, property.name.getText(), where);
      else if (ts.isShorthandPropertyAssignment(property)) check(property.name, property.name.text, where);
      else if (ts.isSpreadAssignment(property)) check(property.expression, `...${property.expression.getText()}`, where);
    }
  };

  const receiverIsRes = (expr: ts.Expression): boolean => {
    let node: ts.Expression = expr;
    while (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) node = node.expression.expression;
    return ts.isIdentifier(node) && node.text === 'res';
  };

  for (const file of files) {
    const source = program.getSourceFile(file);
    if (!source) throw new Error(`census could not load ${file}`);
    /** `JSON.stringify(x)` (directly or through a variable) is judged as `x`. */
    const judgeSent = (arg: ts.Expression, label: string, where: string): void => {
      const direct = unwrap(arg);
      const traced = ts.isIdentifier(direct) ? declaredFrom(direct) : null;
      const sent = traced && ts.isCallExpression(unwrap(traced)) ? unwrap(traced) : direct;
      const stringified = ts.isCallExpression(sent) && ts.isPropertyAccessExpression(sent.expression)
        && ts.isIdentifier(sent.expression.expression) && sent.expression.expression.text === 'JSON'
        && sent.expression.name.text === 'stringify' && sent.arguments.length > 0;
      check(stringified ? (sent as ts.CallExpression).arguments[0] : arg, stringified ? `<stringified ${label}>` : `<${label}>`, where);
    };
    const visitSocket = (node: ts.Node): void => {
      // Card 55646349 (F1): every websocket frame sink, whatever its receiver.
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && SOCKET_SINKS.has(node.expression.name.text)) {
        const index = SOCKET_SINKS.get(node.expression.name.text) as number;
        if (node.arguments.length > index) {
          jsonCalls += 1;
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          judgeSent(node.arguments[index], 'frame', `${path.basename(file)}:${line}`);
        }
      }
      ts.forEachChild(node, visitSocket);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ['json', 'jsonp'].includes(node.expression.name.text) && receiverIsRes(node.expression.expression)
        && node.arguments.length > 0) {
        jsonCalls += 1;
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        check(node.arguments[0], '<answer>', `${path.basename(file)}:${line}`);
      }
      // Card ccd3939c (V-84 K1): `res.send(...)` / `res.end(...)` answer too
      // (`res.type('json').send(...)` included). A string is opaque to the
      // type checker, so `JSON.stringify(x)` is judged as `x`.
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ['send', 'end', 'write'].includes(node.expression.name.text) && receiverIsRes(node.expression.expression)
        && node.arguments.length > 0) {
        jsonCalls += 1;
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const direct = unwrap(node.arguments[0]);
        const traced = ts.isIdentifier(direct) ? declaredFrom(direct) : null;
        const sent = traced && ts.isCallExpression(unwrap(traced)) ? unwrap(traced) : direct;
        const stringified = ts.isCallExpression(sent) && ts.isPropertyAccessExpression(sent.expression)
          && ts.isIdentifier(sent.expression.expression) && sent.expression.expression.text === 'JSON'
          && sent.expression.name.text === 'stringify' && sent.arguments.length > 0;
        check(stringified ? (sent as ts.CallExpression).arguments[0] : node.arguments[0], stringified ? '<stringified answer>' : '<answer>',
          `${path.basename(file)}:${line}`);
      }
      // An idempotent receipt answers too: prepare...Response(res, client, body).
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^prepare\w*Response$/.test(node.expression.text)
        && node.arguments.length >= 3) {
        jsonCalls += 1;
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        check(node.arguments[2], '<receipt>', `${path.basename(file)}:${line}`);
      }
      ts.forEachChild(node, visit);
    };
    if (options.sinks === 'socket') visitSocket(source);
    else visit(source);
  }
  return { offenders, jsonCalls, wrapped };
}

const SRC = path.join(__dirname, '..');

/**
 * Exempt BY NAME (file and value, never a line number), each with its reason.
 * An exemption that no longer matches anything fails the census: it is
 * removed, not left to cover a new site.
 */
// Card 55646349 (V-86a): the three GET/POST /tasks/:id/dependencies entries
// (`dependsOn`, `blockedBy`, `visibleDependsOn`) are gone. Those values are
// `const`s from `filterAuthorizedResources(req, 'read', ...)` projected by
// `.map`, and now pass STRUCTURALLY (`authorizerFile`); a name alone no
// longer clears a raw copy such as `const dependsOn = task.dependsOn`.
const TASK_EXEMPT = new Map<string, string>([
  ['blueprints.ts ...await instantiation.preview(req.params.id,req.body,caller(req))',
    'A Blueprint plan, not Tasks: `dependencies[].dependsOn` holds Blueprint task KEYS from the document, never Task ids.'],
]);
const withoutLine = (offender: string): string => offender.replace(/^([^:]+):\d+ /, '$1 ');

const routeFiles = (): string[] => {
  const out: string[] = [];
  const walkDir = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  walkDir(path.join(SRC, 'routes'));
  return out.sort();
};

jest.setTimeout(180_000);

describe('Task answer census (1528ae7b, V-78 B1)', () => {
  it('the census names exactly the unserialised Task carriers in a synthetic module (its own control)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-answer-census-'));
    const serialiser = path.join(dir, 'taskAnswer.ts');
    const route = path.join(dir, 'route.ts');
    fs.writeFileSync(serialiser, [
      'export async function narrowTaskAnswers<T extends object>(req: unknown, tasks: readonly T[]): Promise<T[]> { return [...tasks]; }',
      'export async function narrowTaskAnswer<T>(req: unknown, task: T): Promise<T> { return task; }',
      'export async function narrowTaskColumns<C>(req: unknown, columns: Record<string, C>): Promise<Record<string, C>> { return columns; }',
      '',
    ].join('\n'));
    fs.writeFileSync(route, [
      "import { narrowTaskAnswer, narrowTaskAnswers, narrowTaskColumns } from './taskAnswer';",
      'interface Task { id: string; title: string; dependsOn: string[] }',
      'interface Res { json(body: unknown): Res; status(code: number): Res }',
      'declare const res: Res; declare const req: unknown; declare const t: Task; declare const list: Task[];',
      'declare const loose: any[]; declare const looseTask: any;',
      'async function handlers(): Promise<void> {',
      '  res.json({ success: true, task: await narrowTaskAnswer(req, t) });', // 7 ok
      '  res.json({ success: true, task: t });', // 8 offender
      '  res.json({ success: true, tasks: loose });', // 9 offender (any)
      '  const narrowedList = await narrowTaskAnswers(req, list);',
      '  res.json({ success: true, tasks: narrowedList });', // 11 ok
      '  res.status(200).json({ result: { task: t } });', // 12 offender (nested)
      "  res.json({ count: 3, taskId: 'x', subtask: looseTask });", // 13 ok
      '  res.json(t);', // 14 offender (root)
      '  res.json({ ...t });', // 15 offender (spread)
      '  res.json({ task: looseTask });', // 16 offender (any)
      '  let reassigned = await narrowTaskAnswer(req, t); reassigned = t;',
      '  res.json({ task: reassigned });', // 18 offender (not const)
      '  res.json({ tasks: (await narrowTaskAnswers(req, list)) as Task[] });', // 19 ok
      '  const board: Record<string, { items: Task[]; total: number }> = {};',
      '  res.json({ success: true, columns: board });', // 21 offender (map of Tasks, card ccd3939c)
      '  res.json({ success: true, columns: await narrowTaskColumns(req, board) });', // 22 ok
      '}',
      '',
    ].join('\n'));
    try {
      const result = census([route], serialiser, TASK_KIND);
      expect(result.jsonCalls).toBe(13);
      expect(result.offenders).toEqual([
        'route.ts:8 task',
        'route.ts:9 tasks (any)',
        'route.ts:12 task',
        'route.ts:14 <answer>',
        'route.ts:15 ...t',
        'route.ts:16 task (any)',
        'route.ts:18 task',
        'route.ts:21 columns',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the widened modes name exactly their carriers in a synthetic module (ccd3939c, V-84 K1; its own control)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-answer-census-wide-'));
    const serialiser = path.join(dir, 'taskAnswer.ts');
    const route = path.join(dir, 'route.ts');
    fs.writeFileSync(serialiser, [
      'export async function narrowTaskAnswer<T>(req: unknown, task: T): Promise<T> { return task; }',
      '',
    ].join('\n'));
    fs.writeFileSync(route, [
      "import { narrowTaskAnswer } from './taskAnswer';",
      'interface Task { id: string; title: string; dependsOn: string[] }',
      'interface Res { json(b: unknown): Res; jsonp(b: unknown): Res; send(b: unknown): Res; write(b: unknown): Res; end(b?: unknown): Res; type(t: string): Res; status(c: number): Res }',
      'declare const res: Res; declare const req: unknown; declare const t: Task; declare function load(): any;',
      'async function handlers(): Promise<void> {',
      '  const result: any = t;',
      '  res.json(result);', // 7 offender (any, traced)
      '  const opaque: unknown = t;',
      '  res.json({ success: true, payload: opaque });', // 9 offender (unknown, traced)
      '  const wrapper: Record<string, Task> = { a: t };',
      '  res.json({ success: true, byId: wrapper });', // 11 offender (Record wrapper)
      "  res.type('json').send(JSON.stringify({ task: t }));", // 12 offender (stringified send)
      '  res.send(JSON.stringify(t));', // 13 offender (stringified root)
      '  const body = JSON.stringify({ item: t });',
      '  res.status(200).end(body);', // 15 offender (stringified through a variable)
      '  res.send({ task: t });', // 16 offender (send of an object)
      '  const safe: any = await narrowTaskAnswer(req, t);',
      '  res.json({ success: true, task: safe });', // 18 ok (serialised, then widened)
      "  res.type('json').send(JSON.stringify({ task: await narrowTaskAnswer(req, t) }));", // 19 ok
      '  const loose: any = load();',
      '  res.json({ success: true, data: loose });', // 21 ok (untraceable any, outside the name net)
      "  res.send('ok');", // 22 ok
      '  res.jsonp({ success: true, task: t });', // 23 offender (jsonp, V-86 C1)
      '  res.write(JSON.stringify({ task: t })); res.end();', // 24 offender (write, V-86 C1)
      '  res.json({ success: true, parentId: t.id });', // 25 offender (bare tracked field, V-86 C1)
      '  res.jsonp({ success: true, task: await narrowTaskAnswer(req, t) });', // 26 ok
      '}',
      '',
    ].join('\n'));
    try {
      const result = census([route], serialiser, TASK_KIND);
      expect(result.jsonCalls).toBe(15);
      expect(result.offenders).toEqual([
        'route.ts:7 <answer>',
        'route.ts:9 payload',
        'route.ts:11 byId',
        'route.ts:12 task',
        'route.ts:13 <stringified answer>',
        'route.ts:15 item',
        'route.ts:16 task',
        'route.ts:23 task',
        'route.ts:24 task',
        'route.ts:25 parentId (field) <- t',
      ]);
      expect(result.wrapped).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a field-named value passes only as rows the READ predicate admitted, and is still judged by its type (55646349, V-86a; its own control)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-answer-census-authz-'));
    const serialiser = path.join(dir, 'taskAnswer.ts');
    const authorizerFile = path.join(dir, 'sharedAuthorization.ts');
    const impostor = path.join(dir, 'impostor.ts');
    const route = path.join(dir, 'route.ts');
    fs.writeFileSync(serialiser, 'export async function narrowTaskAnswer<T>(req: unknown, task: T): Promise<T> { return task; }\n');
    const filterSignature = 'export async function filterAuthorizedResources<T>(req: unknown, action: string, values: T[], resourceFor: (value: T) => { type: string; id: string }): Promise<T[]> { return values; }\n';
    fs.writeFileSync(authorizerFile, filterSignature);
    // The same function name and shape, from a file that is NOT the authorizer.
    fs.writeFileSync(impostor, filterSignature);
    fs.writeFileSync(route, [
      "import { filterAuthorizedResources } from './sharedAuthorization';",
      "import { filterAuthorizedResources as lookalike } from './impostor';",
      'interface Task { id: string; title: string; parentId: string | null; dependsOn: string[] }',
      'interface Res { json(body: unknown): Res; status(code: number): Res }',
      'declare const res: Res; declare const req: unknown; declare const t: Task; declare const rows: Task[];',
      'const asTask = (x: Task) => ({ type: \'task\', id: x.id });',
      'async function handlers(): Promise<void> {',
      '  const dependsOn = t.dependsOn;',
      '  res.json({ success: true, dependsOn });', // 9 offender (raw copy, shorthand)
      "  const blockedBy = await filterAuthorizedResources(req, 'read', rows, asTask);",
      '  res.json({ success: true, blockedBy: blockedBy.map((x) => ({ id: x.id, title: x.title })) });', // 11 ok
      '  res.json({ success: true, blockedBy });', // 12 offender (whole Task rows, by type)
      "  const writable = await filterAuthorizedResources(req, 'write', rows, asTask);",
      '  res.json({ success: true, dependsOn: writable.map((x) => ({ id: x.id })) });', // 14 offender (not the read action)
      "  let reassigned = await filterAuthorizedResources(req, 'read', rows, asTask); reassigned = rows;",
      '  res.json({ success: true, dependsOn: reassigned.map((x) => ({ id: x.id })) });', // 16 offender (not const)
      "  const visibleDependsOn = await filterAuthorizedResources(req, 'read', rows, asTask);",
      '  res.status(201).json({ success: true, dependsOn: visibleDependsOn.filter((x) => x.id).map((x) => ({ id: x.id })) });', // 18 ok
      "  const fake = await lookalike(req, 'read', rows, asTask);",
      '  res.json({ success: true, dependsOn: fake.map((x) => ({ id: x.id })) });', // 20 offender (not the authorizer file)
      '  res.json({ success: true, parentId: blockedBy[0].parentId });', // 21 offender (a field read off a row is not the row set)
      '}',
      '',
    ].join('\n'));
    try {
      const result = census([route], serialiser, TASK_KIND, { authorizerFile });
      expect(result.offenders).toEqual([
        'route.ts:9 dependsOn (field) <- dependsOn',
        'route.ts:12 blockedBy',
        'route.ts:14 dependsOn (field) <- writable',
        'route.ts:16 dependsOn (field) <- reassigned',
        'route.ts:20 dependsOn (field) <- fake',
        'route.ts:21 parentId (field) <- blockedBy',
      ]);
      // Without the authorizer file there is no structural pass at all.
      const withoutPass = census([route], serialiser, TASK_KIND);
      expect(withoutPass.offenders).toEqual(expect.arrayContaining([
        'route.ts:11 blockedBy (field) <- blockedBy',
        'route.ts:18 dependsOn (field) <- visibleDependsOn',
      ]));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every websocket frame that carries a Task takes it from the serialiser (55646349 F1; its own control)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-answer-census-socket-'));
    const serialiser = path.join(dir, 'taskAnswer.ts');
    const socket = path.join(dir, 'socket.ts');
    fs.writeFileSync(serialiser, [
      'export function narrowTaskAnswerWithReadable<T extends object>(task: T, readable: ReadonlySet<string>): T { return task; }',
      // Synchronous here, so the census judges the Task it returns, not a Promise.
      'export function narrowTaskAnswer<T>(req: unknown, task: T): T { return task; }',
      '',
    ].join('\n'));
    fs.writeFileSync(socket, [
      "import { narrowTaskAnswer, narrowTaskAnswerWithReadable } from './taskAnswer';",
      'interface Task { id: string; title: string; parentId: string | null }',
      'interface Recipient { deliver(frame: unknown): void }',
      'interface Sink { sendToPrincipal(id: string, frame: unknown): void; sendToSocket(s: unknown, frame: unknown): void; broadcast(frame: any): void; broadcastToPrincipals(ids: string[], frame: unknown): void }',
      'interface Raw { send(data: string): void }',
      'declare const r: Recipient; declare const sink: Sink; declare const raw: Raw; declare const t: Task; declare const loose: any; declare const readable: Set<string>;',
      'function frames(entry: { enriched: any }): void {',
      "  r.deliver({ type: 'task.updated', task: narrowTaskAnswerWithReadable(t, readable) });", // 8 ok
      "  r.deliver({ type: 'task.updated', task: t });", // 9 offender
      "  r.deliver({ type: 'task.updated', task: entry.enriched });", // 10 offender (any, the pre-55646349 shape)
      "  sink.sendToPrincipal('p', { type: 'task.created', task: t });", // 11 offender
      '  sink.sendToSocket(null, t);', // 12 offender (root)
      "  sink.broadcast({ type: 'x', tasks: [t] });", // 13 offender
      "  sink.broadcastToPrincipals(['p'], { type: 'x', ...t });", // 14 offender (spread)
      '  raw.send(JSON.stringify({ task: t }));', // 15 offender (stringified)
      "  r.deliver({ type: 'task.deleted', id: t.id });", // 16 ok
      "  r.deliver({ type: 'task.updated', task: narrowTaskAnswer(null, t) });", // 17 offender (a REST serialiser has no subscriber decision)
      "  r.deliver({ type: 'task.updated', task: loose });", // 18 offender (any)
      '}',
      '',
    ].join('\n'));
    try {
      const result = census([socket], serialiser, SOCKET_TASK_KIND, { sinks: 'socket' });
      expect(result.jsonCalls).toBe(11);
      expect(result.offenders).toEqual([
        'socket.ts:9 task',
        'socket.ts:10 task (any)',
        'socket.ts:11 task',
        'socket.ts:12 <frame>',
        'socket.ts:13 tasks',
        'socket.ts:14 ...t',
        'socket.ts:15 task',
        'socket.ts:17 task',
        'socket.ts:18 task (any)',
      ]);
      expect(result.wrapped).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the /ws Task stream (services/websocket.ts) sends no Task the serialiser did not narrow (55646349 F1)', () => {
    const result = census([path.join(SRC, 'services', 'websocket.ts')], path.join(SRC, 'middleware', 'taskAnswer.ts'),
      SOCKET_TASK_KIND, { sinks: 'socket' });
    expect(result.offenders).toEqual([]);
    // Not vacuous: the hydrated task.created / task.updated frame is wrapped,
    // and the stream's other frames are counted.
    expect(result.wrapped).toBe(1);
    expect(result.jsonCalls).toBeGreaterThan(10);
  });

  /**
   * Card 55646349 (V-92 C5): what SENDS a socket frame, by text: the /ws
   * service's targeted senders, its broadcast, and a raw `send` on a socket
   * variable (`ws`, `client`, `socket`, `sock`, `conn`, `connection`). A
   * sender under another name (`peer.send(...)`, a destructured `send`) is a
   * blind spot of this match, stated in the header.
   */
  const FRAME_SENDER = /\b(?:sendToPrincipal|sendToSocket|broadcastToPrincipals)\s*\(|\bwsService\s*\.\s*broadcast\s*\(|\b(?:ws|client|socket|sock|conn|connection)\s*\.\s*send\s*\(/;
  /** Other socket senders, BY NAME, each with what its frames carry. An unused entry fails. */
  const OTHER_FRAME_SENDERS = new Map<string, string>([
    ['services/ConnectorWakeService.ts',
      'The Connector wake socket: `{type: wake, wakeId, taskId, kind, cursor, attempt}` and `{kind: decision, id}` frames to the woken Connector only; ids, never a Task body.'],
    ['services/ConnectorNotificationService.ts',
      'The Connector notification socket: feed-event pages from feedEventService.listSince(actor, ...) (narrowed by the event feed, re-authorized before each send) and `wake.status`; never a Task body.'],
  ]);

  it('the frame-sender match flags every socket send form it names, and no HTTP send (its own control)', () => {
    for (const line of [
      'client.send(JSON.stringify({ task }));', 'ws.send(frame, () => undefined);', 'socket . send(message);',
      'conn.send(x);', 'wsService.broadcast({ type: "x" });', 'this.sendToPrincipal(id, data);', 'sendToSocket(sock, data);',
      'svc.broadcastToPrincipals(ids, data);',
    ]) expect(`${line} ${FRAME_SENDER.test(line)}`).toBe(`${line} true`);
    for (const line of ['res.send(body);', "res.type('json').send(x);", 'response.send(x);', 'mailer.send(x);']) {
      expect(`${line} ${FRAME_SENDER.test(line)}`).toBe(`${line} false`);
    }
  });

  it('no source file but services/websocket.ts sends a socket frame, except the Connector sockets named with their frames', () => {
    const senders = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '__tests__' ? [] : senders(full);
      return entry.name.endsWith('.ts') && FRAME_SENDER.test(fs.readFileSync(full, 'utf8')) ? [path.relative(SRC, full).split(path.sep).join('/')] : [];
    });
    const found = senders(SRC).sort();
    expect(found.filter((file) => !OTHER_FRAME_SENDERS.has(file))).toEqual(['services/websocket.ts']);
    expect([...OTHER_FRAME_SENDERS.keys()].filter((file) => !found.includes(file))).toEqual([]);
  });

  it('every answer under routes/ that carries a Task takes it from the serialiser', () => {
    const result = census(routeFiles(), path.join(SRC, 'middleware', 'taskAnswer.ts'), TASK_KIND,
      { authorizerFile: path.join(SRC, 'middleware', 'sharedAuthorization.ts') });
    const unexempt = result.offenders.filter((offender) => !TASK_EXEMPT.has(withoutLine(offender)));
    const usedExemptions = new Set(result.offenders.map(withoutLine).filter((name) => TASK_EXEMPT.has(name)));
    // Not vacuous: the routes answer through res.json many times, and Task
    // answers do go through the serialiser.
    expect(unexempt).toEqual([]);
    expect([...TASK_EXEMPT.keys()].filter((name) => !usedExemptions.has(name))).toEqual([]);
    expect(result.jsonCalls).toBeGreaterThan(500);
    expect(result.wrapped).toBeGreaterThan(15);
  });

  it('in Report mode it names exactly the unserialised task_ids carriers (its own control)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-answer-census-'));
    const serialiser = path.join(dir, 'taskAnswer.ts');
    const route = path.join(dir, 'route.ts');
    fs.writeFileSync(serialiser, [
      'export async function narrowReportAnswers<T extends object>(req: unknown, reports: readonly T[]): Promise<T[]> { return [...reports]; }',
      'export async function narrowReportAnswer<T>(req: unknown, report: T): Promise<T> { return report; }',
      '',
    ].join('\n'));
    fs.writeFileSync(route, [
      "import { narrowReportAnswer, narrowReportAnswers } from './taskAnswer';",
      'interface Report { id: string; title: string; task_ids: string[] }',
      'declare function getById(id: string): Promise<Report | null>;',
      'declare function prepareReportCreateResponse(res: unknown, client: unknown, body: unknown): void;',
      'interface Res { json(body: unknown): Res; status(code: number): Res }',
      'declare const res: Res; declare const req: unknown; declare const r: Report; declare const rs: Report[]; declare const loose: any;',
      'async function handlers(): Promise<void> {',
      '  res.json({ success: true, report: await narrowReportAnswer(req, r) });', // 6 ok
      '  res.json({ success: true, report: r });', // 7 offender
      '  res.json({ success: true, reports: await narrowReportAnswers(req, rs) });', // 8 ok
      '  res.json({ success: true, report: loose });', // 9 offender (any)
      '  res.json({ success: true, outcome: { report: r }, reportId: r.id });', // 10 offender (nested)
      '  const listed = await Promise.resolve(rs).then((rows) => narrowReportAnswers(req, rows));',
      '  res.json({ success: true, reports: listed });', // 12 ok (then-step)
      '  const unnarrowed = await Promise.resolve(rs).then((rows) => rows);',
      '  res.json({ success: true, reports: unnarrowed });', // 14 offender
      "  res.json({ success: true, report: (await getById('x') as any) });", // 15 offender (awaited)
      "  res.json({ success: true, report: await narrowReportAnswer(req, await getById('x')) });", // 16 ok
      '  prepareReportCreateResponse(res, null, { success: true, report: r });', // 17 offender (receipt)
      '  prepareReportCreateResponse(res, null, { success: true, report: await narrowReportAnswer(req, r) });', // 18 ok
      '}',
      '',
    ].join('\n'));
    try {
      const result = census([route], serialiser, REPORT_KIND);
      expect(result.jsonCalls).toBe(11);
      expect(result.offenders).toEqual([
        'route.ts:9 report', 'route.ts:11 report (any)', 'route.ts:12 report', 'route.ts:16 reports',
        'route.ts:17 report', 'route.ts:19 report',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every answer under routes/ that carries a Report takes its task_ids from the serialiser', () => {
    const result = census(routeFiles(), path.join(SRC, 'middleware', 'taskAnswer.ts'), REPORT_KIND);
    expect(result.offenders).toEqual([]);
    expect(result.wrapped).toBeGreaterThan(5);
  });

  /** Card ccd3939c (V-84 K2): every .ts file under `dir`, at any depth. */
  const tsFilesUnder = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return tsFilesUnder(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  }).sort();
  const STORE_IMPORT = /from\s+['"][^'"]*services\/TaskManagerDB['"]|require\(\s*['"][^'"]*services\/TaskManagerDB['"]\s*\)|import\(\s*['"][^'"]*services\/TaskManagerDB['"]\s*\)/;
  const storeImporters = (dir: string): string[] => tsFilesUnder(dir)
    .filter((file) => STORE_IMPORT.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(dir, file).split(path.sep).join('/'));

  it('the MCP store-import check reads every depth and every import form (its own control)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-store-census-'));
    try {
      fs.mkdirSync(path.join(dir, 'nested', 'deeper'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'top.ts'), "import { taskManagerDB } from '../services/TaskManagerDB';\n");
      fs.writeFileSync(path.join(dir, 'nested', 'deeper', 'leaf.ts'), "const db = require('../../../services/TaskManagerDB');\n");
      fs.writeFileSync(path.join(dir, 'nested', 'lazy.ts'), "export const load = () => import('../../services/TaskManagerDB');\n");
      fs.writeFileSync(path.join(dir, 'nested', 'clean.ts'), "import { pool } from '../../db/connection';\n");
      expect(storeImporters(dir)).toEqual(['nested/deeper/leaf.ts', 'nested/lazy.ts', 'top.ts']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MCP has no source of Tasks but the REST ingress (no file under mcp/, at any depth, imports the Task store)', () => {
    const mcpDir = path.join(SRC, 'mcp');
    // Not vacuous: the walk reaches below the top level (mcp/contract/ today).
    expect(tsFilesUnder(mcpDir).some((file) => path.dirname(file) !== mcpDir)).toBe(true);
    expect(storeImporters(mcpDir)).toEqual([]);
  });
});
