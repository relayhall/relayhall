#!/usr/bin/env python3
"""Line-ending contract: a clone made with core.autocrlf=true still gets LF.

Git for Windows defaults to core.autocrlf=true, and a Windows checkout used
through WSL commonly carries it. With no .gitattributes such a clone writes
every shell script and container entrypoint with CRLF line endings: the kernel
then reads the interpreter line as `/bin/sh\\r`, `setup.sh` and the backend
entrypoint fail on first start, and only a fresh clone with LF fixes it.
`.gitattributes` pins `eol=lf` so the checkout is the same on every platform.

This gate clones the COMMITTED tree (HEAD, or --rev) with core.autocrlf=true
into a temporary directory, exactly as such a user would, and requires:

  C1  every tracked file in the clone is byte-for-byte the stored blob (a
      checkout that converts anything is red);
  C2  every file that runs on Linux is LF in the clone: each executable file,
      each file that starts with `#!`, each Dockerfile and every file a
      Dockerfile COPY/ADD names (a `COPY .` stands for the whole context and is
      covered by C1 and C3), plus a named set that must be present so the
      census cannot pass by finding nothing;
  C3  `git add --renormalize .` stages nothing, i.e. the stored bytes are the
      bytes the rules would store (so no file is silently stored with CRLF).

Then the negative control: the same three checks on the same tree with
.gitattributes removed must be red on C1 and C2, naming the entrypoints.

`--self-proof` applies one mutant at a time to the committed tree and requires
the check that guards it to go red, and the others to stay green where the
mutant does not touch them:
  no .gitattributes ............ C1, C2 and C3
  `eol=lf` dropped ............. C1 and C2
  one file forced to CRLF ...... C1 only
  a stored-CRLF script ......... C2 only
  one legacy CRLF pin dropped .. C3 only

Needs git only. Run it on a clean committed tree.
"""
import argparse
import fnmatch
import json
import os
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Files the census must find. A parser that found none of these would pass an
# empty group, which proves nothing.
MUST_BE_CHECKED = (
    'setup.sh',
    'backend/entrypoint.sh',
    'backend/start.sh',
    'database/backup.sh',
    'database/restore.sh',
    'backend/Dockerfile',
    'frontend/Dockerfile',
    'frontend/nginx.conf',
    'cli/relayhall',
)

IDENT = ['-c', 'user.name=line-endings-gate', '-c', 'user.email=gate@example.invalid',
         '-c', 'commit.gpgsign=false']

BASE_RULES = '* text=auto eol=lf\n'


class Red(Exception):
    pass


def git(cwd, *args, data=None, check=True):
    result = subprocess.run(['git', *args], cwd=cwd, input=data,
                            capture_output=True, check=False)
    if check and result.returncode != 0:
        raise Red('git %s failed: %s' % (' '.join(args[:3]),
                                         result.stderr.decode('utf-8', 'replace').strip()))
    return result


def out(cwd, *args, data=None):
    return git(cwd, *args, data=data).stdout


def resolve_rev(rev):
    return out(REPO, 'rev-parse', '--verify', rev + '^{commit}').decode().strip()


def clone_checkout(work, name, sha, autocrlf):
    """Clone REPO at sha with core.autocrlf set, the way a user's clone is made."""
    dest = os.path.join(work, name)
    source = 'file://' + REPO.replace(os.sep, '/')
    git(work, 'clone', '--quiet', '--no-checkout', '-c', 'core.autocrlf=' + autocrlf,
        source, dest)
    git(dest, 'checkout', '--quiet', '--detach', sha)
    return dest


def index_entries(repo):
    """[(mode, oid, path)] for every tracked file."""
    raw = out(repo, 'ls-files', '-s', '-z')
    entries = []
    for record in raw.split(b'\0'):
        if not record:
            continue
        meta, path = record.split(b'\t', 1)
        mode, oid, _stage = meta.split(b' ')
        entries.append((mode.decode(), oid.decode(), path.decode('utf-8', 'surrogateescape')))
    return entries


def regular(entries):
    return [e for e in entries if e[0] in ('100644', '100755')]


def read(repo, path):
    with open(os.path.join(repo, path), 'rb') as handle:
        return handle.read()


