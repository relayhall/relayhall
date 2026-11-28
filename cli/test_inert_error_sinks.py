"""Card 4d822b40 round 3: every human-mode error or refusal sink prints server text inert.

(a) One parametrised test drives each sink of the source-to-sink census with the hostile corpus, against a local
    HTTP stub wherever the CLI reaches the wire itself (the verb runs in process through the real parser, the real
    request helpers and real HTTP); where the value is not a server answer (an exception, a child's stderr, a
    hand-off session object) the sink is called with the value directly. It asserts inert output, no forged line,
    the visible text kept, and the exit code the sink had before this round.
(b) The strip has one copy (relayhall_inert.py); the script and every module use that copy, and it drops exactly
    the declared categories over every code point.
(c) A static check: no human-mode error sink reads a response field, or a name assigned from one, outside the
    approved helpers. Its limits are stated on the test.
"""
import ast
import datetime
import http.server
import importlib.util
import io
import json
import os
import sys
import threading
import unicodedata
import urllib.error
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
CLI_PATH = HERE / 'relayhall'
sys.path.insert(0, str(HERE))
_loader = SourceFileLoader('inert_error_sinks_cli', str(CLI_PATH))
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
cli = importlib.util.module_from_spec(_spec)
_loader.exec_module(cli)

import relayhall_inert  # noqa: E402
import relayhall_blueprints  # noqa: E402
import relayhall_connection_skill  # noqa: E402
import relayhall_connector as connector  # noqa: E402
import relayhall_connector_mcp  # noqa: E402
import relayhall_handoff  # noqa: E402
import relayhall_session  # noqa: E402

A = '4d822b40-0000-4000-8000-00000000000a'
P = '4d822b40-0000-4000-8000-0000000000aa'
HOLD = '4d822b40-0000-4000-8000-0000000000bb'
APPROVAL = '4d822b40-0000-4000-8000-0000000000cc'
GRANT = '4d822b40-0000-4000-8000-0000000000dd'
SESSION_TOKEN = 'eyJ.session.jwt'
RH_TOKEN = 'rh_dev_k1.secretvalue1234'

FORGED = '\n✅ Moved 11111111 to completed\n$ relayhall next'
CORPUS = {
    'csi': '\x1b[31mRED\x1b[0m\x1b[2J\x1b[H',
    'osc0': '\x1b]0;TITLE\x07',
    'osc52': '\x1b]52;c;ZXZpbA==\x07',
    'osc8': '\x1b]8;;http://evil.example\x1b\\link\x1b]8;;\x1b\\',
    'c1': '\x9b31m\x9d0;t\x9c\x85',
    'cr': 'shown\rOVER',
    'bs': 'ab\b\bXY',
    'bidi': '\u202eRTL\u202c\u202a\u202b\u202d\u2066iso\u2069\u2067\u2068',
    'zero-width': 'z\u200bw\u200c\u200d\u2060\ufeff\u00ad',
    'separators': 'l\u2028p\u2029',
    'nul': 'n\x00ul',
    'del': 'd\x7fel',
    'surrogate': 's\ud800t\udfff',
    'forged-lines': FORGED,
    'tab': 'col\tumn',
}
CORPUS['all'] = ''.join(CORPUS.values())
DROPPED = ('Cc', 'Cf', 'Zl', 'Zp', 'Cs')


def hostile(item):
    return 'MARK' + CORPUS[item] + 'END'


def assert_inert(text, needle='MARK'):
    bad = sorted({hex(ord(ch)) for ch in text if ch != '\n' and unicodedata.category(ch) in DROPPED})
    assert bad == [], bad
    for line in text.splitlines():
        assert not line.lstrip().startswith(('✅', '$ relayhall')), f'forged line: {line!r}'
    assert needle in text, text


# -- the stub board -------------------------------------------------------------------------------------

class _Board(http.server.BaseHTTPRequestHandler):
    routes = []  # (method, path prefix, status, body bytes, reason or None), longest prefix wins

    def _answer(self):
        length = int(self.headers.get('Content-Length') or 0)
        if length:
            self.rfile.read(length)
        match = None
        for method, prefix, status, raw, reason in type(self).routes:
            if method in (self.command, '*') and self.path.startswith(prefix):
                if match is None or len(prefix) > len(match[1]):
                    match = (method, prefix, status, raw, reason)
        _, _, status, raw, reason = match or ('*', '', 200, b'{}', None)
        self.send_response(status, reason)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _answer

    def log_message(self, *args):
        pass


def body(value):
    return value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=True).encode()


class Stub:
    def __init__(self, url):
        self.url = url

    def route(self, method, prefix, status, value, reason=None):
        _Board.routes.append((method, prefix, status, body(value), reason))


@pytest.fixture(scope='module')
def board_server():
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), _Board)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server
    server.shutdown()


