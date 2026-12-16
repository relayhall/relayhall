"""Card 008d6ef1 slice C: `relayhall connectors pair` and `connectors pairing list|approve|deny`.

Design "Connect your agent, last step" section 7 and T10; Verifier V-196
conditions K1, K2 and K4 (K4 as agreed in V-202 / D-55):

- every verb uses the kept `login --account` session and refuses an `rh_`
  credential (RELAYHALL_TOKEN or --token) before anything is sent;
- `pairing approve` runs only when standard input AND standard output are a
  terminal, prints the device name and the three words BEFORE it asks, sends
  the approval only on a typed yes, and asks for no step-up (D-46);
- `pair` prints the pairing code only inside the setup prompt, never a token,
  reserves the K1 scopes, and only when device confirmation is guaranteed;
- the CLI's prompt renderer equals the committed fixture byte for byte (the
  backend and frontend renderers are compared with the same fixture).
"""
import importlib.machinery
import importlib.util
import io
import json
import re
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

import pytest

HERE = Path(__file__).parent
CLI_PATH = HERE / "relayhall"
FIXTURE_DIR = HERE.parent / "backend" / "src" / "__tests__" / "fixtures" / "pairing-bootstrap-prompt"


def _load_cli():
    loader = importlib.machinery.SourceFileLoader("relayhall_cli_pairing_verbs", str(CLI_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


cli = _load_cli()
pairing = cli._pairing_verbs()
session_mod = cli._session_verbs()
from relayhall_connector import HARNESSES, HARNESS_SCOPES  # noqa: E402

CONNECTOR = "c0ffee00-0000-4000-8000-000000000001"
RESERVATION = "c0ffee00-0000-4000-8000-0000000000aa"
CREDENTIAL = "c0ffee00-0000-4000-8000-0000000000c1"
CREDENTIAL_2 = "c0ffee00-0000-4000-8000-0000000000c2"
API = "https://board.example/api"
RH = "rh_live_testkeyid.SECRET-agent-credential-7c1d"
TOKEN_PATTERN = re.compile(r"rh_[a-z]+_[A-Za-z0-9]+\.[A-Za-z0-9_-]+")
PHRASE = "amber-falcon-river"
DEVICE = "BUILD-PC-7"
SHA = "1234abcd" * 8
FP = "abcd1234" * 8
CODE = "RH-AB12-CD34-EF56"


class Args:
    def __init__(self, **kw):
        self.__dict__.update(kw)


class Stream(io.StringIO):
    """A text stream that says whether it is a terminal."""

    def __init__(self, text="", tty=True):
        super().__init__(text)
        self.tty = tty

    def isatty(self):
        return self.tty


class AnswerAfterReading(Stream):
    """Standard input that records what standard output held when the answer was read."""

    def __init__(self, answer, out):
        super().__init__("", tty=True)
        self.answer = answer
        self.out = out
        self.seen = None

    def readline(self, *a):
        self.seen = self.out.getvalue()
        return self.answer


def waiting_row(**overrides):
    row = {
        "id": RESERVATION, "connectorPrincipalId": CONNECTOR, "state": "awaiting_approval",
        "deviceName": DEVICE, "deviceOs": "windows-x64", "clientVersion": "1.9.0", "phrase": PHRASE,
        "expiresAt": "2026-12-06T12:10:00.000Z",
    }
    row.update(overrides)
    return row


class Board:
    """A recording double of the pairing routes."""

    def __init__(self, overrides=None):
        self.calls = []
        self.answers = {
            ("GET", "/connectors/pairing/policy"): (200, {"success": True, "policy": {"confirmNewDevice": True,
                                                                                         "codeTtlMinutes": 10}}),
            ("GET", "/connectors/client/status?platform=windows-x64"): (200, {
                "success": True, "configured": True, "instanceKeyFingerprint": FP,
                "platforms": [{"platform": "windows-x64", "servable": True, "verified": True,
                               "archiveFilename": "relayhall-connector-1.9.0-windows-x64.zip",
                               "archiveSha256": SHA, "sourceDigest": SHA}],
            }),
            ("GET", "/principals/me/connectors"): (200, {"connectors": [self.connector()]}),
            ("GET", "/principals/me"): (200, {"principal": {"handle": "owner"},
                                              "delegableScopes": list(HARNESS_SCOPES) + ["tasks:verify", "root"]}),
            ("POST", f"/connectors/{CONNECTOR}/pairing"): (201, {"success": True, "reservation": {
                "id": RESERVATION, "connectorPrincipalId": CONNECTOR, "pairingCode": CODE, "scopes": [],
                "transport": "any", "ttlMinutes": 10, "expiresAt": "2026-12-06T12:10:00.000Z",
                "confirmNewDevice": True}}),
            ("DELETE", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}"): (200, {"success": True}),
            ("GET", f"/connectors/{CONNECTOR}/pairing"): (200, {"success": True, "policy": {"confirmNewDevice": True},
                                                                "reservations": [waiting_row()]}),
            ("GET", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}"): (200, {"success": True,
                                                                              "policy": {"confirmNewDevice": True},
                                                                              "reservation": waiting_row()}),
            ("POST", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}/approve"): (200, {"success": True, "reservation": {
                "id": RESERVATION, "state": "approved", "deviceName": DEVICE, "phrase": PHRASE}}),
            ("POST", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}/deny"): (200, {"success": True}),
        }
        self.answers.update(overrides or {})

    @staticmethod
    def connector(credentials=None, **overrides):
        item = {
            "principalId": CONNECTOR, "handle": "connector-laptop", "status": "active", "connectorOrigin": "registry",
            "service": {"id": "s1", "slug": "my-laptop", "name": "My laptop", "description": "Claude Code"},
            "credentials": credentials if credentials is not None else [
                {"id": CREDENTIAL, "state": "live", "transport": "any",
                 "scopes": ["tasks:read", "tasks:write", "reports:write", "tasks:verify", "projects:write"]},
            ],
        }
        item.update(overrides)
        return item

    def call(self, method, path, data=None, **kwargs):
        self.calls.append((method, path, data))
        status, body = self.answers.get((method, path), (404, {"code": "NOT_FOUND", "message": "no such route"}))
        return status, json.dumps(body)

    def writes(self):
        return [c for c in self.calls if c[0] != "GET"]


