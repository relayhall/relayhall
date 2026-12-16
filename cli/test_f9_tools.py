"""Tools Page & Area-Audience Amendment v1.6 CLI tests (relayhall tool ...)."""
import importlib.util
import json
import sys
import unicodedata
import urllib.parse
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).with_name('relayhall')
loader = SourceFileLoader('f9_tools_cli', str(CLI_PATH))
spec = importlib.util.spec_from_loader(loader.name, loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

SVC_ID = 'f9000000-0000-4000-8000-000000000001'
SKILL_ID = 'f9000000-0000-4000-8000-000000000002'
USER_ID = 'f9000000-0000-4000-8000-000000000003'
GRP_ID = 'f9000000-0000-4000-8000-000000000004'

SAMPLE_LIST = {
    'success': True,
    'areas': [
        {'area': 'tasks', 'title': 'Tasks', 'audienceMode': 'everyone', 'allowedForMe': True},
        {'area': 'knowledge', 'title': 'Knowledge', 'audienceMode': 'restricted', 'allowedForMe': False},
    ],
    'builtins': [
        {
            'origin': 'builtin_operation',
            'id': 'relayhall_task_list',
            'name': 'relayhall_task_list',
            'area': 'tasks',
            'humanTitle': 'List Tasks',
            'humanSummary': 'Browse board tasks',
            'humanLongDescription': 'List tasks visible to your account.',
            'permissionLabel': 'Requires tasks:read',
            'cliExample': 'relayhall task list',
            'mcpExample': '{"name":"relayhall_task_list","arguments":{}}',
            'description': 'List board tasks',
            'plane': 'introspection',
            'effect': 'read',
            'requiredScope': 'tasks:read',
            'inputSchema': {'type': 'object', 'properties': {'limit': {'type': 'number'}}},
            'isEnabled': True,
            'linkedSkills': [
                {
                    'linkId': 'lnk-1',
                    'skillId': SKILL_ID,
                    'skillName': 'triage-guide',
                    'relationNote': 'Use before querying',
                    'createdAt': '2026-11-27T00:00:00.000Z',
                }
            ],
        }
    ],
    'connectors': [
        {
            'origin': 'connector_unit',
            'serviceId': SVC_ID,
            'slug': 'sem-prod',
            'name': 'Semaphore Prod',
            'description': 'Deploy automation',
            'status': 'published',
            'visibilityTier': 'unrestricted',
            'currentDescriptorVersion': 3,
            'isEnabled': False,
            'hasSettingsRow': True,
            'ownerPrincipalId': None,
            'revision': 'rev-1',
            'audienceMode': 'restricted',
            'shareCount': 1,
            'units': [
                {
                    'unitRef': 'deploy-web',
                    'kind': 'template',
                    'title': 'Deploy Web',
                    'area': 'projects',
                    'description': 'Runs web deployment playbook',
                    'version': '1.2.0',
                    'tags': ['prod', 'web'],
                    'roles': ['implementer'],
                    'inputs': [{'name': 'env', 'type': 'string', 'required': True}],
                    'schemaOrigin': 'declared',
                    'cliExample': 'relayhall create "Run Deploy Web" --service sem-prod --unit deploy-web',
                    'mcpExample': '{"name":"relayhall_task_create","arguments":{}}',
                    'linkedSkills': [
                        {
                            'linkId': 'lnk-2',
                            'skillId': SKILL_ID,
                            'skillName': 'triage-guide',
                            'relationNote': 'Pre-deploy checks',
                            'createdAt': '2026-11-27T00:00:00.000Z',
                        }
                    ],
                }
            ],
            'legacyListedTools': [
                {'name': 'legacy-hook', 'description': 'Old entry', 'status': 'listed_not_runnable'}
            ],
        }
    ],
}

SAMPLE_GET_UNIT = {
    'success': True,
    'origin': 'connector_unit',
    'connector': SAMPLE_LIST['connectors'][0],
    'unit': SAMPLE_LIST['connectors'][0]['units'][0],
}


def run_cli(monkeypatch, argv, resource=None):
    calls = []

    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data, headers))
        if callable(resource):
            return resource(method, path, data, headers)
        return resource if resource is not None else (200, json.dumps(SAMPLE_LIST))

    monkeypatch.setattr(cli, 'resource_api', resource_api)
    monkeypatch.setattr(sys, 'argv', ['relayhall', *argv])
    code = 0
    try:
        cli.main()
    except SystemExit as exit_:
        code = exit_.code
    return calls, code


