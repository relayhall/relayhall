"""`relayhall action-items`: the read-only Action Center command, by the name the
note erase design gives it (v1.4 section 2.4; owner ruling E537: every plane).

The build's census found the command already shipped as `relayhall actions`
(owner ruling E467): one GET of `/notifications/actions/owner`. `action-items`
is the same parser under a second name, so the two can never drift apart.
These tests pin that the new name is wired through the real `main()`
dispatcher, that it reads exactly one GET and writes nothing, and that a
Decision item for a note erasure waiting on the owner Account is printed
content-free (kind, id, wait and link: never a title, a reason or a ref).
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

from relayhall_actions import ROUTE, register

CLI_PATH = Path(__file__).with_name('relayhall')
loader = SourceFileLoader('action_items_cli', str(CLI_PATH))
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

APPROVAL = 'e5510000-0000-4000-8000-0000000000d4'
REASON_SENTINEL = 'reason-sentinel-never-printed'
REF_SENTINEL = 'note/0123456789abcdef0123456789abcdef'

# The owner queue as the server answers an owner's Connector for an
# administrator-filed note erasure: a Decision item, title null, unreadable.
NOTE_ERASE_ITEM_ANSWER = {
    'success': True,
    'scope': 'owning-account',
    'items': [
        {'key': f'decision:{APPROVAL}', 'kind': 'decision', 'seen': False, 'reasons': [], 'since': '2026-11-09T12:00:00.000Z',
         'waitedSeconds': 125, 'readable': False, 'waitingOn': 'account',
         'object': {'type': 'approval', 'id': APPROVAL, 'title': None}, 'project': None,
         'href': f'/notifications?tab=approvals&approval={APPROVAL}', 'detail': {}},
    ],
    'counts': {'decision': 1, 'verify': 0, 'stuck': 0, 'skill': 0, 'total': 1, 'unseen': 1},
    'capped': {'decision': False, 'verify': False, 'stuck': False, 'skill': False},
    'asOf': '2026-11-09T12:02:05.000Z',
}


def dispatch(monkeypatch, argv, response=NOTE_ERASE_ITEM_ANSWER):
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


def test_action_items_is_one_get_of_the_owner_queue(monkeypatch):
    for argv in (['action-items'], ['action-items', 'list'], ['action-items', '--kind', 'decision']):
        calls, _ = dispatch(monkeypatch, argv)
        assert calls == [('GET', ROUTE, None, None)]
    assert ROUTE == '/notifications/actions/owner'


def test_action_items_and_actions_answer_the_same(monkeypatch):
    _, by_new_name = dispatch(monkeypatch, ['action-items'])
    _, by_old_name = dispatch(monkeypatch, ['actions'])
    assert by_new_name == by_old_name
    _, raw = dispatch(monkeypatch, ['action-items', '--json'])
    assert json.loads(raw) == NOTE_ERASE_ITEM_ANSWER


def test_a_note_erase_decision_item_prints_kind_and_id_only(monkeypatch):
    _, out = dispatch(monkeypatch, ['action-items'])
    assert 'decision' in out and APPROVAL in out
    assert '(not readable by you: kind and id only)' in out
    for sentinel in (REASON_SENTINEL, REF_SENTINEL, 'title'):
        assert sentinel not in out


def test_action_items_offers_no_verb_that_decides_or_marks_seen():
    parser = argparse.ArgumentParser()
    register(parser.add_subparsers(dest='command'))
    for verb in ('decide', 'approve', 'seen'):
        with pytest.raises(SystemExit):
            with contextlib.redirect_stderr(io.StringIO()):
                parser.parse_args(['action-items', verb])
    help_text = io.StringIO()
    with contextlib.redirect_stdout(help_text), pytest.raises(SystemExit):
        parser.parse_args(['--help'])
    assert 'action-items' in help_text.getvalue()
    assert 'read only' in help_text.getvalue()