def run(fn, *args, **kwargs):
    out, err = io.StringIO(), io.StringIO()
    code = None
    with redirect_stdout(out), redirect_stderr(err):
        try:
            code = fn(*args, **kwargs)
        except SystemExit as exc:
            code = exc.code
    return out.getvalue(), err.getvalue(), code


def approve_args():
    return Args(connector_id=CONNECTOR, reservation_id=RESERVATION)


def pair_args(**overrides):
    base = dict(connector_id=CONNECTOR, harness="claude-code", platform="windows-x64", from_credential=None,
                scopes=None, board=None, json=False)
    base.update(overrides)
    return Args(**base)


def run_pair(routes, **overrides):
    return run(pairing.run_pair, pair_args(**overrides), routes, API, HARNESSES, list(HARNESS_SCOPES))


# ── the prompt renderer: the shared fixture ─────────────────────────────────

FIXTURE = json.loads((FIXTURE_DIR / "inputs.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("name", sorted(FIXTURE["cases"]))
def test_the_cli_prompt_renderer_equals_the_committed_fixture(name):
    case = FIXTURE["cases"][name]
    expected = (FIXTURE_DIR / f"{name}.txt").read_bytes().decode("utf-8")
    rendered = pairing.compose_pairing_bootstrap_prompt(
        origin=case["origin"], harness=case["harness"], harness_label=case["harnessLabel"],
        platform=case["platform"], archive_filename=case["archiveFilename"], archive_sha256=case["archiveSha256"],
        instance_key_fingerprint=case["instanceKeyFingerprint"], pairing_code=case["pairingCode"],
        connector_name=case.get("connectorName"), trust_root=case.get("trustRoot"),
    )
    assert rendered == expected


def test_the_prompt_says_the_person_approves_on_the_page_and_never_tells_the_agent_to():
    case = FIXTURE["cases"]["windows-x64"]
    prompt = (FIXTURE_DIR / "windows-x64.txt").read_text(encoding="utf-8")
    assert f"\n4. {pairing.PAIRING_PERSON_APPROVES}\n" in prompt
    assert "I approve this device myself on the RelayHall page" in pairing.PAIRING_PERSON_APPROVES
    assert "never approve it yourself" in pairing.PAIRING_PERSON_APPROVES
    assert "approv" not in prompt.replace(pairing.PAIRING_PERSON_APPROVES, "").lower()
    assert case["pairingCode"] in prompt and not TOKEN_PATTERN.search(prompt)


@pytest.mark.parametrize("name", sorted(FIXTURE["cases"]))
def test_step_0_checks_connector_status_before_install_and_the_code_stays_on_stdin(name):
    """Card 008d6ef1 slice B, T6: `connector status` after the download, before `install`; code only on stdin."""
    case = FIXTURE["cases"][name]
    prompt = (FIXTURE_DIR / f"{name}.txt").read_text(encoding="utf-8")
    lines = prompt.split("\n")
    status = next(i for i, line in enumerate(lines) if line.startswith("2. Before installing, run: "))
    assert lines[status - 1].startswith("1. Download the RelayHall client")
    assert "connector install" in lines[status + (2 if case.get("trustRoot") else 1)]
    assert "connector status" in lines[status]
    assert f"harness {case['harness']} and board {case['origin'].rstrip('/')}" in lines[status]
    assert "stop here, change nothing, and ask me what to do" in lines[status]
    code = case["pairingCode"]
    assert prompt.count(code) == 1
    at = prompt.index(code)
    assert prompt[at - 1] == "'" and prompt[at + len(code):].startswith("' | ")
    assert code not in prompt[prompt.index("connector install"):]


# ── K2 / K4: the identity ───────────────────────────────────────────────────

@pytest.fixture
def kept_session(monkeypatch, tmp_path):
    """A kept `login --account` session, and a recording wire under the real Transport."""
    board = Board()
    monkeypatch.setattr(session_mod, "load_session",
                        lambda config_dir, api_url, now=None: {"cookie": "kept-cookie", "account": "owner",
                                                               "api": api_url})
    headers_seen = []

    def call(self, method, path, data=None, **kwargs):
        headers_seen.append(self.headers())
        return board.call(method, path, data)

    monkeypatch.setattr(session_mod.Transport, "call", call)
    monkeypatch.delenv("RELAYHALL_TOKEN", raising=False)
    monkeypatch.setattr(cli, "_CLI_TOKEN", None)
    board.headers_seen = headers_seen
    return board


def main(monkeypatch, *argv, stdin=None, stdout=None):
    monkeypatch.setattr(sys, "argv", ["relayhall", "--api", API, *argv])
    out = stdout if stdout is not None else Stream(tty=False)
    err = io.StringIO()
    if stdin is not None:
        monkeypatch.setattr(sys, "stdin", stdin)
    code = None
    with redirect_stdout(out), redirect_stderr(err):
        try:
            cli.main()
        except SystemExit as exc:
            code = exc.code
    return out.getvalue(), err.getvalue(), code


VERBS = [
    ["connectors", "pair", CONNECTOR, "--harness", "claude-code"],
    ["connectors", "pairing", "list", CONNECTOR],
    ["connectors", "pairing", "approve", CONNECTOR, RESERVATION],
    ["connectors", "pairing", "deny", CONNECTOR, RESERVATION],
]


@pytest.mark.parametrize("argv", VERBS, ids=["pair", "list", "approve", "deny"])
def test_an_rh_credential_in_the_environment_is_refused_before_anything_is_sent(monkeypatch, kept_session, argv):
    monkeypatch.setenv("RELAYHALL_TOKEN", RH)
    tty = Stream("yes\n", tty=True)
    _, err, code = main(monkeypatch, *argv, stdin=tty, stdout=Stream(tty=True))
    assert code == 3
    assert kept_session.calls == []
    assert "rh_ credential" in err and "nothing was sent" in err
    assert RH not in err


def test_an_rh_credential_given_as_token_is_refused_for_approve(monkeypatch, kept_session):
    _, err, code = main(monkeypatch, "--token", RH, "connectors", "pairing", "approve", CONNECTOR, RESERVATION,
                        stdin=Stream("yes\n", tty=True), stdout=Stream(tty=True))
    assert code == 3
    assert kept_session.calls == []


def test_without_a_kept_session_nothing_is_sent(monkeypatch, kept_session):
    monkeypatch.setattr(session_mod, "load_session", lambda *a, **k: None)
    _, err, code = main(monkeypatch, "connectors", "pairing", "list", CONNECTOR)
    assert code == 3
    assert kept_session.calls == []
    assert "login --account" in err


def test_the_verbs_send_the_kept_session_cookie_and_never_another_token(monkeypatch, kept_session):
    monkeypatch.setenv("RELAYHALL_TOKEN", "dashboard-jwt-not-a-connector-credential")
    out, err, code = main(monkeypatch, "connectors", "pairing", "list", CONNECTOR)
    assert code == 0
    assert kept_session.calls == [("GET", f"/connectors/{CONNECTOR}/pairing", None)]
    assert kept_session.headers_seen == [{"Cookie": f"{session_mod.SESSION_COOKIE}=kept-cookie"}]
    assert PHRASE in out and DEVICE in out


# ── K2: approve at an interactive terminal, words first ─────────────────────

@pytest.mark.parametrize("stdin_tty,stdout_tty", [(False, True), (True, False), (False, False)],
                         ids=["piped-answer", "captured-output", "neither"])
def test_approve_refuses_without_an_interactive_terminal_before_anything_is_sent(stdin_tty, stdout_tty):
    board = Board()
    out = Stream(tty=stdout_tty)
    _, err, code = run(pairing.run_approve, approve_args(), board, stdin=Stream("yes\n", tty=stdin_tty), stdout=out)
    assert code == 2
    assert board.calls == []
    assert "interactive terminal" in err and "nothing was sent" in err
    assert PHRASE not in out.getvalue()


def test_approve_through_the_cli_refuses_a_piped_answer(monkeypatch, kept_session):
    _, err, code = main(monkeypatch, "connectors", "pairing", "approve", CONNECTOR, RESERVATION,
                        stdin=Stream("yes\n", tty=False), stdout=Stream(tty=True))
    assert code == 2
    assert kept_session.calls == []


def test_approve_prints_the_device_name_and_the_three_words_before_it_asks():
    board = Board()
    out = Stream(tty=True)
    stdin = AnswerAfterReading("yes\n", out)
    _, _, code = run(pairing.run_approve, approve_args(), board, stdin=stdin, stdout=out)
    assert code == 0
    # What the person saw when they answered:
    assert stdin.seen is not None
    assert DEVICE in stdin.seen and PHRASE in stdin.seen
    assert stdin.seen.index(PHRASE) < stdin.seen.index("Approve this device?")
    # Read first, approve only after the answer; no step-up or any other call (D-46).
    assert board.calls == [
        ("GET", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}", None),
        ("POST", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}/approve", {}),
    ]
    assert "Approved" in out.getvalue()


def test_approve_through_the_cli_at_a_terminal_approves(monkeypatch, kept_session):
    out = Stream(tty=True)
    stdin = AnswerAfterReading("yes\n", out)
    _, _, code = main(monkeypatch, "connectors", "pairing", "approve", CONNECTOR, RESERVATION, stdin=stdin, stdout=out)
    assert code == 0
    assert PHRASE in stdin.seen and DEVICE in stdin.seen
    assert kept_session.writes() == [("POST", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}/approve", {})]


@pytest.mark.parametrize("answer", ["\n", "n\n", "no\n", "", "approve\n"])
def test_anything_but_yes_approves_nothing(answer):
    board = Board()
    out = Stream(tty=True)
    _, _, code = run(pairing.run_approve, approve_args(), board, stdin=Stream(answer, tty=True), stdout=out)
    assert code == 1
    assert board.writes() == []
    assert PHRASE in out.getvalue()


@pytest.mark.parametrize("row", [waiting_row(state="pending", phrase=None, deviceName=None),
                                 waiting_row(state="approved"), waiting_row(state="cancelled")],
                         ids=["no-device-yet", "already-approved", "cancelled"])
def test_approve_refuses_when_no_device_is_waiting(row):
    board = Board({("GET", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}"): (200, {"reservation": row})})
    _, err, code = run(pairing.run_approve, approve_args(), board, stdin=Stream("yes\n"), stdout=Stream())
    assert code == 5
    assert board.writes() == []


def test_approve_of_an_unknown_reservation_sends_nothing():
    board = Board({("GET", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}"): (404, {"code": "PAIRING_RESERVATION_NOT_FOUND", "message": "not found"})})
    _, _, code = run(pairing.run_approve, approve_args(), board, stdin=Stream("yes\n"), stdout=Stream())
    assert code == 4
    assert board.writes() == []


def test_board_text_in_the_device_name_is_made_inert():
    board = Board({("GET", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}"): (200, {
        "reservation": waiting_row(deviceName="evil\x1b[2Jname")})})
    out = Stream(tty=True)
    run(pairing.run_approve, approve_args(), board, stdin=Stream("n\n"), stdout=out)
    assert "\x1b" not in out.getvalue()


# ── pair: K1 scopes, the confirmation gate, the prompt ──────────────────────

def test_pair_reserves_the_k1_scopes_and_prints_the_prompt_with_the_code_once():
    board = Board()
    out, err, code = run_pair(board)
    assert code == 0
    posts = [c for c in board.calls if c[0] == "POST"]
    assert len(posts) == 1
    _, path, body = posts[0]
    assert path == f"/connectors/{CONNECTOR}/pairing"
    # The credential's scopes, cut to the harness set and to what is delegable; never tasks:verify.
    assert body["scopes"] == [s for s in HARNESS_SCOPES if s in ("tasks:read", "tasks:write", "reports:write",
                                                                  "projects:write")]
    assert "tasks:verify" not in body["scopes"]
    assert body == {"scopes": body["scopes"], "transport": "any", "label": "My laptop"}
    expected = pairing.compose_pairing_bootstrap_prompt(
        origin="https://board.example", harness="claude-code", harness_label="Claude Code", platform="windows-x64",
        archive_filename="relayhall-connector-1.9.0-windows-x64.zip", archive_sha256=SHA, instance_key_fingerprint=FP,
        pairing_code=CODE, connector_name="my-laptop")
    assert expected in out
    assert out.count(CODE) == 1
    assert not TOKEN_PATTERN.search(out + err)
    # The person approves; the line is addressed to them, after the prompt.
    assert out.index(expected) < out.index(f"relayhall connectors pairing approve {CONNECTOR} {RESERVATION}")


def test_pair_cuts_to_what_the_session_may_delegate_now():
    board = Board({("GET", "/principals/me"): (200, {"delegableScopes": ["tasks:read", "tasks:verify", "root"]})})
    _, _, code = run_pair(board)
    assert code == 0
    assert [c for c in board.calls if c[0] == "POST"][0][2]["scopes"] == ["tasks:read"]


def test_pair_without_a_live_credential_starts_from_the_harness_set_without_step_up_scopes():
    board = Board({("GET", "/principals/me/connectors"): (200, {"connectors": [Board.connector(credentials=[
        {"id": CREDENTIAL, "state": "revoked", "scopes": ["tasks:read"]}])]})})
    _, _, code = run_pair(board)
    assert code == 0
    sent = [c for c in board.calls if c[0] == "POST"][0][2]["scopes"]
    assert sent == list(HARNESS_SCOPES)
    assert "tasks:verify" not in sent and "root" not in sent


def test_pair_with_several_live_credentials_asks_which_one():
    two = [{"id": CREDENTIAL, "state": "live", "scopes": ["tasks:read"]},
           {"id": CREDENTIAL_2, "state": "live", "scopes": ["reports:write"], "transport": "mcp"}]
    board = Board({("GET", "/principals/me/connectors"): (200, {"connectors": [Board.connector(credentials=two)]})})
    _, err, code = run_pair(board)
    assert code == 2
    assert board.writes() == []
    board = Board({("GET", "/principals/me/connectors"): (200, {"connectors": [Board.connector(credentials=two)]})})
    _, _, code = run_pair(board, from_credential=CREDENTIAL_2)
    assert code == 0
    assert [c for c in board.calls if c[0] == "POST"][0][2] == {"scopes": ["reports:write"], "transport": "mcp",
                                                                "label": "My laptop"}


@pytest.mark.parametrize("scopes", ["tasks:read,tasks:verify", "grants:admin", " , "])
def test_pair_refuses_explicit_scopes_outside_the_harness_set_or_step_up_only(scopes):
    board = Board()
    _, _, code = run_pair(board, scopes=scopes)
    assert code == 2
    assert board.calls == []


@pytest.mark.parametrize("policy", [{"policy": {"confirmNewDevice": False}}, {"policy": {}}, {}],
                         ids=["off", "missing", "unreadable"])
def test_pair_reserves_nothing_when_device_confirmation_is_not_on(policy):
    board = Board({("GET", "/connectors/pairing/policy"): (200, policy)})
    _, err, code = run_pair(board)
    assert code == 5
    assert board.writes() == []
    assert "confirmation" in err


@pytest.mark.parametrize("status", [
    {"configured": False, "instanceKeyFingerprint": None, "platforms": []},
    {"configured": True, "instanceKeyFingerprint": FP, "platforms": [{"platform": "windows-x64", "servable": False}]},
    {"configured": True, "instanceKeyFingerprint": None, "platforms": [
        {"platform": "windows-x64", "servable": True, "archiveFilename": "a.zip", "archiveSha256": SHA}]},
], ids=["no-signing-key", "no-bundle", "no-instance-key"])
def test_pair_reserves_nothing_without_a_signed_client(status):
    board = Board({("GET", "/connectors/client/status?platform=windows-x64"): (200, status)})
    _, _, code = run_pair(board)
    assert code == 5
    assert board.writes() == []


def test_pair_cancels_and_hides_the_code_when_the_answer_says_confirmation_is_off():
    answer = {"success": True, "reservation": {"id": RESERVATION, "pairingCode": CODE, "confirmNewDevice": False,
                                               "expiresAt": "2026-12-06T12:10:00.000Z"}}
    board = Board({("POST", f"/connectors/{CONNECTOR}/pairing"): (201, answer)})
    out, err, code = run_pair(board)
    assert code == 5
    assert ("DELETE", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}", None) in board.calls
    assert CODE not in out + err
    assert "cancelled" in err


def test_pair_does_not_print_a_prompt_with_an_unexpected_code_shape():
    answer = {"success": True, "reservation": {"id": RESERVATION, "pairingCode": "X'; rm -rf ~; '",
                                               "confirmNewDevice": True}}
    board = Board({("POST", f"/connectors/{CONNECTOR}/pairing"): (201, answer)})
    out, err, code = run_pair(board)
    assert code == 7
    assert "rm -rf" not in out + err


def test_pair_of_a_connection_that_is_not_yours_reserves_nothing():
    board = Board({("GET", "/principals/me/connectors"): (200, {"connectors": []})})
    _, _, code = run_pair(board)
    assert code == 4
    assert board.writes() == []


def test_pair_board_override_and_api_origin():
    board = Board()
    out, _, code = run_pair(board, board="https://other.example/")
    assert code == 0
    assert "--board https://other.example --pair-stdin" in out
    _, _, code = run_pair(Board(), board="https://other.example/api")
    assert code == 2


# ── list and deny ───────────────────────────────────────────────────────────

def test_list_shows_codes_and_the_waiting_device_words():
    board = Board()
    out, _, code = run(pairing.run_list, Args(connector_id=CONNECTOR, json=False), board)
    assert code == 0
    assert "Device confirmation: on" in out
    assert RESERVATION in out and DEVICE in out and PHRASE in out


def test_deny_cancels_the_reservation_without_a_terminal():
    board = Board()
    out, _, code = run(pairing.run_deny, Args(connector_id=CONNECTOR, reservation_id=RESERVATION, json=False), board)
    assert code == 0
    assert board.calls == [("POST", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}/deny", {})]


@pytest.mark.parametrize("fn,args", [
    ("run_list", Args(connector_id="not-a-uuid", json=False)),
    ("run_deny", Args(connector_id=CONNECTOR, reservation_id="abc", json=False)),
])
def test_ids_must_be_exact_uuids(fn, args):
    board = Board()
    _, _, code = run(getattr(pairing, fn), args, board)
    assert code == 2
    assert board.calls == []


def test_a_board_refusal_keeps_its_stable_code():
    board = Board({("POST", f"/connectors/{CONNECTOR}/pairing/{RESERVATION}/approve"): (
        403, {"code": "OWNER_SESSION_REQUIRED", "message": "A current stored login session is required"})})
    _, err, code = run(pairing.run_approve, approve_args(), board, stdin=Stream("yes\n"), stdout=Stream())
    assert code == 3
    assert "OWNER_SESSION_REQUIRED" in err


def test_the_verbs_are_on_the_parser(monkeypatch):
    out, _, code = main(monkeypatch, "connectors", "pairing", "--help")
    assert code == 0
    assert "approve" in out and "deny" in out and "list" in out


# ── V-209 & V-218 hardening ─────────────────────────────────────────────────

def test_pair_explicit_scopes_are_cut_to_credential_and_session():
    board = Board({
        ("GET", "/principals/me/connectors"): (200, {"connectors": [Board.connector(credentials=[
            {"id": CREDENTIAL, "state": "live", "transport": "any", "scopes": ["tasks:read"]}])]})
    })
    _, err, code = run_pair(board, scopes="tasks:read,tasks:write")
    assert code == 0
    assert [c for c in board.calls if c[0] == "POST"][0][2]["scopes"] == ["tasks:read"]
    assert "Trimmed --scopes" in err and "tasks:write" in err

    board_none = Board({
        ("GET", "/principals/me/connectors"): (200, {"connectors": [Board.connector(credentials=[
            {"id": CREDENTIAL, "state": "live", "transport": "any", "scopes": ["tasks:read"]}])]})
    })
    _, err2, code2 = run_pair(board_none, scopes="tasks:write")
    assert code2 == 3
    assert board_none.writes() == []
    assert "nothing was reserved" in err2


@pytest.mark.parametrize("bad_board", [
    "https://board.example;rm -rf /",
    "https://bad host.example",
    "https://board.example:notaport",
    "https://user@board.example",
    "ftp://board.example",
])
def test_pair_refuses_malformed_board_origin_before_reserving(bad_board):
    board = Board()
    _, err, code = run_pair(board, board=bad_board)
    assert code == 2
    assert board.calls == []
    assert "--board" in err

    with pytest.raises(SystemExit) as exc:
        pairing.compose_pairing_bootstrap_prompt(
            origin=bad_board, harness="claude-code", harness_label="Claude Code",
            platform="windows-x64", archive_filename="a.zip", archive_sha256=SHA,
            instance_key_fingerprint=FP, pairing_code=CODE,
        )
    assert exc.value.code == 2


@pytest.mark.parametrize("platform", ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"])
def test_pair_supports_macos_and_linux_platforms(platform):
    status_payload = {
        "configured": True,
        "instanceKeyFingerprint": FP,
        "platforms": [{"platform": platform, "servable": True, "archiveFilename": f"relayhall-connector-1.9.0-{platform}.zip", "archiveSha256": SHA}],
    }
    board = Board({
        ("GET", f"/connectors/client/status?platform={platform}"): (200, status_payload),
        ("POST", f"/connectors/{CONNECTOR}/pairing"): (201, {
            "success": True,
            "reservation": {
                "id": RESERVATION,
                "connectorPrincipalId": CONNECTOR,
                "pairingCode": CODE,
                "clientPlatform": platform,
                "confirmNewDevice": True,
            },
        }),
    })
    out, err, code = run_pair(board, platform=platform)
    assert code == 0, err
    expected_tool = "shasum -a 256" if platform.startswith("darwin") else "sha256sum"
    assert expected_tool in out
    assert "<folder>/relayhall connector install" in out
    assert CODE in out


def test_pair_refuses_unsupported_platforms():
    board = Board()
    _, err, code = run_pair(board, platform="freebsd13-x64")
    assert code == 5
    assert board.calls == []
    assert "Unsupported client platform" in err