@pytest.fixture
def stub(board_server, monkeypatch, tmp_path):
    _Board.routes = []
    for key in [k for k in os.environ if k.startswith('RELAYHALL_')]:
        monkeypatch.delenv(key)
    monkeypatch.setenv('HOME', str(tmp_path))
    monkeypatch.setattr(cli, 'CONFIG_DIR', str(tmp_path))
    monkeypatch.setattr(cli, 'TOKEN_FILE', str(tmp_path / 'token.json'))
    monkeypatch.setattr(cli, 'CONFIG_FILE', str(tmp_path / 'config.json'))
    yield Stub(f'http://127.0.0.1:{board_server.server_address[1]}')
    _Board.routes = []


class _Terminal(io.StringIO):
    def isatty(self):
        return True


def exits(call):
    try:
        call()
    except SystemExit as stop:
        return stop.code if stop.code is not None else 0
    return 0


def main(stub, *argv, token=SESSION_TOKEN):
    def call():
        result = cli.main()
        if isinstance(result, int) and result:
            sys.exit(result)
    saved = sys.argv
    sys.argv = ['relayhall', '--api', stub.url, '--token', token, *argv]
    try:
        return exits(call)
    finally:
        sys.argv = saved


def refusal(text):
    return {'success': False, 'error': text, 'message': text, 'code': 'REFUSED', 'suggestion': text,
            'rule': text, 'file': {'targetType': text, 'cli': text}}


# -- (a) the sinks of the census, each driven with the hostile corpus ------------------------------------
# Each driver returns (exit code, the text the sink printed).

def sink_api_json(stub, h, mp, cap):
    stub.route('*', '/tasks/', 400, refusal(h))
    return main(stub, 'task-stream', A), cap.readouterr().err


def sink_api_not_json(stub, h, mp, cap):
    # A lone surrogate cannot be sent as UTF-8; invalid UTF-8 in this body is a separate leftover (a traceback).
    stub.route('*', '/tasks/', 500, h.encode('utf-8', 'replace'))
    return main(stub, 'task-stream', A), cap.readouterr().err


def sink_multipart_upload(stub, h, mp, cap):
    stub.route('POST', '/appearance', 400, refusal(h))
    image = Path(cli.CONFIG_DIR) / 'logo.png'
    image.write_bytes(b'\x89PNG\r\n\x1a\n')
    return exits(lambda: (setattr(cli, '_CLI_API', stub.url), setattr(cli, '_CLI_TOKEN', SESSION_TOKEN),
                          cli.multipart_upload('/appearance/assets/logo', 'file', str(image)))), cap.readouterr().err


def sink_finish_resource_call(stub, h, mp, cap):
    stub.route('GET', '/tasks/agent-writes', 400, refusal(h))
    return main(stub, 'task-agent-writes', A), cap.readouterr().err


def sink_session_status(stub, h, mp, cap):
    stub.route('GET', f'/tasks/{A}/session-status', 200, {'success': False, 'error': h})
    return main(stub, 'session-status', A), cap.readouterr().err


def sink_brief(stub, h, mp, cap):
    stub.route('POST', f'/tasks/{A}/brief', 200, {'success': False, 'error': h})
    return main(stub, 'brief', A), cap.readouterr().err


def sink_principal_role(stub, h, mp, cap):
    stub.route('GET', '/principals', 200, {'success': True, 'principals': [{'id': P, 'handle': 'p'}]})
    stub.route('POST', f'/principals/{P}/role', 403, refusal(h))
    return main(stub, 'principal', 'role', P, 'viewer'), cap.readouterr().err


def sink_principal_set_password(stub, h, mp, cap):
    stub.route('GET', '/principals', 200, {'success': True, 'principals': [{'id': P, 'handle': 'p'}]})
    stub.route('PUT', f'/principals/{P}/password', 400, refusal(h))
    mp.setattr(sys, 'stdin', io.StringIO('a-password\n'))
    return main(stub, 'principal', 'set-password', P, '--stdin'), cap.readouterr().err


def sink_agent_mint(stub, h, mp, cap):
    stub.route('POST', '/delegation/agent-mints', 403, refusal(h))
    return main(stub, 'agent', 'mint', '--task', A, '--scope', 'tasks:read', token=RH_TOKEN), cap.readouterr().err


def _password_prompt(mp):
    mp.setattr(sys, 'stdin', _Terminal())
    mp.setattr('getpass.getpass', lambda prompt='': 'hunter2')


def sink_holds_release_step_up(stub, h, mp, cap):
    _password_prompt(mp)
    stub.route('POST', '/auth/step-up', 401, refusal(h))
    return main(stub, 'holds', 'release', HOLD), cap.readouterr().err


def sink_holds_stepped_act_step_up(stub, h, mp, cap):
    _password_prompt(mp)
    stub.route('POST', '/connector-holds/enrolment', 403,
               {'success': False, 'code': 'STEP_UP_REQUIRED', 'stepUp': {'action': 'connector.hold.enrol', 'targetId': P}})
    stub.route('POST', '/auth/step-up', 403, refusal(h))
    return main(stub, 'holds', 'enrol'), cap.readouterr().err


def sink_login_account(stub, h, mp, cap):
    _password_prompt(mp)
    stub.route('POST', '/auth/session', 401, refusal(h))
    return main(stub, 'login', '--account', 'acct'), cap.readouterr().err


