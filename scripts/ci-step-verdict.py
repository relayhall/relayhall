#!/usr/bin/env python3
"""Name every red or skipped step of one full-tier or drill-tier job.

WHY THIS EXISTS. A live-gate job used to stop at its first red gate step: in
run 9418 one red hid twenty later gates that never ran, so one run could not
say which of them were green. The ruling (E1169): a gate step no longer stops
its job, a setup step still does, and the job still ends red.

The workflow half is `scripts/check-workflow-shape.py` rule 12: every setup
step has an id `setup_*`, every gate step an id `gate_*` and the condition

    ${{ !cancelled() && steps.<setup>.outcome == 'success' && ... }}

over EVERY setup step of its job, and the job ends with this step under
`if: ${{ !cancelled() }}`. A failed gate step still fails the job (there is no
`continue-on-error` anywhere in the two tiers); the next gate runs because its
condition calls a status function, which replaces the implicit `success()`.
A failed setup step makes every later setup step skip (implicit `success()`)
and every gate skip (its own setup outcome is not `success`).

THIS STEP reads the job's steps from the workflow file and their outcomes from
`STEPS_JSON` (`${{ toJSON(steps) }}`), prints every step that did not succeed
by NAME, and exits 1 if any did. The job is already red when a step failed;
the exit status is a second, independent reason, so a runner that evaluated a
condition differently still could not turn a red gate into a green job.

NO PYYAML. The runner images carry Python without it, and this step must work
when the setup (and so any install) failed. `steps_of` reads the job's steps
with a narrow line scanner; `check-workflow-shape.py` compares it with a real
YAML parse for every job of both tiers, so the scanner cannot drift from the
files without the shape gate going red. Its control is
`scripts/test-workflow-shape-gate.py`.

Usage, from the repository root:
    STEPS_JSON='{...}' python3 scripts/ci-step-verdict.py --workflow ci-full.yml --job live_gates_a
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import sys

WORKFLOW_DIRS = ('.gitea/workflows', '.github/workflows')
SETUP_PREFIX = 'setup_'
GATE_PREFIX = 'gate_'
VERDICT_ID = 'verdict'


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(' '))


def _meaningful(line: str) -> bool:
    stripped = line.strip()
    return bool(stripped) and not stripped.startswith('#')


def _scalar(text: str) -> str:
    """One single-line YAML scalar: plain, 'single' or "double" quoted."""
    text = text.strip()
    if text.startswith("'"):
        return text[1:text.rfind("'")].replace("''", "'")
    if text.startswith('"'):
        return json.loads(text[:text.rfind('"') + 1])
    return re.sub(r'\s+#.*$', '', text).strip()


def steps_of(text: str, job: str) -> list[dict]:
    """The steps of `job` as [{'id', 'name', 'uses'}] in file order (None when absent)."""
    lines = text.splitlines()
    jobs_at = next((i for i, line in enumerate(lines) if re.match(r'^jobs:\s*(#.*)?$', line)), None)
    if jobs_at is None:
        raise SystemExit('no top-level `jobs:` in the workflow')
    job_indent = next((_indent(line) for line in lines[jobs_at + 1:] if _meaningful(line)), None)
    job_at = next((i for i in range(jobs_at + 1, len(lines))
                   if re.match(rf'^ {{{job_indent}}}{re.escape(job)}:\s*(#.*)?$', lines[i])), None)
    if job_at is None:
        raise SystemExit(f'job {job!r} is not in the workflow')
    end = next((i for i in range(job_at + 1, len(lines))
                if _meaningful(lines[i]) and _indent(lines[i]) <= job_indent), len(lines))
    steps_at = next((i for i in range(job_at + 1, end)
                     if _indent(lines[i]) == job_indent + 2 and lines[i].strip() == 'steps:'), None)
    if steps_at is None:
        raise SystemExit(f'job {job!r} has no `steps:`')
    steps_indent = _indent(lines[steps_at])
    steps: list[dict] = []
    item_indent = None
    for line in lines[steps_at + 1:end]:
        if not _meaningful(line):
            continue
        if _indent(line) <= steps_indent:
            break
        match = re.match(r'^( *)- (.*)$', line)
        if match and (item_indent is None or len(match.group(1)) == item_indent):
            item_indent = len(match.group(1))
            steps.append({'id': None, 'name': None, 'uses': None})
            body = match.group(2)
        elif item_indent is not None and _indent(line) == item_indent + 2:
            body = line.strip()
        else:
            continue
        key = re.match(r'^(id|name|uses):(?:\s+(.*))?$', body)
        if key and steps:
            steps[-1][key.group(1)] = _scalar(key.group(2) or '')
    return steps


def label(step: dict) -> str:
    if step.get('name'):
        return step['name']
    return f"uses {step['uses']}" if step.get('uses') else f"step {step.get('id')}"


def verdict(steps: list[dict], outcomes: dict, out=sys.stdout) -> int:
    """Print the red and skipped steps; 0 only when every setup and gate step succeeded."""
    red, skipped, green, gates = [], [], 0, 0
    for step in steps:
        step_id = step.get('id') or ''
        if step_id == VERDICT_ID:
            continue
        kind = 'gate' if step_id.startswith(GATE_PREFIX) else 'setup'
        gates += kind == 'gate'
        outcome = (outcomes.get(step_id) or {}).get('outcome') if step_id else None
        if outcome == 'success':
            green += 1
        elif outcome == 'failure':
            red.append((kind, step, outcome))
        else:
            skipped.append((kind, step, outcome or 'not run'))
    for kind, step, outcome in red:
        print(f'RED      {kind:5}  {label(step)}  [{step.get("id")}: {outcome}]', file=out)
    for kind, step, outcome in skipped:
        print(f'SKIPPED  {kind:5}  {label(step)}  [{step.get("id")}: {outcome}]', file=out)
    print(f'{len(red)} red, {len(skipped)} skipped or not run, {green} green '
          f'({gates} gate step(s))', file=out)
    if red or skipped:
        print('This job is RED: each step named above did not succeed.', file=out)
        return 1
    print('Every setup and gate step of this job succeeded.', file=out)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='Name every red or skipped step of one job.')
    parser.add_argument('--workflow', required=True, help='workflow file basename, e.g. ci-full.yml')
    parser.add_argument('--job', required=True, help='job id')
    args = parser.parse_args(argv)
    path = next((pathlib.Path(d) / args.workflow for d in WORKFLOW_DIRS
                 if (pathlib.Path(d) / args.workflow).exists()), None)
    if path is None:
        print(f'{args.workflow} is in neither of {WORKFLOW_DIRS}', file=sys.stderr)
        return 2
    raw = os.environ.get('STEPS_JSON', '')
    if not raw.strip():
        print('STEPS_JSON is empty: the runner gave no step outcomes, so nothing here is green',
              file=sys.stderr)
        return 2
    print(f'Step verdict for job {args.job} of {args.workflow}:')
    return verdict(steps_of(path.read_text(encoding='utf-8'), args.job), json.loads(raw))


if __name__ == '__main__':
    raise SystemExit(main())
