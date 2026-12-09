"""Card e8abb985 OL-3: `relayhall drift` reads the Affected assignments queue and does nothing else.

The command is a pure read of `GET /drift` (or `GET /services/{id}/drift` with
`--connector`). These tests pin the exact request, what it prints for a group
of a Connector the caller reads and for a class-only group (a Connector it
cannot read), one group's holders with the next-page cursor, the raw envelope
under --json, the refusals made before any request, and that no verb exists to
change anything. The last group runs the real `main()` dispatcher with a
recording double, so the wiring is proved, not just the module. Each `adjust`
Action Center item prints how many holders need adjustment.
"""
import argparse
import contextlib
import importlib.util
import io
import json
import sys
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest

from relayhall_drift import register, run
import relayhall_actions

CLI_PATH = Path(__file__).with_name('relayhall')
loader = SourceFileLoader('drift_cli', str(CLI_PATH))
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

SID = 'e8ab0000-0000-4000-8000-000000000001'
TASK = 'e8ab0000-0000-4000-8000-000000000002'
GROUP = f'{SID}|model=w-old'

LIST = {
    'success': True,
    'groups': [
        {'key': GROUP, 'concealed': False, 'serviceId': SID, 'connectorName': 'Codex Main', 'address': 'model=w-old',
         'legacyLabel': 'Old W model', 'classes': ['CHOICE_WITHDRAWN'], 'retiredInVersion': 2, 'retiredAt': '2026-12-05T10:00:00.000Z',
         'currentVersion': 2, 'blocksAutoRun': True,
         'counts': {'task': 3, 'projectDefault': 1, 'phaseDefault': 0, 'blueprintDraft': 0, 'total': 4}},
        {'key': 'concealed|UNIT_WITHDRAWN', 'concealed': True, 'classes': ['UNIT_WITHDRAWN'], 'blocksAutoRun': True,
         'counts': {'task': 1, 'projectDefault': 0, 'phaseDefault': 0, 'blueprintDraft': 0, 'total': 1}},
    ],
    'counts': {'groups': 2, 'holders': {'task': 4, 'projectDefault': 1, 'phaseDefault': 0, 'blueprintDraft': 0, 'total': 5}},
    'capped': False,
    'asOf': '2026-12-06T00:00:00.000Z',
}
PAGE = {
    'success': True,
    'group': LIST['groups'][0],
    'items': [{'holder': {'kind': 'task', 'id': TASK, 'role': 'implementer', 'title': 'Port the importer', 'href': f'/tasks/{TASK}'},
               'classes': ['CHOICE_WITHDRAWN'], 'blocksAutoRun': True, 'legacyLabel': 'Old W model', 'heldValue': 'w-old',
               'pinnedVersion': 1, 'currentVersion': 2}],
    'nextCursor': 'MnwxMjM', 'hasMore': True,
}


def parse(*argv):
    parser = argparse.ArgumentParser()
    register(parser.add_subparsers(dest='command'))
    return parser.parse_args(['drift', *argv])


def run_module(*argv, answer=LIST):
    calls = []

    def request(method, path, *rest, **named):
        calls.append((method, path, rest, named))
        return answer

    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        result = run(parse(*argv), request)
    return calls, out.getvalue(), result


def test_one_get_of_the_queue_and_nothing_else():
    calls, _, result = run_module()
    assert calls == [('GET', '/drift', (), {})]
    assert result is LIST
    calls, _, _ = run_module('list', '--connector', SID)
    assert calls == [('GET', f'/services/{SID}/drift', (), {})]


def test_groups_say_the_option_for_a_readable_connector_and_the_class_only_otherwise():
    _, out, _ = run_module()
    assert 'Affected assignments: 2 group(s); Task roles 4, Project defaults 1, Phase defaults 0, Blueprint drafts 0.' in out
    readable = [row for row in out.splitlines() if GROUP in row][0]
    assert 'Codex Main' in readable and '"Old W model"' in readable and 'withdrawn in v2' in readable
    assert 'blocks automatic runs' in readable
    concealed = [row for row in out.splitlines() if 'concealed|UNIT_WITHDRAWN' in row][0]
    assert '(a Connector you cannot read)' in concealed and 'UNIT_WITHDRAWN' in concealed
    assert 'Codex Main' not in concealed and 'model=' not in concealed


def test_one_group_pages_with_the_cursor_the_board_gave():
    calls, out, _ = run_module('--group', GROUP, '--limit', '1', answer=PAGE)
    assert calls == [('GET', f'/drift?group={SID}%7Cmodel%3Dw-old&limit=1', (), {})]
    assert 'Port the importer' in out and 'role implementer' in out and 'held "w-old"' in out and 'pinned v1' in out
    assert f'More: relayhall drift --group {GROUP} --cursor MnwxMjM' in out
    calls, _, _ = run_module('--group', GROUP, '--cursor', 'MnwxMjM', answer=dict(PAGE, hasMore=False, nextCursor=None))
    assert calls == [('GET', f'/drift?group={SID}%7Cmodel%3Dw-old&cursor=MnwxMjM', (), {})]