def query_of(path):
    return {k: v[0] for k, v in urllib.parse.parse_qs(urllib.parse.urlsplit(path).query).items()}


def test_tool_list_forwards_filters_including_area_and_effect(monkeypatch, capsys):
    calls, code = run_cli(
        monkeypatch,
        [
            'tool', 'list', '--origin', 'connector_unit', '--area', 'projects',
            '--effect', 'read', '--service', 'sem-prod', '--skill', SKILL_ID,
            '--enabled', 'false', '--q', 'deploy',
        ],
    )
    assert code == 0
    assert len(calls) == 1
    method, path, data, headers = calls[0]
    assert method == 'GET'
    assert path.split('?')[0] == '/tools'
    assert query_of(path) == {
        'origin': 'connector_unit',
        'area': 'projects',
        'effect': 'read',
        'service': 'sem-prod',
        'skill': SKILL_ID,
        'enabled': 'false',
        'q': 'deploy',
    }
    out = capsys.readouterr().out
    assert 'Semaphore Prod' in out
    assert 'disabled' in out.lower()
    assert 'deploy-web' in out
    assert 'triage-guide' in out
    assert 'listed, not runnable' in out.lower()
    assert 'List Tasks' in out


def test_tool_list_json_passthrough(monkeypatch, capsys):
    raw = json.dumps(SAMPLE_LIST)
    calls, code = run_cli(monkeypatch, ['tool', 'list', '--json'], resource=(200, raw))
    assert code == 0
    assert calls == [('GET', '/tools', None, None)]
    assert json.loads(capsys.readouterr().out) == SAMPLE_LIST


def test_tool_get_encodes_composite_id_and_renders_examples_and_links(monkeypatch, capsys):
    calls, code = run_cli(
        monkeypatch,
        ['tool', 'get', 'connector:sem-prod:deploy-web'],
        resource=(200, json.dumps(SAMPLE_GET_UNIT)),
    )
    assert code == 0
    assert calls == [('GET', '/tools/connector%3Asem-prod%3Adeploy-web', None, None)]
    out = capsys.readouterr().out
    assert 'Deploy Web' in out
    assert 'deploy-web' in out
    assert 'CLI example:' in out
    assert 'MCP example:' in out
    assert 'triage-guide' in out
    assert 'Pre-deploy checks' in out


def test_tool_get_json_passthrough(monkeypatch, capsys):
    raw = json.dumps(SAMPLE_GET_UNIT)
    calls, code = run_cli(
        monkeypatch,
        ['tool', 'get', 'relayhall_task_list', '--json'],
        resource=(200, raw),
    )
    assert code == 0
    assert calls == [('GET', '/tools/relayhall_task_list', None, None)]
    assert json.loads(capsys.readouterr().out) == SAMPLE_GET_UNIT


def test_tool_area_list_and_set_audience(monkeypatch, capsys):
    calls, code = run_cli(
        monkeypatch,
        ['tool', 'area', 'list'],
        resource=(200, json.dumps({'success': True, 'areas': [{'area': 'knowledge', 'title': 'Knowledge', 'audienceMode': 'restricted', 'allowedForMe': True, 'explanation': 'Knowledge tools'}]})),
    )
    assert code == 0
    assert calls == [('GET', '/tools/areas', None, None)]
    assert 'knowledge' in capsys.readouterr().out

    calls, code = run_cli(
        monkeypatch,
        ['tool', 'area', 'set-audience', 'knowledge', '--mode', 'restricted', '--account', USER_ID, '--group', GRP_ID, '--step-up-token', 'su_123'],
        resource=(200, json.dumps({'success': True, 'area': {'area': 'knowledge', 'audienceMode': 'restricted'}})),
    )
    assert code == 0
    method, path, data, headers = calls[0]
    assert method == 'PUT'
    assert path == '/tools/areas/knowledge/audience'
    assert data == {
        'audienceMode': 'restricted',
        'members': [
            {'subjectType': 'account', 'subjectId': USER_ID},
            {'subjectType': 'group', 'subjectId': GRP_ID},
        ],
    }
    assert headers == {'X-RelayHall-Step-Up': 'su_123'}


