"""Unit & wire parity tests for `relayhall access map|why|simulate`."""
import argparse
import importlib.machinery
import importlib.util
import io
import json
import sys
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import relayhall_access_preview  # noqa: E402


def _load_cli_module():
    path = HERE / 'relayhall'
    loader = importlib.machinery.SourceFileLoader('relayhall_cli_bin', str(path))
    spec = importlib.util.spec_from_loader('relayhall_cli_bin', loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_access_map_neighbours_sends_query_params(capsys):
    seen = {}

    def fake_request(method, path, **kwargs):
        seen['method'] = method
        seen['path'] = path
        return {'success': True, 'node': {'id': 'account:11111111-1111-4111-8111-111111111111'}, 'nodes': [], 'edges': [], 'nextCursor': None}

    args = argparse.Namespace(
        access_command='map',
        node='account:11111111-1111-4111-8111-111111111111',
        edges='member-of,holds-grant',
        cursor='c1',
        limit=10,
        json=True,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['success'] is True
    assert seen['method'] == 'GET'
    assert seen['path'].startswith('/access-map/neighbours?')
    assert 'node=account%3A11111111-1111-4111-8111-111111111111' in seen['path']
    assert 'edges=member-of%2Cholds-grant' in seen['path']
    assert 'cursor=c1' in seen['path']
    assert 'limit=10' in seen['path']
    out = json.loads(capsys.readouterr().out)
    assert out['success'] is True


def test_access_why_sends_principal_object_and_optional_action(capsys):
    seen = {}

    def fake_request(method, path, **kwargs):
        seen['method'] = method
        seen['path'] = path
        return {'success': True, 'verdicts': []}

    args = argparse.Namespace(
        access_command='why',
        principal='11111111-1111-4111-8111-111111111111',
        object='blueprint:22222222-2222-4222-8222-222222222222',
        action='read',
        json=True,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['success'] is True
    assert seen['method'] == 'GET'
    assert '/access-map/why?' in seen['path']
    assert 'principal=11111111-1111-4111-8111-111111111111' in seen['path']
    assert 'object=blueprint%3A22222222-2222-4222-8222-222222222222' in seen['path']
    assert 'action=read' in seen['path']


def test_access_path_sends_from_to_mode_and_action(capsys):
    seen = {}

    def fake_request(method, path, **kwargs):
        seen['method'] = method
        seen['path'] = path
        return {'success': True, 'paths': [], 'message': 'No connection you can see'}

    args = argparse.Namespace(
        access_command='path',
        from_node='account:11111111-1111-4111-8111-111111111111',
        to_node='task:22222222-2222-4222-8222-222222222222',
        mode='access',
        action='read',
        limit=2,
        json=True,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['message'] == 'No connection you can see'
    assert seen['method'] == 'GET'
    assert seen['path'].startswith('/access-map/path?')
    assert 'from=account%3A11111111-1111-4111-8111-111111111111' in seen['path']
    assert 'to=task%3A22222222-2222-4222-8222-222222222222' in seen['path']
    assert 'mode=access' in seen['path']
    assert 'action=read' in seen['path']
    assert 'limit=2' in seen['path']


def test_access_simulate_dispatches_to_endpoint_and_uses_login_session_act(capsys):
    seen = {}

    def fake_request(method, path, **kwargs):
        seen['method'] = method
        seen['path'] = path
        return {'success': True, 'deltas': []}

    args = argparse.Namespace(
        access_command='simulate',
        group='22222222-2222-4222-8222-222222222222',
        tier='edit',
        candidate='11111111-1111-4111-8111-111111111111',
        object='task:33333333-3333-4333-8333-333333333333',
        cursor='c2',
        limit=24,
        json=True,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['success'] is True
    assert seen['method'] == 'GET'
    assert '/access-map/simulate?' in seen['path']
    assert 'groupId=22222222-2222-4222-8222-222222222222' in seen['path']
    assert 'tier=edit' in seen['path']
    assert 'candidateId=11111111-1111-4111-8111-111111111111' in seen['path']

    cli_source = (HERE / 'relayhall').read_text(encoding='utf-8')
    assert 'args, "access_command", None) == "simulate"' in cli_source
    assert 'session_transport(login_session_act=True)' in cli_source


def test_access_search_sends_query_params(capsys):
    seen = {}

    def fake_request(method, path, **kwargs):
        seen['method'] = method
        seen['path'] = path
        return {'success': True, 'nodes': [], 'truncated': False}

    args = argparse.Namespace(
        access_command='search',
        q='Demo Project',
        kinds='project,task',
        limit=10,
        json=True,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['success'] is True
    assert seen['method'] == 'GET'
    assert seen['path'].startswith('/access-map/search?')
    assert 'q=Demo+Project' in seen['path']
    assert 'kinds=project%2Ctask' in seen['path']
    assert 'limit=10' in seen['path']
    out = json.loads(capsys.readouterr().out)
    assert out['truncated'] is False


def test_access_categories_calls_endpoint_and_prints(capsys):
    seen = {}

    def fake_request(method, path, **kwargs):
        seen['method'] = method
        seen['path'] = path
        return {
            'success': True,
            'node': {'id': 'project:11111111-1111-4111-8111-111111111111'},
            'categories': [
                {'category': 'report-of', 'edgeKind': 'report-of', 'label': 'Reports', 'nodeKinds': ['report'], 'count': 42, 'truncatedCount': False},
            ],
        }

    args = argparse.Namespace(
        access_command='categories',
        node='project:11111111-1111-4111-8111-111111111111',
        json=True,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['success'] is True
    assert seen['method'] == 'GET'
    assert seen['path'] == '/access-map/categories?node=project%3A11111111-1111-4111-8111-111111111111'
    out = json.loads(capsys.readouterr().out)
    assert out['categories'][0]['count'] == 42


def test_access_map_category_limit_100_and_all_pages(capsys):
    seen = []

    def fake_request(method, path, **kwargs):
        seen.append((method, path))
        if 'cursor=p2' in path:
            return {
                'success': True,
                'node': {'id': 'project:11111111-1111-4111-8111-111111111111'},
                'nodes': [{'id': 'report:2', 'kind': 'report'}],
                'edges': [{'id': 'e2', 'kind': 'report-of', 'from': 'project:11111111-1111-4111-8111-111111111111', 'to': 'report:2'}],
                'nextCursor': None,
                'projection': 'root',
                'evaluatedAt': '2026-12-02T00:00:00Z',
                'semantics': 's',
            }
        return {
            'success': True,
            'node': {'id': 'project:11111111-1111-4111-8111-111111111111'},
            'nodes': [{'id': 'report:1', 'kind': 'report'}],
            'edges': [{'id': 'e1', 'kind': 'report-of', 'from': 'project:11111111-1111-4111-8111-111111111111', 'to': 'report:1'}],
            'nextCursor': 'p2',
            'projection': 'root',
            'evaluatedAt': '2026-12-02T00:00:00Z',
            'semantics': 's',
        }

    args = argparse.Namespace(
        access_command='map',
        node='project:11111111-1111-4111-8111-111111111111',
        edges=None,
        category='reports',
        cursor=None,
        limit=100,
        fetch_all=True,
        json=True,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['pages'] == 2
    assert [e['id'] for e in res['edges']] == ['e1', 'e2']
    assert 'edges=report-of' in seen[0][1]
    assert 'limit=100' in seen[0][1]
    assert 'cursor=p2' in seen[1][1]
    out = json.loads(capsys.readouterr().out)
    assert len(out['edges']) == 2


def test_access_simulate_summary_and_items_flags(capsys):
    seen = []

    def fake_request(method, path, **kwargs):
        seen.append((method, path))
        if '/access-map/simulate/items' in path:
            if 'cursor=c1' in path:
                return {'success': True, 'items': [{'id': 'task:2'}], 'nextCursor': None}
            return {'success': True, 'items': [{'id': 'task:1'}], 'nextCursor': 'c1'}
        return {'success': True, 'perType': [{'type': 'task', 'count': 2}]}

    args_sum = argparse.Namespace(
        access_command='simulate',
        to='project:22222222-2222-4222-8222-222222222222',
        add='11111111-1111-4111-8111-111111111111',
        role='user',
        tier='use',
        limit=100,
        json=True,
    )
    res_sum = relayhall_access_preview.run(args_sum, fake_request)
    assert res_sum['perType'][0]['count'] == 2
    assert '/access-map/simulate/summary?' in seen[0][1]
    assert 'changeKind=objectRole' in seen[0][1]

    args_items = argparse.Namespace(
        access_command='simulate',
        to='tool-area:blueprints',
        item_type='builtin-tool',
        limit=100,
        fetch_all=True,
        tier='use',
        json=True,
    )
    res_items = relayhall_access_preview.run(args_items, fake_request)
    assert len(res_items['items']) == 2
    assert '/access-map/simulate/items?' in seen[1][1]
    assert 'changeKind=toolAudience' in seen[1][1]
    capsys.readouterr()


def test_access_requirements_sends_params_and_prints_options(capsys):
    seen = {}

    def fake_request(method, path, **kwargs):
        seen['method'] = method
        seen['path'] = path
        return {
            'success': True,
            'disclosed': True,
            'alreadyHolds': False,
            'summary': 'Bob lacks read on Atlas; 2 options shown.',
            'options': [
                {
                    'kind': 'direct-grant',
                    'label': "Grant 'read' on Atlas",
                    'statusLabel': 'Needs approval from the owner',
                    'affectedCount': 3,
                    'requestChangePath': '/approvals',
                },
            ],
        }

    args = argparse.Namespace(
        access_command='requirements',
        principal='11111111-1111-4111-8111-111111111111',
        object='project:22222222-2222-4222-8222-222222222222',
        action='read',
        json=False,
    )
    res = relayhall_access_preview.run(args, fake_request)
    assert res['success'] is True
    assert seen['method'] == 'GET'
    assert seen['path'].startswith('/access-map/requirements?')
    assert 'principal=11111111-1111-4111-8111-111111111111' in seen['path']
    assert 'object=project%3A22222222-2222-4222-8222-222222222222' in seen['path']
    assert 'action=read' in seen['path']
    out = capsys.readouterr().out
    assert 'Needs approval from the owner' in out
    assert 'affects 3 visible item(s)' in out
