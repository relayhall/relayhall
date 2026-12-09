#!/usr/bin/env python3
"""Mutation drill for CC-3 run-start holds & Brief gate (card a4226e05).

Each control edits ONE literal anchor in a DISPOSABLE COPY of the tree, runs
the live suite (src/__tests__/contentConsentHoldsLive.test.ts) against a REAL
disposable PostgreSQL through the production Express router, services, MCP
transport, and WebSocket wake dispatcher, and requires the suite to go red at
EXACTLY the predeclared set of tests by assertion (never compile failure,
suite load error, or timeout).

The source tree is never edited: its bytes are fingerprinted before and after.

Usage (from repository root):
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<name containing test> \
    python3 scripts/content-consent-holds-mutations.py --output-dir /tmp/cc3-mut
  python3 scripts/content-consent-holds-mutations.py --describe   # checks every anchor, no database
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
SUITES = ['src/__tests__/contentConsentHoldsLive.test.ts']
CONSENT_SVC = 'backend/src/services/TaskContentConsentService.ts'
TASK_MGR = 'backend/src/services/TaskManagerDB.ts'
ORCH_SVC = 'backend/src/services/TaskOrchestrationService.ts'
MINT_SVC = 'backend/src/services/AgentMintService.ts'
WAKE_SVC = 'backend/src/services/ConnectorWakeService.ts'
NATIVE_SVC = 'backend/src/services/NativeExecutionService.ts'
TASK_ROUTE = 'backend/src/routes/tasks.ts'
READINESS_UTIL = 'backend/src/utils/taskReadiness.ts'
FAIL_UTIL = 'backend/src/utils/failureClassification.ts'
SOURCES = [
    CONSENT_SVC,
    TASK_MGR,
    ORCH_SVC,
    MINT_SVC,
    WAKE_SVC,
    NATIVE_SVC,
    TASK_ROUTE,
    READINESS_UTIL,
    FAIL_UTIL,
]

T_CLAIM_ORCH_MINT = (
    'CC-3 claim, orchestration lease, and Agent mint doors refuse 409 TASK_CONTENT_UNCONFIRMED '
    'across all 3 roles with concealment, while arm/rearm, shared, and enforced=false stay unheld'
)
T_NATIVE_EXEC = (
    'CC-3 native execution doors (open, authorize-launch, reserveGeneration, consumeGeneration) '
    'hold 409 TASK_CONTENT_UNCONFIRMED while mid-run heartbeat and close stay unheld'
)
T_WAKES_ALL_KINDS = (
    'CC-3 Connector wakes suppress all 8 task wake kinds while unconfirmed, ring once confirmed, '
    'and leave decision wakes unheld'
)
T_BRIEF_RUN_FINGERPRINTS = (
    'CC-3 Brief gate serves compiled brief while run matches claim fingerprints (+ claimant self-edits), '
    'returns 1-line notice on stranger edit or Project/Phase move without stopping mid-run work'
)
T_BRIEF_OUTSIDE_RUN = (
    'CC-3 outside a run (between finish/release/lease-expiry and next claim, and unrevoked bound Agents) '
    'serves Brief only if matching consent record, else 1-line notice, and re-claim stays gated'
)

CONTROLS = [
    (
        'drop-claim-confirm-check',
        TASK_MGR,
        "        await taskContentConsentService.assertTaskRoleConfirmedWithin(client, taskId, 'implementer');",
        "        // MUTATED: claim confirm hold dropped",
        {T_CLAIM_ORCH_MINT, T_BRIEF_OUTSIDE_RUN},
    ),
    (
        'drop-orch-claim-check',
        ORCH_SVC,
        "      await taskContentConsentService.assertTaskRoleConfirmedWithin(client, input.taskId, 'implementer');",
        "      // MUTATED: orchestration claim hold dropped",
        {T_CLAIM_ORCH_MINT},
    ),
    (
        'drop-agent-mint-check',
        MINT_SVC,
        """    if (unconfirmed.length > 0) {
      const first = unconfirmed[0];""",
        """    if (false && unconfirmed.length > 0) {
      const first = unconfirmed[0];""",
        {T_CLAIM_ORCH_MINT},
    ),
    (
        'drop-native-open-check',
        NATIVE_SVC,
        """      const {derived,capability}=await this.authority(client,task,actor);
      await taskContentConsentService.assertTaskRoleConfirmedWithin(client,taskId,'implementer');""",
        """      const {derived,capability}=await this.authority(client,task,actor);""",
        {T_NATIVE_EXEC},
    ),
    (
        'send-implement-wake-unconfirmed',
        WAKE_SVC,
        """  private async isImplementWakeUnconfirmed(taskId: string, serviceId: string): Promise<boolean> {
    const unconfirmed = await taskContentConsentService.unconfirmedRolesForTask(
      this.pool,
      taskId,
      ['implementer'],
      serviceId,
    );
    return unconfirmed.length > 0;
  }""",
        """  private async isImplementWakeUnconfirmed(_taskId: string, _serviceId: string): Promise<boolean> {
    return false;
  }""",
        {T_WAKES_ALL_KINDS},
    ),
    (
        'send-secondary-wake-unconfirmed',
        WAKE_SVC,
        """      const unc = await taskContentConsentService.unconfirmedRolesForTask(this.pool, id, undefined, endpoint.serviceId);
      if (unc.length > 0) unconfirmedMap.set(id, new Set(unc.map((u) => u.role)));""",
        """      const unc = await taskContentConsentService.unconfirmedRolesForTask(this.pool, id, undefined, endpoint.serviceId);
      if (false && unc.length > 0) unconfirmedMap.set(id, new Set(unc.map((u) => u.role)));""",
        {T_WAKES_ALL_KINDS},
    ),
    (
        'serve-brief-after-run-change',
        CONSENT_SVC,
        """          if (runSha !== snapshot.fields[key].sha256) {
            return {
              hold: true,
              reason: 'run_changed',
              briefNotice: TASK_RUN_CHANGED_BRIEF_NOTICE,
            };
          }""",
        """          if (runSha !== snapshot.fields[key].sha256) {
            return { hold: false };
          }""",
        {T_BRIEF_RUN_FINGERPRINTS},
    ),
    (
        'serve-brief-outside-run-unconfirmed',
        CONSENT_SVC,
        """      if (!this.doesRecordMatchSnapshot(item.consentedFields, snapshot)) {
        return {
          hold: true,
          reason: 'unconfirmed',
          briefNotice: TASK_OUTSIDE_RUN_UNCONFIRMED_BRIEF_NOTICE,
        };
      }""",
        """      if (!this.doesRecordMatchSnapshot(item.consentedFields, snapshot)) {
        return { hold: false };
      }""",
        {T_BRIEF_OUTSIDE_RUN},
    ),
]

NOT_AN_ASSERTION = re.compile(
    r'TS\d{4}:|error TS|SyntaxError|Cannot find module|Exceeded timeout|timeout of \d+ms|Unable to compile'
)


def disposable(raw: str) -> None:
    if not raw:
        raise RuntimeError('RELAYHALL_TEST_DB_URL must be set')
    parsed = urlparse(raw)
    name = unquote((parsed.path or '').lstrip('/'))
    if (
        parsed.scheme not in ('postgres', 'postgresql')
        or parsed.hostname not in ('127.0.0.1', 'localhost', '::1')
        or 'test' not in name.lower()
    ):
        raise RuntimeError(f'refusing non-disposable RELAYHALL_TEST_DB_URL {raw!r}')


def check_anchors(tree: Path) -> None:
    seen = set()
    for name, rel, old, new, _expected in CONTROLS:
        if old == new:
            raise RuntimeError(f'control {name!r} is a no-op')
        if (rel, old) in seen:
            raise RuntimeError(f'duplicate anchor in {rel}: {old!r}')
        seen.add((rel, old))
        hits = (tree / rel).read_text(encoding='utf-8').count(old)
        if hits != 1:
            raise RuntimeError(f'anchor for {name!r} in {rel} matched {hits} times (expected 1)')


def fingerprint() -> dict:
    files = set(SOURCES) | {f'backend/{s}' for s in SUITES}
    return {
        rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest()
        for rel in sorted(files)
        if (ROOT / rel).is_file()
    }


def run_suites(copy: Path, out: Path, label: str, env: dict) -> dict:
    report = out / f'{label}.json'
    cmd = [
        'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
        '--runTestsByPath', *SUITES,
        f'--cacheDirectory={out / "jest-cache"}',
        '--json', f'--outputFile={report}',
    ]
    with (out / f'{label}.log').open('w', encoding='utf-8') as log:
        subprocess.run(cmd, cwd=copy / 'backend', env=env, stdout=log, stderr=subprocess.STDOUT, check=False)
    return json.loads(report.read_text(encoding='utf-8'))


def outcomes(data: dict) -> dict:
    if data.get('numRuntimeErrorTestSuites', 0) or not data.get('numTotalTests'):
        messages = ' '.join(r.get('message', '') for r in data.get('testResults', []))[:400]
        raise RuntimeError(f'a suite did not run: {messages}')
    found = {}
    for result in data.get('testResults', []):
        for case in result.get('assertionResults', []):
            if case['title'] in found:
                raise RuntimeError(f'duplicate test title {case["title"]!r}')
            found[case['title']] = (case['status'], ' '.join(case.get('failureMessages') or []))
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output-dir')
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()
    check_anchors(ROOT)
    if args.describe:
        for name, rel, _old, _new, expected in CONTROLS:
            print(f'{name}  [{rel}]  -> {len(expected)} test(s)')
        print(f'{len(CONTROLS)} controls, every anchor found exactly once')
        return 0

    raw = os.environ.get('RELAYHALL_TEST_DB_URL', '')
    disposable(raw)
    created_tmp = False
    if args.output_dir:
        out = Path(args.output_dir).resolve()
        out.mkdir(mode=0o700, parents=True, exist_ok=True)
    else:
        out = Path(tempfile.mkdtemp(prefix='cc3-mut-'))
        created_tmp = True

    before = fingerprint()
    copy = out / 'private-copy'
    if copy.exists():
        shutil.rmtree(copy)
    copy.mkdir()

    try:
        tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
        for rel in filter(None, tracked):
            source = ROOT / rel
            if source.is_file():
                (copy / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, copy / rel)
        for rel in SOURCES + ['backend/' + s for s in SUITES]:
            if (ROOT / rel).is_file():
                (copy / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(ROOT / rel, copy / rel)
        (copy / 'backend/node_modules').symlink_to((ROOT / 'backend/node_modules').resolve(), target_is_directory=True)
        check_anchors(copy)

        env = {k: v for k, v in os.environ.items() if not k.startswith(('DB_', 'PG')) and k != 'DATABASE_URL'}
        env.update(RELAYHALL_TEST_DB_URL=raw, NODE_ENV='test')

        baseline = outcomes(run_suites(copy, out, 'baseline', env))
        all_tests = set(baseline)
        red = sorted(t for t, (status, _m) in baseline.items() if status != 'passed')
        if red:
            raise RuntimeError(f'baseline is not green: {red}')

        receipts = []
        for index, (name, rel, old, new, expected) in enumerate(CONTROLS, start=1):
            path = copy / rel
            original = path.read_bytes()
            path.write_bytes(path.read_text(encoding='utf-8').replace(old, new, 1).encode('utf-8'))
            try:
                found = outcomes(run_suites(copy, out, f'control-{index:02d}', env))
            finally:
                path.write_bytes(original)
            failed = {t for t, (status, _m) in found.items() if status == 'failed'}
            passed = {t for t, (status, _m) in found.items() if status == 'passed'}
            bad = [t for t in failed if NOT_AN_ASSERTION.search(found[t][1])]
            exact = failed == expected and passed == all_tests - expected and not bad
            receipts.append({
                'control': name, 'file': rel,
                'expected': sorted(expected), 'failed': sorted(failed),
                'notAnAssertion': sorted(bad), 'exact': exact,
            })
            print(('KILLED EXACT ' if exact else 'MISMATCH ') + name, flush=True)
            if not exact:
                raise RuntimeError(f'control {name!r}: expected {sorted(expected)}, failed {sorted(failed)}, bad {sorted(bad)}')

        (out / 'receipts.json').write_text(json.dumps(receipts, indent=2), encoding='utf-8')
        after = fingerprint()
        if before != after:
            raise RuntimeError('working tree changed during mutation drill')
        print(f'ALL {len(CONTROLS)}/{len(CONTROLS)} CONTROLS KILLED EXACTLY; workspace hashes clean')
        return 0
    finally:
        shutil.rmtree(copy, ignore_errors=True)
        if created_tmp:
            shutil.rmtree(out, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
