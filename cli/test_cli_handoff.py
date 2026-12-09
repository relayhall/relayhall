"""The CLI step-up hand-off client (CLI step-up design sections 4-6, 9.1, 10; slice CS-4).

What these pin, each against a recording board double that answers the shipped
`/auth/cli-handoffs` contract (start, status, exchange) and the act routes:
  - the loopback listener: exactly http + 127.0.0.1 or [::1] + an explicit port
    + /relayhall-cli/callback, and a callback is accepted only with exactly
    `code` and `handoff` for THIS hand-off (the shape the confirmation page
    renders, nothing wider);
  - the typed-back fallback (`--no-browser`): no redirect is sent, the typed
    code is normalised and checked, three bad codes stop with nothing exchanged;
  - fail closed: a refused start, a closed hand-off, a refused exchange, an
    exchange answering another request or another body, a foreign URL, a
    pairing phrase that is not this hand-off's: nothing is performed;
  - each act is performed ONCE with the act session, finalBody verbatim plus
    the step-up; a lost answer is never re-sent;
  - bulk revoke sends exactly the ids it asked for, and refuses an exchange
    whose final body carries another set;
  - registration sends the browser's fingerprint confirmation only through
    finalBody, never at start;
  - the CLI never reads RELAYHALL_PASSWORD, `relayhall login` prompts at a
    terminal only, and token.json is written 0600;
  - the four planes (E537): each act registry row has its CLI verb, its REST
    route, its dashboard renderer, and no MCP tool (stated omission).
"""
import base64
import hashlib
import importlib.util
import io
import json
import os
import re
import stat
import sys
import threading
import urllib.request
from contextlib import redirect_stderr, redirect_stdout
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest

HERE = Path(__file__).parent
ROOT = HERE.parent
CLI_PATH = HERE / 'relayhall'
sys.path.insert(0, str(HERE))
import relayhall_handoff as handoff  # noqa: E402

loader = SourceFileLoader('relayhall_cli_handoff', str(CLI_PATH))
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

API = 'http://127.0.0.1:3001'
REQUESTER = 'rh_dev_cs4test0001.' + 'a' * 32
HANDOFF_ID = '0b7a5ff6-3c1d-4c21-9a4f-1f1f1f1f1f1f'
GRANT = 'd56e58e1-0000-4000-8000-0000000000a1'
GRANT2 = 'd56e58e1-0000-4000-8000-0000000000a2'
APPROVAL = 'd56e58e1-0000-4000-8000-0000000000b1'
ACCOUNT = '7c0e4a3e-1f2b-4c3d-8e9f-0a1b2c3d4e5f'
LOOPBACK_SHAPE = re.compile(r'^http://(127\.0\.0\.1|\[::1\]):([0-9]{1,5})/relayhall-cli/callback$')


def act_token():
    return 'rhca_' + base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip('=')


class Board:
    """The shipped hand-off contract, recorded. `approve` is what the person's browser does."""

    def __init__(self, act_answer=(200, {'success': True}), start_answer=None, exchange_answer=None,
                 url_origin=None, phrase=None, final_extra=None, final_override=None, browser=True,
                 status_state='pending', typed_code='7K3M9QXZ'):
        self.calls = []
        self.act_answer = act_answer
        self.start_answer = start_answer
        self.exchange_answer = exchange_answer
        self.url_origin = url_origin
        self.phrase = phrase
        self.final_extra = final_extra or {}
        self.final_override = final_override
        self.browser = browser
        self.status_state = status_state
        self.typed_code = typed_code
        self.started = None
        self.code = None
        self.act_tokens = []

    def __call__(self, api_url, method, path, data=None, headers=None):
        self.calls.append((method, path, data, dict(headers or {})))
        assert api_url == API
        if path == '/auth/cli-handoffs' and method == 'POST':
            assert headers['Authorization'] == f'Bearer {REQUESTER}'
            if self.start_answer:
                return self.start_answer[0], json.dumps(self.start_answer[1])
            self.started = data
            origin = self.url_origin or API
            return 201, json.dumps({
                'success': True, 'id': HANDOFF_ID, 'url': f'{origin}/dashboard/cli-handoff/{HANDOFF_ID}',
                'pairingPhrase': self.phrase or handoff.pairing_phrase(HANDOFF_ID, data['codeChallenge']),
                'expiresAt': '2026-11-02T12:05:00.000Z'})
        if path == f'/auth/cli-handoffs/{HANDOFF_ID}/status':
            assert headers[handoff.CODE_VERIFIER_HEADER]
            return 200, json.dumps({'success': True, 'state': self.status_state})
        if path == f'/auth/cli-handoffs/{HANDOFF_ID}/exchange':
            assert headers['Authorization'] == f'Bearer {REQUESTER}'
            if self.exchange_answer:
                return self.exchange_answer[0], json.dumps(self.exchange_answer[1])
            challenge = base64.urlsafe_b64encode(hashlib.sha256(data['codeVerifier'].encode()).digest()).decode().rstrip('=')
            if data['code'] != self.code or challenge != self.started['codeChallenge']:
                return 400, json.dumps({'code': 'HANDOFF_EXCHANGE_REFUSED', 'message': 'The code, the verifier or the hand-off does not match'})
            token = act_token()
            self.act_tokens.append(token)
            kind = 'read' if self.started['act'] == 'approvals.read' else 'act'
            final = None
            if kind == 'act':
                final = self.final_override if self.final_override is not None else {**self.started['body'], **self.final_extra}
            return 200, json.dumps({
                'success': True, 'actToken': token, 'stepUpToken': 'rhsu_' + 'S' * 43 if kind == 'act' else None,
                'finalBody': final, 'expiresAt': '2026-11-02T12:02:00.000Z',
                'method': self.started.get('method', 'GET'), 'route': self.started.get('route', '/approvals'), 'kind': kind})
        # anything else is the act (or a read) itself
        if self.act_answer is None:
            return None, json.dumps({'code': 'TRANSPORT_ERROR', 'message': 'Transport error'})
        return self.act_answer[0], json.dumps(self.act_answer[1])

    def approve_in_browser(self, url):
        """The confirmation page: the person approves; her browser follows the loopback redirect."""
        assert url == f'{API}/dashboard/cli-handoff/{HANDOFF_ID}'
        if not self.browser:
            return
        redirect = self.started['redirectUri']
        self.code = base64.urlsafe_b64encode(os.urandom(32)).decode().rstrip('=')

        def follow():
            target = f'{redirect}?code={self.code}&handoff={HANDOFF_ID}'
            with urllib.request.urlopen(target, timeout=10) as response:
                assert response.status == 200

        thread = threading.Thread(target=follow, daemon=True)
        thread.start()

    def type_code(self, prompt):
        self.code = self.typed_code
        return self.typed_code.lower()[:4] + '-' + self.typed_code.lower()[4:] + '\n'

    def acts(self):
        return [c for c in self.calls if not c[1].startswith('/auth/cli-handoffs')]


