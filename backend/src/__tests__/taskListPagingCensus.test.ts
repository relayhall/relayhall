/**
 * Card fc7ebe9f, V-72 C1: NO TASK LIST PAGES WITHOUT THE READ SCOPE.
 *
 * The fc7ebe9f leak was a Task list that cut its window (`limit`/`offset`)
 * before the caller's read check. The repair made the paged reader
 * (`queryReadableTasks`) REQUIRE an `AuthorizationListScope`, and took the
 * window away from the unscoped reader (`queryTasks` now takes
 * `UnpagedTaskFilters`). That only stays true if no public reader of
 * `TaskManagerDB.ts` ever accepts a window again without the scope.
 *
 * This census asks the TYPE CHECKER, not the text: for every exported
 * function and every public method of every exported class in the module, if
 * any parameter's type carries a `limit` or `offset` property (or a parameter
 * is NAMED limit/offset/perColumn), the same signature must take a REQUIRED,
 * non-nullable `AuthorizationListScope` parameter. A parameter typed `any`
 * cannot be seen by a type census; that blind spot is stated, not hidden.
 *
 * The census carries its own control: the same function run over a small
 * synthetic module must name exactly the two offending signatures in it.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';

const WINDOW_NAMES = new Set(['limit', 'offset', 'perColumn']);

function census(file: string): { offenders: string[]; examined: string[] } {
  const program = ts.createProgram([file], {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, strict: true,
    esModuleInterop: true, skipLibCheck: true, noEmit: true,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`census could not load ${file}`);

  const offenders: string[] = [];
  const examined: string[] = [];
  const hasWindow = (type: ts.Type): boolean => {
    const members = type.isUnion() || type.isIntersection() ? type.types : [type];
    return members.some((member) => Boolean(member.getProperty('limit') || member.getProperty('offset')));
  };
  const isScope = (parameter: ts.ParameterDeclaration): boolean => {
    if (parameter.questionToken || parameter.initializer) return false;
    const text = checker.typeToString(checker.getTypeAtLocation(parameter));
    return /^AuthorizationListScope\b/.test(text) && !/\b(null|undefined)\b/.test(text);
  };
  const examine = (name: string, node: ts.SignatureDeclarationBase): void => {
    examined.push(name);
    const windowed = node.parameters.some((parameter) => (
      (ts.isIdentifier(parameter.name) && WINDOW_NAMES.has(parameter.name.text))
      || hasWindow(checker.getTypeAtLocation(parameter))
    ));
    if (windowed && !node.parameters.some(isScope)) offenders.push(name);
  };
  const exported = (node: ts.Node): boolean => (ts.getCombinedModifierFlags(node as ts.Declaration) & ts.ModifierFlags.Export) !== 0;

  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && exported(statement)) {
      examine(statement.name.text, statement);
    }
    if (ts.isClassDeclaration(statement) && statement.name && exported(statement)) {
      for (const member of statement.members) {
        if (!ts.isMethodDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) continue;
        const flags = ts.getCombinedModifierFlags(member);
        if (flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) continue;
        examine(`${statement.name.text}.${member.name.text}`, member);
      }
    }
  }
  return { offenders, examined };
}

describe('Task list paging census (fc7ebe9f, V-72 C1)', () => {
  it('the census names a windowed signature without a scope (its own control)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-paging-census-'));
    const file = path.join(dir, 'synthetic.ts');
    fs.writeFileSync(file, [
      'export interface AuthorizationListScope<T = string> { type: T; from: string }',
      'interface Filters { q?: string; limit?: number; offset?: number }',
      'export class Lists {',
      '  async scoped(f: Filters, a: AuthorizationListScope<"task">): Promise<void> {}',
      '  async unpaged(f: Omit<Filters, "limit" | "offset">): Promise<void> {}',
      '  async windowNoScope(f: Filters): Promise<void> {}',
      '  async optionalScope(f: Filters, a?: AuthorizationListScope<"task">): Promise<void> {}',
      '  private async hidden(f: Filters): Promise<void> {}',
      '}',
      'export function bareLimit(limit: number): void {}',
      '',
    ].join('\n'));
    try {
      const { offenders, examined } = census(file);
      expect(examined).toEqual(['Lists.scoped', 'Lists.unpaged', 'Lists.windowNoScope', 'Lists.optionalScope', 'bareLimit']);
      expect(offenders).toEqual(['Lists.windowNoScope', 'Lists.optionalScope', 'bareLimit']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no public reader of TaskManagerDB.ts takes a window without a required read scope', () => {
    const { offenders, examined } = census(path.join(__dirname, '..', 'services', 'TaskManagerDB.ts'));
    // Not vacuous: the paged and unpaged readers were both examined.
    expect(examined).toEqual(expect.arrayContaining([
      'TaskManagerDB.queryTasks', 'TaskManagerDB.queryReadableTasks', 'TaskManagerDB.queryBoardColumns',
    ]));
    expect(offenders).toEqual([]);
  });
});
