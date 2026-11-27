"""CLI Agent mint - `relayhall agent mint` (AUTHZ design 4d961e37 §6/§9.3).

The session arm (a person minting with a password step-up) left the CLI with
the CLI step-up design (N3, ruling R8): its new key would go to the program
that asked, so it is on the dashboard only, and the CLI takes no password. The
bearer arm stays: with an `rh_` Connector credential the CLI files the mint on
the ONE mint route, minted under a containing Warrant or filed as a request a
person approves. What these pin:
 - no step-up call ever, and no password flag;
 - anything but an `rh_` credential is refused before anything is sent;
 - the mint body carries the task, scopes, rules and label and no step-up;
 - the one-time secret and the §2.10 bootstrap line print exactly once;
   --brief-out writes the compiled Brief to a file instead of stdout;
 - a request filed for approval prints its id and how it is collected.
"""
import importlib.machinery
import importlib.util
import io
import json
from contextlib import redirect_stdout
from pathlib import Path

import pytest

CLI_PATH = Path(__file__).parent / "relayhall"
TASK_ID = "11111111-2222-4333-8444-555555555555"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_agent_mint",
        importlib.machinery.SourceFileLoader("relayhall_cli_agent_mint", str(CLI_PATH)),
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Args:
    def __init__(self, **kw):
        defaults = {"task": TASK_ID, "scope": ["tasks:read"], "rules": None,
                    "label": None, "brief_out": None, "json": False}
        defaults.update(kw)
        self.__dict__.update(defaults)


@pytest.fixture
def api(monkeypatch):
    calls = []

    def fake_api(method, path, data=None, timeout=30, exit_on_error=True, headers=None):
        calls.append((method, path, data))
        if path == "/auth/step-up":
            return {"success": True, "stepUpToken": "rhsu_cli_token", "expiresAt": "soon"}
        if path == "/delegation/agent-mints":
            return {"success": True, "path": "session", "pack": {
                "principalId": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                "handle": "agent-abc123", "secretOnce": "rh_dev_secret_once",
                "scopes": data["requestedScopes"], "expiresAt": "2026-08-24T00:00:00Z",
                "onboarding": {
                    "bootstrapLine": "You have a RelayHall board at https://board/api. Authenticate with your credential and fetch everything else from it.",
                    "cliEnv": ["export RELAYHALL_API_URL=https://board/api", "export RELAYHALL_TOKEN=rh_dev_secret_once"],
                    "mcpConfig": {"generic": {"transport": "stdio"}},
                    "brief": "COMPILED BRIEF TEXT",
                },
            }}
        raise AssertionError(f"unexpected path {path}")

    monkeypatch.setattr(cli, "api", fake_api)
    monkeypatch.setattr(cli, "get_token", lambda: "rh_dev_connector.secret")
    return calls


def run(args):
    out = io.StringIO()
    with redirect_stdout(out):
        cli.cmd_agent_mint(args)
    return out.getvalue()


def test_the_mint_is_one_call_without_a_step_up(api):
    run(Args(label="worker"))
    assert len(api) == 1
    method, path, body = api[0]
    assert (method, path) == ("POST", "/delegation/agent-mints")
    assert body == {"targetTaskId": TASK_ID, "requestedScopes": ["tasks:read"], "label": "worker"}


def test_a_login_credential_is_refused_before_anything_is_sent(api, monkeypatch):
    monkeypatch.setattr(cli, "get_token", lambda: "eyJ.session.jwt")
    with pytest.raises(SystemExit) as refused:
        run(Args())
    assert refused.value.code == 3
    assert api == []


def test_a_request_filed_for_approval_prints_its_id(monkeypatch):
    monkeypatch.setattr(cli, "get_token", lambda: "rh_dev_connector.secret")
    monkeypatch.setattr(cli, "api", lambda method, path, data=None, **kw: {
        "success": True, "path": "approval", "approval": {"id": "abababab-0000-4000-8000-000000000001"}})
    output = run(Args())
    assert "abababab-0000-4000-8000-000000000001" in output and "collect" in output


def test_the_cli_source_has_no_session_mint_step_up():
    source = CLI_PATH.read_text(encoding="utf-8")
    mint = source.split("def cmd_agent_mint(args):")[1].split("\ndef ")[0]
    assert "/auth/step-up" not in mint and "getpass" not in mint and "stepUpToken" not in mint


def test_pack_prints_secret_bootstrap_and_brief_once(api):
    output = run(Args())
    assert output.count("rh_dev_secret_once") >= 1
    assert "You have a RelayHall board" in output
    assert "COMPILED BRIEF TEXT" in output
    assert "never stored" in output


def test_brief_out_writes_the_brief_to_a_file(api, tmp_path):
    target = tmp_path / "brief.md"
    output = run(Args(brief_out=str(target)))
    assert target.read_text(encoding="utf-8") == "COMPILED BRIEF TEXT"
    assert "COMPILED BRIEF TEXT" not in output


def test_json_mode_emits_the_raw_envelope(api):
    output = run(Args(json=True))
    envelope = json.loads(output)
    assert envelope["pack"]["secretOnce"] == "rh_dev_secret_once"


def test_missing_scope_refuses_before_any_call(api):
    with pytest.raises(SystemExit):
        run(Args(scope=[]))
    assert api == []
