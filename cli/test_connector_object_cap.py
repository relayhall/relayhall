"""Unit tests for D1 Option A2 CLI commands: connectors list & object-access + access-request parity."""
import importlib.machinery
import importlib.util
import json
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).resolve().parent / "relayhall"
loader = importlib.machinery.SourceFileLoader("relayhall_cli_objcap", str(CLI_PATH))
spec = importlib.util.spec_from_loader("relayhall_cli_objcap", loader)
cli = importlib.util.module_from_spec(spec)
loader.exec_module(cli)

CONN = "11111111-1111-4111-8111-111111111111"
PROJ_1 = "22222222-2222-4222-8222-222222222222"
PROJ_2 = "33333333-3333-4333-8333-333333333333"


def _run(monkeypatch, argv, responders):
    calls = []
    monkeypatch.setattr(cli, "get_token", lambda: "session-cookie-placeholder")

    def fake_resource_api(method, path, body=None, **_kwargs):
        calls.append((method, path, body))
        for (m, p), resp in responders.items():
            if method == m and path == p:
                return resp(body) if callable(resp) else resp
        raise AssertionError(f"unexpected call: {method} {path} {body}")

    monkeypatch.setattr(cli, "resource_api", fake_resource_api)
    monkeypatch.setattr(cli.sys, "argv", ["relayhall", *argv])
    try:
        cli.main()
    except SystemExit as exc:
        assert exc.code == 0
    return calls


def test_connectors_list_renders_registry_and_oauth_object_caps(monkeypatch, capsys):
    envelope = {
        "success": True,
        "connectors": [
            {
                "principalId": CONN,
                "handle": "oauth-abc",
                "displayName": "OAuth Client",
                "connectorOrigin": "oauth",
                "status": "active",
                "ownerControl": False,
                "objectCap": {"mode": "none", "rules": [], "projectIds": []},
                "service": {"id": CONN, "slug": "oauth-abc", "name": "OAuth Client", "runtimeMode": "oauth"},
            }
        ],
    }
    calls = _run(monkeypatch, ["connectors", "list"], {("GET", "/principals/me/connectors"): (200, json.dumps(envelope))})
    assert calls == [("GET", "/principals/me/connectors", None)]
    out = capsys.readouterr().out
    assert "OAuth Client" in out
    assert "no board objects" in out


def test_connectors_object_access_narrowing_sends_project_ids_without_step_up(monkeypatch, capsys):
    reply = {"success": True, "connectorId": CONN, "objectCap": {"mode": "projects", "projectIds": [PROJ_1, PROJ_2], "rules": []}}
    calls = _run(
        monkeypatch,
        ["connectors", "object-access", CONN, "--project", PROJ_1, "--project", PROJ_2, "--reason", "pin to two projects"],
        {("PATCH", f"/principals/me/connectors/{CONN}"): (200, json.dumps(reply))},
    )
    assert calls == [
        ("PATCH", f"/principals/me/connectors/{CONN}", {"objects": {"projectIds": [PROJ_1, PROJ_2]}, "reason": "pin to two projects"})
    ]
    assert "2 Project(s)" in capsys.readouterr().out


def test_connectors_object_access_widening_performs_step_up_retry(monkeypatch, capsys):
    attempts = []

    def handle_patch(body):
        attempts.append(dict(body))
        if "stepUpToken" not in body:
            return (
                403,
                json.dumps({
                    "success": False,
                    "code": "STEP_UP_REQUIRED",
                    "stepUp": {"action": "connector.object_cap.widen", "targetId": CONN},
                }),
            )
        return (200, json.dumps({"success": True, "connectorId": CONN, "objectCap": {"mode": "parent", "projectIds": [], "rules": []}}))

    monkeypatch.setattr(cli, "require_password_terminal", lambda _what: None)
    import getpass
    monkeypatch.setattr(getpass, "getpass", lambda _prompt="": "hunter2")
    calls = _run(
        monkeypatch,
        ["connectors", "object-access", CONN, "--all"],
        {
            ("PATCH", f"/principals/me/connectors/{CONN}"): handle_patch,
            ("POST", "/auth/step-up"): (200, json.dumps({"success": True, "stepUpToken": "su-tok-1"})),
        },
    )
    assert attempts == [{"objects": "parent"}, {"objects": "parent", "stepUpToken": "su-tok-1"}]
    assert calls[1] == ("POST", "/auth/step-up", {"password": "hunter2", "action": "connector.object_cap.widen", "targetId": CONN})
    assert "all Account items" in capsys.readouterr().out


def test_connectors_object_access_refuses_rh_bearer_before_sending(monkeypatch):
    monkeypatch.setattr(cli, "get_token", lambda: "rh_dev_key123.secret0000000000000000000")
    monkeypatch.setattr(cli, "resource_api", lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("should not send")))
    monkeypatch.setattr(cli.sys, "argv", ["relayhall", "connectors", "object-access", CONN, "--none"])
    with pytest.raises(SystemExit) as exc:
        cli.main()
    assert exc.value.code == 3


def test_access_request_files_connector_object_cap(monkeypatch, tmp_path):
    change_file = tmp_path / "cap.json"
    change_file.write_text(json.dumps({"objects": {"projectIds": [PROJ_1]}}), encoding="utf-8")
    calls = []
    monkeypatch.setattr(cli, "api", lambda m, p, b=None, **_kw: calls.append((m, p, b)) or {"success": True, "approval": {"id": "ap-1"}})
    monkeypatch.setattr(cli.sys, "argv", [
        "relayhall", "access-request", "file", "--kind", "change",
        "--target-type", "connector.object_cap", "--target-id", CONN,
        "--change-file", str(change_file), "--reason", "need access to project",
    ])
    cli.main()
    assert calls == [(
        "POST",
        "/delegation/access-requests",
        {"kind": "change", "targetType": "connector.object_cap", "targetId": CONN, "change": {"objects": {"projectIds": [PROJ_1]}}, "reason": "need access to project"},
    )]