def test_tool_shares_and_add_and_enable_disable(monkeypatch, capsys):
    calls, code = run_cli(
        monkeypatch,
        ['tool', 'shares', 'set', SVC_ID, '--mode', 'restricted', '--group', GRP_ID, '--step-up-token', 'su_sh'],
        resource=(200, json.dumps({'success': True, 'slug': 'sem-prod', 'audienceMode': 'restricted', 'shareCount': 1})),
    )
    assert code == 0
    assert calls[0][0] == 'PUT'
    assert calls[0][1] == f'/tools/connectors/{SVC_ID}/shares'
    assert calls[0][2] == {'audienceMode': 'restricted', 'shares': [{'subjectType': 'group', 'subjectId': GRP_ID}]}
    assert calls[0][3] == {'X-RelayHall-Step-Up': 'su_sh'}

    calls, code = run_cli(
        monkeypatch,
        [
            'tool', 'add', 'acme-tool', '--name', 'Acme Tool', '--description', 'Syncs docs',
            '--area', 'knowledge', '--delivery-mode', 'webhook', '--endpoint-url', 'https://93.184.216.34/hook',
            '--unit-ref', 'sync.docs', '--unit-title', 'Sync Docs', '--step-up-token', 'su_add',
        ],
        resource=(201, json.dumps({'success': True, 'connector': {'serviceId': SVC_ID, 'slug': 'acme-tool', 'name': 'Acme Tool', 'audienceMode': 'restricted'}})),
    )
    assert code == 0
    assert calls[0][0] == 'POST'
    assert calls[0][1] == '/tools/connectors'
    assert calls[0][2]['kind'] == 'connector'
    assert calls[0][2]['area'] == 'knowledge'
    assert calls[0][2]['units'][0]['unitRef'] == 'sync.docs'
    assert calls[0][3] == {'X-RelayHall-Step-Up': 'su_add'}

    calls, code = run_cli(
        monkeypatch,
        ['tool', 'enable', SVC_ID, '--step-up-token', 'su_en'],
        resource=(200, json.dumps({'success': True, 'connector': {'slug': 'sem-prod', 'isEnabled': True}})),
    )
    assert code == 0
    assert calls[0] == ('POST', f'/tools/connectors/{SVC_ID}/enable', {}, {'X-RelayHall-Step-Up': 'su_en'})


def test_tool_refuses_unknown_subcommand(monkeypatch):
    monkeypatch.setattr(sys, 'argv', ['relayhall', 'tool', 'not-a-real-subcommand'])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 2


def test_tool_sanitizes_hostile_escape_sequences_in_unit_text_and_errors(monkeypatch, capsys):
    hostile = 'Bad\x1b[31mRED\x1b[0m\u202eRTL\n✅ Forged line'
    poisoned = json.loads(json.dumps(SAMPLE_GET_UNIT))
    poisoned['unit']['title'] = hostile
    poisoned['unit']['description'] = hostile
    _, code = run_cli(monkeypatch, ['tool', 'get', 'connector:sem-prod:deploy-web'], resource=(200, json.dumps(poisoned)))
    assert code == 0
    out = capsys.readouterr().out
    bad = [ch for ch in out if ch != '\n' and unicodedata.category(ch) in ('Cc', 'Cf', 'Zl', 'Zp', 'Cs')]
    assert bad == []
    assert not any(line.lstrip().startswith('✅ Forged line') for line in out.splitlines())

    _, err_code = run_cli(
        monkeypatch,
        ['tool', 'get', 'missing'],
        resource=(404, json.dumps({'success': False, 'code': 'TOOL_NOT_FOUND', 'error': hostile})),
    )
    assert err_code != 0
    err = capsys.readouterr().err
    bad_err = [ch for ch in err if ch != '\n' and unicodedata.category(ch) in ('Cc', 'Cf', 'Zl', 'Zp', 'Cs')]
    assert bad_err == []
    assert 'TOOL_NOT_FOUND' in err
    assert not any(line.lstrip().startswith('✅ Forged line') for line in err.splitlines())