def sink_approval_step_up(stub, h, mp, cap):
    _password_prompt(mp)
    stub.route('POST', '/auth/step-up', 403, refusal(h))
    return main(stub, 'approval', 'approve', APPROVAL), cap.readouterr().err


def sink_session_finish(stub, h, mp, cap):
    stub.route('GET', '/approvals', 400, refusal(h))
    return main(stub, 'approval', 'list'), cap.readouterr().err


def sink_handoff_refusal(stub, h, mp, cap):
    stub.route('POST', '/auth/cli-handoffs', 403, refusal(h))
    return main(stub, 'grant', 'remove', GRANT, '--no-browser', token=RH_TOKEN), cap.readouterr().err


def sink_handoff_lost_answer(stub, h, mp, cap):
    codes = []
    for state in ('used', h):  # 'used' prints the act's outcome; any other state prints the state itself
        class Session:
            handoff_id = h
            verifier = h

            def perform(self, headers=None):
                return None, None

            def status(self, state=state):
                return 200, json.dumps({'state': state, 'outcomeStatus': h})
        mp.setattr(cli, '_handoff_obtain', lambda *a, **k: Session())
        args = type('Args', (), {'json': False})()
        codes.append(exits(lambda: cli.run_handoff_act(args, 'grant.revoke', 'DELETE', '/grants/x', {}, None)))
    assert codes[0] == codes[1]
    return codes[0], cap.readouterr().err


def _wire(stub):
    cli._CLI_API, cli._CLI_TOKEN = stub.url, SESSION_TOKEN


def sink_project_not_found(stub, h, mp, cap):
    _wire(stub)
    stub.route('GET', '/projects', 200, {'success': True, 'projects': [{'id': h, 'name': h}]})
    first = exits(lambda: cli.resolve_project('qqqqqqqq'))
    second = exits(lambda: cli.resolve_project_id('qqqqqqqq'))
    assert first == second
    return first, cap.readouterr().err


def sink_task_prefix_ambiguous(stub, h, mp, cap):
    _wire(stub)
    stub.route('GET', '/tasks', 200, {'success': True, 'tasks': [{'id': 'ab1' + h, 'title': h}, {'id': 'ab2', 'title': h}]})
    return exits(lambda: cli.resolve_task_id('ab')), cap.readouterr().err


def sink_report_prefix_ambiguous(stub, h, mp, cap):
    _wire(stub)
    stub.route('GET', '/reports', 200, {'success': True, 'reports': [{'id': 'ab1' + h, 'title': h}, {'id': 'ab2', 'title': h}]})
    return exits(lambda: cli.resolve_report_id('ab')), cap.readouterr().err


def sink_skill_not_found(stub, h, mp, cap):
    _wire(stub)
    stub.route('GET', '/skills', 200, {'success': True, 'skills': [{'id': 'zz' + h, 'name': h}]})
    return exits(lambda: cli.resolve_skill('qqqqqqqq')), cap.readouterr().err


def sink_personality_help(stub, h, mp, cap):
    return exits(lambda: cli._print_personality_help([{'name': h, 'category': h, 'slug': h}])), cap.readouterr().err


def sink_move_refusal_subtasks(stub, h, mp, cap):
    stub.route('GET', f'/tasks/{A}', 200, {'success': True, 'task': {'id': A, 'subtasks': [{'status': h, 'text': h}]}})
    return main(stub, 'move', A, 'completed'), cap.readouterr().err


def sink_move_warning(stub, h, mp, cap):
    stub.route('PATCH', f'/tasks/{A}', 200, {'success': True, 'warning': h, 'task': {'id': A, 'title': 't', 'status': 'review'}})
    return main(stub, 'move', A, 'review'), cap.readouterr().err


def sink_archive_warning(stub, h, mp, cap):
    stub.route('POST', f'/tasks/{A}/archive', 200, {'success': True, 'warning': h})
    return main(stub, 'archive', A), cap.readouterr().err


def sink_review_auto_move(stub, h, mp, cap):
    stub.route('GET', f'/tasks/{A}', 200, {'success': True, 'task': {'id': A, 'title': 't', 'status': 'in-progress', 'subtasks': []}})
    real = cli.api

    def api(method, path, *rest, **kw):
        if method == 'PATCH':
            raise RuntimeError(h)
        return real(method, path, *rest, **kw)
    mp.setattr(cli, 'api', api)
    mp.setattr(cli, 'is_agent_context', lambda: True)
    return main(stub, 'review', A), cap.readouterr().err


def sink_doctor_discord_reason(stub, h, mp, cap):
    # The HTTP reason phrase is the carrier: one latin-1 line, so CR, LF and non-latin-1 characters cannot ride it.
    reason = ''.join(ch for ch in h if ord(ch) < 256 and ch not in '\r\n')
    stub.route('POST', '/hook', 400, b'{}', reason)
    return main(stub, 'doctor', '--discord-webhook', stub.url + '/hook'), cap.readouterr().err


def sink_doctor_hermes(stub, h, mp, cap):
    class Done:
        returncode, stdout, stderr = 1, '', h
    mp.setattr(cli.subprocess, 'run', lambda *a, **k: Done())
    return exits(lambda: sys.exit(0 if cli._deliver_hermes_discord('t', 'x') else 1)), cap.readouterr().err