@pytest.fixture
def board(monkeypatch):
    holder = {}

    def install(**options):
        b = Board(**options)
        holder['board'] = b
        monkeypatch.setattr(handoff, 'STATUS_POLL_SECONDS', 0.2)
        # A wait that would never end fails fast instead of hanging the suite.
        monkeypatch.setattr(handoff, 'APPROVAL_WINDOW_SECONDS', 4)
        monkeypatch.setattr(handoff, 'CODE_GRACE_SECONDS', 0)

        def client():
            return handoff.HandoffClient(API, cli.get_token(), client_version='test', http=b, open_browser=b.approve_in_browser,
                                         read_code=b.type_code)
        monkeypatch.setattr(cli, '_handoff_client', client)
        return b
    return install


def run(monkeypatch, *argv, token=REQUESTER):
    monkeypatch.setattr(cli, 'get_token', lambda: token)
    monkeypatch.setattr(cli, 'get_api_url', lambda: API)
    monkeypatch.setattr(sys, 'argv', ['relayhall', *argv])
    out, err = io.StringIO(), io.StringIO()
    code = 0
    with redirect_stdout(out), redirect_stderr(err):
        try:
            cli.main()
        except SystemExit as exit_:
            code = exit_.code
    return code or 0, out.getvalue(), err.getvalue()


# ── the loopback shape ─────────────────────────────────────────────────────

def test_the_loopback_redirect_is_exactly_the_shape_the_page_renders():
    assert handoff.loopback_redirect_uri('127.0.0.1', 41234) == 'http://127.0.0.1:41234/relayhall-cli/callback'
    assert handoff.loopback_redirect_uri('::1', 41234) == 'http://[::1]:41234/relayhall-cli/callback'
    for host, port in (('localhost', 41234), ('0.0.0.0', 41234), ('127.0.0.1', 0), ('127.0.0.1', 70000), ('127.0.0.1', True)):
        with pytest.raises(ValueError):
            handoff.loopback_redirect_uri(host, port)


def test_the_listener_binds_loopback_on_the_port_it_names():
    listener = handoff.LoopbackListener()
    try:
        assert LOOPBACK_SHAPE.fullmatch(listener.redirect_uri)
        assert listener.server.server_address[0] in ('127.0.0.1', '::1')
        assert int(LOOPBACK_SHAPE.fullmatch(listener.redirect_uri).group(2)) == listener.port
    finally:
        listener.close()


CODE = 'A' * 43


@pytest.mark.parametrize('path', [
    f'/relayhall-cli/callback?code={CODE}&handoff={HANDOFF_ID}',
    f'/relayhall-cli/callback?handoff={HANDOFF_ID.upper()}&code={CODE}',
])
def test_a_callback_with_exactly_code_and_handoff_for_this_handoff_is_accepted(path):
    assert handoff.callback_code(path, HANDOFF_ID) == CODE


@pytest.mark.parametrize('path', [
    f'/relayhall-cli/callback?code={CODE}',
    f'/relayhall-cli/callback?code={CODE}&handoff={HANDOFF_ID}&state=x',
    f'/relayhall-cli/callback?code={CODE}&code={CODE}&handoff={HANDOFF_ID}',
    f'/relayhall-cli/callback?code={CODE}&handoff=d56e58e1-0000-4000-8000-000000000001',
    f'/relayhall-cli/callback?code=short&handoff={HANDOFF_ID}',
    f'/relayhall-cli/callback/?code={CODE}&handoff={HANDOFF_ID}',
    f'/other?code={CODE}&handoff={HANDOFF_ID}',
    f'/relayhall-cli/callback?code={CODE}&handoff={HANDOFF_ID}#x',
])
def test_any_other_callback_is_refused(path):
    assert handoff.callback_code(path, HANDOFF_ID) is None


def test_the_listener_answers_a_wrong_callback_and_keeps_waiting_for_the_right_one():
    listener = handoff.LoopbackListener()
    listener.expect(HANDOFF_ID)
    statuses = []

    def browse():
        for query in (f'code={CODE}', f'code={CODE}&handoff={HANDOFF_ID}'):
            try:
                with urllib.request.urlopen(f'{listener.redirect_uri}?{query}', timeout=10) as response:
                    statuses.append(response.status)
            except urllib.error.HTTPError as error:
                statuses.append(error.code)
    thread = threading.Thread(target=browse, daemon=True)
    thread.start()
    try:
        assert listener.poll(10) == CODE
    finally:
        thread.join(5)
        listener.close()
    assert statuses == [400, 200]


# ── the round trip, loopback and typed back ────────────────────────────────

def test_grant_remove_round_trip_over_loopback_performs_the_one_act_once(monkeypatch, board):
    b = board(act_answer=(200, {'success': True, 'grant': {'id': GRANT}}))
    code, out, err = run(monkeypatch, 'grant', 'remove', GRANT)
    assert code == 0, err
    start = b.started
    assert start['act'] == 'grant.revoke' and start['method'] == 'DELETE' and start['route'] == f'/grants/{GRANT}'
    assert start['body'] == {} and start['codeChallengeMethod'] == 'S256' and len(start['codeChallenge']) == 43
    assert LOOPBACK_SHAPE.fullmatch(start['redirectUri'])
    acts = b.acts()
    assert len(acts) == 1
    method, path, data, headers = acts[0]
    assert (method, path) == ('DELETE', f'/grants/{GRANT}')
    assert data == {'stepUpToken': 'rhsu_' + 'S' * 43}
    assert headers['Authorization'] == f'Bearer {b.act_tokens[0]}'
    assert f'Revoked grant {GRANT}' in out
    # the act session, the code and the step-up are never printed
    assert b.act_tokens[0] not in out + err and b.code not in out + err and 'rhsu_' not in out + err
    assert handoff.pairing_phrase(HANDOFF_ID, start['codeChallenge']) in err


def test_typed_back_sends_no_redirect_and_normalises_the_code(monkeypatch, board):
    b = board(browser=False)
    code, _, err = run(monkeypatch, 'grant', 'remove', GRANT, '--no-browser')
    assert code == 0, err
    assert 'redirectUri' not in b.started
    exchange = [c for c in b.calls if c[1].endswith('/exchange')][0]
    assert exchange[2]['code'] == '7K3M9QXZ'
    assert handoff.TYPED_BACK_WARNING in err
    assert len(b.acts()) == 1


