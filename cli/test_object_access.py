"""Unit & wire parity tests for `relayhall access targets|show`, `relayhall share`, and `relayhall blueprint set-owner` (fce79f19)."""
import argparse
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import sys
from pathlib import Path
from unittest import mock

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import relayhall_access_preview  # noqa: E402
import relayhall_blueprints  # noqa: E402
import relayhall_object_access  # noqa: E402

PROJ = "11111111-1111-4111-8111-111111111111"
ACCT_1 = "22222222-2222-4222-8222-222222222222"
GRP_1 = "33333333-3333-4333-8333-333333333333"
GRANT_1 = "44444444-4444-4444-8444-444444444444"


def _load_cli():
    loader = importlib.machinery.SourceFileLoader("relayhall_cli_test_obj", str(HERE / "relayhall"))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def test_access_targets_and_show_queries():
    parser = argparse.ArgumentParser()
    relayhall_access_preview.register(parser.add_subparsers(dest="command"))

    calls = []

    def fake_api(method, path, *rest, **kw):
        calls.append((method, path))
        return {"success": True, "targets": [], "grants": []}

    args_targets = parser.parse_args(["access", "targets", "--q", "alice", "--limit", "10"])
    with contextlib.redirect_stdout(io.StringIO()) as out:
        relayhall_access_preview.run(args_targets, fake_api)
    assert calls[-1] == ("GET", "/object-access/shareable-targets?q=alice&limit=10")
    assert "targets" in json.loads(out.getvalue())

    args_show = parser.parse_args(["access", "show", "project", PROJ])
    with contextlib.redirect_stdout(io.StringIO()) as out2:
        relayhall_access_preview.run(args_show, fake_api)
    assert calls[-1] == ("GET", f"/object-access/project/{PROJ}")
    assert "grants" in json.loads(out2.getvalue())


def test_access_show_rejects_invalid_uuid_before_http():
    parser = argparse.ArgumentParser()
    relayhall_access_preview.register(parser.add_subparsers(dest="command"))
    api = mock.Mock()
    args = parser.parse_args(["access", "show", "project", "not-a-uuid"])
    with contextlib.redirect_stderr(io.StringIO()) as err, pytest.raises(SystemExit) as exc:
        relayhall_access_preview.run(args, api)
    assert exc.value.code == 2
    assert "UUID" in err.getvalue()
    api.assert_not_called()


def test_share_dry_run_and_commit_with_accounts_groups_removals_and_step_up():
    parser = argparse.ArgumentParser()
    relayhall_object_access.register_share(parser.add_subparsers(dest="command"))
    calls = []

    def fake_api(method, path, body=None, **kw):
        calls.append((method, path, body, kw))
        return {"success": True, "requiresStepUp": True, "grants": []}

    dry_args = parser.parse_args([
        "share", "project", PROJ,
        "--account", ACCT_1, "--group", GRP_1,
        "--role", "admin", "--expires", "2027-01-01T00:00:00Z",
        "--remove", GRANT_1, "--dry-run",
    ])
    with contextlib.redirect_stdout(io.StringIO()):
        relayhall_object_access.run_share(dry_args, fake_api)
    assert calls[0][0:2] == ("POST", f"/object-access/project/{PROJ}/preview")
    assert calls[0][2] == {
        "upserts": [
            {"subjectType": "account", "subjectId": ACCT_1, "role": "admin", "expiresAt": "2027-01-01T00:00:00Z"},
            {"subjectType": "group", "subjectId": GRP_1, "role": "admin", "expiresAt": "2027-01-01T00:00:00Z"},
        ],
        "removals": [GRANT_1],
    }

    commit_args = parser.parse_args([
        "share", "project", PROJ,
        "--account", ACCT_1, "--role", "admin", "--step-up-token", "st-tok-123",
    ])
    with contextlib.redirect_stdout(io.StringIO()):
        relayhall_object_access.run_share(commit_args, fake_api)
    assert calls[1][0:2] == ("POST", f"/object-access/project/{PROJ}/grants")
    assert calls[1][2] == {
        "upserts": [{"subjectType": "account", "subjectId": ACCT_1, "role": "admin"}],
        "removals": [],
        "stepUpToken": "st-tok-123",
    }

    # Remove-only without --role is permitted
    rm_args = parser.parse_args(["share", "task", PROJ, "--remove", GRANT_1])
    with contextlib.redirect_stdout(io.StringIO()):
        relayhall_object_access.run_share(rm_args, fake_api)
    assert calls[2][0:3] == ("POST", f"/object-access/task/{PROJ}/grants", {"upserts": [], "removals": [GRANT_1]})