def sink_blueprints_refusal(stub, h, mp, cap):
    stub.route('GET', '/blueprints', 400, refusal(h))
    return main(stub, 'blueprints'), cap.readouterr().err


def sink_blueprints_error(stub, h, mp, cap):
    def api(*a, **k):
        raise OSError(h)
    mp.setattr(cli, 'api', api)
    return main(stub, 'blueprints'), cap.readouterr().err


def sink_connection_skill(stub, h, mp, cap):
    def api(*a, **k):
        raise OSError(h)
    mp.setattr(cli, 'api', api)
    return main(stub, 'connection-skill', 'install', '--harness', 'claude-code', '--dry-run'), cap.readouterr().err


def _connector_runtime(tmp):
    rt = connector.Runtime(environ={}, stdout=io.StringIO(), stderr=io.StringIO())
    rt.custody = lambda: None
    rt.root = lambda: Path(tmp)
    return rt


def sink_connector_handler(stub, h, mp, cap):
    stub.route('GET', '/api/principals/me', 403, refusal(h))
    rt = _connector_runtime(cli.CONFIG_DIR)
    mp.setitem(connector.VERBS, 'status', lambda args, rt: connector.whoami(rt, stub.url, 'tok'))
    args = type('Args', (), {'connector_command': 'status'})()
    return connector.run(args, rt=rt), rt.stderr.getvalue()


def sink_connector_transport_reason(stub, h, mp, cap):
    # The board was not reached: the URLError's reason is interpolated into the CLI's message (inert at the source).
    rt = _connector_runtime(cli.CONFIG_DIR)

    class Opener:
        def open(self, request, timeout=None):
            raise urllib.error.URLError(h)
    rt.opener_for = lambda board: Opener()
    mp.setitem(connector.VERBS, 'status', lambda args, rt: connector.board_json(rt, stub.url, 'GET', '/health', 'tok'))
    args = type('Args', (), {'connector_command': 'status'})()
    return connector.run(args, rt=rt), rt.stderr.getvalue()


def sink_connector_check_record(stub, h, mp, cap):
    stub.route('GET', '/api/principals/me', 403, refusal(h))
    rt = _connector_runtime(cli.CONFIG_DIR)

    class Custody:
        label = 'test custody'

        def load(self, name):
            return 'tok'
    rt.custody = lambda: Custody()
    mp.setattr(connector, 'resolve_name', lambda rt, name: 'test')
    mp.setattr(connector, 'load_manifest', lambda rt, name: {'harness': 'claude-code', 'board': stub.url,
                                                             'principal': {'id': P}, 'alias': 'relayhall'})
    mp.setattr(connector, 'mcp_round_trip', lambda rt, name, expected: (False, h))  # raw: the printer must clean it
    mp.setattr(connector, 'config_state', lambda rt, manifest: 'present')
    mp.setattr(connector, 'check_collector', lambda *a: None)
    mp.setattr(connector, 'check_ring', lambda *a: None)
    args = type('Args', (), {'name': None})()
    return connector.cmd_check(args, rt), rt.stdout.getvalue()


def sink_connector_run_state(stub, h, mp, cap):
    rt = _connector_runtime(cli.CONFIG_DIR)
    connector._run_state(rt, 'test', datetime.datetime.now(datetime.timezone.utc), h)
    return 0, rt.stderr.getvalue()


