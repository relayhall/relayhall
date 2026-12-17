/**
 * ONE-TIME SECRETS ARE NEVER COMPRESSED (card b3814cfc, Verifier V-32).
 *
 * E1191 turned gzip on in frontend/nginx.conf with `gzip_proxied any` and
 * `application/json`, so nginx compressed proxied /api answers. Some of those
 * answers carry a secret exactly once: a new credential's `secretOnce` and its
 * onboarding pack, a credential reveal, a step-up token, an agent mint, a hold
 * enrolment, an invitation, a CLI hand-off exchange, an OAuth token. A
 * compressed answer that also reflects caller-chosen input leaks the secret
 * through its length (BREACH), so no such answer may be compressed.
 *
 * THE RULE IN nginx.conf. Every location that proxies to the backend leaves
 * at most GET and HEAD compressed: `/api/` turns gzip off in an
 * `if ($request_method ...)` block, the other proxy locations turn it off
 * outright. Every one-time secret is minted by an act, so its answer is never
 * compressed, the MCP endpoint (whose tools answer over POST) included.
 *
 * THE CENSUS IS DERIVED FROM CODE, NOT A HAND LIST. The TypeScript checker
 * runs over backend/src (tests excluded), and calls are resolved to their real
 * declarations (so `JSON.parse` is never mistaken for one of ours):
 *   1. a SECRET SOURCE is a function whose RETURN carries a secret: an object
 *      literal naming a secret field (SECRET_FIELD) with a computed value, a
 *      read of one (SECRET_READ), the result of a secret source, or a local
 *      that was given any of these;
 *   2. a SECRET ANSWER is an Express handler (`<router>.<method>('<path>',
 *      ...)` or a `.route('<path>').<method>(...)` chain), or a local helper
 *      it hands `res` to, whose `.json(` / `.send(` argument carries a secret
 *      by the same rule.
 * A credential-shaped string (CREDENTIAL_PREFIX: `rh_` and common provider
 * prefixes, as a literal or a template head) is a secret in any field.
 * Not secrets: literals and module constants holding one (error codes, the
 * onboarding pack's placeholder), an object or list held by a secret-named
 * field (a description, not a value), what the caller sent (`req.body`, a
 * parameter handed back), comparisons and negations about a secret, and a
 * secret passed INTO a call (dialling a source with a credential returns the
 * source's answer, not the credential). NOT_SECRET names the one exemption.
 * Every secret answer must be on a method the rule leaves uncompressed. A NEW
 * route answering a secret on GET fails here, as does a NEW proxy location
 * without the rule, or the rule widened to leave another method compressed.
 * The census leans wide (a field merely NAMED like a secret counts), which can
 * only make this test stricter. The mutation proofs at the
 * foot run the same functions over the real nginx.conf with the rule removed
 * or widened, and over a synthetic route file that answers a secret on GET
 * directly and through a source.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import * as ts from 'typescript';

const SRC = join(__dirname, '..');
const NGINX_PATH = join(__dirname, '../../../frontend/nginx.conf');

/** Fields of an answer that carry a secret shown once. Error and refusal
 * codes (`reasonCode`, `denialCode`) are not in it: only the named one-time
 * code families are. */
const SECRET_FIELD = /^(secretOnce|fullKey|token|[a-z]+Token|access_token|refresh_token|id_token|secret|[a-z]+Secret|client_secret|apiKey|api_key|[a-z]+ApiKey|privateKey|private_key|password|passphrase|bearer|(invitation|pairing|user|device|recovery|authorization|oneTime)Code)$/;
/** Property reads that carry a secret value into an answer. */
const SECRET_READ = /^(secretOnce|fullKey|token|[a-z]+Token|secret|[a-z]+Secret|apiKey|[a-z]+ApiKey|privateKey|(invitation|pairing|user|device|recovery|authorization|oneTime)Code)$/;
/** A string that IS a credential, whatever field holds it: the board's own
 * `rh_` keys and the common provider prefixes. Matched on string literals and
 * on the literal head of a template (`rh_${env}_${key}`). */