def test_typed_back_refuses_codes_that_are_not_codes_and_exchanges_nothing(monkeypatch, board):
    b = board(browser=False)
    tries = []

    def bad(prompt):
        tries.append(prompt)
        return 'IL0U-1234\n'
    monkeypatch.setattr(cli, '_handoff_client', lambda: handoff.HandoffClient(API, cli.get_token(), http=b, read_code=bad))
    code, _, err = run(monkeypatch, 'grant', 'remove', GRANT, '--no-browser')
    assert code == 2
    assert len(tries) == 3
    assert not [c for c in b.calls if c[1].endswith('/exchange')] and b.acts() == []


# ── fail closed ────────────────────────────────────────────────────────────

def test_a_non_rh_credential_asks_for_nothing(monkeypatch, board):
    b = board()
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve', token='eyJhbGciOi.jwt.value')
    assert code == 3 and 'HANDOFF_REQUESTER_REQUIRED' in err
    assert b.calls == []


def test_a_refused_start_performs_nothing(monkeypatch, board):
    b = board(start_answer=(403, {'code': 'HANDOFF_REQUESTER_NOT_ENABLED', 'message': 'Only a Connector credential its Account enabled'}))
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve')
    assert code == 3 and 'HANDOFF_REQUESTER_NOT_ENABLED' in err
    assert [c[1] for c in b.calls] == ['/auth/cli-handoffs']


def test_a_closed_handoff_stops_the_wait_and_exchanges_nothing(monkeypatch, board):
    b = board(browser=False, status_state='closed')
    b.browser = False
    monkeypatch.setattr(cli, '_handoff_client', lambda: handoff.HandoffClient(
        API, cli.get_token(), http=b, open_browser=lambda url: None))
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'deny', '--reason', 'not now')
    assert code == 3 and 'HANDOFF_CLOSED' in err
    assert not [c for c in b.calls if c[1].endswith('/exchange')] and b.acts() == []


@pytest.mark.parametrize('status_code,refusal_code,exit_code', [
    (400, 'HANDOFF_STATUS_REFUSED', 6),
    (401, 'UNAUTHORIZED', 3),
    (403, 'HANDOFF_REQUESTER_MISMATCH', 3),
    (404, 'NOT_FOUND', 4),
])
def test_terminal_status_refusal_stops_polling_on_first_poll(monkeypatch, board, status_code, refusal_code, exit_code):
    b = board(browser=False)
    polls = 0
    original = b.__call__

    def http_with_terminal_status(api_url, method, path, data=None, headers=None):
        nonlocal polls
        if path == f'/auth/cli-handoffs/{HANDOFF_ID}/status':
            polls += 1
            return status_code, json.dumps({'code': refusal_code, 'message': 'terminal status failure'})
        return original(api_url, method, path, data, headers)

    monkeypatch.setattr(cli, '_handoff_client', lambda: handoff.HandoffClient(
        API, cli.get_token(), http=http_with_terminal_status, open_browser=lambda url: None))
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'deny', '--reason', 'not now')
    assert code == exit_code and refusal_code in err
    assert polls == 1
    assert not [c for c in b.calls if c[1].endswith('/exchange')] and b.acts() == []


@pytest.mark.parametrize('transient_status', [None, 429, 500, 503])
def test_transient_status_errors_keep_polling_until_callback(monkeypatch, board, transient_status):
    b = board(browser=True)
    original = b.__call__
    polls = 0
    delayed_url = None

    def http_with_transient_status(api_url, method, path, data=None, headers=None):
        nonlocal polls
        if path == f'/auth/cli-handoffs/{HANDOFF_ID}/status':
            polls += 1
            if polls == 1:
                return transient_status, '' if transient_status is None else json.dumps({'message': 'try again'})
            if polls == 2 and delayed_url is not None:
                b.approve_in_browser(delayed_url)
            return 200, json.dumps({'success': True, 'state': 'pending'})
        return original(api_url, method, path, data, headers)

    def capture_browser(url):
        nonlocal delayed_url
        delayed_url = url

    monkeypatch.setattr(cli, '_handoff_client', lambda: handoff.HandoffClient(
        API, cli.get_token(), http=http_with_transient_status, open_browser=capture_browser))
    code, _, err = run(monkeypatch, 'grant', 'remove', GRANT)
    assert code == 0, err
    assert polls >= 2
    assert len(b.acts()) == 1


def test_a_refused_exchange_performs_nothing(monkeypatch, board):
    b = board(exchange_answer=(400, {'code': 'HANDOFF_EXCHANGE_REFUSED', 'message': 'does not match'}))
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve')
    assert code == 6 and 'HANDOFF_EXCHANGE_REFUSED' in err
    assert b.acts() == []


def test_an_exchange_for_another_route_performs_nothing(monkeypatch, board):
    b = board()
    original = b.__call__

    def other_route(api_url, method, path, data=None, headers=None):
        status, text = original(api_url, method, path, data, headers)
        if path.endswith('/exchange') and status == 200:
            body = json.loads(text)
            body['route'] = f'/approvals/{GRANT}/approve'
            text = json.dumps(body)
        return status, text
    monkeypatch.setattr(cli, '_handoff_client', lambda: handoff.HandoffClient(API, cli.get_token(), http=other_route, open_browser=b.approve_in_browser))
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve')
    assert code == 7 and 'nothing was sent' in err
    assert b.acts() == []


def test_a_foreign_url_is_neither_opened_nor_printed(monkeypatch, board):
    b = board(url_origin='https://elsewhere.example')
    opened = []
    monkeypatch.setattr(cli, '_handoff_client', lambda: handoff.HandoffClient(API, cli.get_token(), http=b, open_browser=opened.append))
    code, out, err = run(monkeypatch, 'grant', 'remove', GRANT)
    assert code == 3 and handoff.HANDOFF_URL_FOREIGN in err
    assert opened == [] and 'elsewhere' not in out + err
    assert not [c for c in b.calls if c[1].endswith('/exchange')] and b.acts() == []


def test_a_pairing_phrase_that_is_not_this_handoffs_is_refused(monkeypatch, board):
    b = board(phrase='baba-baba-baba')
    opened = []
    monkeypatch.setattr(cli, '_handoff_client', lambda: handoff.HandoffClient(API, cli.get_token(), http=b, open_browser=opened.append))
    code, _, err = run(monkeypatch, 'grant', 'remove', GRANT)
    assert code == 7 and opened == [] and b.acts() == []


def test_a_lost_answer_is_never_sent_again(monkeypatch, board):
    b = board(act_answer=None, status_state='used')
    code, _, err = run(monkeypatch, 'grant', 'remove', GRANT)
    assert code == 7
    assert len(b.acts()) == 1
    assert 'never sent again' in err and f'relayhall handoff status {HANDOFF_ID}' in err


