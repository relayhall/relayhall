"""The ratified Credential CLI noun (AZ-S3, review 87fec3e2 B3).

Vocabulary b94dd86e retires `key` as a command noun with NO compatibility
alias (§1/§7): `relayhall credential <verb>` is the only owner-facing form.
These prove the parser accepts `credential` and REJECTS `key`.
"""
import importlib.machinery
import importlib.util
import subprocess
import sys
from pathlib import Path

CLI_PATH = Path(__file__).parent / "relayhall"


def run_cli(*argv):
    return subprocess.run(
        [sys.executable, str(CLI_PATH), *argv],
        capture_output=True, text=True, timeout=30,
    )


def test_credential_noun_is_accepted():
    result = run_cli("credential", "--help")
    assert result.returncode == 0
    assert "issue" in result.stdout
    assert "rotate" in result.stdout


def test_retired_key_noun_is_rejected():
    result = run_cli("key", "--help")
    assert result.returncode != 0
    combined = result.stdout + result.stderr
    assert "invalid choice" in combined


# ── Clean-install rehearsal, 5 Dec 2026, gap G5 ──────────────────────────────
#
# A new operator followed the obvious path, `principal create --kind service`
# then `credential issue`, and the board refused ACCOUNTS_ARE_KEYLESS. The CLI
# now says so BEFORE anything is sent, and `connectors create` makes the one
# request the dashboard's Connect your agent wizard makes.

import io
import json
from contextlib import redirect_stdout, redirect_stderr

import pytest