def test_share_validation_and_inert_refusal():
    parser = argparse.ArgumentParser()
    relayhall_object_access.register_share(parser.add_subparsers(dest="command"))
    api = mock.Mock()

    no_changes = parser.parse_args(["share", "project", PROJ, "--role", "user"])
    with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit) as exc:
        relayhall_object_access.run_share(no_changes, api)
    assert exc.value.code == 2
    api.assert_not_called()

    missing_role = parser.parse_args(["share", "project", PROJ, "--account", ACCT_1])
    with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit) as exc2:
        relayhall_object_access.run_share(missing_role, api)
    assert exc2.value.code == 2
    api.assert_not_called()

    # Refusal containing ANSI/newline escapes is printed inertly
    refuse_api = mock.Mock(return_value={
        "success": False,
        "code": "DELEGATION_CEILING_EXCEEDED",
        "error": "Bad\x1b[31m\n$ relayhall next",
    })
    args = parser.parse_args(["share", "project", PROJ, "--account", ACCT_1, "--role", "admin"])
    with contextlib.redirect_stderr(io.StringIO()) as err, pytest.raises(SystemExit) as exc3:
        relayhall_object_access.run_share(args, refuse_api)
    assert exc3.value.code == 1
    assert "\x1b" not in err.getvalue()
    assert "\n" not in err.getvalue().strip()


def test_blueprint_set_owner_and_cli_main_dispatch(monkeypatch):
    parser = argparse.ArgumentParser()
    relayhall_blueprints.register(parser.add_subparsers(dest="command"))
    calls = []

    def fake_api(method, path, body=None, **kw):
        calls.append((method, path, body))
        return {"success": True, "blueprint": {"id": PROJ, "ownerPrincipalId": ACCT_1}}

    args = parser.parse_args([
        "blueprint", "set-owner", "my-blueprint",
        "--owner", ACCT_1, "--reason", "Steward handoff", "--step-up-token", "bp-step-up",
    ])
    with contextlib.redirect_stdout(io.StringIO()) as out:
        relayhall_blueprints.run(args, fake_api)
    assert calls == [(
        "PUT",
        "/blueprints/my-blueprint/owner",
        {"ownerPrincipalId": ACCT_1, "reason": "Steward handoff", "stepUpToken": "bp-step-up"},
    )]
    assert json.loads(out.getvalue())["blueprint"]["ownerPrincipalId"] == ACCT_1

    # Invalid owner rejected before HTTP
    bad = parser.parse_args(["blueprint", "set-owner", "my-blueprint", "--owner", "bad", "--reason", "Steward"])
    with contextlib.redirect_stderr(io.StringIO()), pytest.raises(SystemExit) as exc:
        relayhall_blueprints.run(bad, mock.Mock())
    assert exc.value.code == 1

    # End-to-end main() dispatch for `share` and `access targets`
    cli = _load_cli()
    main_calls = []

    def stub_cli_api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        main_calls.append((method, path, data))
        return {"success": True, "grants": []}

    monkeypatch.setattr(cli, "api", stub_cli_api)
    monkeypatch.setattr(sys, "argv", ["relayhall", "share", "project", PROJ, "--account", ACCT_1, "--role", "user"])
    cli.main()
    assert main_calls[-1] == ("POST", f"/object-access/project/{PROJ}/grants", {
        "upserts": [{"subjectType": "account", "subjectId": ACCT_1, "role": "user"}],
        "removals": [],
    })