def test_a_used_act_session_is_spent_in_the_client_too(monkeypatch):
    b = Board()
    client = handoff.HandoffClient(API, REQUESTER, http=b, open_browser=b.approve_in_browser)
    session = client.obtain('grant.revoke', 'DELETE', f'/grants/{GRANT}', {})
    session.perform()
    with pytest.raises(handoff.HandoffFailure):
        session.perform()
    assert len(b.acts()) == 1


# ── the decide paths ───────────────────────────────────────────────────────

def test_decide_approve_sends_the_drawer_fields_it_was_given(monkeypatch, board, tmp_path):
    change = tmp_path / 'change.json'
    change.write_text(json.dumps({'verb': 'read'}), encoding='utf-8')
    b = board()
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve', '--change-file', str(change),
                       '--lifetime', 'until-date', '--revert-at', '2026-12-01T00:00:00Z')
    assert code == 0, err
    assert b.started['act'] == 'approval.approve'
    assert (b.started['method'], b.started['route']) == ('POST', f'/approvals/{APPROVAL}/approve')
    assert b.started['body'] == {'editedChange': {'verb': 'read'}, 'lifetime': {'choice': 'until-date', 'revertAt': '2026-12-01T00:00:00Z'}}
    act = b.acts()[0]
    assert act[:2] == ('POST', f'/approvals/{APPROVAL}/approve')
    assert act[2] == {**b.started['body'], 'stepUpToken': 'rhsu_' + 'S' * 43}


def test_decide_deny_carries_the_reason_only(monkeypatch, board):
    b = board()
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'deny', '--reason', 'Not for this phase')
    assert code == 0, err
    assert b.started['act'] == 'approval.deny' and b.started['body'] == {'reason': 'Not for this phase'}


EDIT_VALUES = {
    'editedScopes': ['tasks:read'],
    'editedRules': [{'resourceType': 'task', 'selectorForm': 'exact', 'selectorIds': [GRANT], 'verbs': ['read']}],
    'editedExpiresAt': '2026-12-01T00:00:00.000Z',
    'editedGranteePrincipalId': ACCOUNT,
    'editedKind': 'grant',
    'editedTransport': 'mcp',
    'editedTargetPrincipalId': ACCOUNT,
    'lifetime': {'choice': 'until-date', 'revertAt': '2026-12-01T00:00:00Z'},
    'editedObject': {'type': 'credential'},
    'editedChange': {'verb': 'read'},
}


def test_the_edits_file_names_exactly_the_boards_approve_fields():
    text = (ROOT / 'backend' / 'src' / 'utils' / 'cliHandoffActs.ts').read_text(encoding='utf-8')
    board = re.search(r'APPROVAL_APPROVE_FIELDS = \[([^\]]*)\]', text).group(1)
    assert sorted(re.findall(r"'([A-Za-z]+)'", board)) == sorted(cli.APPROVAL_APPROVE_FIELDS) == sorted(EDIT_VALUES)


@pytest.mark.parametrize('field', sorted(EDIT_VALUES))
def test_each_drawer_field_reaches_the_final_body_exactly_as_given(monkeypatch, board, tmp_path, field):
    edits = tmp_path / 'edits.json'
    edits.write_text(json.dumps({field: EDIT_VALUES[field]}), encoding='utf-8')
    b = board()
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve', '--edits-file', str(edits))
    assert code == 0, err
    assert b.started['body'] == {field: EDIT_VALUES[field]}
    assert b.acts()[0][2] == {field: EDIT_VALUES[field], 'stepUpToken': 'rhsu_' + 'S' * 43}


def test_all_drawer_fields_together_reach_the_final_body(monkeypatch, board, tmp_path):
    edits = tmp_path / 'edits.json'
    edits.write_text(json.dumps(EDIT_VALUES), encoding='utf-8')
    b = board()
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve', '--edits-file', str(edits))
    assert code == 0, err
    assert b.acts()[0][2] == {**EDIT_VALUES, 'stepUpToken': 'rhsu_' + 'S' * 43}


@pytest.mark.parametrize('edits', [
    {'editedScopes': ['tasks:read'], 'stepUpToken': 'rhsu_x'},
    {'fingerprintConfirmation': {'mode': 'typed'}},
    {'reason': 'not an approve field'},
    {'editedscopes': ['tasks:read']},
])
def test_an_unknown_key_in_the_edits_file_is_refused_and_nothing_is_sent(monkeypatch, board, tmp_path, edits):
    path = tmp_path / 'edits.json'
    path.write_text(json.dumps(edits), encoding='utf-8')
    b = board()
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve', '--edits-file', str(path))
    assert code == 2 and '--edits-file' in err
    assert b.calls == []


@pytest.mark.parametrize('argv', [
    ['approvals', 'decide', APPROVAL, 'approve', '--reason', 'x'],
    ['approvals', 'decide', APPROVAL, 'deny', '--edits-file', 'edits.json'],
    ['approvals', 'decide', APPROVAL, 'deny', '--lifetime', 'keep'],
    ['approvals', 'decide', 'not-a-uuid', 'approve'],
    ['approvals', 'decide', APPROVAL, 'approve', '--password', 'pw'],
])
def test_decide_usage_errors_send_nothing(monkeypatch, board, argv):
    b = board()
    code, _, _ = run(monkeypatch, *argv)
    assert code == 2 and b.calls == []


def test_a_concealed_not_found_from_the_act_is_passed_through(monkeypatch, board):
    b = board(act_answer=(404, {'code': 'APPROVAL_NOT_FOUND', 'message': 'No such approval'}))
    code, _, err = run(monkeypatch, 'approvals', 'decide', APPROVAL, 'approve')
    assert code == 4 and 'APPROVAL_NOT_FOUND' in err


# ── the read hand-off ──────────────────────────────────────────────────────

def test_approvals_list_and_show_read_with_a_read_handoff(monkeypatch, board):
    b = board(act_answer=(200, {'success': True, 'approvals': []}))
    code, out, err = run(monkeypatch, 'approvals', 'list', '--status', 'pending', '--kind', 'change')
    assert code == 0, err
    assert b.started == {**{k: b.started[k] for k in ('codeChallenge', 'redirectUri', 'clientVersion')},
                         'act': 'approvals.read', 'codeChallengeMethod': 'S256'}
    read = b.acts()[0]
    assert read[0] == 'GET' and read[1] == '/approvals?status=pending&kind=change' and read[2] is None
    assert read[3]['Authorization'].startswith('Bearer rhca_')
    b = board(act_answer=(200, {'success': True, 'approval': {'id': APPROVAL}}))
    code, _, err = run(monkeypatch, 'approvals', 'show', APPROVAL)
    assert code == 0, err
    assert b.acts()[0][1] == f'/approvals/{APPROVAL}'


