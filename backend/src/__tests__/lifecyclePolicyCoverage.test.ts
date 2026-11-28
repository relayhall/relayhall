import fs from 'fs';
import path from 'path';
import { LIFECYCLE_POLICY_COVERAGE } from '../utils/lifecyclePolicyCoverage';
import { lifecyclePolicyDenialEnvelope, LifecyclePolicyDeniedError } from '../services/LifecyclePolicyService';

function extractSingleMethod(source: string, method: string): string | null {
  const pattern = new RegExp(`\\n  (?:private |public )?async ${method}\\s*\\(`, 'm');
  const match = pattern.exec(source);
  if (!match) return null;
  const start = match.index;
  const next = source.slice(start + match[0].length).search(/\n  (?:async |private async |public async )/);
  return next < 0 ? source.slice(start) : source.slice(start, start + match[0].length + next);
}

// A method that hands its work to `<method>Within` does the mutation there, so the
// policy call must be in that body: a call in the outer method (or in a comment or
// a string of it) cannot stand in for the one the mutation actually passes through.
export function methodBody(source: string, method: string): string {
  const body = extractSingleMethod(source, method);
  if (!body) throw new Error(`Missing covered method ${method}`);
  if (body.includes(`this.${method}Within(`)) {
    const within = extractSingleMethod(source, `${method}Within`);
    if (!within) throw new Error(`Covered method ${method} calls ${method}Within, which is missing`);
    return within;
  }
  return body;
}

describe('closed lifecycle-policy mutation coverage', () => {
  it('has unique action and source/method bindings', () => {
    const actions = LIFECYCLE_POLICY_COVERAGE.map((item) => item.action);
    const methods = LIFECYCLE_POLICY_COVERAGE.map((item) => `${item.source}:${item.method}`);
    expect(new Set(actions).size).toBe(actions.length);
    expect(new Set(methods).size).toBe(methods.length);
  });

  it.each(LIFECYCLE_POLICY_COVERAGE)('$source::$method invokes $action before returning', ({ source, method, action }) => {
    const text = fs.readFileSync(path.join(__dirname, '../services', source), 'utf8');
    const body = methodBody(text, method);
    expect(body).toContain('lifecyclePolicyService.evaluate(client');
    expect(body).toContain(`action: '${action}'`);
  });

  it('keeps the scope separate from authorization and history append operations', () => {
    const actions = LIFECYCLE_POLICY_COVERAGE.map((item) => item.action).join('\n');
    expect(actions).not.toMatch(/auth|authorize|grant|audit|history|notification/);
  });
});

describe('the covered body is the one the mutation passes through', () => {
  const evaluate = "await lifecyclePolicyService.evaluate(client, { action: 'thing.change' });";
  const service = (outer: string, within: string): string =>
    `class S {\n  async change(x: number) {\n${outer}\n    return this.changeWithin(x);\n  }\n\n  async changeWithin(x: number) {\n${within}\n  }\n}\n`;

  it('takes the Within body when the method delegates', () => {
    const body = methodBody(service('    // outer', `    ${evaluate}`), 'change');
    expect(body).toContain('lifecyclePolicyService.evaluate(client');
    expect(body).toContain("action: 'thing.change'");
  });

  it('does not let the policy call in the outer method cover a Within that skips it', () => {
    const body = methodBody(service(`    ${evaluate}`, '    // mutates with no policy call'), 'change');
    expect(body).not.toContain('lifecyclePolicyService.evaluate(client');
    expect(body).not.toContain("action: 'thing.change'");
  });

  it('refuses a delegating method whose Within is missing', () => {
    const source = "class S {\n  async change(x: number) {\n    return this.changeWithin(x);\n  }\n}\n";
    expect(() => methodBody(source, 'change')).toThrow(/changeWithin, which is missing/);
  });
});

describe('bounded denial envelope', () => {
  it('returns stable policy fields without subject ids, object state, evaluator metadata or free-form remediation', () => {
    const envelope = lifecyclePolicyDenialEnvelope(new LifecyclePolicyDeniedError(
      'project.archive',
      { kind: 'project', id: 'private-project-id', revision: 'private-revision' },
      ['change.freeze'],
      ['window.closed'],
      'Retry private-project-id: private-object-marker',
    ));
    expect(envelope).toEqual({
      status: 409,
      code: 'LIFECYCLE_POLICY_DENIED',
      message: 'The lifecycle policy denied this operation',
      details: {
        action: 'project.archive',
        subjectKind: 'project',
        controlIds: ['change.freeze'],
        reasonIds: ['window.closed'],
        remediation: 'Contact an administrator with the control and reason identifiers',
      },
    });
    expect(JSON.stringify(envelope)).not.toMatch(
      /private-project-id|private-revision|private-object-marker|credential|secret/,
    );
  });
});
