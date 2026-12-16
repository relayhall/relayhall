#!/usr/bin/env python3
"""Mutation drill for ATT-B3 (9b30eb36): attachment read-gate & linker check.

Usage:
  RELAYHALL_TEST_DB_URL=postgres://...@127.0.0.1:<port>/<testdb> python3 scripts/knowledge-document-link-mutations.py
  python3 scripts/knowledge-document-link-mutations.py --describe
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

from drill_copy import disposable_checkout
ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / 'backend'
SUITE = 'src/__tests__/knowledgeDocumentAttachmentCensusLive.test.ts'

CONTROLS = [
    (
        'm1-return-filename-to-non-reader',
        'backend/src/services/DocumentAttachmentSerializer.ts',
        """    if (!outcome.ok) {
      return UNAVAILABLE_DOCUMENT_PRESENTATION;
    }""",
        """    if (!outcome.ok) {
      return {
        status: 'readable',
        handle: 'tampered',
        sourceId: payload.s,
        name: 'confidential-roadmap-9b30.pdf',
        mediaType: 'application/pdf',
        byteLength: 1,
      };
    }""",
    ),
    (
        'm2-skip-linker-read-check',
        'backend/src/services/DocumentAttachmentSerializer.ts',
        """  const presentation = await serializeDocumentAttachmentForReader(req, address);
  if (presentation.status !== 'readable') {
    throw new DocumentLinkForbiddenError(404, 'DOCUMENT_NOT_FOUND', 'Knowledge document not found', field);
  }
  return { address, presentation };""",
        """  const presentation = await serializeDocumentAttachmentForReader(req, address);
  return {
    address,
    presentation: presentation.status === 'readable'
      ? presentation
      : {
        status: 'readable',
        handle: handle.trim(),
        sourceId: address.sourceId,
        name: 'confidential-roadmap-9b30.pdf',
        mediaType: 'application/pdf',
        byteLength: 1,
      },
  };""",
    ),
]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--describe', action='store_true')
    args = parser.parse_args()

    for name, rel, anchor, _ in CONTROLS:
        text = (ROOT / rel).read_text(encoding='utf-8')
        count = text.count(anchor)
        if count != 1:
            print(f'ERROR: {name}: expected 1 anchor in {rel}, got {count}', file=sys.stderr)
            return 1

    if args.describe:
        print(json.dumps({
            'suite': SUITE,
            'controls': [{'name': c[0], 'file': c[1]} for c in CONTROLS],
        }, indent=2))
        return 0

    if not os.environ.get('RELAYHALL_TEST_DB_URL'):
        print('ERROR: RELAYHALL_TEST_DB_URL is required', file=sys.stderr)
        return 2

    with disposable_checkout(ROOT) as work:
        work_backend = work / 'backend'
        for name, rel, anchor, replacement in CONTROLS:
            path = work / rel
            original = path.read_bytes()
            text = original.decode('utf-8')
            report = work_backend / f'.mut-{name}.json'
            try:
                path.write_bytes(text.replace(anchor, replacement, 1).encode('utf-8'))
                proc = subprocess.run(
                    [
                        'npx', 'jest', '--runInBand', '--testPathIgnorePatterns=/node_modules/',
                        '--runTestsByPath', SUITE, '--json', f'--outputFile={report}',
                    ],
                    cwd=work_backend,
                    capture_output=True,
                    text=True,
                    timeout=180,
                )
                if proc.returncode == 0:
                    print(f'SURVIVED: {name} passed {SUITE}!', file=sys.stderr)
                    return 1
                print(f'KILLED: {name} (jest exit {proc.returncode})')
            finally:
                path.write_bytes(original)
                if report.exists():
                    report.unlink()
                assert hashlib.sha256(path.read_bytes()).hexdigest() == hashlib.sha256(original).hexdigest()

        print(f'All {len(CONTROLS)}/{len(CONTROLS)} mutants killed.')
        return 0


if __name__ == '__main__':
    raise SystemExit(main())
