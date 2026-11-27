"""F15 H1 (owner rulings E492, E553) - `relayhall holds self|list|get|set|release`.

These measure what the CLI SENDS (method, path, body), what it REFUSES before
sending (anything but an exact UUID, and a set or release attempted with an
`rh_` credential), the step-up it mints first and binds to
(connector.hold.release, the hold id), and what it PRINTS, including a server
refusal verbatim with its code, a hint and the stable exit code. The CLI decides
no authority itself: every verb is one REST call to the same route the
dashboard uses, and the read the MCP tool composes is the same path
(`GET /connector-holds/self`, pinned against the registry source below).
"""
import importlib.machinery
import importlib.util
import json
import io
import os
import re

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
CLI_PATH = os.path.join(HERE, "relayhall")
REGISTRY = os.path.join(HERE, "..", "backend", "src", "mcp", "registry.ts")
ROUTES = os.path.join(HERE, "..", "backend", "src", "routes", "connectorHolds.ts")

HOLD = "3b9d2c1e-5f4a-4b6c-8d7e-9f0a1b2c3d4e"
CONNECTOR = "6a1f0c2d-3e4b-4c5d-8e6f-7a8b9c0d1e2f"
SIBLING = "6a1f0c2d-3e4b-4c5d-8e6f-7a8b9c0d1e30"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_connector_holds", importlib.machinery.SourceFileLoader("relayhall_cli_connector_holds", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Board:
    """What the CLI asked the board to do; answers by path prefix, longest first."""

    def __init__(self, answers):
        self.calls = []
        self.answers = answers

    def __call__(self, method, path, data=None, headers=None):
        self.calls.append((method, path, data, headers or {}))
        for prefix in sorted(self.answers, key=len, reverse=True):
            if path.startswith(prefix):
                status, body = self.answers[prefix]
                return status, json.dumps(body)
        raise AssertionError(f"unexpected path {path}")


class Args:
    def __init__(self, **values):
        self.json = False
        for key, value in values.items():
            setattr(self, key, value)


@pytest.fixture(autouse=True)
def _no_network(monkeypatch):
    monkeypatch.setattr(cli, "resource_api", lambda *a, **k: pytest.fail("the test forgot to install a recorder"))
    monkeypatch.setattr(cli, "api", lambda *a, **k: pytest.fail("the hold verbs use resource_api only"))
    monkeypatch.setattr(cli, "get_token", lambda: "eyJ.session.jwt")
    # Owner ruling E645: the step-up password is typed at a hidden prompt on a terminal.
    monkeypatch.setattr(cli.sys, "stdin", _Terminal())
    monkeypatch.setattr("getpass.getpass", lambda prompt="": "hunter2")


class _Terminal(io.StringIO):
    def isatty(self):
        return True


def run(fn, args):
    with pytest.raises(SystemExit) as exit_info:
        fn(args)
    return exit_info.value.code


HELD = {"schemaVersion": "rh.connector-hold/1", "held": True, "connectorId": CONNECTOR,
        "holds": [{"id": HOLD, "reasonCode": "weekly-budget", "reasonText": "Weekly budget ahead of plan", "agentsOnly": False}],
        "message": "Work is on hold for this connector: Weekly budget ahead of plan."}
ONE = {"id": HOLD, "connectorId": CONNECTOR, "connectorHandle": "laptop", "holderKind": "plugin", "reasonCode": "weekly-budget",
       "reasonText": "Weekly budget ahead of plan", "agentsOnly": True, "openedAt": "2026-10-28T10:00:00.000Z",
       "expiresAt": None, "inForce": True, "closedHow": None, "release": None}


def test_self_reads_the_own_chain_route_and_prints_the_message(monkeypatch, capsys):
    board = Board({"/connector-holds/self": (200, HELD)})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_self, Args()) == 0
    assert board.calls == [("GET", "/connector-holds/self", None, {})]
    out = capsys.readouterr().out
    assert "ON HOLD" in out and HOLD in out and "weekly-budget" in out


def test_list_sends_the_state_and_an_exact_connector(monkeypatch, capsys):
    board = Board({"/connector-holds": (200, {"schemaVersion": "rh.connector-hold/1", "holds": [ONE]})})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_list, Args(all=False, connector=None)) == 0
    assert run(cli.cmd_holds_list, Args(all=True, connector=CONNECTOR.upper())) == 0
    assert [call[1] for call in board.calls] == ["/connector-holds?state=open", f"/connector-holds?state=all&connectorId={CONNECTOR}"]
    assert "(agents only)" in capsys.readouterr().out
    with pytest.raises(SystemExit) as refused:
        cli.cmd_holds_list(Args(all=False, connector="laptop"))
    assert refused.value.code == 2
    assert len(board.calls) == 2


def test_get_passes_the_concealed_not_found_through_with_the_same_exit(monkeypatch, capsys):
    board = Board({"/connector-holds/": (404, {"success": False, "code": "CONNECTOR_HOLD_NOT_FOUND", "message": "No connector hold with that id"})})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_get, Args(hold_id=HOLD)) == 4
    assert board.calls[0][:2] == ("GET", f"/connector-holds/{HOLD}")
    err = capsys.readouterr().err
    assert "CONNECTOR_HOLD_NOT_FOUND" in err and "available to you" in err


