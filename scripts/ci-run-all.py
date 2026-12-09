#!/usr/bin/env python3
"""Run EVERY command of a multi-command gate step, then fail naming each red one.

Usage (from a workflow `run:`):

    python3 ../scripts/ci-run-all.py \
      'npm run test:first' \
      'npm run test:second'

Why (ci-full 9439, card 9b761f09): a step's `run:` executes under `bash -e`, so the
first red command ends the step and every command after it never runs. The F8 gateway
step stopped at a suite whose database guard refused the CI database, and the six
suites after it had not run in CI for a week without anyone seeing it. One step, one
gate name, one census entry: this wrapper keeps that and makes the step report every
command. `scripts/check-workflow-shape.py` rule 13 holds the workflows to it.

Each command runs in its own `bash -e -o pipefail -c`, with the step's environment.
A command is RED when:

  - it exits non-zero (127 is reported as "command not found"), or is killed by a
    signal; with pipefail a red stage of a pipe is not hidden by the last stage;
  - it is a JEST command and its output shows that a jest run ran no passing test:
    a `Tests:` summary line without at least one passed test (0 tests, all
    skipped, a `-t` filter that matched nothing), "No tests found" (also under
    `--passWithNoTests`), or "Test suite failed to run" (a suite that failed to
    load, a refused database guard) - EVERY summary in the output is checked, so a
    second jest run that found nothing is red even when the first passed - or its
    output has no `Tests:` summary at all;
  - it is a `node --test` command and ANY of its pass counts is 0, or it has none.

What is a JEST command: after an optional `cd <dir> &&` prefix and `NAME=value`
assignments (values may be quoted), `npm test`, `npm run test`, `npm run test:*`,
`npx jest`, `jest`, or `node_modules/.bin/jest`.

BLIND SPOTS - what this wrapper does NOT see, said plainly:

  - jest or `node --test` reached any other way: inside a shell script, a Python
    drill, `npm run <a name not starting with test>`, `bash -c`, `eval`, a
    variable holding the command. Those commands are judged by their exit code
    alone; the mutation drills, which run jest on purpose against mutants, are
    exactly such commands and own their own counts;
  - a command that hides its own exit code: `|| true`, `set +e`, `trap`, a
    background `&`, a subshell whose status is discarded;
  - output that only LOOKS like a summary: a test that prints "Tests: 3 passed"
    satisfies the count, and one that prints "No tests found" reddens it;
  - a command recognised as jest whose jest output goes elsewhere (redirected to a
    file, `--silent` with a custom reporter that prints no summary) is red for
    lack of a summary - fail closed, never green;
  - `node --test` output in a reporter other than tap or spec (no `pass N` line) is
    red for the same reason;
  - an EMPTY `node --test` file: node 20 reports the file itself as one passing
    test, so it is green (pinned by backend/src/__tests__/ciRunAllWrapper.test.ts);
  - `npm test` and `npm run test*` are taken to be jest; a package whose test
    script is not jest prints no jest summary and is red - fail closed.

After the last command it prints one line per command (green or red, with the
reason) and exits 1 if any was red. It never stops early.
"""
from __future__ import annotations

import re
import subprocess
import sys

_VALUE = r'''(?:'[^']*'|"[^"]*"|[^\s'"]*)'''
_PREFIX = rf'^\s*(?:cd\s+\S+\s*&&\s*)?(?:[A-Za-z_][A-Za-z0-9_]*={_VALUE}\s+)*'
JEST_COMMAND = re.compile(
    _PREFIX + r'(?:npm\s+(?:test\b|run\s+test(?::\S+|\b))|npx\s+jest\b|(?:\S*/)?jest\b)')
NODE_TEST_COMMAND = re.compile(_PREFIX + r'node\s+--test\b')
JEST_TESTS_LINE = re.compile(r'^Tests:\s+(.*)$')
JEST_PASSED = re.compile(r'\b(\d+) passed\b')
JEST_NO_TESTS = re.compile(r'^No tests found\b')
JEST_LOAD_FAILURE = re.compile(r'Test suite failed to run\b')
NODE_PASS_LINE = re.compile(r'^(?:#|ℹ)\s*pass (\d+)\s*$')


def _summary(line: str) -> bool:
    return bool(JEST_TESTS_LINE.match(line) or JEST_NO_TESTS.match(line)
                or JEST_LOAD_FAILURE.search(line) or NODE_PASS_LINE.match(line))


def verdict(command: str, rc: int, summary_lines: list[str]) -> str | None:
    """None when the command is green, otherwise the reason it is red."""
    if rc < 0:
        return f'killed by signal {-rc}'
    if rc == 127:
        return 'exit 127 (command not found)'
    if rc != 0:
        return f'exit {rc}'
    if JEST_COMMAND.match(command):
        if any(JEST_LOAD_FAILURE.search(line) for line in summary_lines):
            return 'a jest suite failed to run (it did not load, or its guard refused)'
        if any(JEST_NO_TESTS.match(line) for line in summary_lines):
            return 'a jest run found no tests ("No tests found")'
        tests = [m.group(1) for m in (JEST_TESTS_LINE.match(line) for line in summary_lines) if m]
        if not tests:
            return 'no jest "Tests:" summary (refused before its tests ran, or ran none)'
        for line in tests:
            passed = JEST_PASSED.search(line)
            if not passed or int(passed.group(1)) == 0:
                return f'a jest run passed no test ("Tests: {line.strip()}")'
    elif NODE_TEST_COMMAND.match(command):
        passes = [int(m.group(1)) for m in (NODE_PASS_LINE.match(line) for line in summary_lines) if m]
        if not passes:
            return 'node --test printed no pass count'
        if min(passes) == 0:
            return 'a node --test run passed no test'
    return None


def run(command: str) -> tuple[int, list[str]]:
    """Run one command, streaming its output, and keep the summary lines."""
    kept: list[str] = []
    process = subprocess.Popen(
        ['bash', '-e', '-o', 'pipefail', '-c', command],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=1,
        text=True, encoding='utf-8', errors='replace')
    assert process.stdout is not None
    for line in process.stdout:
        sys.stdout.write(line)
        sys.stdout.flush()
        stripped = line.strip()
        if _summary(stripped):
            kept.append(stripped)
    return process.wait(), kept


def main(argv: list[str]) -> int:
    commands = [command for command in argv if command.strip()]
    if len(commands) != len(argv) or not commands:
        print('ci-run-all.py: give one or more non-empty commands', file=sys.stderr)
        return 2
    results: list[tuple[str, str | None]] = []
    for index, command in enumerate(commands, 1):
        print(f'::: ci-run-all [{index}/{len(commands)}] {command}', flush=True)
        rc, summary = run(command)
        results.append((command, verdict(command, rc, summary)))
    print('::: ci-run-all summary', flush=True)
    red = [(command, reason) for command, reason in results if reason]
    for command, reason in results:
        print(f'  {"RED  " if reason else "green"}  {command}' + (f'  ({reason})' if reason else ''))
    if red:
        print(f'ci-run-all: {len(red)} of {len(results)} command(s) red: '
              + '; '.join(command for command, _ in red), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
