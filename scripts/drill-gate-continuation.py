#!/usr/bin/env python3
"""Drill: run the REAL gate conditions of a full- or drill-tier job under a REAL runner.

WHY. `check-workflow-shape.py` rule 12 holds the SHAPE of the E1169 pattern (a
red gate step does not stop its job, a red setup step does, the job still ends
red). Whether a runner evaluates that shape the way the rule assumes is a fact
about the runner, not about the file, and the two runner lines differ (act 0.261
inside act_runner 0.2.13 never reports `cancelled()` true; the 5.x runner does).
This drill measures it, per runner binary, on the exact `id`, `name` and `if:`
strings of a real job.

HOW. It copies one job of `ci-full.yml` or `ci-drills.yml` into a throwaway
repository: every step keeps its id, name and `if:`; every setup and gate body
becomes `echo` of a marker (or `exit 1` where a scenario makes it red); the
`verdict` step is kept byte for byte and runs the real `scripts/ci-step-verdict.py`.
It then runs the job with `<runner> exec` (act_runner and the 5.x runner both
have it) and checks, per scenario:

  A  two red gates (the first and a middle one): every gate still RAN, the job
     concluded FAILED, the runner exited non-zero, and the verdict names
     exactly those two gates RED and nothing skipped;
  B  the last setup step red: NO gate ran, the job FAILED, and the verdict
     names that setup step RED and every gate SKIPPED;
  C  everything green: every gate ran and the job SUCCEEDED (non-vacuity);
  D  the old shape (the gate conditions removed) with the first gate red: the
     later gates did NOT run - the run 9418 failure mode, so the drill can
     see the thing it says is gone.

Needs Docker, a runner binary and its job image; it is a drill, not a CI gate.
    python3 scripts/drill-gate-continuation.py --runner ./act_runner \\
        --image gitea/runner-images:ubuntu-latest --job ci-full.yml:live_gates_b
"""
from __future__ import annotations

import argparse
import copy
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
VERDICT = 'scripts/ci-step-verdict.py'
MARK = 'PROBE-RAN:'


class IndentedDumper(yaml.SafeDumper):
    """Sequences indented under their key: the style the workflows (and the verdict reader) use."""

    def increase_indent(self, flow=False, indentless=False):
        return super().increase_indent(flow, False)


def probe_job(job: dict, red: set[str], strip_conditions: bool = False) -> dict:
    steps = []
    for step in job['steps']:
        step_id = step['id']
        if step_id == 'verdict':
            steps.append(copy.deepcopy(step))
            continue
        probe = {'id': step_id}
        if 'name' in step:
            probe['name'] = step['name']
        if 'if' in step and not strip_conditions:
            probe['if'] = step['if']
        if str(step.get('uses', '')).startswith('actions/checkout@') and step_id not in red:
            # `exec` copies the working tree for a checkout step: the verdict script needs it.
            probe['uses'] = step['uses']
            steps.append(probe)
            continue
        # The quotes split the marker in the command text, so only the OUTPUT matches.
        probe['run'] = f'echo "{MARK}""{step_id}"' + ('; exit 1' if step_id in red else '')
        steps.append(probe)
    return {'runs-on': 'ubuntu-latest', 'steps': steps}