def test_all_human_metadata_and_connector_cli_examples_parse_against_cli():
    import argparse
    import io
    import re
    import shlex
    from contextlib import redirect_stderr, redirect_stdout

    captured = {}
    orig_parse_args = argparse.ArgumentParser.parse_args

    def capture_parse(self, args=None, namespace=None):
        captured['parser'] = self
        raise RuntimeError('STOP_CAPTURE')

    argparse.ArgumentParser.parse_args = capture_parse
    orig_argv = list(sys.argv)
    sys.argv = ['relayhall', '--help']
    try:
        cli.main()
    except RuntimeError:
        pass
    finally:
        argparse.ArgumentParser.parse_args = orig_parse_args
        sys.argv = orig_argv

    parser = captured['parser']

    # Verify --help exits 0 on root parser
    with pytest.raises(SystemExit) as help_exc:
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            parser.parse_args(['--help'])
    assert help_exc.value.code == 0

    meta_path = Path(__file__).resolve().parent.parent / 'backend' / 'src' / 'mcp' / 'toolHumanMetadata.ts'
    meta_src = meta_path.read_text(encoding='utf-8')
    entries = re.findall(
        r'"(relayhall_[^"]+)":\s*Object\.freeze\(\{.*?cliExample:\s*"((?:[^"\\]|\\.)*)"',
        meta_src,
        re.S,
    )
    assert len(entries) >= 144

    for tool_name, raw_ex in entries:
        ex = json.loads(f'"{raw_ex}"')
        argv = shlex.split(ex)
        assert argv and argv[0] == 'relayhall', f'{tool_name}: {ex}'
        err_buf = io.StringIO()
        try:
            with redirect_stderr(err_buf), redirect_stdout(io.StringIO()):
                parser.parse_args(argv[1:])
        except SystemExit as exc:
            pytest.fail(f'{tool_name} cliExample failed argparse ({ex}): exit {exc.code}: {err_buf.getvalue()}')

    # Also verify ToolRegistryService connector cliExample format parses cleanly with --service and --unit
    trs_path = Path(__file__).resolve().parent.parent / 'backend' / 'src' / 'services' / 'ToolRegistryService.ts'
    trs_src = trs_path.read_text(encoding='utf-8')
    assert 'relayhall create ${JSON.stringify(`Run ${u.title}`)} --service ${slug} --unit ${u.unitRef}' in trs_src
    for connector_ex in [
        'relayhall create "Run Deploy Web" --service sem-prod --unit deploy-web',
        'relayhall create "Run Sync \"Prod\" Notes" --service acme-sync --unit sync.notes',
    ]:
        ns = parser.parse_args(shlex.split(connector_ex)[1:])
        assert ns.command == 'create'
        assert ns.service
        assert ns.unit


def test_create_with_service_and_unit_sets_execution_profile_unit_ref(monkeypatch):
    posted = []
    monkeypatch.setattr(cli, 'get_api_url', lambda: 'http://127.0.0.1:9999/api')
    monkeypatch.setattr(cli, 'get_token', lambda: 'rh_test')
    monkeypatch.setattr(cli, '_fetch_personalities', lambda: [])
    monkeypatch.setattr(
        cli,
        'api',
        lambda method, path, data=None, exit_on_error=True, extra_headers=None: (
            posted.append((method, path, data)) or {'success': True, 'task': {'id': 't-1', 'title': 'Run Deploy Web'}}
        ),
    )
    monkeypatch.setattr(sys, 'argv', ['relayhall', 'create', 'Run Deploy Web', '--service', 'sem-prod', '--unit', 'deploy-web', '--no-subtasks'])
    cli.main()
    assert len(posted) == 1
    assert posted[0][0] == 'POST'
    assert posted[0][1] == '/tasks'
    assert posted[0][2]['executionProfile'] == {
        'serviceId': 'sem-prod',
        'unitRef': 'deploy-web',
        'options': {},
    }