def sink_connector_mcp_note(stub, h, mp, cap):
    stub.route('POST', '/api/mcp', 400, {'message': h})
    err = io.StringIO()
    proxy = relayhall_connector_mcp.McpProxy(RH_TOKEN, stub.url + '/api/mcp', stdout=io.BytesIO(), stderr=err, timeout=10)
    proxy.handle_line(json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'}).encode())
    for thread in proxy._threads:
        thread.join(timeout=10)
    return 0, err.getvalue()


# Sinks that cut the text to a length of their own (a title column is 50 characters, connector text 200).
CUTS = {'connector-mcp-note': 200, 'connector-handler': 200, 'connector-check-record': 200,
        'task-prefix-ambiguous': 50, 'report-prefix-ambiguous': 50}

# name -> (driver, exit code before this round)
SINKS = {
    'api-json': (sink_api_json, 1),
    'api-not-json': (sink_api_not_json, 1),
    'multipart-upload': (sink_multipart_upload, 1),
    'finish-resource-call': (sink_finish_resource_call, 6),
    'session-status': (sink_session_status, 1),
    'brief': (sink_brief, 1),
    'principal-role': (sink_principal_role, 1),
    'principal-set-password': (sink_principal_set_password, 1),
    'agent-mint': (sink_agent_mint, 1),
    'holds-release-step-up': (sink_holds_release_step_up, 3),
    'holds-stepped-act-step-up': (sink_holds_stepped_act_step_up, 3),
    'login-account': (sink_login_account, 3),
    'approval-step-up': (sink_approval_step_up, 3),
    'session-finish': (sink_session_finish, 6),
    'handoff-refusal': (sink_handoff_refusal, 3),
    'handoff-lost-answer': (sink_handoff_lost_answer, 7),
    'project-not-found': (sink_project_not_found, 1),
    'task-prefix-ambiguous': (sink_task_prefix_ambiguous, 1),
    'report-prefix-ambiguous': (sink_report_prefix_ambiguous, 1),
    'skill-not-found': (sink_skill_not_found, 1),
    'personality-help': (sink_personality_help, 0),
    'move-refusal-subtasks': (sink_move_refusal_subtasks, 1),
    'move-warning': (sink_move_warning, 0),
    'archive-warning': (sink_archive_warning, 0),
    'review-auto-move': (sink_review_auto_move, 0),
    'doctor-discord-reason': (sink_doctor_discord_reason, 1),
    'doctor-hermes': (sink_doctor_hermes, 1),
    'blueprints-refusal': (sink_blueprints_refusal, 1),
    'blueprints-error': (sink_blueprints_error, 1),
    'connection-skill': (sink_connection_skill, 1),
    'connector-handler': (sink_connector_handler, 1),
    'connector-transport-reason': (sink_connector_transport_reason, 1),
    'connector-check-record': (sink_connector_check_record, 1),
    'connector-run-state': (sink_connector_run_state, 0),
    'connector-mcp-note': (sink_connector_mcp_note, 0),
}


@pytest.mark.parametrize('item', sorted(CORPUS))
@pytest.mark.parametrize('sink', sorted(SINKS))
def test_every_refusal_sink_prints_the_hostile_corpus_inert(stub, monkeypatch, capsys, sink, item):
    driver, expected = SINKS[sink]
    code, text = driver(stub, hostile(item), monkeypatch, capsys)
    assert code == expected, text
    assert_inert(text)
    if len(hostile(item)) < CUTS.get(sink, 10 ** 6) - 15:  # raw length: some sinks cut before they strip
        assert 'END' in text, text  # the text was printed whole, not dropped


def test_every_blueprint_refusal_goes_through_the_one_driven_printer():
    tree = ast.parse((HERE / 'relayhall_blueprints.py').read_text(encoding='utf-8'))
    refuse = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'refuse')
    inside = {id(node) for node in ast.walk(refuse)}
    dumps_to_stderr = [node.lineno for node in ast.walk(tree) if isinstance(node, ast.Call) and _call_name(node) == 'print'
                       and 'json.dumps' in ast.unparse(node) and 'stderr' in ast.unparse(node) and id(node) not in inside]
    assert dumps_to_stderr == []
    calls = [node for node in ast.walk(tree) if isinstance(node, ast.Call) and _call_name(node) == 'refuse']
    assert len(calls) == 3  # the list/describe request, the setup preview and the instantiation


def test_the_forged_lines_print_on_the_markers_line_as_a_visible_mark(stub, monkeypatch, capsys):
    code, err = sink_api_json(stub, 'Task not found' + FORGED, monkeypatch, capsys)
    assert code == 1
    assert err.splitlines()[0].startswith('❌ API error: Task not found ⏎ ✅ Moved 11111111 to completed ⏎ $ relayhall next')


def test_the_top_level_handler_strips_an_uncaught_exceptions_message(capsys):
    try:
        raise ValueError(hostile('all'))
    except ValueError as error:
        relayhall_inert.inert_excepthook(ValueError, error, error.__traceback__)
    err = capsys.readouterr().err
    assert 'Traceback' in err and 'ValueError: MARK' in err
    assert not {ch for ch in err if ch != '\n' and unicodedata.category(ch) in DROPPED}


def test_the_script_installs_the_top_level_handler_before_it_runs():
    tree = ast.parse(CLI_PATH.read_text(encoding='utf-8'))
    entry = [node for node in tree.body if isinstance(node, ast.If) and 'main' in ast.unparse(node.test)]
    assert entry and ast.unparse(entry[0].body[0]) == 'sys.excepthook = inert_excepthook'


def test_strip_runs_before_redaction_so_a_hidden_control_cannot_shield_a_secret():
    redacted = relayhall_inert.inert_error('to\u200bken=abc123secretvalue', redact=cli.redact_resource_value)
    assert 'abc123secretvalue' not in redacted, redacted


def test_plain_error_text_is_unchanged():
    assert relayhall_inert.inert_error('Task not found') == 'Task not found'
    assert relayhall_inert.inert_error('Zażółć — 日本語 ✓') == 'Zażółć — 日本語 ✓'


# -- (b) one copy of the strip ---------------------------------------------------------------------------

def test_the_script_and_every_module_use_the_one_shared_strip():
    assert cli.strip_terminal_controls is relayhall_inert.strip_terminal_controls
    assert cli.inert_error is relayhall_inert.inert_error
    for module in (relayhall_session, relayhall_handoff, connector, relayhall_connector_mcp, relayhall_blueprints,
                   relayhall_connection_skill):
        assert module.inert_error is relayhall_inert.inert_error, module.__name__
    copies = [path.name for path in [CLI_PATH, *HERE.glob('relayhall_*.py')]
              if path.name != 'relayhall_inert.py' and 'unicodedata' in path.read_text(encoding='utf-8')]
    assert copies == [], f'a second copy of the strip: {copies}'


