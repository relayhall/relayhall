"""F15 H2 (owner ruling E492) - `relayhall holds enrolment|enrol|leave|observations|rollups|windows|readings`.

These measure what the CLI SENDS (method, path, body), what it REFUSES before
sending (an enrolment or a leave attempted with an `rh_` credential, a
non-UUID connector), the step-up it mints and binds to the target the board
names in its STEP_UP_REQUIRED answer, which read family it asks (the Account's
own in a login session, the hold Connector's with an `rh_` credential), and
what it PRINTS. The CLI decides no authority itself: each verb is the REST call
the dashboard makes, and none of it is on MCP (pinned against the registry).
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
SCOPES = os.path.join(HERE, "..", "backend", "src", "utils", "scopeMap.ts")

ACCOUNT = "4c2d1e0f-9a8b-4c7d-8e6f-5a4b3c2d1e0f"
ENROLMENT = "7e6d5c4b-3a29-4180-9f7e-6d5c4b3a2918"
CONNECTOR = "6a1f0c2d-3e4b-4c5d-8e6f-7a8b9c0d1e2f"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_connector_hold_enrolment", importlib.machinery.SourceFileLoader("relayhall_cli_connector_hold_enrolment", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


class Board:
    """What the CLI asked the board to do; answers by (method, path prefix), longest first, each queue in order."""

    def __init__(self, answers):
        self.calls = []
        self.answers = {key: list(value) for key, value in answers.items()}

    def __call__(self, method, path, data=None, headers=None):
        self.calls.append((method, path, data))
        for key in sorted(self.answers, key=lambda k: len(k[1]), reverse=True):
            if key[0] == method and path.startswith(key[1]):
                queue = self.answers[key]
                status, body = queue.pop(0) if len(queue) > 1 else queue[0]
                return status, json.dumps(body)
        raise AssertionError(f"unexpected {method} {path}")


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


STEP_UP_ENROL = (403, {"success": False, "code": "STEP_UP_REQUIRED", "message": "step-up",
                       "stepUp": {"action": "connector.hold.enrol", "targetId": ACCOUNT}})
ENROLLED = (201, {"success": True, "enrolment": {"id": ENROLMENT, "connectorId": CONNECTOR, "scopes": ["holds:write"]},
                  "credential": {"credentialId": "c1", "keyId": "k1", "secretOnce": "rh_dev_k1.secretvalue", "transport": "api",
                                 "scopes": ["holds:write"]}})


def test_enrol_asks_the_board_for_its_step_up_target_then_sends_once_with_the_token(monkeypatch, capsys):
    board = Board({
        ("POST", "/connector-holds/enrolment"): [STEP_UP_ENROL, ENROLLED],
        ("POST", "/auth/step-up"): [(200, {"success": True, "stepUpToken": "rhsu_cli"})],
    })
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_enrol, Args()) == 0
    assert board.calls == [
        ("POST", "/connector-holds/enrolment", {}),
        ("POST", "/auth/step-up", {"password": "hunter2", "action": "connector.hold.enrol", "targetId": ACCOUNT}),
        ("POST", "/connector-holds/enrolment", {"stepUpToken": "rhsu_cli"}),
    ]
    out = capsys.readouterr().out
    assert "shown ONCE" in out and "rh_dev_k1.secretvalue" in out and CONNECTOR in out


def test_leave_binds_its_step_up_to_the_enrolment_the_board_names(monkeypatch, capsys):
    board = Board({
        ("POST", "/connector-holds/enrolment/leave"): [
            (403, {"code": "STEP_UP_REQUIRED", "stepUp": {"action": "connector.hold.leave", "targetId": ENROLMENT}}),
            (200, {"success": True, "revokedCredentials": ["c1"], "closedHolds": ["h1", "h2"]})],
        ("POST", "/auth/step-up"): [(200, {"success": True, "stepUpToken": "rhsu_leave"})],
    })
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_leave, Args()) == 0
    assert board.calls[1] == ("POST", "/auth/step-up", {"password": "hunter2", "action": "connector.hold.leave", "targetId": ENROLMENT})
    assert board.calls[2] == ("POST", "/connector-holds/enrolment/leave", {"stepUpToken": "rhsu_leave"})
    assert "1 credential(s) revoked, 2 hold(s) closed" in capsys.readouterr().out


def test_a_refusal_before_the_step_up_is_printed_with_its_hint_and_no_step_up(monkeypatch, capsys):
    board = Board({("POST", "/connector-holds/enrolment"): [
        (403, {"success": False, "code": "HOLD_ENROLMENT_READ_ONLY_ROLE", "message": "a viewer never enrols"})]})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_enrol, Args()) == 3
    assert [call[1] for call in board.calls] == ["/connector-holds/enrolment"]
    err = capsys.readouterr().err
    assert "HOLD_ENROLMENT_READ_ONLY_ROLE" in err and "viewer session never enrols" in err


@pytest.mark.parametrize("verb", ["cmd_holds_enrol", "cmd_holds_leave"])
def test_an_rh_credential_never_enrols_or_leaves(monkeypatch, capsys, verb):
    board = Board({})
    monkeypatch.setattr(cli, "resource_api", board)
    monkeypatch.setattr(cli, "get_token", lambda: "rh_dev_abcdef.secret")
    assert run(getattr(cli, verb), Args()) == 3
    assert board.calls == []
    assert "login-session act" in capsys.readouterr().err


def test_enrolment_status_is_one_read(monkeypatch, capsys):
    board = Board({("GET", "/connector-holds/enrolment"): [(200, {"enrolled": True, "enrolment": {
        "id": ENROLMENT, "connectorId": CONNECTOR, "connectorHandle": "connector-budgets", "enrolledAt": "2026-10-29T08:00:00.000Z",
        "liveCredentials": 1, "scopes": ["holds:write"]}})]})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_enrolment, Args()) == 0
    assert board.calls == [("GET", "/connector-holds/enrolment", None)]
    assert "connector-budgets" in capsys.readouterr().out


def test_reads_go_to_the_account_family_in_a_session_and_the_holder_family_with_an_rh_credential(monkeypatch):
    board = Board({("GET", "/connector-holds/"): [(200, {"observations": [], "rollups": {"hours": [], "cost": []}, "releaseWindows": []})]})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_observations, Args(from_="2026-10-28T00:00:00Z", to=None, connector=CONNECTOR.upper(), window="weekly")) == 0
    assert run(cli.cmd_holds_rollups, Args(from_=None, to=None, connector=None)) == 0
    assert run(cli.cmd_holds_windows, Args(all=True, connector=None)) == 0
    monkeypatch.setattr(cli, "get_token", lambda: "rh_dev_k1.secret")
    assert run(cli.cmd_holds_windows, Args(all=False, connector=None)) == 0
    assert [call[1] for call in board.calls] == [
        f"/connector-holds/account/observations?from=2026-10-28T00%3A00%3A00Z&connectorId={CONNECTOR}&windowId=weekly",
        "/connector-holds/account/rollups",
        "/connector-holds/account/release-windows?state=all",
        "/connector-holds/holder/release-windows",
    ]


def test_a_non_uuid_connector_is_refused_locally(monkeypatch):
    board = Board({})
    monkeypatch.setattr(cli, "resource_api", board)
    with pytest.raises(SystemExit) as refused:
        cli.cmd_holds_observations(Args(from_=None, to=None, connector="laptop", window=None))
    assert refused.value.code == 2
    assert board.calls == []


def test_readings_is_the_hold_connector_read_only(monkeypatch, capsys):
    board = Board({("GET", "/connector-holds/holder/readings"): [(200, {"asOf": "now", "connectors": [{}], "holds": [], "releaseWindows": [], "observations": []})]})
    monkeypatch.setattr(cli, "resource_api", board)
    assert run(cli.cmd_holds_readings, Args(from_=None, to=None, connector=None)) == 2
    assert board.calls == []
    monkeypatch.setattr(cli, "get_token", lambda: "rh_dev_k1.secret")
    assert run(cli.cmd_holds_readings, Args(from_=None, to=None, connector=None)) == 0
    assert board.calls == [("GET", "/connector-holds/holder/readings", None)]


def test_four_planes_the_routes_exist_and_none_is_on_mcp():
    """E537 parity: each verb's route is mounted with the scope the CLI relies on; MCP carries none of them."""
    routes = open(ROUTES, encoding="utf-8").read()
    for mount in ("router.get('/enrolment'", "router.post('/enrolment'", "router.post('/enrolment/leave'",
                  "const HOLDER_READ_PATHS = ['connectors', 'observations', 'rollups', 'release-windows', 'readings']",
                  "const ACCOUNT_READ_PATHS = ['observations', 'rollups', 'release-windows']"):
        assert mount in routes
    scopes = open(SCOPES, encoding="utf-8").read()
    assert "holder\\/(connectors|observations|rollups|release-windows|readings)$/, methods: ['GET'], scope: 'holds:write'" in scopes
    assert "account\\/(observations|rollups|release-windows)$/, methods: ['GET'], scope: 'services:read'" in scopes
    registry = open(REGISTRY, encoding="utf-8").read()
    # The two hold reads on MCP are the own-hold read and the H1 list (E603); no enrolment, holder or Account read.
    assert re.findall(r"/connector-holds[A-Za-z/-]*", registry) == ["/connector-holds/self", "/connector-holds"]