def run_probe(args, tier: str, job_id: str, job: dict, red: set[str], strip: bool = False):
    with tempfile.TemporaryDirectory(prefix='gate-continuation-') as raw:
        repo = pathlib.Path(raw)
        (repo / '.gitea/workflows').mkdir(parents=True)
        (repo / 'scripts').mkdir()
        shutil.copy(ROOT / VERDICT, repo / VERDICT)
        document = {'name': 'probe', 'on': {'push': None}, 'jobs': {job_id: probe_job(job, red, strip)}}
        (repo / '.gitea/workflows' / tier).write_text(
            yaml.dump(document, Dumper=IndentedDumper, sort_keys=False, width=10 ** 6), encoding='utf-8')
        git = ['git', '-C', str(repo), '-c', 'user.name=drill', '-c', 'user.email=drill@localhost']
        subprocess.run(git[:3] + ['init', '--quiet'], check=True)
        subprocess.run(git + ['add', '-A'], check=True)
        subprocess.run(git + ['commit', '--quiet', '-m', 'probe'], check=True)
        result = subprocess.run(
            [args.runner, 'exec', '-W', f'.gitea/workflows/{tier}', '-j', job_id, '-i', args.image],
            cwd=repo, capture_output=True, text=True, timeout=args.timeout)
    out = result.stdout + result.stderr
    ran = set(re.findall(rf'\| {re.escape(MARK)}(\S+)', out))
    conclusion = re.findall(r'Job (succeeded|failed)', out)
    verdict_red = set(re.findall(r'\| RED +\w+ +.*\[(\S+): failure\]', out))
    verdict_skipped = set(re.findall(r'\| SKIPPED +\w+ +.*\[(\S+): [^\]]+\]', out))
    return result.returncode, ran, (conclusion[-1] if conclusion else None), verdict_red, verdict_skipped, out


def drill(args, spec: str) -> int:
    tier, job_id = spec.split(':', 1)
    job = yaml.safe_load((ROOT / '.gitea/workflows' / tier).read_text(encoding='utf-8'))['jobs'][job_id]
    ids = [step['id'] for step in job['steps']]
    setup = [i for i in ids if i.startswith('setup_')]
    gates = [i for i in ids if i.startswith('gate_')]
    failures = 0

    def check(label: str, ok: bool, detail: str, out: str) -> None:
        nonlocal failures
        print(f'{"PASS" if ok else "FAIL"}  {tier}:{job_id}  {label}  {detail}')
        if not ok:
            failures += 1
            print(out[-6000:], file=sys.stderr)

    red = {gates[0], gates[len(gates) // 2]}
    code, ran, concl, vred, vskip, out = run_probe(args, tier, job_id, job, red)
    check('A red gates: every gate ran, job failed, verdict names them',
          set(gates) <= ran and concl == 'failed' and code != 0 and vred == red and not vskip,
          f'ran={len(ran & set(gates))}/{len(gates)} job={concl} exit={code} red={sorted(vred)}', out)

    code, ran, concl, vred, vskip, out = run_probe(args, tier, job_id, job, {setup[-1]})
    check('B red setup: no gate ran, job failed, every gate named skipped',
          not (ran & set(gates)) and concl == 'failed' and code != 0
          and vred == {setup[-1]} and set(gates) <= vskip,
          f'gates_ran={len(ran & set(gates))} job={concl} exit={code} skipped={len(vskip)}', out)

    code, ran, concl, vred, vskip, out = run_probe(args, tier, job_id, job, set())
    check('C all green: every gate ran, job succeeded',
          set(gates) <= ran and concl == 'succeeded' and code == 0,
          f'ran={len(ran & set(gates))}/{len(gates)} job={concl} exit={code}', out)

    code, ran, concl, vred, vskip, out = run_probe(args, tier, job_id, job, {gates[0]}, strip=True)
    check('D old shape (no conditions): the first red gate hides the rest',
          gates[0] in ran and not (ran & set(gates[1:])) and concl == 'failed',
          f'later_gates_ran={len(ran & set(gates[1:]))} job={concl}', out)
    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description='Run real gate conditions under a real runner binary.')
    parser.add_argument('--runner', required=True, help='act_runner or 5.x runner binary (has `exec`)')
    parser.add_argument('--image', default='gitea/runner-images:ubuntu-latest')
    parser.add_argument('--job', action='append',
                        help='tier:job, repeatable (default: ci-full.yml:live_gates_b and ci-drills.yml:drill_controls)')
    parser.add_argument('--timeout', type=int, default=600)
    args = parser.parse_args()
    failures = sum(drill(args, spec) for spec in (args.job or ['ci-full.yml:live_gates_b',
                                                              'ci-drills.yml:drill_controls']))
    print('gate_continuation_drill=' + ('FAIL' if failures else 'pass'))
    return 1 if failures else 0


if __name__ == '__main__':
    raise SystemExit(main())