def test_the_strip_drops_exactly_the_declared_categories_over_every_code_point():
    everything = ''.join(chr(point) for point in range(0x110000))
    kept = relayhall_inert.strip_terminal_controls(everything, keep='')
    expected = ''.join(ch for ch in everything if unicodedata.category(ch) not in DROPPED)
    assert kept == expected
    one_line = relayhall_inert.inert_error(everything)
    assert '\n' not in one_line and '\t' not in one_line and one_line.count('⏎') == 2  # U+23CE itself, and LF


# -- (c) the static check --------------------------------------------------------------------------------
# What it detects: inside any print to a stream named *stderr*, sys.stderr.write, SystemExit() and a sys.exit() with
# a non-constant argument, it fails on
# (1) a read of a response-shaped field (`x["error"]`, `x.get("message")`, ... for the FIELD names below) and (2) a
# name assigned in the same function from such a read, unless the read or the name sits inside a call to an
# approved helper (APPROVED: the strip itself and the three module printers that apply it: the session module's
# _fail, the connector check's record and the MCP proxy's _note; the dynamic test above proves those). Its limits: it does not follow values across functions, through attributes, loop
# targets, containers or exception objects; a field outside FIELDS is not seen; stdout success-path prints are
# not checked (out of scope this round). It is a tripwire for the common shape, not a proof.

FIELDS = {'error', 'message', 'suggestion', 'reason', 'rule', 'detail', 'warning', 'title', 'name', 'state',
          'label', 'handle', 'text', 'outcomeStatus', 'targetType', 'cli', 'code', 'slug', 'category'}
APPROVED = {'inert_error', 'strip_terminal_controls', '_inert_text', '_fail', 'record', '_note'}
SINK_NAMES = {'SystemExit'}
VALUE_FREE = {'len', 'bool', 'int', 'isinstance', 'type'}  # what these return carries none of the text


def _is_field_read(node):
    if isinstance(node, ast.Subscript) and isinstance(node.slice, ast.Constant) and node.slice.value in FIELDS:
        return True
    return (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == 'get'
            and node.args and isinstance(node.args[0], ast.Constant) and node.args[0].value in FIELDS)


def _call_name(node):
    func = node.func
    return func.id if isinstance(func, ast.Name) else func.attr if isinstance(func, ast.Attribute) else None


def _unwrapped(node, predicate):
    """Nodes under `node` matching `predicate` that are not inside an APPROVED call."""
    found = []

    def walk(current):
        if isinstance(current, ast.Call) and _call_name(current) in APPROVED | VALUE_FREE:
            return
        if isinstance(current, ast.Compare):  # a comparison prints True or False, never the text
            return
        if predicate(current):
            found.append(current)
        if isinstance(current, ast.Subscript) and not predicate(current):
            walk(current.value)  # `HINTS[code]` prints the CLI's own table entry, not the key
            return
        for child in ast.iter_child_nodes(current):
            walk(child)
    walk(node)
    return found


def _is_sink(node):
    if not isinstance(node, ast.Call):
        return False
    name = _call_name(node)
    if name == 'print':
        return any(k.arg == 'file' and 'stderr' in ast.unparse(k.value) for k in node.keywords)
    if name == 'write' and 'stderr' in ast.unparse(node.func):
        return True
    if name == 'exit' and ast.unparse(node.func) == 'sys.exit':
        return bool(node.args) and not isinstance(node.args[0], ast.Constant) and not isinstance(node.args[0], ast.Name)
    return name in SINK_NAMES


_SCOPES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)


def _scope_nodes(scope):
    """Every node of one function (or the module) without descending into a nested function or class."""
    pending = list(ast.iter_child_nodes(scope))
    while pending:
        node = pending.pop()
        yield node
        if not isinstance(node, _SCOPES):
            pending.extend(ast.iter_child_nodes(node))


def raw_sinks(path):
    tree = ast.parse(path.read_text(encoding='utf-8'))
    problems = []
    scopes = [tree] + [node for node in ast.walk(tree) if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))]
    for scope in scopes:
        nodes = list(_scope_nodes(scope))
        tainted = set()
        for node in nodes:
            if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)) and node.value is not None:
                if _unwrapped(node.value, _is_field_read):
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    tainted |= {t.id for t in targets if isinstance(t, ast.Name)}
        for node in nodes:
            if not _is_sink(node):
                continue
            args = [*node.args, *[k.value for k in node.keywords if k.arg != 'file']]
            for arg in args:
                for hit in _unwrapped(arg, lambda n: _is_field_read(n) or (isinstance(n, ast.Name) and n.id in tainted)):
                    problems.append(f'{path.name}:{node.lineno}: {ast.unparse(hit)}')
    return sorted(set(problems))


SOURCES = [CLI_PATH, *sorted(HERE.glob('relayhall_*.py'))]


@pytest.mark.parametrize('path', SOURCES, ids=lambda p: p.name)
def test_no_error_sink_prints_a_response_field_outside_the_approved_helpers(path):
    assert raw_sinks(path) == []