def test_approvals_mine_reads_view_mine_with_a_read_handoff(monkeypatch, board):
    """My requests (card aa3f2a58, design section 3.2): the hand-off verb reads the same view, the same filters."""
    b = board(act_answer=(200, {'success': True, 'view': 'mine', 'approvals': [], 'limit': 50, 'nextCursor': None}))
    code, out, err = run(monkeypatch, 'approvals', 'mine', '--status', 'open', '--filed-by', 'agents', '--json')
    assert code == 0, err
    assert b.started['act'] == 'approvals.read'
    read = b.acts()[0]
    assert read[0] == 'GET' and read[1] == '/approvals?view=mine&status=open&filedBy=agents' and read[2] is None
    assert json.loads(out)['view'] == 'mine'


# ── bulk revoke binds the set ──────────────────────────────────────────────

def test_bulk_revoke_asks_for_and_sends_exactly_the_given_ids(monkeypatch, board):
    b = board(act_answer=(200, {'success': True, 'removed': 2, 'skipped': {}, 'rolledBack': False}))
    code, out, err = run(monkeypatch, 'grant', 'bulk-revoke', GRANT2, GRANT)
    assert code == 0, err
    assert b.started['act'] == 'grant.bulk_revoke' and b.started['route'] == '/grants/bulk-revoke'
    assert b.started['body'] == {'ids': [GRANT2, GRANT], 'dryRun': False}
    assert b.acts()[0][2] == {'ids': [GRANT2, GRANT], 'dryRun': False, 'stepUpToken': 'rhsu_' + 'S' * 43}
    assert 'Revoked 2 of 2' in out


def test_bulk_revoke_refuses_a_final_body_with_another_set(monkeypatch, board):
    b = board(final_override={'ids': [GRANT], 'dryRun': False})
    code, _, err = run(monkeypatch, 'grant', 'bulk-revoke', GRANT2, GRANT)
    assert code == 7 and b.acts() == []


@pytest.mark.parametrize('ids', [[GRANT, GRANT], ['not-a-uuid'], [GRANT.upper(), GRANT]])
def test_bulk_revoke_usage_errors_send_nothing(monkeypatch, board, ids):
    b = board()
    code, _, _ = run(monkeypatch, 'grant', 'bulk-revoke', *ids)
    assert code == 2 and b.calls == []


# ── knowledge source registration (E549, design 6.4) ───────────────────────

def test_register_sends_the_browser_confirmation_only_through_final_body(monkeypatch, board, tmp_path):
    bundle = {'schema': 'rh.knowledge-source.registration/1', 'name': 'Notes', 'certificateSha256': 'ab' * 32}
    path = tmp_path / 'bundle.json'
    path.write_text(json.dumps(bundle), encoding='utf-8')
    b = board(final_extra={'confirmedFingerprint': 'ab' * 32, 'confirmation': 'typed'})
    code, _, err = run(monkeypatch, 'knowledge', 'source', 'register', '--bundle-file', str(path), '--slug', 'notes',
                       '--allowed-network', '203.0.113.0/24')
    assert code == 0, err
    assert b.started['act'] == 'knowledge.source.register' and b.started['route'] == '/knowledge-source-registrations'
    assert b.started['body'] == {'bundle': bundle, 'slug': 'notes', 'allowedNetworks': ['203.0.113.0/24']}
    assert b.acts()[0][2] == {'bundle': bundle, 'slug': 'notes', 'allowedNetworks': ['203.0.113.0/24'],
                              'confirmedFingerprint': 'ab' * 32, 'confirmation': 'typed', 'stepUpToken': 'rhsu_' + 'S' * 43}


def test_register_refuses_a_final_body_with_any_other_addition(monkeypatch, board, tmp_path):
    path = tmp_path / 'bundle.json'
    path.write_text(json.dumps({'certificateSha256': 'ab' * 32}), encoding='utf-8')
    b = board(final_extra={'confirmation': 'typed', 'confirmedFingerprint': 'ab' * 32, 'slug': 'other'})
    code, _, _ = run(monkeypatch, 'knowledge', 'source', 'register', '--bundle-file', str(path))
    assert code == 7 and b.acts() == []


def test_only_registration_admits_browser_fields_in_final_body(monkeypatch, board):
    b = board(final_extra={'confirmation': 'checked'})
    code, _, _ = run(monkeypatch, 'grant', 'remove', GRANT)
    assert code == 7 and b.acts() == []


# ── shared writers through the hand-off (ruling R8) ────────────────────────

REASON = 'Writes the organisation runbooks for everyone.'


@pytest.mark.parametrize('verb,act,route', [
    ('add', 'knowledge.shared-writer.add', '/knowledge-shared-writers'),
    ('remove', 'knowledge.shared-writer.remove', '/knowledge-shared-writers/remove'),
])
def test_shared_writer_changes_go_through_the_handoff_with_a_retry_key(monkeypatch, board, verb, act, route):
    b = board(act_answer=(200, {'success': True, 'before': [], 'after': [ACCOUNT]}))
    code, out, err = run(monkeypatch, 'shared-writers', verb, ACCOUNT, '--reason', REASON)
    assert code == 0, err
    assert (b.started['act'], b.started['route']) == (act, route)
    assert b.started['body'] == {'accountId': ACCOUNT, 'reason': REASON}
    performed = b.acts()[0]
    assert performed[3].get('Idempotency-Key') and performed[3]['Authorization'].startswith('Bearer rhca_')
    assert not [c for c in b.calls if c[1] == '/auth/step-up']


def test_shared_writers_take_no_password_flag(monkeypatch, board):
    b = board()
    code, _, _ = run(monkeypatch, 'shared-writers', 'add', ACCOUNT, '--reason', REASON, '--password', 'pw')
    assert code == 2 and b.calls == []


# ── handoff status (design 6.5) ────────────────────────────────────────────

def test_handoff_status_asks_for_the_verifier_and_sends_it_as_the_header(monkeypatch, board):
    b = board(status_state='used')
    monkeypatch.setattr('getpass.getpass', lambda prompt='': 'v' * 64)
    code, out, err = run(monkeypatch, 'handoff', 'status', HANDOFF_ID)
    assert code == 0, err
    assert b.calls[0][3][handoff.CODE_VERIFIER_HEADER] == 'v' * 64
    assert f'Hand-off {HANDOFF_ID}: used' in out


# ── RFC 8785 and the pairing phrase agree with the board ───────────────────
# The vectors were produced by the board's own utils/jcs.ts and pairingPhraseFor.