const CREDENTIAL_PREFIX = /^(rh_|sk-|sk_live_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA|-----BEGIN [A-Z ]*PRIVATE KEY)/;
/** Named by the patterns above but not secrets, each with its reason.
 * `reviewToken`: `rhot_` + the sha256 of the reviewed payload (PrincipalService,
 * buildOauthTransitionReview), recomputable by anyone who can read the review;
 * the POST compares it to detect a changed review, it grants nothing.
 * `hasToken`: boolean presence indicator `Boolean(row.token_ciphertext)` in
 * ForgeSecurityAlertService.mapSourceRow (Task 3112669b); never returns token bytes. */
const NOT_SECRET = new Set(['reviewToken', 'hasToken']);
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);
/** Reads of what the CALLER sent are not secrets this answer reveals. */
const CALLER_INPUT = /^(req|request)\b|\.(body|query|params|headers)\b/;

// ---------------------------------------------------------------- program --

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(full));
    } else if (/\.ts$/.test(name) && !/\.(test|spec|d)\.ts$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.Node10,
  esModuleInterop: true, resolveJsonModule: true, skipLibCheck: true, noEmit: true, strict: true,
};

/** A program over real files, or over one in-memory file (the mutation proof). */
function program(roots: string[], virtual?: { name: string; text: string }): ts.Program {
  const host = ts.createCompilerHost(OPTIONS, true);
  if (virtual) {
    const getSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (name, lang, ...rest) => (name === virtual.name
      ? ts.createSourceFile(name, virtual.text, lang, true, ts.ScriptKind.TS)
      : getSourceFile(name, lang, ...rest));
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (name) => name === virtual.name || fileExists(name);
  }
  return ts.createProgram(roots, OPTIONS, host);
}

// ----------------------------------------------------------------- census --

type Fn = ts.FunctionLikeDeclaration;

export interface SecretAnswer { file: string; line: number; method: string; path: string; why: string }

function propertyName(node: ts.Node): string | null {
  if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
    const name = node.name;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  }
  return null;
}

const OPAQUE_OPERATORS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.InstanceOfKeyword, ts.SyntaxKind.InKeyword,
]);

/** An expression whose value says something ABOUT a secret but is not one: a
 * comparison, a negation, a typeof (`credentialResolves = (await resolve()) !== null`). */
function opaque(n: ts.Node): boolean {
  return (ts.isBinaryExpression(n) && OPAQUE_OPERATORS.has(n.operatorToken.kind))
    || (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken)
    || ts.isTypeOfExpression(n) || ts.isVoidExpression(n) || ts.isDeleteExpression(n);
}

/** Visit `node` without descending into nested functions (their own business)
 * or into opaque expressions. */
function own(node: ts.Node, visit: (n: ts.Node) => boolean | void): void {
  const walk = (n: ts.Node): void => {
    if (opaque(n)) return;
    if (visit(n) === true) return;
    if (n !== node && ts.isFunctionLike(n)) return;
    ts.forEachChild(n, walk);
  };
  walk(node);
}

let checkerRef: ts.TypeChecker | null = null;

function isLiteral(init: ts.Expression): boolean {
  return ts.isStringLiteralLike(init) || ts.isNumericLiteral(init) || init.kind === ts.SyntaxKind.NullKeyword
    || init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword;
}

/** A literal is never a secret (`code: 'NOT_FOUND'`), and neither is a value
 * handed straight back from a parameter (a caller's own step-up token): a
 * secret is computed. */
function computedValue(init: ts.Expression, params: ReadonlySet<string>): boolean {
  if (isLiteral(init)) return false;
  // A secret is a string: a field holding an object or a list (an OpenAPI
  // `apiKey` scheme, a `credential` record of ids) is a description, not one.
  if (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) return false;
  // A module constant holding a literal (`CREDENTIAL_PLACEHOLDER`) is one too.
  if (ts.isIdentifier(init) && checkerRef) {
    const decl = checkerRef.getSymbolAtLocation(init)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && isLiteral(decl.initializer)
      && ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) return false;
  }
  let names = false;
  let calls = false;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n) || ts.isTemplateExpression(n)) calls = true;
    if (ts.isIdentifier(n) && params.has(n.text)) names = true;
    ts.forEachChild(n, visit);
  };
  visit(init);
  return calls || !names;
}