def test_cli_149_tools_area_restriction_parity_startup_whoami_and_empty_audience(monkeypatch, capsys, tmp_path):
    """E1149: prove CLI parity across ALL 149 built-in tools, never-blocked startup/whoami, and empty audience refusal."""
    import http.server
    import re
    import shlex
    import threading
    import time

    meta_path = Path(__file__).resolve().parent.parent / 'backend' / 'src' / 'mcp' / 'toolHumanMetadata.ts'
    meta_src = meta_path.read_text(encoding='utf-8')
    entries = re.findall(
        r'"(relayhall_[^"]+)":\s*Object\.freeze\(\{\s*area:\s*"([^"]+)".*?cliExample:\s*"((?:[^"\\]|\\.)*)"',
        meta_src,
        re.S,
    )
    assert len(entries) >= 149

    # Create temporary JSON fixtures for commands that take --file
    bp_file = tmp_path / 'blueprint.json'
    bp_file.write_text(json.dumps({'schemaVersion': 'rh.blueprint/1.0', 'key': 'bp-test', 'name': 'Test', 'tasks': []}), encoding='utf-8')
    bp_patch = tmp_path / 'blueprint-patch.json'
    bp_patch.write_text(json.dumps({'schemaVersion': 'rh.blueprint/1.0', 'key': 'bp-test', 'name': 'Test2', 'tasks': []}), encoding='utf-8')
    setup_file = tmp_path / 'setup.json'
    setup_file.write_text(json.dumps({'success': True, 'plan': {'instantiationId': SVC_ID, 'allParked': True, 'assignmentOnly': True, 'warrantId': SVC_ID, 'tasks': [{'id': USER_ID, 'revision': 'a' * 32}], 'confirmationHash': 'b' * 64}}), encoding='utf-8')
    quota_file = tmp_path / 'quota-snapshot.json'
    quota_file.write_text(json.dumps({'schemaVersion': 'rh.usage-quota/1', 'sourceProduct': 'claude-code', 'provider': 'anthropic', 'providerAccountId': 'acct-1', 'label': 'Fixture', 'observedAt': '2026-12-05T00:00:00Z', 'status': 'not-reported', 'windows': []}), encoding='utf-8')
    notes_file = tmp_path / 'notes.txt'
    notes_file.write_text('hello notes\n', encoding='utf-8')

    # Mirror backend toolAreaForRestRoute rules so the local HTTP stub enforces the exact same area boundaries
    def rest_area_for(method, path):
        norm = path.split('?')[0].rstrip('/') or '/'
        parts = norm.split('/')
        first = parts[1] if len(parts) > 1 else ''
        if not first:
            return None
        if first == 'auth':
            return None
        if first == 'tasks':
            return 'tasks'
        if first.startswith('knowledge-') or first == 'code-map':
            return 'knowledge'
        if first in ('blueprints', 'instantiations'):
            return 'blueprints'
        if first == 'phases' or re.match(r'^/projects/[^/]+/phases(?:/|$)', norm):
            return 'phases'
        if first == 'projects':
            return 'projects'
        if first in ('telemetry', 'connector-holds', 'stats'):
            return 'telemetry'
        if first in ('reports', 'skills', 'personalities', 'services', 'gateway', 'notifications', 'drift'):
            return 'rest'
        if first == 'connectors' and norm == '/connectors/client/status':
            return 'rest'
        if first == 'tools':
            if (
                method == 'GET'
                and norm != '/tools/areas'
                and not norm.startswith('/tools/areas/')
                and not norm.startswith('/tools/settings/')
                and norm != '/tools/connectors'
                and not norm.startswith('/tools/connectors/')
                and not norm.startswith('/tools/builtins/')
            ):
                return 'rest'
            return None
        if first in ('warrants', 'delegation', 'access-map', 'access-explorer', 'identity-links', 'credentials', 'object-access'):
            return 'access'
        if first == 'principals':
            if (method == 'GET' and norm in ('/principals/me', '/principals/me/lenses')) or (method == 'POST' and norm == '/principals/me/brief'):
                return None
            return 'access'
        return None

    state = {'restricted_areas': set(), 'requests': []}

    class StubHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _handle(self, method):
            length = int(self.headers.get('Content-Length') or '0')
            if length > 0:
                self.rfile.read(length)
            raw_path = self.path
            rel = raw_path[4:] if raw_path.startswith('/api') else raw_path
            state['requests'].append((method, rel))
            area = rest_area_for(method, rel)
            if area and area in state['restricted_areas']:
                payload = json.dumps({
                    'success': False,
                    'code': 'TOOL_AREA_RESTRICTED',
                    'error': f"Access to the '{area}' tool area is restricted to its configured audience",
                    'message': f"Access to the '{area}' tool area is restricted to its configured audience",
                    'details': {'area': area},
                }).encode('utf-8')
                self.send_response(403)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(payload)
                return

            if method == 'GET' and rel.split('?')[0] == '/principals/me':
                body = {'success': True, 'principal': {'id': USER_ID, 'handle': 'carol', 'kind': 'human', 'role': 'user', 'status': 'active'}, 'scopes': ['tasks:read']}
            elif method == 'POST' and rel.split('?')[0] == '/principals/me/brief':
                body = {'success': True, 'brief': 'Session bootstrap brief ok'}
            elif method == 'POST' and rel.split('?')[0] == '/auth/session':
                body = {'success': True, 'expiresAt': '2099-01-01T00:00:00.000Z', 'principal': {'id': USER_ID, 'handle': 'carol'}}
            elif method == 'GET' and rel.split('?')[0] == '/projects':
                body = {'success': True, 'projects': [{'id': SVC_ID, 'name': 'TestProject'}]}
            elif method == 'GET' and rel.split('?')[0] == '/personalities':
                body = {'success': True, 'personalities': []}
            elif method == 'POST' and rel.split('?')[0] == '/tasks':
                body = {'success': True, 'task': {'id': USER_ID, 'title': 'Created task', 'status': 'ideas', 'priority': 'normal'}}
            elif method == 'PUT' and re.match(r'^/tools/areas/[^/]+/audience$', rel.split('?')[0]):
                self.send_response(400)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({
                    'success': False,
                    'code': 'EMPTY_AREA_AUDIENCE',
                    'error': 'At least one active person or Group must be included when restricting a tool area',
                }).encode('utf-8'))
                return
            else:
                body = {'success': True, 'areas': [], 'builtins': [], 'connectors': [], 'items': [], 'tasks': [], 'phases': []}

            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            if method == 'POST' and rel.split('?')[0] == '/auth/session':
                self.send_header('Set-Cookie', 'relayhall_session=stub_cookie; HttpOnly; Path=/')
            self.end_headers()
            self.wfile.write(json.dumps(body).encode('utf-8'))

        def do_GET(self): self._handle('GET')
        def do_POST(self): self._handle('POST')
        def do_PUT(self): self._handle('PUT')
        def do_PATCH(self): self._handle('PATCH')
        def do_DELETE(self): self._handle('DELETE')

    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), StubHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        api_url = f'http://127.0.0.1:{port}/api'
        import relayhall_session as rs
        monkeypatch.setattr(cli, 'get_api_url', lambda: api_url)
        monkeypatch.setattr(cli, 'get_token', lambda: 'rh_test_parity')
        monkeypatch.setattr(cli, 'confirm_prompt', lambda _msg: True)
        monkeypatch.setattr(cli, 'CONFIG_DIR', str(tmp_path))
        monkeypatch.setattr(rs, 'load_session', lambda _cfg, _url: {'cookie': 'stub_cookie', 'account': 'carol'})
        monkeypatch.delenv('RELAYHALL_AGENT', raising=False)
        monkeypatch.delenv('RELAYHALL_TOKEN', raising=False)

        def invoke_cli(argv):
            state['requests'].clear()
            monkeypatch.setattr(sys, 'argv', ['relayhall', *argv])
            code = 0
            try:
                cli.main()
            except SystemExit as exc:
                code = exc.code if isinstance(exc.code, int) else 1
            captured = capsys.readouterr()
            return code, captured.out, captured.err

        def concrete_argv(raw_ex):
            ex = json.loads(f'"{raw_ex}"')
            repls = {
                '<task-id>': USER_ID,
                '<project-id>': SVC_ID,
                '<phase-id>': GRP_ID,
                '<phase-id-1>': GRP_ID,
                '<phase-id-2>': SKILL_ID,
                '<blueprint-id>': SVC_ID,
                '<instantiation-id>': SVC_ID,
                '<warrant-id>': SVC_ID,
                '<service-id>': SVC_ID,
                '<report-id>': SKILL_ID,
                '<skill-id>': SKILL_ID,
                '<credential-id>': SVC_ID,
                '<id-or-slug>': 'relayhall_task_list',
                '<source-id>': SVC_ID,
                '<handle>': 'h-1',
                '<handle-1>': 'h-1',
                '<handle-2>': 'h-2',
                '<proposal-id>': SVC_ID,
                '<preview-digest>': 'a' * 64,
                '<revision>': 'a' * 32,
                '<timestamp>': '2026-11-29T00:00:00.000Z',
                '<account-id>': USER_ID,
                '<principal-id>': USER_ID,
                '<group-id>': GRP_ID,
                '<subtask-id>': 'st-1',
                '<subtask-id-1>': 'st-1',
                '<subtask-id-2>': 'st-2',
                '<depends-on-id>': SKILL_ID,
                '<lease-id>': SVC_ID,
                '<session-ref>': 'sess-1',
                '<connector-id>': SVC_ID,
                '<connector-slug>': 'sem-prod',
                '<challenge-id>': SVC_ID,
                '<confirm-code>': 'ABCD',
                '<provider>': 'slack',
                '<workspace-id>': 'ws-1',
                '<user-id>': 'u-1',
                '<kind:id>': f'project:{SVC_ID}',
                '<query>': 'parity',
                '<resource-id>': SKILL_ID,
                '<agent-id>': USER_ID,
                'blueprint.json': str(bp_file),
                'blueprint-patch.json': str(bp_patch),
                'setup.json': str(setup_file),
                './notes.txt': str(notes_file),
                'quota-snapshot.json': str(quota_file),
            }
            for k, v in repls.items():
                ex = ex.replace(k, v)
            argv = shlex.split(ex)[1:]
            # Supply runtime-required flags where cliExample omits optional/action-specific IDs
            if argv and argv[0] == 'create' and '--no-subtasks' not in argv:
                argv.append('--no-subtasks')
            if argv and argv[0] == 'native-generation' and '--generation-id' not in argv:
                argv.extend(['--generation-id', SVC_ID])
            if argv and argv[0] == 'task-account-owner':
                if '--expected-owner' not in argv:
                    argv.extend(['--expected-owner', 'none'])
                if '--reason' not in argv:
                    argv.extend(['--reason', 'Parity audit'])
            if len(argv) >= 2 and argv[0] == 'knowledge' and argv[1] == 'commit' and '--expected-revision' not in argv:
                argv.extend(['--expected-revision', 'absent'])
            if len(argv) >= 2 and argv[0] == 'project' and argv[1] == 'update' and '--name' not in argv:
                argv.extend(['--name', 'Updated project'])
            if len(argv) >= 3 and argv[:3] == ['project', 'resource', 'replace'] and '--idempotency-key' not in argv:
                argv.extend(['--idempotency-key', 'req-example-0001'])
            if len(argv) >= 2 and argv[0] == 'agent' and argv[1] == 'mint' and '--scope' not in argv:
                argv.extend(['--scope', 'tasks:read'])
            return argv

        # 1. Test ALL 149 built-in tools' CLI invocations when their area is restricted
        for tool_name, area, raw_ex in entries:
            argv = concrete_argv(raw_ex)
            if tool_name == 'relayhall_principal_whoami':
                state['restricted_areas'] = {'access'}
                code, out, err = invoke_cli(argv)
                assert code == 0, f'{tool_name} should NEVER be blocked: {err}'
                assert 'carol' in out
                continue

            state['restricted_areas'] = {area}
            code, out, err = invoke_cli(argv)
            assert code != 0, f'{tool_name} ({area}) was NOT refused on CLI when {area} was restricted! argv={argv}'
            assert 'TOOL_AREA_RESTRICTED' in (err + out), f'{tool_name} missing TOOL_AREA_RESTRICTED: err={err} out={out}'

        # 2. Test explicit non-session brief subcommands (task/project/phase) + actions/phase-reorder/access/credential
        explicit_restricted = [
            ('tasks', ['brief', USER_ID]),
            ('projects', ['project', 'brief', SVC_ID]),
            ('phases', ['phase', 'brief', GRP_ID]),
            ('rest', ['actions', 'list']),
            ('phases', ['phase', 'reorder', SVC_ID, f'{GRP_ID},{SKILL_ID}', '--idempotency-key', 'req-parity-cli-0001']),
            ('access', ['access', 'show', 'project', SVC_ID]),
            ('access', ['access', 'preview']),
            ('access', ['credential', 'reveal', SVC_ID]),
            ('access', ['credential', 'revoke', SVC_ID]),
        ]
        for area, argv in explicit_restricted:
            state['restricted_areas'] = {area}
            code, out, err = invoke_cli(argv)
            assert code != 0, f'{argv} was NOT refused when {area} restricted'
            assert 'TOOL_AREA_RESTRICTED' in (err + out), f'{argv}: {err}'

        # 3. Restrict ALL 8 areas -> whoami & session-brief & auth login NEVER blocked!
        state['restricted_areas'] = {'tasks', 'knowledge', 'blueprints', 'projects', 'phases', 'access', 'telemetry', 'rest'}
        code_who, out_who, err_who = invoke_cli(['whoami'])
        assert code_who == 0, f'whoami blocked: {err_who}'
        assert 'carol' in out_who

        code_sb, out_sb, err_sb = invoke_cli(['session-brief'])
        assert code_sb == 0, f'session-brief blocked: {err_sb}'
        assert 'Session bootstrap brief ok' in out_sb

        import getpass
        monkeypatch.setattr(rs.sys.stdin, 'isatty', lambda: True)
        monkeypatch.setattr(getpass, 'getpass', lambda _prompt='': 'test-pw')
        code_li, out_li, err_li = invoke_cli(['login', '--account', 'carol'])
        assert code_li == 0, f'login blocked when all areas restricted: {err_li}'

        # 4. Restrict ONLY 'rest' -> `relayhall create` ('tasks') MUST still succeed even if GET /personalities returns 403!
        state['restricted_areas'] = {'rest'}
        code_cr, out_cr, err_cr = invoke_cli(['create', 'Task while rest restricted', '--no-subtasks'])
        assert code_cr == 0, f'create failed when only rest was restricted: {err_cr}'
        assert 'Created' in out_cr

        # 5. Empty audience refusal on CLI (client-side exit 2 + zero API calls) AND server 400 EMPTY_AREA_AUDIENCE
        state['restricted_areas'] = set()
        code_empty, out_empty, err_empty = invoke_cli(['tool', 'area', 'set-audience', 'projects', '--mode', 'restricted'])
        assert code_empty != 0
        assert state['requests'] == []
        assert 'required' in err_empty.lower()

        # Also prove CLI surfaces server 400 EMPTY_AREA_AUDIENCE cleanly if resource_api reaches PUT /tools/areas/:area/audience
        monkeypatch.setattr(sys, 'argv', ['relayhall', 'tool', 'area', 'set-audience', 'projects', '--mode', 'restricted', '--account', USER_ID, '--step-up-token', 'su_1'])
        # Stub server above returns 400 EMPTY_AREA_AUDIENCE for PUT /tools/areas/*/audience
        code_srv, out_srv, err_srv = invoke_cli(['tool', 'area', 'set-audience', 'projects', '--mode', 'restricted', '--account', USER_ID, '--step-up-token', 'su_1'])
        assert code_srv != 0
        assert 'EMPTY_AREA_AUDIENCE' in (err_srv + out_srv)
    finally:
        server.shutdown()
        server.server_close()


def test_service_client_status_lists_all_missing_prerequisites(monkeypatch, capsys):
    envelope = {
        'success': True,
        'configured': False,
        'reason': 'no signing key is set',
        'message': (
            'No signing key is set (RELAYHALL_CONNECTOR_SIGNING_KEY). No clients can be served. '
            'The publisher verification key is missing or invalid. '
            'Missing or incomplete client bundles for windows-x64.'
        ),
        'missingBundlePlatforms': ['windows-x64'],
        'platforms': [],
    }
    monkeypatch.setattr(cli, 'resource_api', lambda method, path: (200, json.dumps(envelope)))
    monkeypatch.setattr(sys, 'argv', ['relayhall', 'service', 'client-status'])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 0
    out = capsys.readouterr().out
    assert 'no signing key is set' in out.lower()
    assert 'publisher verification key' in out.lower()
    assert 'windows-x64' in out