def test_json_is_the_envelope_the_board_returned():
    _, out, _ = run_module('--json')
    assert json.loads(out) == LIST


@pytest.mark.parametrize('argv', [('--cursor', 'x'), ('--limit', '5'), ('--group', GROUP, '--limit', '0'), ('--group', GROUP, '--limit', '201')])
def test_refusals_are_made_before_any_request(argv):
    calls = []
    with pytest.raises(SystemExit):
        run(parse(*argv), lambda *a, **k: calls.append(a))
    assert calls == []


@pytest.mark.parametrize('verb', ['apply', 'clear', 'repin', 'delete'])
def test_no_verb_changes_anything(verb):
    with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
        parse(verb, GROUP)


def test_nothing_to_adjust_is_said():
    _, out, _ = run_module(answer=dict(LIST, groups=[], counts={'groups': 0, 'holders': {'total': 0}}))
    assert out.strip() == 'No affected assignments you can read.'


def dispatch(monkeypatch, argv, response=LIST):
    calls = []

    def api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        calls.append((method, path, data, headers))
        return response

    monkeypatch.setattr(cli, 'api', api)
    monkeypatch.setattr(sys, 'argv', ['relayhall', *argv])
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        cli.main()
    return calls, out.getvalue()


def test_main_dispatches_drift_as_one_get(monkeypatch):
    calls, out = dispatch(monkeypatch, ['drift'])
    assert calls == [('GET', '/drift', None, None)]
    assert 'Old W model' in out
    calls, out = dispatch(monkeypatch, ['drift', 'list', '--connector', 'codex-main', '--json'])
    assert calls == [('GET', '/services/codex-main/drift', None, None)]
    assert json.loads(out) == LIST


def test_actions_lists_the_adjust_kind_with_its_count():
    item = {'key': f'adjust:{SID}', 'kind': 'adjust', 'seen': False, 'reasons': ['needs-adjustment'], 'since': '2026-12-05T10:00:00.000Z',
            'waitedSeconds': 120, 'readable': True, 'waitingOn': 'caller', 'object': {'type': 'service', 'id': SID, 'title': 'Codex Main'},
            'project': None, 'href': f'/settings/connections?affected={SID}',
            'detail': {'counts': {'task': 4, 'projectDefault': 0, 'phaseDefault': 0, 'blueprintDraft': 0, 'total': 4}}}
    assert 'adjust' in relayhall_actions.KINDS
    parser = argparse.ArgumentParser()
    relayhall_actions.register(parser.add_subparsers(dest='command'))
    args = parser.parse_args(['actions', '--kind', 'adjust'])
    out = io.StringIO()
    answer = {'success': True, 'scope': 'own', 'items': [item], 'counts': {'adjust': 1, 'total': 1, 'unseen': 1}, 'capped': {}}
    with contextlib.redirect_stdout(out):
        relayhall_actions.run(args, lambda *a, **k: answer)
    row = [r for r in out.getvalue().splitlines() if SID in r][0]
    assert '"Codex Main"' in row and '4 to adjust' in row and f'affected={SID}' in row


# ─── OL-4: `relayhall drift remap` (design v0.2 section 6) ──────────────────

PREVIEW = {
    'success': True, 'dryRun': True, 'serviceId': SID, 'address': 'model=w-old', 'action': 'replace', 'currentVersion': 2,
    'previewHash': 'a' * 64, 'applyRequiresLoginSession': True,
    'counts': {'items': 2, 'actionable': 1, 'alreadyAtTarget': 0, 'ineligible': 1},
    'items': [
        {'itemKey': f'task|{TASK}|implementer||', 'holder': {'kind': 'task', 'id': TASK, 'role': 'implementer'}, 'revision': 'r1',
         'eligibility': 'actionable', 'before': {'field': 'model', 'value': 'w-old'}, 'after': {'field': 'model', 'value': 'w-new'},
         'cleared': [{'role': 'implementer', 'field': 'options', 'key': 'tone'}], 'staleRequests': ['x']},
        {'itemKey': 'blueprintDraft|b|verifier|t1|1', 'holder': {'kind': 'blueprintDraft', 'id': 'b', 'role': 'verifier'}, 'revision': 'r2',
         'eligibility': 'ineligible', 'reason': 'not_a_draft', 'before': {'field': 'model', 'value': 'w-old'}, 'cleared': [], 'staleRequests': []},
    ],
}