def _load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_credential_noun",
        importlib.machinery.SourceFileLoader("relayhall_cli_credential_noun", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = _load_cli()

ACCOUNT_ID = "22222222-0000-4000-8000-000000000001"
CONNECTOR_ID = "22222222-0000-4000-8000-000000000002"
OWNER_ID = "22222222-0000-4000-8000-000000000003"
SECRET = "rh_live_testkeyid.SECRET-VALUE-shown-once-7c1d"


class Args:
    def __init__(self, **kw):
        self.__dict__.update(kw)


def _run(fn, args):
    out, err = io.StringIO(), io.StringIO()
    code = None
    with redirect_stdout(out), redirect_stderr(err):
        try:
            fn(args)
        except SystemExit as exc:
            code = exc.code
    return out.getvalue(), err.getvalue(), code


@pytest.fixture
def board(monkeypatch):
    calls = []
    principals = [
        {"id": ACCOUNT_ID, "kind": "service", "handle": "ci-claude-code", "parentPrincipalId": None},
        {"id": OWNER_ID, "kind": "human", "handle": "admin", "parentPrincipalId": None},
        {"id": CONNECTOR_ID, "kind": "service", "handle": "connector-ci", "parentPrincipalId": OWNER_ID},
    ]

    def fake_api(method, path, data=None, **kwargs):
        calls.append((method, path, data))
        if (method, path) == ("GET", "/principals"):
            return {"principals": principals}
        return {"keyId": "k", "scopes": data.get("scopes") if data else [], "secretOnce": SECRET}

    monkeypatch.setattr(cli, "api", fake_api)
    fake_api.calls = calls
    return fake_api


def _writes(calls):
    return [c for c in calls if c[0] != "GET"]


@pytest.mark.parametrize("who", ["ci-claude-code", "admin", ACCOUNT_ID[:8]])
def test_credential_issue_on_an_account_is_refused_before_anything_is_sent(board, who):
    _, err, code = _run(cli.cmd_key_issue, Args(principal=who, scopes="tasks:read", label=None, expires_at=None))
    assert code == 6
    assert _writes(board.calls) == []
    assert "Accounts hold no bearer credentials" in err
    assert "relayhall connectors create" in err
    assert "Connect your agent" in err


def test_the_refusal_for_a_service_account_names_it_as_the_owner(board):
    _, err, _ = _run(cli.cmd_key_issue, Args(principal="ci-claude-code", scopes="tasks:read", label=None, expires_at=None))
    assert f"--owner {ACCOUNT_ID}" in err


def test_credential_issue_on_a_connector_still_issues(board):
    # The control: a principal with a parent is a Connector, and the verb sends.
    out, _, code = _run(cli.cmd_key_issue, Args(principal="connector-ci", scopes="tasks:read", label=None, expires_at=None))
    assert code is None
    assert _writes(board.calls) == [("POST", f"/principals/{CONNECTOR_ID}/credentials", {"scopes": ["tasks:read"]})]
    assert SECRET in out


def test_a_listing_without_the_parent_field_leaves_the_decision_to_the_board(board, monkeypatch):
    def fake_api(method, path, data=None, **kwargs):
        board.calls.append((method, path, data))
        if path == "/principals":
            return {"principals": [{"id": ACCOUNT_ID, "kind": "service", "handle": "old-board"}]}
        return {"keyId": "k", "scopes": [], "secretOnce": SECRET}
    monkeypatch.setattr(cli, "api", fake_api)
    _, _, code = _run(cli.cmd_key_issue, Args(principal="old-board", scopes="tasks:read", label=None, expires_at=None))
    assert code is None
    assert len(_writes(board.calls)) == 1


def test_principal_create_service_points_at_connectors_create(monkeypatch):
    monkeypatch.setattr(cli, "api", lambda m, p, d=None, **k: {"principal": {"id": ACCOUNT_ID, "handle": "svc"}})
    out, _, _ = _run(cli.cmd_principal_create, Args(handle="svc", kind="service", purpose="Runs the nightly build.",
                                                     display_name=None, role=None))
    assert f"relayhall connectors create --name <name> --owner {ACCOUNT_ID}" in out


# ── connectors create: the wizard's route ───────────────────────────────────

class FakeTransport:
    def __init__(self, status=201, envelope=None, delegable=None):
        self.calls = []
        self.delegable = delegable
        self.status = status
        self.envelope = envelope if envelope is not None else {
            "success": True,
            "service": {"id": "33333333-0000-4000-8000-000000000001", "slug": "ci-claude-code", "name": "CI Claude Code"},
            "connectorPrincipalId": CONNECTOR_ID,
            "onboarding": {
                "boardEndpoint": "http://localhost:8082/api",
                "credential": {"secretOnce": SECRET, "keyId": "testkeyid"},
                "bootstrapPrompt": "Start with relayhall_brief_compile.",
                "configurationGuidance": ["Keep the credential out of files."],
            },
        }

    def call(self, method, path, data=None, **kwargs):
        self.calls.append((method, path, data))
        if (method, path) == ("GET", "/principals/me"):
            if self.delegable is None:
                return 200, json.dumps({"principal": {"handle": "admin"}})
            return 200, json.dumps({"principal": {"handle": "admin"}, "delegableScopes": self.delegable})
        return self.status, json.dumps(self.envelope)

    def posts(self):
        return [c for c in self.calls if c[0] == "POST"]


def _create_args(**overrides):
    base = dict(name="CI Claude Code", slug=None, description=None, scopes=None, transport="any",
                owner=None, automation=False, person=False, json=False)
    base.update(overrides)
    return Args(**base)


@pytest.fixture
def session(monkeypatch):
    transport = FakeTransport()
    monkeypatch.setattr(cli, "_connector_create_transport", lambda: transport)
    return transport


def test_connectors_create_sends_the_wizard_request(session):
    from relayhall_connector import HARNESS_SCOPES
    out, _, code = _run(cli.cmd_connectors_create, _create_args())
    assert code is None
    assert len(session.posts()) == 1
    method, path, body = session.posts()[0]
    assert (method, path) == ("POST", "/services")
    assert body["kind"] == "connector"
    assert body["slug"] == "ci-claude-code"
    assert body["creationFlow"] == "token"
    assert body["issueCredential"] == {"scopes": list(HARNESS_SCOPES), "label": "CI Claude Code", "transport": "any"}
    assert "ownerAccountId" not in body
    # The credential is printed once, with the warning, and the bootstrap prompt follows it.
    assert out.count(SECRET) == 1
    assert "only time the full key is shown" in out
    assert "BOOTSTRAP PROMPT" in out


def test_connectors_create_carries_an_owner_and_explicit_scopes(session):
    _run(cli.cmd_connectors_create, _create_args(owner=OWNER_ID, scopes="tasks:read, reports:write",
                                                 transport="api", slug="nightly"))
    # Explicit scopes: no delegable-set read, one request.
    assert len(session.calls) == 1
    _, _, body = session.calls[0]
    assert body["ownerAccountId"] == OWNER_ID
    assert body["slug"] == "nightly"
    assert body["issueCredential"]["scopes"] == ["tasks:read", "reports:write"]
    assert body["issueCredential"]["transport"] == "api"


@pytest.mark.parametrize("overrides", [dict(name="  "), dict(slug="Not A Slug"), dict(owner="admin"), dict(scopes=" , ")])
def test_connectors_create_refuses_a_certain_refusal_locally(session, overrides):
    _, _, code = _run(cli.cmd_connectors_create, _create_args(**overrides))
    assert code == 2
    assert session.calls == []


def test_the_default_is_the_harness_set_cut_to_what_the_session_may_delegate(monkeypatch):
    from relayhall_connector import HARNESS_SCOPES
    delegable = [s for s in HARNESS_SCOPES if s not in ("projects:write", "phases:write")] + ["root", "grants:admin"]
    transport = FakeTransport(delegable=delegable)
    monkeypatch.setattr(cli, "_connector_create_transport", lambda: transport)
    _, err, code = _run(cli.cmd_connectors_create, _create_args())
    assert code is None
    _, _, body = transport.posts()[0]
    sent = body["issueCredential"]["scopes"]
    assert sent == [s for s in HARNESS_SCOPES if s not in ("projects:write", "phases:write")]
    assert "root" not in sent and "grants:admin" not in sent
    assert "projects:write" in err and "phases:write" in err


def test_a_session_that_may_delegate_no_harness_scope_sends_nothing(monkeypatch):
    transport = FakeTransport(delegable=["grants:admin"])
    monkeypatch.setattr(cli, "_connector_create_transport", lambda: transport)
    _, _, code = _run(cli.cmd_connectors_create, _create_args())
    assert code == 3
    assert transport.posts() == []


def test_a_refused_registration_says_nothing_was_created(monkeypatch):
    transport = FakeTransport(status=422, envelope={"success": False, "code": "ROOT_NOT_MINTABLE", "message": "root is never delegable"})
    monkeypatch.setattr(cli, "_connector_create_transport", lambda: transport)
    out, err, code = _run(cli.cmd_connectors_create, _create_args(scopes="root"))
    assert code == 6
    assert "ROOT_NOT_MINTABLE" in err
    assert "nothing was created" in err
    assert SECRET not in out + err


def test_connectors_create_refuses_an_rh_credential_before_sending(monkeypatch, tmp_path):
    monkeypatch.setattr(cli, "_CLI_TOKEN", None)
    monkeypatch.setenv("RELAYHALL_TOKEN", "rh_live_abc.def")
    sent = []
    monkeypatch.setattr(cli._session_verbs(), "http_call", lambda *a, **k: sent.append(a) or (201, "{}", {}))
    _, err, code = _run(cli.cmd_connectors_create, _create_args())
    assert code == 3
    assert "login-session act" in err
    assert sent == []


def test_connectors_create_without_a_session_asks_for_login_account(monkeypatch, tmp_path):
    monkeypatch.setattr(cli, "_CLI_TOKEN", None)
    monkeypatch.delenv("RELAYHALL_TOKEN", raising=False)
    monkeypatch.setattr(cli, "CONFIG_DIR", str(tmp_path))
    _, err, code = _run(cli.cmd_connectors_create, _create_args())
    assert code == 3
    assert "relayhall login --account" in err


def test_connectors_create_uses_the_kept_account_session(monkeypatch, tmp_path):
    monkeypatch.setattr(cli, "_CLI_TOKEN", None)
    monkeypatch.delenv("RELAYHALL_TOKEN", raising=False)
    monkeypatch.setattr(cli, "CONFIG_DIR", str(tmp_path))
    monkeypatch.setattr(cli, "get_api_url", lambda: "http://localhost:3001")
    (tmp_path / "session.json").write_text(json.dumps({
        "api": "http://localhost:3001", "account": "admin", "cookie": "COOKIE-VALUE",
        "expiresAt": "2999-01-01T00:00:00Z", "expiresAtEpoch": 32472144000,
    }))
    transport = cli._connector_create_transport()
    assert transport.cookie == "COOKIE-VALUE"
    assert transport.bearer is None


def test_connectors_create_is_on_the_parser():
    result = run_cli("connectors", "create", "--help")
    assert result.returncode == 0
    assert "--owner" in result.stdout
    assert "login --account" in result.stdout
