"""Slice S-D2 - `relayhall telemetry presence | sessions | session | stats` (telemetry second-wave design,
owner ruling E888 section 3.3; owner rule E537: the four planes are equal).

These measure what the CLI SENDS (one GET of the route, carrying only the flags given, under the route's own
names, so the narrowing and every refusal stay the board's), what it PRINTS (reported strings inert, an effort
only from the closed list, "not stated" as a share, All tokens with its unknown-convention part named), that
--json is the board's body with every non-ASCII character escaped, refusals included, and that a refusal keeps
the board's code and the stable exit code (a foreign session and a missing one print the same). The last test
runs the CLI as a separate process against a recording HTTP stub, so the path and the credential cross the
wire. Which rows a real credential gets, beside REST and MCP, is measured against PostgreSQL in
backend/src/__tests__/telemetryProjectionAuthorization.test.ts (the S-D2 parity block).
"""
import http.server
import importlib.machinery
import importlib.util
import json
import os
import re
import subprocess
import sys
import threading

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
CLI_PATH = os.path.join(HERE, "relayhall")
ENVELOPE_TS = os.path.join(HERE, "..", "backend", "src", "types", "TelemetryEnvelope.ts")

CONNECTOR = "22222222-2222-4222-8222-222222222222"
REF = "rhs_" + "a" * 27
HOSTILE = "Evil\x1b[31m‮Name\nforged line"


def load_cli():
    spec = importlib.util.spec_from_loader(
        "relayhall_cli_telemetry_reads", importlib.machinery.SourceFileLoader("relayhall_cli_telemetry_reads", CLI_PATH))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cli = load_cli()


def session_row(**over):
    row = {
        "sessionRef": REF, "connectorId": CONNECTOR, "connectorHandle": "conn", "connectorDisplayName": HOSTILE,
        "sourceProduct": "codex", "state": "finished", "startedAt": "2026-11-14T00:00:00.000Z",
        "lastSeenAt": "2026-11-14T00:01:00.000Z", "lastPhase": "completed", "eventCount": 2, "errorCount": 0,
        "models": ["gpt-6\x07"], "efforts": ["turbo", "low"], "inputTokens": 100, "outputTokens": 20, "totalTokens": 120,
        "allTokens": 120, "allTokensUnknownConvention": 0, "requests": 1,
    }
    row.update(over)
    return row


SESSIONS = {"success": True, "scope": {"kind": "account"}, "sessions": [session_row()], "hiddenCount": 2, "shortCount": 2,
            "total": 1, "offset": 0, "limit": 50, "nextOffset": None, "windowDays": 7, "windowStart": "2026-11-07T00:00:00.000Z",
            "includeShort": False, "shortSession": {"maxEvents": 3, "minDurationMs": 120000}}
STATS = {
    "success": True, "scope": {"kind": "account"}, "windowDays": 7, "windowStart": "2026-11-07T00:00:00.000Z",
    "totals": {"events": 5, "sessions": 3, "sources": 1, "errors": 0, "requests": 3, "inputTokens": 205, "outputTokens": 35,
               "cachedReadTokens": 90, "reasoningTokens": 0, "toolTokens": 0, "totalTokens": 240, "allTokens": 320,
               "allTokensUnknownConvention": 10, "shortSessions": 0, "shortSessionEvents": 0},
    "modelMix": [
        {"provider": "vertexai", "model": "gemini-3", "events": 1, "inputTokens": 20, "outputTokens": 5, "totalTokens": 25,
         "allTokens": 25, "allTokensUnknownConvention": 0},
        {"provider": "acme", "model": "acme-1", "events": 1, "inputTokens": 5, "outputTokens": 5, "totalTokens": 10,
         "allTokens": 10, "allTokensUnknownConvention": 10},
    ],
    "effortMix": [{"effort": "low", "sessions": 1}, {"effort": "ultra", "sessions": 9}, {"effort": None, "sessions": 1}],
    "cost": [], "coverage": [],
}
NOT_FOUND = {"success": False, "code": "TELEMETRY_SESSION_NOT_FOUND", "error": "No such session"}


class Args:
    def __init__(self, **values):
        self.json = False
        for key, value in values.items():
            setattr(self, key, value)


def answering(calls, status, body):
    def resource_api(method, path, data=None, headers=None):
        calls.append((method, path, data))
        return status, json.dumps(body)
    return resource_api


def run(command, args):
    with pytest.raises(SystemExit) as exit_info:
        command(args)
    return exit_info.value.code


@pytest.mark.parametrize("command, args, path", [
    ("cmd_telemetry_presence", {}, "/telemetry/presence"),
    ("cmd_telemetry_presence", {"window_days": 3, "limit": 9}, "/telemetry/presence?windowDays=3&limit=9"),
    ("cmd_telemetry_sessions", {}, "/telemetry/sessions"),
    ("cmd_telemetry_sessions", {"include_short": True, "connector": CONNECTOR, "product": "codex", "offset": 50},
     f"/telemetry/sessions?offset=50&includeShort=true&connectorId={CONNECTOR}&sourceProduct=codex"),
    ("cmd_telemetry_sessions", {"connector": "not-a-uuid"}, "/telemetry/sessions?connectorId=not-a-uuid"),
    ("cmd_telemetry_session", {"session_ref": REF, "connector": CONNECTOR, "product": "codex"},
     f"/telemetry/sessions/{REF}?connectorId={CONNECTOR}&sourceProduct=codex"),
    ("cmd_telemetry_session", {"session_ref": "../stats", "connector": None, "product": None, "events": 5},
     "/telemetry/sessions/..%2Fstats?events=5"),
    ("cmd_telemetry_stats", {"window_days": 30}, "/telemetry/stats?windowDays=30"),
])
def test_one_get_of_the_route_with_only_the_flags_given(monkeypatch, capsys, command, args, path):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {"success": True}))
    assert run(getattr(cli, command), Args(**args)) == 0
    assert calls == [("GET", path, None)]