def test_canonical_json_matches_the_boards_vectors():
    weird = {'b': 1, 'a': [True, False, None], 'c': 'x"\\\n\u0001é😀', 'é': 1, 'z\U0001F600': 2, 'דּ': 3}
    assert hashlib.sha256(handoff.canonical_json(weird).encode()).hexdigest() == \
        '8ad1f3ebfea8f5e48747bd3a2bb7ba4635a657e6f16ef18075185c5ce80b7d20'
    numbers = {'n': [0, -0.0, 1.5, 1e21, 1e-7, 123456789012, 0.1, 2.5e-10, 1e300]}
    assert handoff.canonical_json(numbers) == '{"n":[0,0,1.5,1e+21,1e-7,123456789012,0.1,2.5e-10,1e+300]}'
    assert handoff.canonical_json({'m': [0.00001, 1e-6, 1e20]}) == '{"m":[0.00001,0.000001,100000000000000000000]}'
    assert handoff.body_digest({'ids': ['0b7a5ff6-3c1d-4c21-9a4f-1f1f1f1f1f1f'], 'dryRun': False}) == '4701027bb8fbe14c'
    assert handoff.body_digest({}) == '44136fa355b3678a'


def test_the_pairing_phrase_matches_the_boards_derivation():
    assert handoff.pairing_phrase('0B7A5FF6-3C1D-4C21-9A4F-1F1F1F1F1F1F', 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM') == 'kara-naro-tabe'
    assert handoff.pairing_phrase('d56e58e1-0000-4000-8000-000000000001', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ') == 'zena-kobe-nare'


def test_pkce_is_s256_of_a_fresh_verifier():
    verifier, challenge = handoff.new_pkce()
    assert re.fullmatch(r'[A-Za-z0-9_-]{43,128}', verifier) and re.fullmatch(r'[A-Za-z0-9_-]{43}', challenge)
    assert challenge == base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    assert handoff.new_pkce()[0] != verifier


@pytest.mark.parametrize('url,ok', [
    (f'{API}/dashboard/cli-handoff/x', True),
    ('http://127.0.0.1:3001/x', True),
    ('http://localhost:3001/x', False),
    ('https://127.0.0.1:3001/x', False),
    ('http://127.0.0.1:3002/x', False),
    ('http://user@127.0.0.1:3001/x', False),
    ('javascript:alert(1)', False),
    (None, False),
])
def test_same_origin_is_exact(url, ok):
    assert handoff.same_origin(url, API) is ok


# ── RELAYHALL_PASSWORD is never read (design C9, ruling R8) ────────────────

PASSWORD_ENV = 'RELAYHALL_PASSWORD'


def test_no_cli_source_reads_the_password_variable():
    sources = [CLI_PATH, *sorted(HERE.glob('relayhall_*.py'))]
    for source in sources:
        text = source.read_text(encoding='utf-8')
        assert not re.search(r'(environ|getenv)[^\n]*' + PASSWORD_ENV, text), source.name


class RecordingEnviron(dict):
    def __init__(self, base):
        super().__init__(base)
        self.asked = []

    def get(self, key, default=None):
        self.asked.append(key)
        return super().get(key, default)

    def __getitem__(self, key):
        self.asked.append(key)
        return super().__getitem__(key)

    def __contains__(self, key):
        self.asked.append(key)
        return super().__contains__(key)


def test_get_token_never_reads_the_password_variable_and_logs_nobody_in(monkeypatch, tmp_path):
    environ = RecordingEnviron({k: v for k, v in os.environ.items() if not k.startswith('RELAYHALL_')})
    environ[PASSWORD_ENV] = 'sentinel-not-a-password'
    monkeypatch.setattr(cli.os, 'environ', environ)
    monkeypatch.setattr(cli, '_CLI_TOKEN', None)
    monkeypatch.setattr(cli, 'TOKEN_FILE', str(tmp_path / 'token.json'))
    monkeypatch.setattr(cli, 'CONFIG_FILE', str(tmp_path / 'config.json'))
    monkeypatch.setattr(cli, '_login_with_password', lambda password: pytest.fail('a login was attempted'))
    with pytest.raises(SystemExit) as exit_:
        cli.get_token()
    assert exit_.value.code == 1
    assert PASSWORD_ENV not in environ.asked


def test_login_prompts_at_a_terminal_only(monkeypatch):
    environ = RecordingEnviron(dict(os.environ))
    environ[PASSWORD_ENV] = 'sentinel-not-a-password'
    monkeypatch.setattr(cli.os, 'environ', environ)
    monkeypatch.setattr(cli, '_login_with_password', lambda password: pytest.fail('a login was attempted'))
    monkeypatch.setattr(sys, 'stdin', io.StringIO('typed\n'))
    code, _, err = run(monkeypatch, 'login')
    assert code == 2 and 'terminal' in err
    assert PASSWORD_ENV not in environ.asked
    code, _, _ = run(monkeypatch, 'login', '--password', 'pw')
    assert code == 2


def test_login_on_a_terminal_uses_the_prompt(monkeypatch):
    seen = []

    class Tty(io.StringIO):
        def isatty(self):
            return True
    monkeypatch.setattr(sys, 'stdin', Tty())
    monkeypatch.setattr('getpass.getpass', lambda prompt='': 'typed-at-the-prompt')
    monkeypatch.setattr(cli, '_login_with_password', lambda password: seen.append(password) or 'jwt')
    code, _, _ = run(monkeypatch, 'login')
    assert code == 0 and seen == ['typed-at-the-prompt']


@pytest.mark.skipif(os.name != 'posix', reason='file modes are POSIX')
def test_the_cached_token_is_written_for_its_owner_only(monkeypatch, tmp_path):
    target = tmp_path / 'conf' / 'token.json'
    monkeypatch.setattr(cli, 'TOKEN_FILE', str(target))

    class Answer:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({'token': 'jwt-value'}).encode()
    monkeypatch.setattr(cli.urllib.request, 'urlopen', lambda req, timeout=10: Answer())
    assert cli._login_with_password('pw') == 'jwt-value'
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert json.loads(target.read_text())['token'] == 'jwt-value'


# ── E645: a password only from a hidden prompt on a terminal ───────────────

HOLD = 'd56e58e1-0000-4000-8000-0000000000c1'
PASSWORD_ARGV = {
    'holds release': ['holds', 'release', HOLD],
    'holds enrol': ['holds', 'enrol'],
    'holds leave': ['holds', 'leave'],
    'approval approve': ['approval', 'approve', APPROVAL],
    'approval deny': ['approval', 'deny', APPROVAL, '--reason', 'not for this run'],
    'login --account': ['login', '--account', 'grace'],
    'login': ['login'],
}


class _Terminal(io.StringIO):
    def isatty(self):
        return True


class Recorder:
    """Every way a verb could reach the board, recorded; answers a step-up and the act."""

    def __init__(self):
        self.calls = []

    def resource_api(self, method, path, data=None, headers=None):
        self.calls.append((method, path, data))
        if path == '/auth/step-up':
            return 200, json.dumps({'success': True, 'stepUpToken': 'rhsu_' + 'P' * 43})
        if path.startswith('/connector-holds/enrolment') and not (data or {}).get('stepUpToken'):
            return 403, json.dumps({'code': 'STEP_UP_REQUIRED', 'stepUp': {'action': 'connector.hold.enrol', 'targetId': ACCOUNT}})
        return 200, json.dumps({'success': True, 'hold': {'release': {}}, 'enrolment': {}, 'credential': {}})

    def http_call(self, api_url, method, path, data=None, headers=None, timeout=30):
        self.calls.append((method, path, data))
        if path == '/auth/session':
            return 200, json.dumps({'success': True, 'expiresAt': '2099-01-01T00:00:00.000Z', 'principal': {'handle': 'grace'}}), \
                {'Set-Cookie': 'relayhall_session=kept-cookie; Path=/'}
        if path == '/auth/step-up':
            return 200, json.dumps({'success': True, 'stepUpToken': 'rhsu_' + 'P' * 43}), {}
        return 200, json.dumps({'success': True}), {}


@pytest.fixture
def recorder(monkeypatch, tmp_path):
    rec = Recorder()
    session = cli._session_verbs()
    monkeypatch.setattr(cli, 'resource_api', rec.resource_api)
    monkeypatch.setattr(cli, '_login_with_password', lambda password: rec.calls.append(('POST', '/auth/login', {'password': password})) or 'jwt')
    monkeypatch.setattr(cli, 'CONFIG_DIR', str(tmp_path))
    for name in ('cmd_login_account', 'cmd_logout'):
        original = getattr(session, name)
        monkeypatch.setattr(session, name, lambda args, api_url, config_dir, caller=None, _f=original: _f(args, api_url, config_dir, caller=rec.http_call))
    monkeypatch.setattr(session.Transport, 'call', lambda self, method, path, data=None, caller=None: rec.http_call(self.api_url, method, path, data)[:2])
    monkeypatch.setattr(session, 'load_session', lambda config_dir, api_url, now=None: {'cookie': 'kept-cookie', 'account': 'grace'})
    monkeypatch.delenv('RELAYHALL_TOKEN', raising=False)
    return rec


@pytest.mark.parametrize('verb', sorted(PASSWORD_ARGV))
def test_each_password_verb_refuses_a_password_argument_and_sends_nothing(monkeypatch, recorder, verb):
    monkeypatch.setattr(sys, 'stdin', _Terminal())
    monkeypatch.setattr('getpass.getpass', lambda prompt='': pytest.fail('the prompt was reached'))
    code, _, err = run(monkeypatch, *PASSWORD_ARGV[verb], '--password', 'typed-as-an-argument', token='eyJ.session.jwt')
    assert code == 2 and 'unrecognized arguments: --password' in err
    assert recorder.calls == []


@pytest.mark.parametrize('verb', sorted(PASSWORD_ARGV))
def test_each_password_verb_asks_at_a_hidden_prompt_on_a_terminal(monkeypatch, recorder, verb):
    prompts = []
    monkeypatch.setattr(sys, 'stdin', _Terminal())
    monkeypatch.setattr('getpass.getpass', lambda prompt='': prompts.append(prompt) or 'typed-at-the-prompt')
    run(monkeypatch, *PASSWORD_ARGV[verb], token='eyJ.session.jwt')
    assert len(prompts) == 1
    assert [data.get('password') for _, path, data in recorder.calls if path in ('/auth/step-up', '/auth/session', '/auth/login')] == ['typed-at-the-prompt']


@pytest.mark.parametrize('verb', sorted(PASSWORD_ARGV))
def test_each_password_verb_without_a_terminal_refuses_and_sends_nothing(monkeypatch, recorder, verb):
    monkeypatch.setattr(sys, 'stdin', io.StringIO('typed-on-a-pipe\n'))
    monkeypatch.setattr('getpass.getpass', lambda prompt='': pytest.fail('the prompt was reached'))
    code, _, err = run(monkeypatch, *PASSWORD_ARGV[verb], token='eyJ.session.jwt')
    assert code == 2 and 'terminal' in err
    assert recorder.calls == []


# ── E644: the verifier is never printed under --json ───────────────────────

@pytest.mark.parametrize('json_flag', [True, False])
def test_the_verifier_is_never_printed_under_json(monkeypatch, board, json_flag):
    b = board(act_answer=None, status_state='used')
    seen = {}
    real = handoff.new_pkce

    def remembered():
        seen['verifier'], challenge = real()
        return seen['verifier'], challenge
    monkeypatch.setattr(handoff, 'new_pkce', remembered)
    code, out, err = run(monkeypatch, 'grant', 'remove', GRANT, *(['--json'] if json_flag else []))
    assert code == 7 and len(b.acts()) == 1
    assert (seen['verifier'] in out + err) is (not json_flag)


# ── E646: approvals and approval name each other ───────────────────────────

@pytest.mark.parametrize('verb,other', [('approvals', 'relayhall approval,'), ('approval', 'relayhall approvals,')])
def test_approvals_and_approval_name_each_other_in_their_help(monkeypatch, verb, other):
    code, out, _ = run(monkeypatch, verb, '--help')
    assert code == 0 and other in ' '.join(out.split())
    code, out, _ = run(monkeypatch, '--help')
    listing = ' '.join(out.split())
    assert 'See also: relayhall approval ' in listing + ' ' and 'See also: relayhall approvals' in listing


# ── the agent-mint session arm left the CLI (N3, R8) ───────────────────────

def test_agent_mint_takes_no_password_and_never_steps_up(monkeypatch):
    calls = []
    monkeypatch.setattr(cli, 'api', lambda method, path, data=None, **kw: calls.append((method, path, data)) or {
        'success': True, 'path': 'approval', 'approval': {'id': APPROVAL}})
    task = '11111111-2222-4333-8444-555555555555'
    code, _, _ = run(monkeypatch, 'agent', 'mint', '--task', task, '--scope', 'tasks:read', '--password', 'pw')
    assert code == 2 and calls == []
    code, _, err = run(monkeypatch, 'agent', 'mint', '--task', task, '--scope', 'tasks:read', token='eyJ.jwt.value')
    assert code == 3 and calls == []
    code, out, err = run(monkeypatch, 'agent', 'mint', '--task', task, '--scope', 'tasks:read')
    assert code == 0, err
    assert calls == [('POST', '/delegation/agent-mints', {'targetTaskId': task, 'requestedScopes': ['tasks:read']})]
    assert APPROVAL in out


# ── four planes (E537): every act registry row ─────────────────────────────

ACTS_TS = ROOT / 'backend' / 'src' / 'utils' / 'cliHandoffActs.ts'
ROUTES_TS = ROOT / 'backend' / 'src' / 'routes' / 'cliHandoffs.ts'
MCP_DIR = ROOT / 'backend' / 'src' / 'mcp'
PAGE_DIR = ROOT / 'frontend' / 'src' / 'components' / 'cliHandoff'
DOCS = ROOT / 'docs' / 'cli.md'


def registry_rows():
    text = ACTS_TS.read_text(encoding='utf-8')
    rows = re.findall(r"name: '([a-z._-]+)', method: '([A-Z]+)', template: '([^']+)'[\s\S]*?renderer: '([a-z-]+)'", text)
    assert len(rows) == 10, rows
    return rows


CLI_VERB_FOR_ROW = {
    'approval.approve': ['approvals', 'decide', APPROVAL, 'approve'],
    'approval.deny': ['approvals', 'decide', APPROVAL, 'deny'],
    'grant.revoke': ['grant', 'remove', GRANT],
    'grant.bulk_revoke': ['grant', 'bulk-revoke', GRANT],
    'knowledge.source.register': ['knowledge', 'source', 'register', '--bundle-file', '{bundle}'],
    'knowledge.shared-writer.add': ['shared-writers', 'add', ACCOUNT, '--reason', REASON],
    'knowledge.shared-writer.remove': ['shared-writers', 'remove', ACCOUNT, '--reason', REASON],
    'knowledge.repository.rebuild': ['knowledge', 'repos', 'rebuild', GRANT],
    'knowledge.repository.attach': ['knowledge', 'repos', 'attach', GRANT, '--target-type', 'group', '--target-id', ACCOUNT],
    'knowledge.repository.unregister': ['knowledge', 'repos', 'unregister', GRANT],
}


@pytest.mark.skipif(not ACTS_TS.exists(), reason='the backend tree is not beside this CLI')
def test_every_registry_row_is_on_the_cli_rest_and_dashboard_and_off_mcp(monkeypatch, board, tmp_path):
    bundle = tmp_path / 'bundle.json'
    bundle.write_text(json.dumps({'certificateSha256': 'ab' * 32}), encoding='utf-8')
    rows = registry_rows()
    assert sorted(name for name, *_ in rows) == sorted(CLI_VERB_FOR_ROW)
    routes = ROUTES_TS.read_text(encoding='utf-8')
    page = '\n'.join(p.read_text(encoding='utf-8') for p in PAGE_DIR.glob('*.ts*') if '.test.' not in p.name)
    mcp = '\n'.join(p.read_text(encoding='utf-8') for p in MCP_DIR.rglob('*.ts'))
    docs = DOCS.read_text(encoding='utf-8')
    for name, method, template, renderer in rows:
        # CLI: the verb asks for exactly this row's method and route
        b = board()
        argv = [arg.replace('{bundle}', str(bundle)) for arg in CLI_VERB_FOR_ROW[name]]
        code, _, err = run(monkeypatch, *argv)
        assert code == 0, (name, err)
        expected = template.replace(':id', APPROVAL if 'approvals' in template else GRANT)
        assert (b.started['act'], b.started['method'], b.started['route']) == (name, method, expected), name
        assert len(b.acts()) == 1 and b.acts()[0][:2] == (method, expected)
        # dashboard: the confirmation page has this row's renderer
        assert f"'{renderer}'" in page, renderer
        # docs carry the verb beside its route
        assert template.replace(':id', '{id}') in docs, template
    # REST: the hand-off routes; MCP: none of them (stated omission, design section 10)
    for path in ("'/'", "'/:id'", "'/:id/approve'", "'/:id/deny'", "'/:id/exchange'", "'/:id/status'"):
        assert path in routes
    assert 'cli-handoffs' not in mcp
    assert 'MCP' in docs and 'hand-off' in docs


@pytest.mark.skipif(not ACTS_TS.exists(), reason='the backend tree is not beside this CLI')
def test_read_handoff_status_and_requester_flag_parity_across_four_planes(monkeypatch, board):
    routes = ROUTES_TS.read_text(encoding='utf-8')
    acts_ts = ACTS_TS.read_text(encoding='utf-8')
    creds_ts = (ROOT / 'backend' / 'src' / 'routes' / 'credentials.ts').read_text(encoding='utf-8')
    page_ts = (PAGE_DIR / 'cliHandoff.ts').read_text(encoding='utf-8')
    target_tsx = (PAGE_DIR / 'CliHandoffTarget.tsx').read_text(encoding='utf-8')
    control_tsx = (ROOT / 'frontend' / 'src' / 'components' / 'connections' / 'CliHandoffRequesterControl.tsx').read_text(encoding='utf-8')
    mcp = '\n'.join(p.read_text(encoding='utf-8') for p in MCP_DIR.rglob('*.ts'))
    cli_src = '\n'.join(p.read_text(encoding='utf-8') for p in (CLI_PATH, HERE / 'relayhall_handoff.py'))
    docs_cli = DOCS.read_text(encoding='utf-8')
    docs_api = (ROOT / 'docs' / 'api.md').read_text(encoding='utf-8')

    # Read hand-off (`approvals.read`): CLI -> REST -> Dashboard renderer -> Docs, off MCP.
    b = board(act_answer=(200, {'success': True, 'approvals': []}))
    code, _, err = run(monkeypatch, 'approvals', 'list')
    assert code == 0, err
    assert b.started['act'] == 'approvals.read'
    assert "READ_HANDOFF_ACT = 'approvals.read'" in acts_ts
    assert "READ_HANDOFF_ACT = 'approvals.read'" in page_ts
    assert "case 'approvals-read':" in target_tsx
    assert "'/:id/status'" in routes and 'GET /approvals' in docs_cli and 'GET /auth/cli-handoffs/{id}/status' in docs_cli
    assert 'approvals.read' not in mcp

    # Requester flag (`POST /credentials/:id/cli-handoff-requester`): REST + Dashboard + docs, off CLI & MCP.
    assert "'/:id/cli-handoff-requester'" in creds_ts
    assert '/cli-handoff-requester' in control_tsx
    assert 'cli-handoff-requester' in docs_api
    assert 'cli-handoff-requester' not in cli_src
    assert 'cli-handoff-requester' not in mcp and 'cli_handoff_requester' not in mcp