def test_set_sends_one_batch_with_the_fields_given(monkeypatch, capsys):
    board = Board({"/connector-holds/batch-set": (200, {"success": True, "opened": [HOLD], "kept": []})})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_set, Args(connector_ids=[CONNECTOR, SIBLING], reason_code="weekly-budget", reason="ahead of plan",
                                       expires_at=None, agents_only=True, new_crossing=False)) == 0
    assert board.calls == [("POST", "/connector-holds/batch-set", {
        "connectorIds": [CONNECTOR, SIBLING], "reasonCode": "weekly-budget", "reasonText": "ahead of plan", "agentsOnly": True}, {})]
    assert "Opened 1 hold(s)" in capsys.readouterr().out


def test_release_mints_the_step_up_first_then_sends_the_release(monkeypatch, capsys):
    board = Board({
        "/auth/step-up": (200, {"success": True, "stepUpToken": "rhsu_cli"}),
        "/connector-holds/": (200, {"success": True, "hold": {"id": HOLD, "release": {"until": "2026-10-29T10:00:00.000Z"}}}),
    })
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_release, Args(hold_id=HOLD, duration_hours=24.0, extra_share=5.0, extra_amount=None)) == 0
    assert board.calls[0][:3] == ("POST", "/auth/step-up", {"password": "hunter2", "action": "connector.hold.release", "targetId": HOLD})
    assert board.calls[1][:3] == ("POST", f"/connector-holds/{HOLD}/release", {"durationHours": 24.0, "extraShare": 5.0, "stepUpToken": "rhsu_cli"})
    assert "Released" in capsys.readouterr().out


@pytest.mark.parametrize("verb,args", [
    ("cmd_holds_release", dict(hold_id=HOLD, duration_hours=None, extra_share=None, extra_amount=None)),
    ("cmd_holds_set", dict(connector_ids=[CONNECTOR], reason_code="x", reason="y", expires_at=None, agents_only=False, new_crossing=False)),
])
def test_an_rh_credential_is_refused_before_anything_is_sent(monkeypatch, capsys, verb, args):
    board = Board({})
    monkeypatch.setattr(cli, "resource_api", board)
    monkeypatch.setattr(cli, "get_token", lambda: "rh_dev_abcdef.secret")
    assert run(getattr(cli, verb), Args(**args)) == 3
    assert board.calls == []
    assert "login-session act" in capsys.readouterr().err


def test_a_server_refusal_is_printed_with_its_hint_and_exit(monkeypatch, capsys):
    board = Board({
        "/auth/step-up": (200, {"success": True, "stepUpToken": "rhsu_cli"}),
        "/connector-holds/": (403, {"success": False, "code": "HOLD_RELEASE_REQUIRES_ADMINISTRATOR",
                                    "message": "Only an administrator releases a hold an administrator opened"}),
    })
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_release, Args(hold_id=HOLD, duration_hours=None, extra_share=None, extra_amount=None)) == 3
    err = capsys.readouterr().err
    assert "HOLD_RELEASE_REQUIRES_ADMINISTRATOR" in err and "Only an administrator" in err


def test_a_non_uuid_hold_is_refused_locally(monkeypatch):
    board = Board({})
    monkeypatch.setattr(cli, "resource_api", board)
    for verb in ("cmd_holds_get", "cmd_holds_release"):
        with pytest.raises(SystemExit) as refused:
            getattr(cli, verb)(Args(hold_id="latest", duration_hours=None, extra_share=None, extra_amount=None))
        assert refused.value.code == 2
    assert board.calls == []


def test_four_planes_one_route_each():
    """E537/E553/E603 parity: every CLI verb names a route the REST router mounts; MCP carries the two reads only."""
    cli_source = open(CLI_PATH, encoding="utf-8").read()
    block = cli_source[cli_source.index("# ── F15 H1 · connector holds"):cli_source.index("# ── F14-3b · who may use a knowledge source")]
    sent = sorted(set(re.findall(r'"(/connector-holds[^"?{]*)', block)) | set(re.findall(r'f"(/connector-holds/)\{hold_id\}', block)))
    # F15 H2 added the Budgets enrolment verbs to the same block (cli/test_connector_hold_enrolment.py measures them).
    assert sent == ["/connector-holds", "/connector-holds/", "/connector-holds/batch-set", "/connector-holds/enrolment",
                    "/connector-holds/enrolment/leave", "/connector-holds/self"]
    routes = open(ROUTES, encoding="utf-8").read()
    for path in ("'/self'", "'/'", "'/:id'", "'/batch-set'", "'/:id/release'"):
        assert f"router.{'post' if 'batch' in path or 'release' in path else 'get'}({path}" in routes
    registry = open(REGISTRY, encoding="utf-8").read()
    # `holds self` is relayhall_usage_hold_get; `holds list` is relayhall_usage_hold_list (owner ruling E603).
    assert re.findall(r"/connector-holds[A-Za-z/-]*", registry) == ["/connector-holds/self", "/connector-holds"]
    for tool in ("relayhall_usage_hold_get", "relayhall_usage_hold_list"):
        assert f"name: '{tool}'" in registry
