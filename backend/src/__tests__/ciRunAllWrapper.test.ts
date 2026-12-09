/**
 * scripts/ci-run-all.py against REAL jest and node --test (ci-full 9439, Verifier V-99 C2).
 *
 * scripts/test-workflow-shape-gate.py drives the wrapper with fake tools, so its verdicts
 * prove the wrapper's logic but not that the logic matches what the tools really print. This
 * suite drives the same wrapper with the backend's own jest binary and the running node, in a
 * throwaway fixture directory, one case per verdict. No database; nothing outside the fixture.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

jest.setTimeout(180_000);

const WRAPPER = path.resolve(__dirname, '..', '..', '..', 'scripts', 'ci-run-all.py');
const JEST_BIN = path.resolve(__dirname, '..', '..', 'node_modules', '.bin');

const FIXTURES: Record<string, string> = {
  'jest.config.js': "module.exports = { testEnvironment: 'node', transform: {} };\n",
  'package.json': JSON.stringify({ name: 'ci-run-all-fixture', private: true, scripts: { test: 'jest --ci' } }),
  'pass.test.js': "test('passes', () => { expect(1).toBe(1); });\n",
  'skip.test.js': "test.skip('skipped', () => { expect(1).toBe(1); });\n",
  // A suite that never loads, like one whose database guard throws at import time.
  'broken.test.js': "throw new Error('Refusing non-local/non-test DB URL: postgres/relayhall_ci');\n",
  'pass.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n",
  'skip.test.mjs': "import test from 'node:test';\ntest.skip('skipped', () => {});\n",
  'empty.test.mjs': '\n',
};

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-run-all-'));
  for (const [name, content] of Object.entries(FIXTURES)) fs.writeFileSync(path.join(dir, name), content);
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function wrapper(...commands: string[]): Promise<{ code: number | null; out: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${JEST_BIN}${path.delimiter}${process.env.PATH ?? ''}` };
  delete env.JEST_WORKER_ID;
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [WRAPPER, ...commands], { cwd: dir, env });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

const J = 'jest --ci';

describe('ci-run-all.py with real jest and node --test', () => {
  test('every verdict, each case on its own wrapper run', async () => {
    const cases: Array<{ label: string; commands: string[]; code: number; present: string[]; absent?: string[] }> = [
      {
        label: 'a suite that fails to load is red, and the suite after it still runs and is green',
        commands: [`${J} broken.test.js`, `${J} pass.test.js`],
        code: 1,
        present: ['Test suite failed to run', `RED    ${J} broken.test.js  (exit 1)`, `green  ${J} pass.test.js`, '1 of 2 command(s) red'],
      },
      { label: 'every test skipped', commands: [`${J} skip.test.js`], code: 1, present: ['a jest run passed no test'] },
      {
        label: 'a -t filter that matches nothing',
        commands: [`${J} pass.test.js -t no-such-test-name`], code: 1, present: ['a jest run passed no test'],
      },
      {
        label: 'two jest runs, the second finding no tests under --passWithNoTests',
        commands: [`${J} pass.test.js && ${J} --passWithNoTests no-such-file-pattern`],
        code: 1, present: ['a jest run found no tests'],
      },
      {
        label: 'two jest runs, the second skipping every test (every summary is counted)',
        commands: [`${J} pass.test.js && ${J} skip.test.js`], code: 1, present: ['a jest run passed no test'],
      },
      {
        label: 'a suite that fails to load, its exit code masked',
        commands: [`${J} broken.test.js || true`], code: 1, present: ['a jest suite failed to run'],
      },
      { label: 'a red jest piped into a green stage (pipefail)', commands: [`${J} broken.test.js | cat`], code: 1, present: ['(exit 1)'] },
      {
        label: 'jest behind a cd prefix and a quoted env value',
        commands: [`cd . && FOO='a b' ${J} skip.test.js`], code: 1, present: ['a jest run passed no test'],
      },
      { label: 'npm test, all skipped', commands: ['npm test -- skip.test.js'], code: 1, present: ['a jest run passed no test'] },
      {
        label: 'two node --test runs, the second passing none',
        commands: ['node --test pass.test.mjs && node --test skip.test.mjs'], code: 1, present: ['a node --test run passed no test'],
      },
      {
        label: 'everything green',
        commands: [`${J} pass.test.js`, 'npm test -- pass.test.js', 'node --test pass.test.mjs'],
        code: 0, present: [`green  ${J} pass.test.js`, 'green  npm test -- pass.test.js', 'green  node --test pass.test.mjs'],
        absent: ['RED'],
      },
      {
        // A BLIND SPOT the wrapper header names: node 20 reports an empty --test file as one
        // passing test, so the wrapper cannot tell it from a file with a real test. Pinned here
        // so a node change that makes it visible is noticed.
        label: 'known blind spot: an empty node --test file looks like one passing test',
        commands: ['node --test empty.test.mjs'], code: 0, present: ['green  node --test empty.test.mjs'],
      },
    ];
    const results = await Promise.all(cases.map((c) => wrapper(...c.commands)));
    const wrong = cases.flatMap((c, i) => {
      const { code, out } = results[i];
      const missing = c.present.filter((p) => !out.includes(p));
      const unwanted = (c.absent ?? []).filter((p) => out.includes(p));
      return code === c.code && missing.length === 0 && unwanted.length === 0
        ? []
        : [`${c.label}: exit ${code} (want ${c.code}), missing ${JSON.stringify(missing)}, unwanted ${JSON.stringify(unwanted)}\n${out}`];
    });
    expect(wrong).toEqual([]);
  });
});