def test_sessions_print_reported_text_inert_and_an_effort_only_from_the_closed_list(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, SESSIONS))
    assert run(cli.cmd_telemetry_sessions, Args()) == 0
    out = capsys.readouterr().out
    assert "\x1b" not in out and "‮" not in out and "\x07" not in out
    assert "forged line" in out and "\nforged line" not in out
    assert "effort low" in out and "turbo" not in out
    assert "all tokens 120" in out
    assert "2 short sessions hidden" in out


def test_a_session_with_no_stated_effort_shows_none_and_the_unknown_convention_is_named(monkeypatch, capsys):
    body = {"success": True, "session": session_row(efforts=[], allTokens=10, allTokensUnknownConvention=10),
            "events": [{"observedAt": "t1", "kind": "usage", "reasoningEffort": "ludicrous", "allTokens": 10,
                        "allTokensUnknownConvention": 10, "inputTokens": 5, "outputTokens": 5}], "truncated": False, "actions": []}
    monkeypatch.setattr(cli, "resource_api", answering([], 200, body))
    assert run(cli.cmd_telemetry_session, Args(session_ref=REF, connector=CONNECTOR, product="codex")) == 0
    out = capsys.readouterr().out
    assert "effort -" in out and "ludicrous" not in out
    assert "all tokens 10 (of which 10 convention unknown)" in out
    assert "t1  usage  tokens in 5 out 5 all 10 (of which 10 convention unknown)" in out


def test_stats_name_not_stated_as_a_share_and_drop_an_effort_off_the_list(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, STATS))
    assert run(cli.cmd_telemetry_stats, Args()) == 0
    out = capsys.readouterr().out
    assert "Reasoning effort (sessions): low 1, not stated 1" in out
    assert "ultra" not in out
    assert "All tokens: 320 (of which 10 convention unknown)" in out
    assert "Tokens as reported: input 205, output 35, cached read 90" in out
    # S-D3: a GenAI/OpenInference row on any provider has allTokensUnknownConvention=0 and prints without the unknown suffix.
    assert "  Model vertexai gemini-3: 1 events, all tokens 25\n" in out
    assert "  Model acme acme-1: 1 events, all tokens 10 (of which 10 convention unknown)" in out


def test_json_is_the_boards_body_with_non_ascii_escaped(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, SESSIONS))
    assert run(cli.cmd_telemetry_sessions, Args(json=True)) == 0
    out = capsys.readouterr().out
    assert "‮" not in out and "\x1b" not in out and "\\u202e" in out
    assert json.loads(out) == SESSIONS


def test_a_refusal_keeps_the_boards_code_and_the_stable_exit_code_in_both_modes(monkeypatch, capsys):
    refused = {"success": False, "code": "INSUFFICIENT_SCOPE", "error": "Requires services:read"}
    monkeypatch.setattr(cli, "resource_api", answering([], 403, refused))
    assert run(cli.cmd_telemetry_stats, Args()) == 3
    assert "[INSUFFICIENT_SCOPE]" in capsys.readouterr().err
    assert run(cli.cmd_telemetry_stats, Args(json=True)) == 3
    assert json.loads(capsys.readouterr().out) == refused


def test_a_foreign_session_and_a_missing_one_print_the_same(monkeypatch, capsys):
    printed = []
    for ref in (REF, "rhs_" + "b" * 27):
        monkeypatch.setattr(cli, "resource_api", answering([], 404, NOT_FOUND))
        code = run(cli.cmd_telemetry_session, Args(session_ref=ref, connector=CONNECTOR, product="codex"))
        captured = capsys.readouterr()
        printed.append((code, captured.out, captured.err))
    assert printed[0] == printed[1]
    assert printed[0][0] == 4 and "[TELEMETRY_SESSION_NOT_FOUND]" in printed[0][2]


def test_the_closed_effort_list_is_the_backends():
    source = open(ENVELOPE_TS, encoding="utf-8").read()
    match = re.search(r"TELEMETRY_REASONING_EFFORTS = \[([^\]]*)\]", source)
    assert match, "TELEMETRY_REASONING_EFFORTS not found in the envelope type"
    assert tuple(re.findall(r"'([a-z]+)'", match.group(1))) == cli.TELEMETRY_REASONING_EFFORTS


def test_across_the_wire_the_cli_sends_the_credential_and_relays_the_board(tmp_path):
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append((self.path, self.headers.get("Authorization")))
            payload = json.dumps(STATS).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        env = dict(os.environ, RELAYHALL_API_URL=f"http://127.0.0.1:{server.server_port}",
                   RELAYHALL_TOKEN="rh_dev_keyid01.secretsecretsecretsecret", HOME=str(tmp_path))
        ok = subprocess.run([sys.executable, CLI_PATH, "telemetry", "stats", "--window-days", "2"], env=env,
                            capture_output=True, text=True, timeout=60)
    finally:
        server.shutdown()
    assert ok.returncode == 0, ok.stderr
    assert "All tokens: 320" in ok.stdout
    assert seen == [("/telemetry/stats?windowDays=2", "Bearer rh_dev_keyid01.secretsecretsecretsecret")]