class RecordingTransport:
    def __init__(self, status=200, answer=None):
        self.calls = []
        self.status = status
        self.answer = answer if answer is not None else dict(PREVIEW, dryRun=False, batchId='batch-1')

    def call(self, method, path, data=None, caller=None, extra_headers=None):
        self.calls.append((method, path, data, extra_headers))
        return self.status, json.dumps(self.answer)


def test_remap_dry_run_is_one_post_with_dry_run_and_prints_the_hash():
    calls, out, _ = run_module('remap', '--connector', SID, '--address', 'model=w-old', '--action', 'replace', '--value', 'w-new',
                               '--kind', 'task', '--project', TASK, '--dry-run', answer=PREVIEW)
    assert calls == [('POST', f'/services/{SID}/drift/remap?dryRun=true',
                      ({'address': 'model=w-old', 'action': 'replace', 'target': {'value': 'w-new'},
                        'filters': {'projectId': TASK, 'holderKinds': ['task']}},), {})]
    assert 'Remap preview' in out and 'not_a_draft' in out and 'clears implementer.options.tone' in out
    assert f'previewHash {"a" * 64}' in out
    assert '1 pending request(s) go stale' in out


def test_remap_apply_goes_through_the_login_session_transport_with_the_key_and_the_hash():
    transport = RecordingTransport()
    asked = []

    def transport_for(act):
        asked.append(act)
        return transport
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        run(parse('remap', '--connector', SID, '--address', 'model=w-old', '--action', 'clear', '--expect', 'b' * 64,
                  '--idempotency-key', 'ol4-cli-key-0123456789'), lambda *a, **k: pytest.fail('the bearer path is never used to apply'),
            transport_for)
    assert asked == [True]
    assert transport.calls == [('POST', f'/services/{SID}/drift/remap',
                                {'address': 'model=w-old', 'action': 'clear', 'expectedPreviewHash': 'b' * 64},
                                {'Idempotency-Key': 'ol4-cli-key-0123456789'})]
    assert 'Remap applied (batch batch-1)' in out.getvalue()
    assert 'Idempotency-Key ol4-cli-key-0123456789' in out.getvalue()


def test_remap_apply_says_a_stale_preview_wrote_nothing():
    transport = RecordingTransport(status=409, answer={'success': False, 'code': 'REMAP_PREVIEW_STALE', 'message': 'changed'})
    with pytest.raises(SystemExit) as stop:
        run(parse('remap', '--connector', SID, '--address', 'model=w-old', '--action', 'clear', '--expect', 'b' * 64),
            lambda *a, **k: None, lambda act: transport)
    assert 'REMAP_PREVIEW_STALE' in str(stop.value) and 'Nothing was written' in str(stop.value)
    key = transport.calls[0][3]['Idempotency-Key']
    assert key.startswith('remap-') and len(key) >= 16


def test_remap_apply_with_a_credential_is_refused_before_anything_is_sent(monkeypatch, tmp_path):
    sent = []
    monkeypatch.setenv('RELAYHALL_TOKEN', 'rh_live_k.secret')
    monkeypatch.setattr(cli, 'api', lambda *a, **k: sent.append(a))
    monkeypatch.setattr(sys, 'argv', ['relayhall', 'drift', 'remap', '--connector', SID, '--address', 'model=w-old', '--action', 'clear',
                                      '--expect', 'b' * 64])
    with contextlib.redirect_stderr(io.StringIO()) as err, pytest.raises(SystemExit) as stop:
        cli.main()
    assert stop.value.code == 3
    assert 'login-session act' in err.getvalue()
    assert sent == []


@pytest.mark.parametrize('argv', [
    ('--action', 'replace', '--dry-run'),
    ('--action', 'replace', '--value', 'x', '--unit', 'flow:a', '--dry-run'),
    ('--action', 'clear', '--value', 'x', '--dry-run'),
    ('--action', 'replace', '--value', 'x', '--carry-input', 'k', '--dry-run'),
    ('--action', 'clear', '--dry-run', '--idempotency-key', 'k' * 20),
])
def test_remap_refusals_are_made_before_any_request(argv):
    calls = []
    with pytest.raises(SystemExit):
        run(parse('remap', '--connector', SID, '--address', 'model=w-old', *argv), lambda *a, **k: calls.append(a), lambda act: calls.append(act))
    assert calls == []


@pytest.mark.parametrize('argv', [
    ('--connector', SID, '--address', 'model=w-old', '--action', 'clear'),  # neither --dry-run nor --expect
    ('--connector', SID, '--address', 'model=w-old', '--action', 'clear', '--dry-run', '--expect', 'x'),
    ('--connector', SID, '--address', 'model=w-old', '--action', 'move', '--dry-run'),
])
def test_remap_needs_exactly_one_mode_and_a_known_action(argv):
    with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit):
        parse('remap', *argv)