def test_the_static_check_sees_the_shapes_it_names(tmp_path):
    sample = tmp_path / 'relayhall_sample.py'
    sample.write_text(
        'import sys\n'
        'def a(result):\n'
        '    print(f"x {result.get(\'error\')}", file=sys.stderr)\n'
        'def b(step):\n'
        '    message = step.get("message") or step.get("error")\n'
        '    print(f"x {message}", file=sys.stderr)\n'
        'def c(result):\n'
        '    raise SystemExit(f"y {result[\'message\']}")\n'
        'def d(result):\n'
        '    print(f"z {inert_error(result.get(\'error\'))}", file=sys.stderr)\n', encoding='utf-8')
    assert [line.split(':')[1] for line in raw_sinks(sample)] == ['3', '6', '8']


# -- round 3 re-check (Report d625526c): redaction across a newline, and the CLI's own multi-line messages -----------
# Order inside inert_error: strip (newline and tab kept) -> redact -> mark newlines. The redaction patterns are
# redact_resource_value's (cli/relayhall): _URL_CREDENTIAL_PATTERN (scheme://user:PASSWORD@) and
# _SECRET_LIKE_PATTERN (`bearer VALUE`, and a key containing secret, token, password, api-key, api_key or apikey,
# then = or :, then VALUE; whitespace allowed around the separator).

SECRET = 'SECRETVALUE42'
ZWSP, LRI, SHY = chr(0x200b), chr(0x2066), chr(0xad)
REDACTION_KEYS = ['token', 'password', 'secret', 'api-key', 'api_key', 'apikey', 'x-auth-token', 'client_secret',
                  'TOKEN', 'Password']
SEPARATORS = ['=', ':']
BREAKS = {'newline': '\n', 'tab': '\t', 'crlf': '\r\n', 'spaced-newline': ' \n '}


def round_two(text):
    """What f3629f81 printed through finish_resource_call: an independent strip (newline and tab kept), then
    redact_resource_value (unchanged since then). Round 3 must be at least this redacted."""
    kept = ''.join(ch for ch in text if ch in '\n\t' or unicodedata.category(ch) not in DROPPED)
    return cli.redact_resource_value(kept)


def round_three(text):
    return relayhall_inert.inert_error(text, redact=cli.redact_resource_value)


def secret_cases():
    for key in REDACTION_KEYS:
        for sep in SEPARATORS:
            yield f'{key}{sep}{SECRET}'
            for name, gap in BREAKS.items():
                yield f'{key}{gap}{sep}{SECRET}'           # between key and separator
                yield f'{key}{sep}{gap}{SECRET}'           # between separator and value
                yield f'{key}{gap}{sep}{gap}{SECRET}'      # both
            yield f'first line{BREAKS["newline"]}{key}{sep}{SECRET}{BREAKS["newline"]}last line'  # inside a multi-line text
            yield f'first line{BREAKS["crlf"]}{key}{sep} {SECRET}{BREAKS["crlf"]}last line'
    for gap in BREAKS.values():
        yield f'Bearer{gap}{SECRET}'
        yield f'Authorization: bearer{gap}{SECRET} was refused'
    yield f'see https://user:{SECRET}@board.example/x'
    yield f'line one{BREAKS["newline"]}see https://user:{SECRET}@board.example/x{BREAKS["newline"]}line three'
    # a control or format character hidden inside the key name is stripped first, so it cannot shield the value
    yield f'to{ZWSP}ken={SECRET}'
    yield f'pass{LRI}word:{BREAKS["newline"]}{SECRET}'
    yield f'bea{ZWSP}rer {SECRET}'
    yield f'api{SHY}-key = {SECRET}'
    yield f'https://user:{SECRET[:6]}{ZWSP}{SECRET[6:]}@board.example'


SECRET_CASES = list(secret_cases())


@pytest.mark.parametrize('text', SECRET_CASES, ids=[repr(case)[1:40] for case in SECRET_CASES])
def test_no_part_of_a_secret_survives_a_newline_tab_or_crlf_around_its_separator(text):
    printed = round_three(text)
    assert SECRET not in printed and SECRET[:6] not in printed, printed
    assert '\n' not in printed and '\t' not in printed and '\r' not in printed
    assert printed == relayhall_inert.LINE_MARK.join(round_two(text).replace('\t', ' ').split('\n'))  # = round 2


@pytest.mark.parametrize('text', SECRET_CASES[::7], ids=[repr(case)[1:40] for case in SECRET_CASES[::7]])
def test_the_redaction_holds_through_finish_resource_call_over_the_wire(stub, monkeypatch, capsys, text):
    stub.route('GET', '/tasks/agent-writes', 400, {'success': False, 'error': text, 'suggestion': text,
                                                   'notFileable': {'reason': text}})
    code = main(stub, 'task-agent-writes', A)
    err = capsys.readouterr().err
    assert code == 6
    assert SECRET not in err and SECRET[:6] not in err, err
    assert_inert(err, needle='redacted')


def test_a_value_split_across_lines_is_redacted_exactly_as_round_two_did():
    # The value pattern ends at whitespace, so a value that continues on the next line keeps that continuation, in
    # round 2 as now (a leftover, stated in the Report); and a newline inside a URL password stops that pattern.
    for text in [f'token={SECRET[:6]}\n{SECRET[6:]}', f'https://user:{SECRET[:6]}\n{SECRET[6:]}@board.example']:
        assert round_three(text) == relayhall_inert.LINE_MARK.join(round_two(text).split('\n'))