/** What the last positive check matched, and why each local was taken to
 * hold a secret: diagnostics for the `why` of a census entry only. */
let lastHit = '';
const localReasons = new Map<string, string>();

/** A credential-shaped string: a literal or a template head with a credential
 * prefix. */
function credentialString(n: ts.Node): boolean {
  if (ts.isStringLiteralLike(n)) return CREDENTIAL_PREFIX.test(n.text);
  if (ts.isTemplateExpression(n)) return CREDENTIAL_PREFIX.test(n.head.text);
  return false;
}

function namesSecretField(node: ts.Node, params: ReadonlySet<string> = new Set()): boolean {
  let found = false;
  own(node, (n) => {
    if (credentialString(n)) { found = true; lastHit = `credential-shaped string ${n.getText().slice(0, 12)}...`; return true; }
    const name = propertyName(n);
    if (name && SECRET_FIELD.test(name) && !NOT_SECRET.has(name)) {
      const init = ts.isPropertyAssignment(n) ? n.initializer : (n as ts.ShorthandPropertyAssignment).name;
      if (computedValue(init, params)) { found = true; lastHit = `field ${name}`; }
    }
    return found;
  });
  return found;
}

function rootIdentifier(expr: ts.Expression): string | null {
  let e: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
  return ts.isIdentifier(e) ? e.text : null;
}

/** Does `node` read a secret property? Not one the caller sent (`req.body`),
 * not one off a parameter (an echo: the caller already holds it), and not
 * as an argument handed INTO a call. */
function readsSecret(node: ts.Node, params: ReadonlySet<string> = new Set()): boolean {
  let found = false;
  own(node, (n) => {
    if (n !== node && (ts.isCallExpression(n) || ts.isNewExpression(n))) {
      // the callee may be a secret read (`issued.token.trim()`), its arguments are not answers
      if (ts.isCallExpression(n) && readsSecret(n.expression, params)) found = true;
      return true;
    }
    if (ts.isPropertyAccessExpression(n) && SECRET_READ.test(n.name.text) && !NOT_SECRET.has(n.name.text)
      && !CALLER_INPUT.test(n.expression.getText()) && !params.has(rootIdentifier(n.expression) ?? '')) {
      found = true;
      lastHit = `read ${n.getText()}`;
    }
    return found;
  });
  return found;
}

/** Does `node` hand on a local that holds a secret? Not through a call:
 * passing a credential INTO a function (to dial a source with it) does not
 * return it; a function that does return it is a source in its own right. */
function mentions(node: ts.Node, names: ReadonlySet<string>): boolean {
  if (!names.size) return false;
  let found = false;
  own(node, (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) return true;
    if (ts.isIdentifier(n) && names.has(n.text)) { found = true; lastHit = `local ${n.text} <- ${localReasons.get(n.text) ?? '?'}`.slice(0, 600); }
    return found;
  });
  return found;
}

function parameterNames(fn: Fn): Set<string> {
  const names = new Set<string>();
  for (const p of fn.parameters) {
    const collect = (b: ts.Node): void => { if (ts.isIdentifier(b)) names.add(b.text); ts.forEachChild(b, collect); };
    collect(p.name);
  }
  return names;
}

/** Locals that only unpack a parameter (`const { credential } = input`) are
 * the caller's input too. */
function inputLocals(body: ts.Node, params: Set<string>): void {
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      let init: ts.Expression = n.initializer;
      while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isNonNullExpression(init)) init = init.expression;
      const root = (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init)) ? rootIdentifier(init) : null;
      if (root && params.has(root)) bindingNames(n.name, params);
    }
    if (n !== body && ts.isFunctionLike(n)) return;
    ts.forEachChild(n, visit);
  };
  visit(body);
}

function bindingNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) { into.add(name.text); return; }
  for (const element of name.elements) if (!ts.isOmittedExpression(element)) bindingNames(element.name, into);
}

function functionOf(node: ts.Node | undefined): Fn | null {
  if (!node) return null;
  if (ts.isFunctionLike(node) && (node as Fn).body) return node as Fn;
  if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer
    && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) return node.initializer;
  return null;
}

/** The function declaration a call or a handler reference resolves to. */
function declarationOf(checker: ts.TypeChecker, expr: ts.Expression): Fn | null {
  let symbol = checker.getSymbolAtLocation(ts.isCallExpression(expr) ? expr.expression : expr);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  for (const decl of symbol?.declarations ?? []) {
    const fn = functionOf(decl);
    if (fn) return fn;
  }
  return null;
}

function inSource(fn: Fn): boolean {
  const file = fn.getSourceFile().fileName.replace(/\\/g, '/');
  return !file.includes('/node_modules/') && !file.endsWith('.d.ts');
}

/** `<router>.<method>('<path>', ...handlers)`, or a `.route('<path>')` chain:
 * `router.route('/p').get(h).post(h2)` (each verb is its own entry). */
function routeCall(n: ts.Node): { method: string; path: string; handlers: ts.Expression[] } | null {
  if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return null;
  const verb = n.expression.name.text;
  if (!ROUTE_METHODS.has(verb)) return null;
  if (n.arguments.length >= 2 && ts.isStringLiteralLike(n.arguments[0])) {
    return { method: verb.toUpperCase(), path: n.arguments[0].text, handlers: [...n.arguments.slice(1)] };
  }
  // Walk back through `.get(h).post(h2)` to the `.route('<path>')` that starts the chain.
  let target: ts.Expression = n.expression.expression;
  while (ts.isCallExpression(target) && ts.isPropertyAccessExpression(target.expression)) {
    const name = target.expression.name.text;
    if (name === 'route' && target.arguments.length === 1 && ts.isStringLiteralLike(target.arguments[0])) {
      return n.arguments.length >= 1
        ? { method: verb.toUpperCase(), path: target.arguments[0].text, handlers: [...n.arguments] }
        : null;
    }
    if (!ROUTE_METHODS.has(name)) return null;
    target = target.expression.expression;
  }
  return null;
}

export class SecretCensus {
  private readonly checker: ts.TypeChecker;
  private readonly memo = new Map<Fn, boolean>();
  private readonly reasons = new Map<Fn, string>();

  constructor(prog: ts.Program, private readonly files: ReadonlyArray<ts.SourceFile>) {
    this.checker = prog.getTypeChecker();
    checkerRef = this.checker;
  }

  private resolve(call: ts.CallExpression): Fn | null {
    const decl = declarationOf(this.checker, call);
    return decl && inSource(decl) ? decl : null;
  }

  /** Does `expr` carry a secret: a secret field, a secret read, a call to a
   * source, or a local that was given one? */
  private carries(expr: ts.Node, tainted: ReadonlySet<string>, params: ReadonlySet<string>): boolean {
    if (namesSecretField(expr, params) || readsSecret(expr, params) || mentions(expr, tainted)) return true;
    let found = false;
    own(expr, (n) => {
      if (ts.isCallExpression(n)) {
        const decl = this.resolve(n);
        if (decl && this.isSource(decl)) { found = true; lastHit = `source ${n.expression.getText()}() <- ${this.reasons.get(decl) ?? '?'}`; }
      }
      return found;
    });
    return found;
  }