def copy_sources(text):
    """Source operands of every COPY/ADD that reads the build context."""
    logical, buf = [], ''
    for raw in text.splitlines():
        line = raw.rstrip()
        if not buf and (not line.strip() or line.lstrip().startswith('#')):
            continue
        if line.endswith('\\'):
            buf += line[:-1] + ' '
            continue
        logical.append(buf + line)
        buf = ''
    found = []
    for line in logical:
        match = re.match(r'\s*(COPY|ADD)\s+(.*)$', line, re.IGNORECASE)
        if not match:
            continue
        rest = match.group(2).strip()
        args = json.loads(rest) if rest.startswith('[') else rest.split()
        flags = [a for a in args if a.startswith('--')]
        args = [a for a in args if not a.startswith('--')]
        if any(f.startswith('--from') for f in flags) or len(args) < 2:
            continue
        found.append(args[:-1])
    return found


def linux_files(repo, entries):
    """Paths whose bytes must be LF because Linux runs or reads them as is."""
    chosen = {}
    tracked = [p for _m, _o, p in regular(entries)]
    for mode, _oid, path in regular(entries):
        if mode == '100755':
            chosen.setdefault(path, 'executable')
        elif read(repo, path)[:2] == b'#!':
            chosen.setdefault(path, 'starts with #!')
    for path in tracked:
        base = posixpath.basename(path)
        if not (base.startswith('Dockerfile') or base.lower().endswith('.dockerfile')):
            continue
        chosen.setdefault(path, 'Dockerfile')
        context = posixpath.dirname(path)
        text = read(repo, path).decode('utf-8', 'replace')
        for sources in copy_sources(text):
            for source in sources:
                if source in ('.', './') or source.startswith('http'):
                    continue
                pattern = posixpath.normpath(posixpath.join(context, source))
                hits = [p for p in tracked
                        if fnmatch.fnmatchcase(p, pattern) or p.startswith(pattern.rstrip('/') + '/')]
                if not hits:
                    raise Red('%s: COPY/ADD source %r matches no tracked file' % (path, source))
                for hit in hits:
                    chosen.setdefault(hit, 'copied by ' + path)
    return chosen


def c1(repo, entries):
    files = regular(entries)
    names = [p for _m, _o, p in files]
    if any('\n' in n for n in names):
        raise Red('a tracked path contains a newline')
    result = git(repo, 'hash-object', '--no-filters', '--stdin-paths',
                 data=('\n'.join(names) + '\n').encode('utf-8', 'surrogateescape'))
    hashes = result.stdout.decode().split()
    if len(hashes) != len(files):
        raise Red('hashed %d of %d files' % (len(hashes), len(files)))
    return ['%s differs from the stored file' % path
            for (_m, oid, path), got in zip(files, hashes) if oid != got]


def c2(repo, entries):
    problems = []
    chosen = linux_files(repo, entries)
    for path in MUST_BE_CHECKED:
        if path not in chosen:
            problems.append('%s is not in the Linux-file census (the census is blind)' % path)
    for path, why in sorted(chosen.items()):
        if b'\r' in read(repo, path):
            problems.append('%s has CRLF in the clone (%s)' % (path, why))
    return problems


def c3(repo):
    git(repo, 'add', '--renormalize', '.')
    status = out(repo, 'status', '--porcelain').decode('utf-8', 'replace').splitlines()
    return ['renormalize would change: ' + line.strip() for line in status]


def run_checks(repo):
    entries = index_entries(repo)
    return {'C1': c1(repo, entries), 'C2': c2(repo, entries), 'C3': c3(repo)}


def mutate(work, name, sha, attributes, extra=None, drop_pin=None):
    """Commit a mutant of the tree at sha; return a clone made with autocrlf=true."""
    base = os.path.join(work, name + '-origin')
    git(work, 'clone', '--quiet', '--no-checkout', '-c', 'core.autocrlf=false',
        'file://' + REPO.replace(os.sep, '/'), base)
    git(base, 'read-tree', sha)
    git(base, 'update-ref', '--no-deref', 'HEAD', sha)

    def put(path, mode, content):
        oid = out(base, 'hash-object', '-w', '--no-filters', '--stdin', data=content).decode().strip()
        git(base, 'update-index', '--add', '--cacheinfo', '%s,%s,%s' % (mode, oid, path))

    if attributes is None:
        git(base, 'update-index', '--force-remove', '.gitattributes')
    else:
        current = out(base, 'show', sha + ':.gitattributes').decode()
        text = attributes(current)
        put('.gitattributes', '100644', text.encode())
    for path, (mode, content) in (extra or {}).items():
        put(path, mode, content)
    git(base, *IDENT, 'commit', '--quiet', '--no-verify', '-m', 'mutant ' + name)
    head = out(base, 'rev-parse', 'HEAD').decode().strip()
    return clone_checkout_from(work, name, base, head)