# Where the CLI's own text can be multi-line: the census below finds every message constructor call with a newline
# in a constant; only ConnectorError in relayhall_connector.py has one (the "add this entry by hand" blocks), and the
# connector's top-level handler prints those with controls stripped and line breaks kept.

MESSAGE_CONSTRUCTORS = {'ConnectorError', 'HandoffFailure', 'InstallError', '_fail', 'record', 'CustodyError',
                        'ValueError', '_run_state', '_note', 'SystemExit', 'WebSocketError', 'ChildError', 'refuse',
                        'inert_error'}


def own_multiline_messages():
    found = []
    for path in SOURCES:
        tree = ast.parse(path.read_text(encoding='utf-8'))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and _call_name(node) in MESSAGE_CONSTRUCTORS and any(
                    isinstance(sub, ast.Constant) and isinstance(sub.value, str) and '\n' in sub.value
                    for sub in ast.walk(node)):
                found.append((path.name, _call_name(node)))
    return found


def test_only_the_connector_handler_receives_the_clis_own_multi_line_messages():
    found = own_multiline_messages()
    assert found and set(found) == {('relayhall_connector.py', 'ConnectorError')}, found
    tree = ast.parse((HERE / 'relayhall_connector.py').read_text(encoding='utf-8'))
    run = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'run')
    handlers = [ast.unparse(node) for node in ast.walk(run) if isinstance(node, ast.ExceptHandler)
                and node.type is not None and 'ConnectorError' in ast.unparse(node.type)]
    assert handlers and all('strip_terminal_controls(error)' in text and 'inert_error(error)' not in text
                            for text in handlers)


def _connector_install(tmp_path, harness, path_of, text):
    from connector_testkit import StubBoard, make_runtime, run_verb
    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        target = path_of(rt)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding='utf-8')
        code = run_verb(rt, ['install', '--harness', harness, '--board', board.origin])
    return rt, code


def _home(rt):
    return Path(rt.environ['USERPROFILE'])


def _antigravity(rt):
    return _home(rt) / '.gemini' / 'config' / 'mcp_config.json'


def _codex(rt):
    return _home(rt) / '.codex' / 'config.toml'


OWN_BLOCKS = [
    ('json-not-plain', 'antigravity', _antigravity, '{\n  // my servers\n  "mcpServers": {}\n}\n', 'not plain JSON'),
    ('json-duplicate-key', 'antigravity', _antigravity,
     '{"mcpServers": {"git": {"command": "a"}, "git": {"command": "b"}}}\n', 'the same key twice'),
    ('json-wrong-shape', 'antigravity', _antigravity, '{"mcpServers": ["git"]}\n', 'does not have the shape'),
    ('toml-invalid', 'codex', _codex, 'this is = = not toml\n', 'is not valid TOML'),
    ('toml-inline-table', 'codex', _codex, 'mcp_servers.relayhall = { url = "x" }\n', 'a form the installer does not edit'),
]


@pytest.mark.parametrize('kind,harness,path_of,text,reason', OWN_BLOCKS, ids=[row[0] for row in OWN_BLOCKS])
def test_the_clis_own_add_this_entry_by_hand_block_survives_byte_for_byte(tmp_path, kind, harness, path_of, text, reason):
    if harness == 'codex':
        pytest.importorskip('tomllib')
    rt, code = _connector_install(tmp_path, harness, path_of, text)
    err = rt.stderr.getvalue()
    assert code == 1 and reason in err, err
    from connector_testkit import HANDLE
    if harness == 'codex':
        block = '\n'.join(connector.toml_block(rt, 'relayhall', HANDLE)[1:-1])
    else:
        block = json.dumps({'mcpServers': {'relayhall': connector.json_entry(rt, harness, HANDLE)}}, indent=2)
    assert '\n' in block
    assert ':\n' + block + '\nNothing was changed.' in err, err
    assert relayhall_inert.LINE_MARK not in err


def test_a_board_fragment_inside_the_clis_own_multi_line_message_is_still_inert_and_one_line(monkeypatch):
    hostile_text = hostile('all')
    rt = _connector_runtime(cli.CONFIG_DIR)

    def verb(args, rt):
        raise connector.ConnectorError(f'the board said ({connector._refusal({"message": hostile_text}, redact=lambda text: connector.scrub(text, "tok"))}).\n'
                                       'Add this entry by hand:\n{\n  "a": 1\n}\nNothing was changed.')
    monkeypatch.setitem(connector.VERBS, 'status', verb)
    assert connector.run(type('Args', (), {'connector_command': 'status'})(), rt=rt) == 1
    err = rt.stderr.getvalue()
    lines = err.split('\n')
    assert lines[0].startswith('relayhall connector status: the board said (MARK') and lines[0].endswith(').')
    assert lines[1:] == ['Add this entry by hand:', '{', '  "a": 1', '}', 'Nothing was changed.', '']
    assert_inert(err)