  /** Locals in `body` (nested callbacks included) that hold a secret. */
  private taintedLocals(body: ts.Node, params: ReadonlySet<string>): Set<string> {
    const tainted = new Set<string>();
    for (let changed = true; changed;) {
      changed = false;
      const visit = (n: ts.Node): void => {
        let target: Set<string> | null = null;
        if (ts.isVariableDeclaration(n) && n.initializer && this.carries(n.initializer, tainted, params)) {
          target = new Set<string>();
          bindingNames(n.name, target);
        } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
          && ts.isIdentifier(n.left) && this.carries(n.right, tainted, params)) {
          target = new Set([n.left.text]);
        }
        for (const name of target ?? []) if (!tainted.has(name)) { tainted.add(name); localReasons.set(name, lastHit); changed = true; }
        ts.forEachChild(n, visit);
      };
      visit(body);
    }
    return tainted;
  }

  /** A function whose RETURN carries a secret. */
  isSource(fn: Fn): boolean {
    const known = this.memo.get(fn);
    if (known !== undefined) return known;
    this.memo.set(fn, false); // a cycle is not a source by itself
    const body = fn.body;
    const params = parameterNames(fn);
    if (fn.body) inputLocals(fn.body, params);
    let source = false;
    if (body) {
      const tainted = this.taintedLocals(body, params);
      if (!ts.isBlock(body)) source = this.carries(body, tainted, params);
      else {
        own(body, (n) => {
          if (ts.isReturnStatement(n) && n.expression && this.carries(n.expression, tainted, params)) source = true;
          return source;
        });
      }
    }
    this.memo.set(fn, source);
    if (source) this.reasons.set(fn, lastHit.slice(0, 400));
    return source;
  }

  /** Why `handler` answers a secret, or null. Follows a handler passed by
   * name, its nested callbacks, and a local helper it hands `res` to. */
  private answerReason(handler: ts.Node, depth = 0): string | null {
    if (depth > 3) return null;
    if (ts.isIdentifier(handler) || ts.isPropertyAccessExpression(handler)) {
      const decl = declarationOf(this.checker, handler);
      return decl && inSource(decl) ? this.answerReason(decl, depth + 1) : null;
    }
    const fn = ts.isFunctionLike(handler) ? (handler as Fn) : null;
    const body = fn?.body ?? handler;
    const params = new Set<string>(); // a handler's parameters are req/res/next
    const tainted = this.taintedLocals(body, params);
    let why: string | null = null;
    const walk = (n: ts.Node): void => {
      if (why) return;
      if (ts.isCallExpression(n)) {
        if (ts.isPropertyAccessExpression(n.expression)
          && (n.expression.name.text === 'json' || n.expression.name.text === 'send')
          && n.arguments.some((a) => this.carries(a, tainted, params))) {
          why = `answers ${n.getText().replace(/\s+/g, ' ').slice(0, 50)} [${lastHit}]`;
          return;
        }
        const decl = this.resolve(n);
        if (decl && n.arguments.length >= 2) {
          const inner = this.answerReason(decl, depth + 1);
          if (inner) { why = `via ${n.expression.getText()}(): ${inner}`; return; }
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(body);
    return why;
  }

  answers(): SecretAnswer[] {
    const out: SecretAnswer[] = [];
    for (const sf of this.files) {
      const visit = (n: ts.Node): void => {
        const route = routeCall(n);
        if (route) {
          let why: string | null = null;
          for (const handler of route.handlers) {
            why = this.answerReason(handler);
            if (why) break;
          }
          if (why) {
            out.push({
              file: relative(SRC, sf.fileName).replace(/\\/g, '/'),
              line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
              method: route.method,
              path: route.path,
              why,
            });
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    return out;
  }
}

// ------------------------------------------------------------------ nginx --

interface Block { head: string; directives: string[]; children: Block[] }

function parseNginx(text: string): Block {
  const clean = text.split('\n').map((line) => line.replace(/#.*$/, '')).join('\n');
  const root: Block = { head: '', directives: [], children: [] };
  const stack: Block[] = [root];
  let buffer = '';
  let quote: string | null = null;
  for (const ch of clean) {
    if (quote) { buffer += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; buffer += ch; continue; }
    if (ch === '{') {
      const block: Block = { head: buffer.trim().replace(/\s+/g, ' '), directives: [], children: [] };
      stack[stack.length - 1].children.push(block);
      stack.push(block);
      buffer = '';
    } else if (ch === '}') {
      stack.pop();
      buffer = '';
    } else if (ch === ';') {
      stack[stack.length - 1].directives.push(buffer.trim().replace(/\s+/g, ' '));
      buffer = '';
    } else {
      buffer += ch;
    }
  }
  return root;
}

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

export interface ProxyLocation { head: string; compressed: string[] }

/** Every location that proxies to the backend, with the methods whose answers
 * it still compresses. Only an exact `if ($request_method !~ ^(A|B)$)` block
 * holding `gzip off` narrows the set; any other condition counts for nothing. */
export function proxyLocations(conf: string): ProxyLocation[] {
  const root = parseNginx(conf);
  const server = root.children.find((b) => b.head === 'server');
  if (!server) throw new Error('nginx.conf has no server block');
  const serverGzip = server.directives.includes('gzip on');
  const out: ProxyLocation[] = [];
  const walk = (blocks: Block[]): void => {
    for (const block of blocks) {
      if (!block.head.startsWith('location ')) continue;
      if (block.directives.some((d) => d.startsWith('proxy_pass '))) {
        let compressed = serverGzip ? [...METHODS] : [];
        if (block.directives.includes('gzip off')) compressed = [];
        if (block.directives.includes('gzip on')) compressed = [...METHODS];
        for (const child of block.children) {
          const cond = child.head.match(/^if \(\$request_method !~ "?\^\(([A-Z|]+)\)\$"?\)$/);
          if (!cond || !child.directives.includes('gzip off') || child.directives.includes('gzip on')) continue;
          const kept = cond[1].split('|');
          compressed = compressed.filter((m) => kept.includes(m));
        }
        out.push({ head: block.head, compressed });
      }
      walk(block.children);
    }
  };
  walk(server.children);
  return out;
}

// ------------------------------------------------------------------ tests --

jest.setTimeout(180_000);

const NGINX = readFileSync(NGINX_PATH, 'utf-8');
const LOCATIONS = proxyLocations(NGINX);
const COMPRESSED = new Set(LOCATIONS.flatMap((l) => l.compressed));
const exposedOn = (answers: SecretAnswer[], compressed: ReadonlySet<string>): SecretAnswer[] =>
  answers.filter((a) => (a.method === 'ALL' ? compressed.size > 0 : compressed.has(a.method)));
let ANSWERS: SecretAnswer[] = [];

beforeAll(() => {
  const roots = sourceFiles(SRC);
  const prog = program(roots);
  const files = roots.map((f) => prog.getSourceFile(f)).filter((f): f is ts.SourceFile => !!f);
  ANSWERS = new SecretCensus(prog, files).answers();
});

describe('one-time secrets are never compressed (b3814cfc, V-32)', () => {
  it('the census finds the secret answers it exists for (non-vacuity)', () => {
    const where = ANSWERS.map((a) => `${a.file} ${a.method} ${a.path}`);
    // Anchors only, one per kind of secret: the census is derived above.
    expect(where).toEqual(expect.arrayContaining([
      'routes/credentials.ts POST /:id/reveal',
      'routes/credentials.ts POST /:id/rotate',
      'routes/principals.ts POST /:id/credentials',
      'routes/delegation.ts POST /agent-mints',
      'routes/connectorHolds.ts POST /enrolment',
      'routes/auth.ts POST /step-up',
      'routes/cliHandoffs.ts POST /:id/exchange',
      'routes/oauth.ts POST /token',
    ]));
  });

  it('every location that proxies to the backend compresses nothing but GET and HEAD', () => {
    expect(LOCATIONS.map((l) => l.head)).toEqual(expect.arrayContaining(['location /api/']));
    expect(LOCATIONS.filter((l) => l.compressed.some((m) => m !== 'GET' && m !== 'HEAD'))).toEqual([]);
  });

  it('no secret answer is on a method nginx compresses', () => {
    expect(ANSWERS.length).toBeGreaterThan(0);
    expect(exposedOn(ANSWERS, COMPRESSED)).toEqual([]);
  });

  describe('mutation proofs', () => {
    it('the rule removed from /api/ is caught, and its secret answers are exposed', () => {
      const mutated = NGINX.replace(/\n[ \t]*if \(\$request_method[^\n]*\{[^}]*\}[ \t]*(?=\n)/, '');
      expect(mutated).not.toBe(NGINX);
      const locations = proxyLocations(mutated);
      expect(locations.filter((l) => l.compressed.includes('POST')).map((l) => l.head)).toEqual(['location /api/']);
      expect(exposedOn(ANSWERS, new Set(locations.flatMap((l) => l.compressed))).length).toBeGreaterThan(0);
    });

    it('the rule widened to keep POST compressed is caught', () => {
      const mutated = NGINX.replace('^(GET|HEAD)$', '^(GET|HEAD|POST)$');
      expect(mutated).not.toBe(NGINX);
      expect(proxyLocations(mutated).filter((l) => l.compressed.includes('POST'))).toHaveLength(1);
    });

    it('V-41: route chains, wider field names and credential-shaped strings on GET are caught', () => {
      const name = join(SRC, 'routes', '__syntheticSecretProbeV41.ts');
      // Built at run time so no key-shaped literal sits in this file (secret
      // scanners read the tree); the probe source still holds a credential-shaped
      // string literal, which is what the census must catch.
      const FAKE_CREDENTIAL = ['rh', 'live', 'x'.repeat(16)].join('_') + '.' + 'y'.repeat(16);
      const text = [
        'declare const router: any;',
        'declare function lookup(id: string): Promise<string>;',
        "router.route('/:id/chained').get(async (req: any, res: any) => { const issued = { fullKey: await lookup(req.params.id) }; res.json({ secretOnce: issued.fullKey }); });",
        "router.get('/:id/api-key', async (req: any, res: any) => { const apiKey = await lookup(req.params.id); res.json({ apiKey }); });",
        "router.get('/:id/secret', async (req: any, res: any) => { const secret = await lookup(req.params.id); res.json({ id: req.params.id, secret }); });",
        `router.get('/:id/credential', async (req: any, res: any) => { res.json({ credential: '${FAKE_CREDENTIAL}' }); });`,
        "router.get('/:id/send', async (req: any, res: any) => { res.send(`rh_live_${await lookup(req.params.id)}`); });",
        "router.route('/:id/plain-chain').get(async (req: any, res: any) => { res.json({ id: req.params.id, credentialId: req.params.id }); });",
      ].join('\n');
      const prog = program([name], { name, text });
      const found = new SecretCensus(prog, [prog.getSourceFile(name)!]).answers();
      expect(found.map((a) => `${a.method} ${a.path}`)).toEqual([
        'GET /:id/chained', 'GET /:id/api-key', 'GET /:id/secret', 'GET /:id/credential', 'GET /:id/send',
      ]);
      expect(exposedOn(found, COMPRESSED)).toHaveLength(5);
    });

    it('a NEW route answering a secret on GET is caught, directly and through a source', () => {
      const name = join(SRC, 'routes', '__syntheticSecretProbe.ts');
      const text = [
        'declare const router: { get(path: string, ...h: Array<(req: any, res: any) => unknown>): void };',
        'async function issue(id: string) { return { credentialId: id, fullKey: `k${Math.random()}` }; }',
        'async function wrapper(id: string) { const issued = await issue(id); return issued.credentialId; }',
        "router.get('/:id/peek', async (req, res) => { const issued = await issue(req.params.id); res.json({ secretOnce: issued.fullKey }); });",
        "router.get('/:id/via-source', async (req, res) => { res.json({ id: await wrapper(req.params.id) }); });",
        "router.get('/:id/parse', async (req, res) => { res.json(JSON.parse(String(req.params.id))); });",
        "router.get('/:id/plain', async (req, res) => { res.json({ id: req.params.id }); });",
      ].join('\n');
      const prog = program([name], { name, text });
      const found = new SecretCensus(prog, [prog.getSourceFile(name)!]).answers();
      expect(found.map((a) => `${a.method} ${a.path}`)).toEqual(['GET /:id/peek', 'GET /:id/via-source']);
      expect(exposedOn(found, COMPRESSED)).toHaveLength(2);
    });
  });
});
