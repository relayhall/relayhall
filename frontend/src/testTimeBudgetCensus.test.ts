/*
 * CENSUS CONTROL (machinery 9b761f09): a CPU-heavy test file carries a bounded
 * per-file time budget.
 *
 * WHY. On a loaded CI runner every test slows by about the same factor, so
 * vitest's 5 s default times out in whichever whole-page render, map-plane
 * layout or axe walk is longest in that run: a different test each time, and
 * nothing stuck. Pinning the test that timed out last leaves the next one free.
 * Measured on a lane host: the unit-test file set run serially (the shard
 * command shape) inside a 4-CPU quota beside 15 busy loops took 2672 s against
 * 286 s quiet, a median slowdown of 8.8 times per test, and five tests failed;
 * the fast tier's VM runner has timed out tests that take 0.2 s quiet.
 *
 * THE RULE, for every file in MEASURED and every file that runs axe: the file
 * sets `vi.setConfig({ testTimeout: N })` at its top level, with
 * 20 000 <= N <= 60 000. The budget is per file, never global, and bounded, so
 * a real hang still fails.
 *
 * E1225 (30 Nov 2026): the GLOBAL default in vitest.config.ts is now 30 s
 * (it was vitest's 5 s when this census was written), so the 5 s failure mode
 * above no longer applies to files outside MEASURED. The per-file rule stays:
 * it is what keeps a heavy file's budget explicit and bounded. Two files set
 * 20 000, which is now BELOW the global default
 * (pages/AccessManagerPage.warrantStepUpChallenge and
 * pages/AccessManagerPage.ceilingRules); they are within the rule and left as
 * they are. Backend: completionReferenceLifecycleLive and
 * lifecycleEntrySchedulerLive (25 s), authSessionRoutes (15 s),
 * idempotencyContract (10 s), idempotencyTakeoverRace and
 * unicodeImportPersistence (15 s) and kw1KnowledgeFanout (20 s) also name
 * budgets below Jest's new 30 s default; they were not changed.
 *
 * MEASURED is the set of files with a test that took 1.5 s or more in that
 * loaded run (about 0.17 s quiet at the median factor), so a file left out
 * needs a slowdown of about 30 times to reach 5 s. A file that runs axe needs
 * no entry: it is found by its source. When a file outside both sets times out
 * under load, re-measure it the same way (the serial `weights` recipe in
 * scripts/frontend-test-shard.py, run beside the busy loops) and add it here.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const FRONTEND = process.cwd();
const SRC = resolve(FRONTEND, 'src');
const SHARDS_PATH = resolve(FRONTEND, '../scripts/frontend-test-shards.json');
const SHARD_WEIGHT_RATCHET_S = 3.0;

const MEASURED: readonly string[] = [
  'src/a11y.hub.test.tsx',
  'src/a11y.lenses.test.tsx',
  'src/a11y.smoke.test.tsx',
  'src/components/Sidebar.refinement.test.tsx',
  'src/components/access/SetPasswordPanel.test.tsx',
  'src/components/approvals/ApprovalsQueue.authorityEdit.test.tsx',
  'src/components/approvals/ApprovalsQueue.connectorHold.test.tsx',
  'src/components/approvals/ApprovalsQueue.credential.test.tsx',
  'src/components/approvals/ApprovalsQueue.grant.test.tsx',
  'src/components/approvals/ApprovalsQueue.stepUpChallenge.test.tsx',
  'src/components/approvals/ChangeRequests.test.tsx',
  'src/components/approvals/RequestChangePanelLayer.test.tsx',
  'src/components/blueprints/BlueprintSetup.stepUpChallenge.test.tsx',
  'src/components/connections/ConnectAgentWizard.administrator.test.tsx',
  'src/components/connections/ConnectAgentWizard.scopeFunnel.test.tsx',
  'src/components/connections/CredentialPermissionsEditor.test.tsx',
  'src/components/knowledge/KnowledgeAccess.stepUpMethods.test.tsx',
  'src/components/knowledge/knowledgeGraphBenchmarks.test.tsx',
  'src/components/map/MapView.a7a.test.tsx',
  'src/components/map/MapView.async.test.tsx',
  'src/components/map/MapView.fitToShown.test.tsx',
  'src/components/map/MapView.render.test.tsx',
  'src/components/map/MapView.reportsMode.test.tsx',
  'src/components/map/computeMapPlane.test.ts',
  'src/components/map/mapGraphModel.test.ts',
  'src/components/map/mapPlaneModel.test.ts',
  'src/components/notifications/TimelinePanel.test.tsx',
  'src/components/tasks/FilterBar.refinement.test.tsx',
  'src/components/tasks/TaskTimeline.test.tsx',
  'src/pages/AccessManagerPage.binding.test.tsx',
  'src/pages/AccessManagerPage.ceilingRules.test.tsx',
  'src/pages/AccessManagerPage.stepUp.test.tsx',
  'src/pages/AccessManagerPage.test.tsx',
  'src/pages/AccessManagerPage.warrantStepUpChallenge.test.tsx',
  'src/pages/AppearancePage.test.tsx',
  'src/pages/AuditPage.test.tsx',
  'src/pages/BlueprintsPage.test.tsx',
  'src/pages/GrantsPage.stepUpChallenge.test.tsx',
  'src/pages/GrantsPage.test.tsx',
  'src/pages/KnowledgePage.console.test.tsx',
  'src/pages/KnowledgePage.status.test.tsx',
  'src/pages/KnowledgePage.test.tsx',
  'src/pages/MyConnectionsCredentialActions.test.tsx',
  'src/pages/MyConnectionsPage.hold.test.tsx',
  'src/pages/MyConnectionsPage.test.tsx',
  'src/pages/PersonalitiesPage.test.tsx',
  'src/pages/PreferencesPage.test.tsx',
  'src/pages/SessionsPage.actionLog.test.tsx',
  'src/pages/TaskDetailPage.test.tsx',
  'src/pages/TaskDetailPage.contentHold.test.tsx',
  'src/pages/TaskDetailPage.textLock.test.tsx',
  'src/pages/TasksPage.bulkArchive.test.tsx',
  'src/pages/TasksPage.filterClear.test.tsx',
  'src/pages/TasksPage.refetch.test.tsx',
  'src/pages/TasksPage.virtualKeyboard.test.tsx',
  'src/pages/ToolsPage.test.tsx',
  'src/pages/connectionCapabilityParity.test.tsx',
  'src/pages/telemetryProjectionPages.test.tsx',
];

const AXE = /\baxe\.run\(/;
const BUDGET = /^vi\.setConfig\(\{[^}]*\btestTimeout:\s*([0-9_]+)/m;
const BUDGET_FLOOR_MS = 20_000;
const BUDGET_CEILING_MS = 60_000;

interface ShardWeightsFile {
  weights?: Record<string, number>;
}

/**
 * Ratchet from CI shard durations (9b761f09 P-2099): any existing test file
 * whose recorded weight in scripts/frontend-test-shards.json meets or exceeds
 * the threshold must declare a bounded per-file timeout even without a manual
 * entry in MEASURED.
 */
