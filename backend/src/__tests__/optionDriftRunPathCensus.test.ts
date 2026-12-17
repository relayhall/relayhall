/**
 * Connector option lifecycle, slice OL-2 (card e8abb985, design v0.2 §4.1, §8):
 * census of the run paths. Every production call of the "selection invalid"
 * checks (`assertTaskSelectionsValid`, `invalidRolesForTask`,
 * `suppressWakeIfSelectionInvalid`) is a run-start path; the drift check
 * (`executionDriftService.*`) must sit beside it, in the same function. The
 * native-execution entry points are listed BY NAME (they carry no selection
 * check). A new run-start path without the drift check fails this census.
 *
 * Exemptions are listed by name with their reason; the census also fails if
 * an exemption no longer matches a real call (a stale exemption hides nothing).
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.resolve(__dirname, '..');
const SELECTION_CHECKS = new Set(['assertTaskSelectionsValid', 'invalidRolesForTask', 'suppressWakeIfSelectionInvalid']);
const DRIFT_CALLS = new Set([
  'assertNoRoleNeedsAdjustment',
  'blockingRolesForTask',
  'suppressWakeIfNeedsAdjustment',
  'parkIfBornArmedNeedsAdjustment',
]);

/** file#function -> reason. Nothing else may skip the drift check. */
const EXEMPT: Record<string, string> = {
  // Design §4.1 last row / §11 Q8: a run already started keeps its values; a publish never stops it.
  'services/TaskOrchestrationService.ts#heartbeatLease': 'lease heartbeat of a running run is not gated',
  // The selection service itself: the check's own definition and its read projection.
  'services/ConnectorSelectabilityService.ts#assertTaskSelectionsValid': 'definition',
  'services/ConnectorSelectabilityService.ts#suppressWakeIfSelectionInvalid': 'definition',
  'services/ConnectorSelectabilityService.ts#readTaskRoleNamings': 'read projection, not a run path',
};

/** Native execution: the run-start entry points, by name (design §4.1, new coverage). */
const NATIVE_RUN_STARTS = ['open', 'act', 'reserveGeneration', 'consumeGeneration'];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function calledName(call: ts.CallExpression): string | null {
  const e = call.expression;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isIdentifier(e)) return e.text;
  return null;
}

function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | null {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isMethodDeclaration(p) || ts.isFunctionDeclaration(p)) return p;
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && p.parent && ts.isClassElement(p.parent as any)) return p;
  }
  return null;
}

function functionName(fn: ts.FunctionLikeDeclaration | null): string {
  if (!fn) return '<module>';
  if (fn.name && (ts.isIdentifier(fn.name) || ts.isStringLiteral(fn.name))) return fn.name.text;
  return '<anonymous>';
}

function driftCallsIn(fn: ts.Node): string[] {
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const e = n.expression;
      if (ts.isPropertyAccessExpression(e) && DRIFT_CALLS.has(e.name.text)
        && ts.isIdentifier(e.expression) && e.expression.text === 'executionDriftService') {
        found.push(e.name.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return found;
}

interface Site { key: string; line: number; check: string; drift: string[] }

function census(): Site[] {
  const sites: Site[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    if (![...SELECTION_CHECKS].some((name) => text.includes(name))) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const name = calledName(n);
        if (name && SELECTION_CHECKS.has(name)) {
          const fn = enclosingFunction(n);
          sites.push({
            key: `${rel}#${functionName(fn)}`,
            line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
            check: name,
            drift: fn ? driftCallsIn(fn) : [],
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return sites;
}

describe('OL-2 run-path census: the drift check sits beside every selection check', () => {
  const sites = census();

  it('finds the known run-start paths (the census is not vacuous)', () => {
    const keys = new Set(sites.map((s) => s.key));
    const expected = [
      'services/TaskManagerDB.ts#executeClaimInTx',
      'services/TaskManagerDB.ts#createTask',
      'services/TaskManagerDB.ts#updateTask',
      'services/TaskManagerDB.ts#rearmTask',
      'services/TaskOrchestrationService.ts#claimReadyTask',
      'services/TaskOrchestrationService.ts#heartbeatLease',
      'services/AgentMintService.ts#assertTaskMintable',
      'services/ConnectorWakeService.ts#scan',
      'services/ConnectorWakeService.ts#openKinds',
      'services/ConnectorWakeService.ts#kindStillOpen',
      'services/ConnectorWakeService.ts#attempt',
    ];
    expect(expected.filter((k) => !keys.has(k))).toEqual([]);
    expect(sites.length).toBeGreaterThanOrEqual(14);
  });

  it('every selection check outside the exemptions has the drift check in the same function', () => {
    const missing = sites
      .filter((s) => !EXEMPT[s.key])
      .filter((s) => s.drift.length === 0)
      .map((s) => `${s.key}:${s.line} (${s.check})`);
    expect(missing).toEqual([]);
  });

  it('every exemption names a real call site (no stale exemption)', () => {
    const keys = new Set(sites.map((s) => s.key));
    expect(Object.keys(EXEMPT).filter((k) => !keys.has(k))).toEqual([]);
  });

  it('the lease heartbeat stays ungated (a running run is never stopped)', () => {
    const hb = sites.filter((s) => s.key === 'services/TaskOrchestrationService.ts#heartbeatLease');
    expect(hb.length).toBe(1);
    expect(hb[0].drift).toEqual([]);
  });

  it('every native-execution run start, by name, carries the drift check', () => {
    const file = path.join(SRC, 'services', 'NativeExecutionService.ts');
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const methods = new Map<string, ts.MethodDeclaration>();
    const visit = (n: ts.Node) => {
      if (ts.isMethodDeclaration(n) && n.name && ts.isIdentifier(n.name)) methods.set(n.name.text, n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    const result = NATIVE_RUN_STARTS.map((name) => [name, methods.has(name) ? driftCallsIn(methods.get(name)!) : null]);
    expect(result.filter(([, calls]) => !calls || (calls as string[]).length === 0)).toEqual([]);
    // Every method that confirms the worker's content for a run also checks drift.
    const consentMethods = [...methods.entries()]
      .filter(([, m]) => m.getText(sf).includes("assertTaskRoleConfirmedWithin(client,taskId,'implementer')"))
      .map(([name]) => name);
    expect(consentMethods.sort()).toEqual([...NATIVE_RUN_STARTS].sort());
  });
});
