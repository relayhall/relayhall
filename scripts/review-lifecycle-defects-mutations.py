#!/usr/bin/env python3
"""Mutation drill for Card 01703f1f (Review-lifecycle defects items 2 & 3).

Each control withdraws ONE guard in a DISPOSABLE COPY of the tree, runs the
relevant unit + live PG16 suites against a real PostgreSQL database, and
requires the run to fail cleanly by assertion (never compile/timeout).

Controls:
  1. empty-subtask-approve-conflict: revert assertSubtaskStatusTransition &
     requireReviewBeforeComplete back to plain Error (500 SUBTASK_APPROVE_FAILED)
     -> Item 3 REST/MCP/CLI 409 assertions fail.
  2. completion-patch-drops-feedback: strip feedback from isTaskCompletionPatch
     -> tasks:verify-only Verifier completing with feedback over MCP fails.
  3. mcp-move-writes-note-first: re-introduce pre-PATCH POST /tasks/:id/notes in
     relayhall_task_move -> refused MCP move leaves phantom note and fails.

Usage:
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<test_db> \\
    python3 scripts/review-lifecycle-defects-mutations.py
  python3 scripts/review-lifecycle-defects-mutations.py --describe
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

ROOT = Path(__file__).resolve().parents[1]
SUITES = [
    'src/__tests__/reviewLifecycleDefectsLive.test.ts',
    'src/__tests__/taskCompletionAuthority.test.ts',
]
TASKS_DB = 'backend/src/services/TaskManagerDB.ts'
LIFECYCLE = 'backend/src/utils/taskLifecycle.ts'
REGISTRY = 'backend/src/mcp/registry.ts'
SOURCES = [TASKS_DB, LIFECYCLE, REGISTRY]
NOT_AN_ASSERTION = re.compile(r'Exceeded timeout|Cannot find module|SyntaxError|TypeError: .* is not a function|TS\d{4}')

ITEM2_LIVE = 'Item 2: refused move with feedback/notes writes ZERO note across REST, MCP, and CLI; succeeding move appends atomically once'
ITEM3_LIVE = 'Item 3 & Item 1 pin: approving empty/in-progress subtask returns 409 SUBTASK_NOT_IN_REVIEW across REST, MCP, CLI; non-Main mover blocked 403 on both'

CONTROLS = [
    (
        'empty-subtask-approve-conflict',
        TASKS_DB,
        "function assertSubtaskStatusTransition(role: TaskAutomationRole, currentStatus: SubtaskStatus, newStatus: SubtaskStatus): void {\n"
        "  if (newStatus === 'completed' && role !== 'qa' && role !== 'reviewer') {\n"
        "    throw new ForbiddenFault('Only an independent Verifier identity can complete a subtask');\n"
        "  }\n"
        "  if (newStatus === 'completed' && currentStatus !== 'review') {\n"
        "    throw new ConflictFault(\n"
        "      `A subtask can only be completed from review (current status: ${currentStatus})`,\n"
        "      'SUBTASK_NOT_IN_REVIEW',\n"
        "    );\n"
        "  }",
        "function assertSubtaskStatusTransition(role: TaskAutomationRole, currentStatus: SubtaskStatus, newStatus: SubtaskStatus): void {\n"
        "  if (newStatus === 'completed' && role !== 'qa' && role !== 'reviewer') {\n"
        "    throw new ForbiddenFault('Only an independent Verifier identity can complete a subtask');\n"
        "  }\n"
        "  if (newStatus === 'completed' && currentStatus !== 'review') {\n"
        "    throw new Error(`A subtask can only be completed from review (current status: ${currentStatus})`);\n"
        "  }",
        {ITEM3_LIVE},
    ),
    (
        'completion-patch-drops-feedback',
        LIFECYCLE,
        "  return row.status === 'completed'\n"
        "    && Object.keys(row).every((key) => key === 'status' || key === 'feedback')\n"
        "    && (row.feedback === undefined || typeof row.feedback === 'string');",
        "  const keys = Object.keys(row);\n"
        "  return keys.length === 1 && keys[0] === 'status' && row.status === 'completed';",
        {ITEM2_LIVE, 'classifies only pure completed (with optional feedback) as verify'},
    ),
    (
        'mcp-move-writes-note-first',
        REGISTRY,
        "      let headers: Record<string, string> | undefined;\n"
        "      if (feedback) {\n"
        "        if (typeof args.idempotencyKey !== 'string' || args.idempotencyKey.trim().length === 0) {\n"
        "          throw new McpToolError('Missing argument: idempotencyKey. relayhall_task_move records feedback as a Task note, and a note appends on every call — send a retry token of 16-128 characters so a retry records it once. Moving without feedback needs no token.');\n"
        "        }\n"
        "        headers = { 'Idempotency-Key': args.idempotencyKey };\n"
        "      } else if (typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim().length > 0) {\n"
        "        headers = { 'Idempotency-Key': args.idempotencyKey };\n"
        "      }\n"
        "      const envelope = await board(ctx, {\n"
        "        method: 'PATCH',\n"
        "        path: `/tasks/${encodeURIComponent(taskId)}`,\n"
        "        body: { status, ...(feedback ? { feedback } : {}), ...pick(args, ['acknowledgeShepherd']) },\n"
        "        headers,\n"
        "        requiredScope: 'tasks:write',\n"
        "      });",
        "      let headers: Record<string, string> | undefined;\n"
        "      if (feedback) {\n"
        "        if (typeof args.idempotencyKey !== 'string' || args.idempotencyKey.trim().length === 0) {\n"
        "          throw new McpToolError('Missing argument: idempotencyKey. relayhall_task_move records feedback as a Task note, and a note appends on every call — send a retry token of 16-128 characters so a retry records it once. Moving without feedback needs no token.');\n"
        "        }\n"
        "        headers = { 'Idempotency-Key': args.idempotencyKey };\n"
        "        await board(ctx, { method: 'POST', path: `/tasks/${encodeURIComponent(taskId)}/notes`, body: { text: feedback }, headers, requiredScope: 'tasks:write' });\n"
        "      } else if (typeof args.idempotencyKey === 'string' && args.idempotencyKey.trim().length > 0) {\n"
        "        headers = { 'Idempotency-Key': args.idempotencyKey };\n"
        "      }\n"
        "      const envelope = await board(ctx, {\n"
        "        method: 'PATCH',\n"
        "        path: `/tasks/${encodeURIComponent(taskId)}`,\n"
        "        body: { status, ...pick(args, ['acknowledgeShepherd']) },\n"
        "        headers,\n"
        "        requiredScope: 'tasks:write',\n"
        "      });",
        {ITEM2_LIVE},
    ),
]


def fingerprints() -> dict[str, str]:
    return {rel: hashlib.sha256((ROOT / rel).read_bytes()).hexdigest() for rel in SOURCES}


def verify_anchors() -> None:
    for name, rel, anchor, _replacement, expected in CONTROLS:
        text = (ROOT / rel).read_text(encoding='utf-8')
        count = text.count(anchor)
        if count != 1:
            raise AssertionError(f'control {name!r}: expected 1 anchor match in {rel}, found {count}')
        if not expected:
            raise AssertionError(f'control {name!r}: expected set is empty')


def run_control(copy_dir: Path, name: str, rel: str, anchor: str, replacement: str, expected: set[str], out_dir: Path) -> None:
    target = copy_dir / rel
    original = target.read_text(encoding='utf-8')
    assert original.count(anchor) == 1, f'anchor missing in copy for {name}'
    target.write_text(original.replace(anchor, replacement, 1), encoding='utf-8')
    try:
        report_path = out_dir / f'{name}.json'
        cmd = [
            'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
            '--json', f'--outputFile={report_path}', '--runTestsByPath', *SUITES,
        ]
        res = subprocess.run(cmd, cwd=copy_dir / 'backend', capture_output=True, text=True, timeout=240)
        if res.returncode == 0:
            raise AssertionError(f'control {name!r} unexpectedly PASSED all tests')
        report = json.loads(report_path.read_text(encoding='utf-8'))
        failed = set()
        for suite in report.get('testResults', []):
            for a in suite.get('assertionResults', []):
                if a.get('status') == 'failed':
                    msg = '\n'.join(a.get('failureMessages', []))
                    if NOT_AN_ASSERTION.search(msg):
                        raise AssertionError(f'control {name!r} failed non-assertion: {msg[:300]}')
                    failed.add(a.get('title'))
            if suite.get('status') == 'failed' and not suite.get('assertionResults'):
                msg = suite.get('message', '')
                raise AssertionError(f'control {name!r} suite error: {msg[:300]}')
        if failed != expected:
            raise AssertionError(f'control {name!r}: expected failures {sorted(expected)}, got {sorted(failed)}')
        print(f'KILLED {name}: failed exactly {sorted(failed)}')
    finally:
        target.write_text(original, encoding='utf-8')


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    parser.add_argument('--output-dir', default='')
    args = parser.parse_args()

    verify_anchors()
    if args.describe:
        print(f'OK: {len(CONTROLS)}/3 anchors unique across {len(SOURCES)} files')
        return 0

    if not os.environ.get('RELAYHALL_TEST_DB_URL'):
        print('RELAYHALL_TEST_DB_URL is required', file=sys.stderr)
        return 2

    before = fingerprints()
    out_dir = Path(args.output_dir) if args.output_dir else Path(tempfile.mkdtemp(prefix='rl-01703f1f-out-'))
    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='rl-01703f1f-copy-') as tmp:
        copy_dir = Path(tmp) / 'repo'
        shutil.copytree(ROOT / 'backend' / 'src', copy_dir / 'backend' / 'src')
        for rel in ['backend/package.json', 'backend/jest.config.js', 'backend/tsconfig.json']:
            src = ROOT / rel
            dst = copy_dir / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        (copy_dir / 'cli').symlink_to(ROOT / 'cli')
        (copy_dir / 'backend' / 'node_modules').symlink_to(ROOT / 'backend' / 'node_modules')
        for name, rel, anchor, replacement, expected in CONTROLS:
            run_control(copy_dir, name, rel, anchor, replacement, expected, out_dir)
    after = fingerprints()
    assert before == after, 'workspace fingerprint changed!'
    print(f'ALL {len(CONTROLS)}/{len(CONTROLS)} CONTROLS KILLED EXACTLY; workspace hashes clean')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