function shardHeavyFiles(weights: Record<string, number>, minSeconds = SHARD_WEIGHT_RATCHET_S): string[] {
  return Object.entries(weights)
    .filter(([file, secs]) => typeof secs === 'number' && secs >= minSeconds && existsSync(resolve(FRONTEND, file)))
    .map(([file]) => file)
    .sort();
}

function testFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return testFiles(path);
    return /\.test\.tsx?$/.test(name) ? [relative(FRONTEND, path).split('\\').join('/')] : [];
  });
}

/** Why a file's source breaks the rule, or null when it keeps it. */
function budgetFinding(source: string): string | null {
  const match = BUDGET.exec(source);
  if (!match) return 'declares no top-level vi.setConfig({ testTimeout })';
  const budget = Number(match[1].replace(/_/g, ''));
  if (budget < BUDGET_FLOOR_MS) return `budget ${budget} ms is under ${BUDGET_FLOOR_MS} ms`;
  if (budget > BUDGET_CEILING_MS) return `budget ${budget} ms is over ${BUDGET_CEILING_MS} ms`;
  return null;
}

describe('the CPU-heavy test files carry a bounded per-file time budget (9b761f09)', () => {
  const files = testFiles(SRC);
  const axeFiles = files.filter((file) => AXE.test(readFileSync(resolve(FRONTEND, file), 'utf8')));
  const shardWeights = (JSON.parse(readFileSync(SHARDS_PATH, 'utf8')) as ShardWeightsFile).weights ?? {};
  const shardFiles = shardHeavyFiles(shardWeights);

  it('the census reads the real file set and finds the axe and shard-ratcheted files it must cover', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(axeFiles).toContain('src/a11y.smoke.test.tsx');
    expect(axeFiles).toContain('src/pages/MyConnectionsCredentialActions.test.tsx');
    expect(shardFiles).toContain('src/components/map/useMapData.authority.test.tsx');
    expect(shardFiles).toContain('src/acceptanceContracts.test.ts');
  });

  it('every measured file still exists and is listed once', () => {
    expect(MEASURED.filter((file) => !existsSync(resolve(FRONTEND, file)))).toEqual([]);
    expect(new Set(MEASURED).size).toBe(MEASURED.length);
  });

  it('every measured, shard-heavy, and axe file declares a budget within the bounds', () => {
    const findings = [...new Set([...MEASURED, ...shardFiles, ...axeFiles])].sort()
      .map((file) => [file, budgetFinding(readFileSync(resolve(FRONTEND, file), 'utf8'))])
      .filter(([, finding]) => finding !== null);
    expect(findings).toEqual([]);
  });

  it('the rule itself: a missing, too small or too large budget is a finding, and a nested one does not count', () => {
    expect(budgetFinding("import { vi } from 'vitest';\nvi.setConfig({ testTimeout: 30_000 });\n")).toBeNull();
    expect(budgetFinding("import { vi } from 'vitest';\n")).toMatch(/declares no/);
    expect(budgetFinding('vi.setConfig({ testTimeout: 5_000 });')).toMatch(/under/);
    expect(budgetFinding('vi.setConfig({ testTimeout: 600_000 });')).toMatch(/over/);
    expect(budgetFinding("test('x', () => {\n  vi.setConfig({ testTimeout: 30_000 });\n});")).toMatch(/declares no/);
    expect(shardHeavyFiles({
      'src/acceptanceContracts.test.ts': 4.69,
      'src/components/map/useMapData.authority.test.tsx': 5.92,
      'src/types/fast.test.ts': 0.5,
      'src/missing.test.tsx': 99.0,
    }, 3.0)).toEqual(['src/acceptanceContracts.test.ts', 'src/components/map/useMapData.authority.test.tsx']);
  });
});
