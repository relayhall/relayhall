import argparse
import importlib.machinery
import importlib.util
import json
import sys
from pathlib import Path
from unittest import mock

import pytest

CLI_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(CLI_DIR))
import relayhall_connector


def load_relayhall():
    loader = importlib.machinery.SourceFileLoader("relayhall_cli_test", str(CLI_DIR / "relayhall"))
    spec = importlib.util.spec_from_loader("relayhall_cli_test", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_exchange_pairing_code_sends_hostname_by_default_and_omits_on_opt_out(monkeypatch):
    captured = []

    def fake_board_json(rt, board, method, path, payload=None, **_kwargs):
        captured.append(payload)
        return 200, {}, {"status": "issued", "token": "rh_dev_ab12cd34ef56.SECRETTOKEN000000000000"}

    class FakeRt:
        platform = "linux-x64"
        def installed_identity(self):
            return {"version": "1.0.0"}

    monkeypatch.setattr(relayhall_connector, "board_json_with_headers", fake_board_json)
    monkeypatch.delenv("RELAYHALL_SHARE_OS_HOSTNAME", raising=False)

    relayhall_connector.exchange_pairing_code(FakeRt(), "https://board.example", "1234-5678")
    assert "deviceName" in captured[-1]

    relayhall_connector.exchange_pairing_code(FakeRt(), "https://board.example", "1234-5678", share_os_hostname=False)
    assert "deviceName" not in captured[-1]

    monkeypatch.setenv("RELAYHALL_SHARE_OS_HOSTNAME", "false")
    relayhall_connector.exchange_pairing_code(FakeRt(), "https://board.example", "1234-5678")
    assert "deviceName" not in captured[-1]


def test_connector_install_parser_accepts_no_device_name():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    relayhall_connector.register(sub)
    args = parser.parse_args(["connector", "install", "--harness", "claude-code", "--board", "https://board.example", "--no-device-name"])
    assert args.no_device_name is True
    assert relayhall_connector.resolve_share_os_hostname(args) is False


def test_cli_service_update_sends_device_name_and_share_os_hostname(monkeypatch):
    cli = load_relayhall()
    calls = []

    def fake_resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return 200, json.dumps({"success": True, "service": {"slug": "lap", "name": "Laptop", "kind": "connector", "status": "published", "revision": "rev-2"}})

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    args = argparse.Namespace(
        service="lap", name=None, description=None, status=None, telemetry_tier=None,
        device_name="Lab Rig", clear_device_name=False, share_os_hostname=False,
        revision="rev-1", dry_run=False, json=True,
    )
    with pytest.raises(SystemExit) as exc:
        cli.cmd_service_update(args)
    assert exc.value.code == 0
    assert calls[0][0] == "PATCH"
    assert calls[0][2] == {"deviceName": "Lab Rig", "shareOsHostname": False}