def clone_checkout_from(work, name, origin, sha):
    dest = os.path.join(work, name)
    git(work, 'clone', '--quiet', '--no-checkout', '-c', 'core.autocrlf=true',
        'file://' + origin.replace(os.sep, '/'), dest)
    git(dest, 'checkout', '--quiet', '--detach', sha)
    return dest


# Each mutant: (name, attributes rewrite or None to delete, extra files, expected red set)
def mutants():
    stored_crlf_script = b'#!/bin/sh\r\necho invented probe\r\n'
    pin = 'backend/src/utils/reportContextContract.ts -text\n'
    return [
        ('no-attributes-file', None, None, {'C1', 'C2', 'C3'}),
        ('eol-lf-dropped',
         lambda t: t.replace('* text=auto eol=lf\n', '* text=auto\n').replace(
             ' eol=lf', ''), None, {'C1', 'C2'}),
        ('file-forced-crlf',
         lambda t: t + 'README.md text eol=crlf\n', None, {'C1'}),
        ('stored-crlf-script',
         lambda t: t + 'scripts/invented-crlf-probe.sh -text\n',
         {'scripts/invented-crlf-probe.sh': ('100755', stored_crlf_script)}, {'C2'}),
        ('legacy-pin-dropped',
         lambda t: t.replace(pin, ''), None, {'C3'}),
    ]


def summarize(results):
    return {k: len(v) for k, v in results.items()}


def report(label, results):
    for key in ('C1', 'C2', 'C3'):
        state = 'red' if results[key] else 'green'
        print('  %s %s: %s' % (label, key, state))
        for line in results[key][:10]:
            print('      ' + line)
        if len(results[key]) > 10:
            print('      ... and %d more' % (len(results[key]) - 10))


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--rev', default='HEAD')
    parser.add_argument('--self-proof', action='store_true')
    args = parser.parse_args(argv[1:])
    sha = resolve_rev(args.rev)
    work = tempfile.mkdtemp(prefix='line-endings-')
    try:
        if args.self_proof:
            return self_proof(work, sha)
        clone = clone_checkout(work, 'autocrlf-clone', sha, 'true')
        results = run_checks(clone)
        report('autocrlf=true clone of %s:' % sha[:8], results)
        failed = any(results.values())
        # Negative control: the same checks without the rules must be red.
        control = mutate(work, 'control', sha, None)
        control_results = run_checks(control)
        names = ' '.join(control_results['C2'])
        if not (control_results['C1'] and control_results['C2']
                and 'setup.sh' in names and 'backend/entrypoint.sh' in names):
            print('NEGATIVE CONTROL FAILED: without .gitattributes the clone must show CRLF in '
                  'setup.sh and backend/entrypoint.sh', file=sys.stderr)
            report('control:', control_results)
            return 1
        print('negative control: without .gitattributes the clone is red on C1 and C2 '
              '(%s files differ, %s Linux files have CRLF)' % (
                  len(control_results['C1']), len(control_results['C2'])))
        if failed:
            print('line-endings gate FAILED', file=sys.stderr)
            return 1
        print('line-endings gate passed: a core.autocrlf=true clone is LF')
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


def self_proof(work, sha):
    problems = []
    for name, attributes, extra, expected in mutants():
        try:
            clone = mutate(work, name, sha, attributes, extra)
            results = run_checks(clone)
        except Red as exc:
            problems.append('%s: could not be applied: %s' % (name, exc))
            continue
        red = {k for k, v in results.items() if v}
        print('mutant %-22s red on %s' % (name, ', '.join(sorted(red)) or 'nothing'))
        if red != expected:
            problems.append('%s: expected red on %s, got %s' % (
                name, sorted(expected), sorted(red)))
    if problems:
        print('line-endings self-proof FAILED:\n  ' + '\n  '.join(problems), file=sys.stderr)
        return 1
    print('line-endings self-proof passed (%d mutants, each red where expected)' % len(mutants()))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv))
    except Red as exc:
        print('line-endings gate could not run: %s' % exc, file=sys.stderr)
        sys.exit(2)
