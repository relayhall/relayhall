/**
 * Census: every live suite is run by the tier that claims it, and a suite that
 * can skip itself cannot skip there.
 *
 * Both sides are read, not listed: the suite files come from the directory, the
 * steps from the full-tier workflow, the script bodies from package.json and the
 * ignore list from the jest configuration.
 *  1. Every `*Live*.test.ts` is reached by a full-tier step of a job with a PostgreSQL
 *     service: named by the step, by the `npm run` script it calls, or by a script or
 *     guarded entry those run.
 *  2. Every suite the plain jest run ignores is named by a full-tier step: an
 *     ignored suite no step runs is a proof nobody executes.
 *  3. Every suite that can skip itself (it calls requireLiveDatabase) is run only
 *     by steps that set RELAYHALL_LIVE_REQUIRED, so a missing database is a red
 *     step and not a green one that tested nothing.
 *  4. Both forges carry the same full-tier workflow.
 */
import fs from 'fs';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

const backend = path.resolve(__dirname, '../..');
const root = path.resolve(backend, '..');
const testsDir = path.join(backend, 'src', '__tests__');

type Step = { name?: string; run?: string; env?: Record<string, unknown>; postgres?: boolean };

export function fullTierSteps(source: string): Step[] {
  const workflow = yaml.load(source);
  const steps: Step[] = [];
  for (const job of Object.values<any>(workflow.jobs || {})) {
    const postgres = Boolean(job.services && job.services.postgres);
    for (const step of job.steps || []) steps.push({ ...step, postgres });
  }
  return steps;
}

function npmScripts(): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(backend, 'package.json'), 'utf8')).scripts;
}

/** The text a step executes: its run lines plus the body of every npm script it calls. */
export function executedText(step: Step, scripts: Record<string, string>): string {
  const run = String(step.run || '');
  const bodies = [...run.matchAll(/npm run ([\w:.-]+)/g)].map((m) => scripts[m[1]] || '');
  return [run, ...bodies].join('\n');
}

export function stepsRunning(file: string, steps: Step[], scripts: Record<string, string>): Step[] {
  return steps.filter((step) => executedText(step, scripts).includes(file));
}

const SCRIPT_DIRS = [path.join(root, 'scripts'), path.join(backend, 'scripts'), backend];

/**
 * Everything a step reaches by running scripts: its own text, then every script file it names
 * (and the files those name), to depth 3. `jest.config.js` is never followed: it lists every
 * ignored suite and would make all of them look run.
 */
export function reachableText(step: Step, scripts: Record<string, string>): string {
  const seen = new Set<string>();
  let frontier = [executedText(step, scripts)];
  const all = [...frontier];
  for (let depth = 0; depth < 3; depth += 1) {
    const next: string[] = [];
    for (const text of frontier) {
      for (const token of text.match(/[\w./-]+\.(?:py|js|sh|ts)\b/g) || []) {
        const name = path.basename(token);
        if (name === 'jest.config.js' || seen.has(name)) continue;
        for (const dir of SCRIPT_DIRS) {
          const full = path.join(dir, name);
          if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            seen.add(name);
            const body = fs.readFileSync(full, 'utf8');
            next.push(body);
            all.push(body);
            break;
          }
        }
      }
    }
    frontier = next;
  }
  return all.join('\n');
}

/** The full-tier steps, in a job with a PostgreSQL service, that run the suite directly or through a script. */
export function stepsReaching(file: string, all: Step[], scripts: Record<string, string>): Step[] {
  const stem = file.replace(/\.test\.ts$/, '');
  return all.filter((step) => {
    if (!step.postgres) return false;
    const text = reachableText(step, scripts);
    return text.includes(file) || text.includes(stem);
  });
}

// Suites that were already run by no tier before this census existed. The list
// may only shrink: an entry that a tier now runs fails test 5 until it is removed.
const UNWIRED_BEFORE_THE_CENSUS = ['deploymentIdentityBootLive.test.ts'];

const liveFiles = fs.readdirSync(testsDir).filter((f) => /Live.*\.test\.ts$/.test(f)).sort();
const gitea = fs.readFileSync(path.join(root, '.gitea/workflows/ci-full.yml'), 'utf8');
const github = fs.readFileSync(path.join(root, '.github/workflows/ci-full.yml'), 'utf8');
const steps = fullTierSteps(gitea);
const scripts = npmScripts();

describe('live suite CI wiring census', () => {
  it('reads a real population: the suites and the steps are found, not assumed', () => {
    expect(liveFiles.length).toBeGreaterThan(50);
    expect(steps.length).toBeGreaterThan(100);
    expect(Object.keys(scripts).length).toBeGreaterThan(100);
  });

  it('1: every live suite is run by a full-tier step or by a drill the scripts own', () => {
    const unwired = liveFiles.filter((f) => stepsReaching(f, steps, scripts).length === 0 && !UNWIRED_BEFORE_THE_CENSUS.includes(f));
    expect(unwired).toEqual([]);
  });

  it('2: every suite the plain jest run ignores is run by a full-tier step', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const config = require('../../jest.config.js');
    const ignored: string[] = (config.testPathIgnorePatterns as string[])
      .map((p) => path.basename(p.replace(/\\./g, '.').replace(/\$$/, '')))
      .filter((b) => /Live.*\.test\.ts$/.test(b) && liveFiles.includes(b));
    expect(ignored.length).toBeGreaterThan(10);
    const unrun = ignored.filter((f) => stepsReaching(f, steps, scripts).length === 0 && !UNWIRED_BEFORE_THE_CENSUS.includes(f));
    expect(unrun).toEqual([]);
  });

  it('3: a suite that can skip itself runs only in steps that set RELAYHALL_LIVE_REQUIRED', () => {
    const skippable = liveFiles.filter((f) => fs.readFileSync(path.join(testsDir, f), 'utf8').includes('requireLiveDatabase('));
    expect(skippable.length).toBeGreaterThanOrEqual(7);
    const problems: string[] = [];
    for (const file of skippable) {
      const running = stepsRunning(file, steps, scripts);
      if (running.length === 0) problems.push(`${file}: no full-tier step runs it`);
      for (const step of running) {
        if (!step.env || step.env.RELAYHALL_LIVE_REQUIRED !== 'true') problems.push(`${file}: step "${step.name}" does not set RELAYHALL_LIVE_REQUIRED`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('5: the register of suites no tier runs lists only suites that no tier runs', () => {
    for (const file of UNWIRED_BEFORE_THE_CENSUS) {
      expect(liveFiles).toContain(file);
      expect(stepsReaching(file, steps, scripts)).toEqual([]);
    }
  });

  it('4: both forges carry the identical full-tier workflow', () => {
    expect(github).toBe(gitea);
  });
});
