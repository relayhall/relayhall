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
