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
SERIES = {
    "success": True,
    "scope": {"kind": "account"},
    "range": "7d",
    "by": "model",
    "grain": "6h",
    "from": "2026-11-23T00:00:00.000Z",
    "to": "2026-11-30T00:00:00.000Z",
    "buckets": ["2026-11-29T18:00:00.000Z", "2026-11-30T00:00:00.000Z"],
    "series": [
        {
            "key": "claude-opus-5",
            "label": HOSTILE,
            "unstated": False,
            "folded": False,
            "points": [
                {"bucket": "2026-11-29T18:00:00.000Z", "partial": False, "events": 3, "errors": 0,
                 "inputTokens": 100, "outputTokens": 20, "allTokens": 120, "allTokensUnknownConvention": 0},
                {"bucket": "2026-11-30T00:00:00.000Z", "partial": True, "events": 2, "errors": 1,
                 "inputTokens": 50, "outputTokens": 10, "allTokens": 60, "allTokensUnknownConvention": 0},
            ],
        },
        {
            "key": None,
            "label": "unstated",
            "unstated": True,
            "folded": False,
            "points": [
                {"bucket": "2026-11-29T18:00:00.000Z", "partial": False, "events": 1, "errors": 0,
                 "inputTokens": 5, "outputTokens": 5, "allTokens": 10, "allTokensUnknownConvention": 10},
                {"bucket": "2026-11-30T00:00:00.000Z", "partial": True, "events": 0, "errors": 0,
                 "inputTokens": 0, "outputTokens": 0, "allTokens": 0, "allTokensUnknownConvention": 0},
            ],
        },
    ],
    "sessions": {
        "unit": "session-days",
        "definition": "One session-day = one session with at least one event on that UTC day.",
        "recordedFrom": "2026-11-30",
        "series": [
            {
                "key": "claude-code",
                "label": "claude-code",
                "folded": False,
                "points": [
                    {"bucket": "2026-11-29T18:00:00.000Z", "value": None},
                    {"bucket": "2026-11-30T00:00:00.000Z", "value": 4},
                ],
            }
        ],
    },
    "cost": [],
    "costSeriesOmitted": 0,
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
    ("cmd_telemetry_series", {}, "/telemetry/stats/series"),
    ("cmd_telemetry_series", {"range": "7d", "by": "model"}, "/telemetry/stats/series?range=7d&by=model"),
    ("cmd_telemetry_series", {"range": "bad"}, "/telemetry/stats/series?range=bad"),
    # Stats & Analytics v2 S2 (card 529a9c61): the five filters go as given, lists comma-joined, nothing checked here.
    ("cmd_telemetry_stats", {"account": [CONNECTOR, "x"], "group": ["g1"], "stats_connector": CONNECTOR, "model": "gpt-6", "harness": "codex"},
     f"/telemetry/stats?account={CONNECTOR}%2Cx&group=g1&connector={CONNECTOR}&model=gpt-6&harness=codex"),
    ("cmd_telemetry_series", {"range": "30d", "by": "group", "account": [CONNECTOR]},
     f"/telemetry/stats/series?range=30d&by=group&account={CONNECTOR}"),
    ("cmd_stats_subjects", {}, "/stats/subjects"),
    # Card 89796bca (E1432): --whose goes only when given, under the route's own name, never checked here.
    ("cmd_telemetry_sessions", {"whose": "all"}, "/telemetry/sessions?whose=all"),
    ("cmd_telemetry_sessions", {"whose": "mine", "connector": CONNECTOR}, f"/telemetry/sessions?connectorId={CONNECTOR}&whose=mine"),
    ("cmd_telemetry_sessions", {"whose": "ALL"}, "/telemetry/sessions?whose=ALL"),
    ("cmd_telemetry_presence", {"whose": "all"}, "/telemetry/presence?whose=all"),
    ("cmd_telemetry_presence", {"whose": None, "limit": 5}, "/telemetry/presence?limit=5"),
])
def test_one_get_of_the_route_with_only_the_flags_given(monkeypatch, capsys, command, args, path):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {"success": True}))
    assert run(getattr(cli, command), Args(**args)) == 0
    assert calls == [("GET", path, None)]


def presence_source(**over):
    source = {"connectorId": CONNECTOR, "connectorHandle": "conn", "connectorDisplayName": "Laptop", "sourceProduct": "claude-code",
              "state": "active", "lastSeenAt": "2026-11-30T16:00:00.000Z", "sessionCount": 0, "eventCount": 3, "errorCount": 0,
              "supportLevel": "tested", "adapterHealth": [
                  {"source": "otlp-http", "status": "degraded", "reasonCode": "OTLP_PRODUCT_NOT_DECLARED", "lastErrorCode": None},
                  {"source": "collector", "status": "not-collected", "reasonCode": "COLLECTOR_NOT_CONFIGURED", "lastErrorCode": None},
                  {"source": "native-envelope", "status": "stale", "reasonCode": None, "lastErrorCode": None}]}
    source.update(over)
    return source


def test_presence_names_the_connector_wide_health_with_quota_not_collected(monkeypatch, capsys):
    """Cards 8da753a7 / 802d42a3: the CLI plane says what the dashboard says."""
    monkeypatch.setattr(cli, "resource_api", answering([], 200, {"success": True, "sources": [presence_source()]}))
    assert run(cli.cmd_telemetry_presence, Args()) == 0
    out = capsys.readouterr().out
    assert ("connector health (every product it reports): otlp-http: degraded: OTLP_PRODUCT_NOT_DECLARED; "
            "collector: quota not collected; native-envelope: no recent report") in out


def test_presence_without_health_prints_no_health_line(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, {"success": True, "sources": [presence_source(adapterHealth=None)]}))
    assert run(cli.cmd_telemetry_presence, Args()) == 0
    assert "connector health" not in capsys.readouterr().out


def test_an_mcp_session_says_it_is_board_call_presence(monkeypatch, capsys):
    body = dict(SESSIONS, sessions=[session_row(sourceProduct="mcp", models=[], efforts=[])])
    monkeypatch.setattr(cli, "resource_api", answering([], 200, body))
    assert run(cli.cmd_telemetry_sessions, Args()) == 0
    assert "presence from board calls: models and tokens come from the harness source" in capsys.readouterr().out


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


def test_series_table_renders_events_tokens_and_sessions_inert_without_false_zeros(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, SERIES))
    assert run(cli.cmd_telemetry_series, Args(metric="events")) == 0
    out_events = capsys.readouterr().out
    assert "\x1b" not in out_events and "‮" not in out_events
    assert "forged line" in out_events and "\nforged line" not in out_events
    assert "2026-11-29T18:00:00.000Z" in out_events
    assert "2026-11-30T00:00:00.000Z *" in out_events
    assert "* partial bucket (in progress)" in out_events
    assert "unstated" in out_events

    monkeypatch.setattr(cli, "resource_api", answering([], 200, SERIES))
    assert run(cli.cmd_telemetry_series, Args(metric="tokens")) == 0
    out_tokens = capsys.readouterr().out
    assert "120" in out_tokens and "10 (10 unk)" in out_tokens
    assert "unknown-convention tokens (already included inside allTokens)" in out_tokens

    monkeypatch.setattr(cli, "resource_api", answering([], 200, SERIES))
    assert run(cli.cmd_telemetry_series, Args(metric="sessions")) == 0
    out_sessions = capsys.readouterr().out
    assert "Sessions unit: session-days" in out_sessions
    assert "Recorded from: 2026-11-30" in out_sessions
    assert "not recorded" in out_sessions
    assert "claude-code" in out_sessions and "4" in out_sessions

    no_split = dict(SERIES, sessions={"unit": None, "definition": "Not split by model", "recordedFrom": "2026-11-30", "series": []})
    monkeypatch.setattr(cli, "resource_api", answering([], 200, no_split))
    assert run(cli.cmd_telemetry_series, Args(metric="sessions")) == 0
    assert "Sessions are not split by this dimension." in capsys.readouterr().out


def test_series_json_and_refusals_keep_codes_and_exit_codes(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, SERIES))
    assert run(cli.cmd_telemetry_series, Args(json=True)) == 0
    out = capsys.readouterr().out
    assert "‮" not in out and "\x1b" not in out and "\\u202e" in out
    assert json.loads(out) == SERIES

    for status, expected_exit, payload in [
        (400, 6, {"success": False, "code": "INVALID_SERIES_PARAMETER", "error": "Invalid series parameter"}),
        (403, 3, {"success": False, "code": "INSUFFICIENT_SCOPE", "error": "Requires services:read"}),
        (503, 7, {"success": False, "code": "TELEMETRY_ROLLUPS_NOT_READY", "mode": "off", "backfillStatus": "pending",
                  "error": "Telemetry series charts are unavailable until rollups are enabled and backfilled"}),
        (500, 7, {"success": False, "code": "SERIES_ROW_BOUND_EXCEEDED", "error": "Row bound exceeded"}),
    ]:
        monkeypatch.setattr(cli, "resource_api", answering([], status, payload))
        assert run(cli.cmd_telemetry_series, Args()) == expected_exit
        assert f"[{payload['code']}]" in capsys.readouterr().err
        monkeypatch.setattr(cli, "resource_api", answering([], status, payload))
        assert run(cli.cmd_telemetry_series, Args(json=True)) == expected_exit
        assert json.loads(capsys.readouterr().out) == payload


def test_across_the_wire_the_cli_sends_series_flags_and_relays_the_board(tmp_path):
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen.append((self.path, self.headers.get("Authorization")))
            payload = json.dumps(SERIES).encode()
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
        ok = subprocess.run([sys.executable, CLI_PATH, "telemetry", "series", "--range", "7d", "--by", "model", "--metric", "tokens"],
                            env=env, capture_output=True, text=True, timeout=60)
    finally:
        server.shutdown()
    assert ok.returncode == 0, ok.stderr
    assert "10 (10 unk)" in ok.stdout
    assert seen == [("/telemetry/stats/series?range=7d&by=model", "Bearer rh_dev_keyid01.secretsecretsecretsecret")]


def test_stats_subjects_prints_names_inert_and_the_audience(monkeypatch, capsys):
    """Stats & Analytics v2 S1 (card 529a9c61): names are directory data, printed inert."""
    body = {"success": True, "audience": "estate", "truncated": False,
            "accounts": [{"id": CONNECTOR, "handle": "h", "displayName": HOSTILE, "kind": "human", "homeGroupId": None}],
            "groups": [{"id": CONNECTOR, "name": HOSTILE, "memberCount": 3}]}
    monkeypatch.setattr(cli, "resource_api", answering([], 200, body))
    assert run(cli.cmd_stats_subjects, Args()) == 0
    out = capsys.readouterr().out
    assert "Stats subjects (audience estate): 1 accounts, 1 groups" in out
    assert "3 members" in out
    assert "\x1b" not in out
    assert not any(line.startswith("forged line") for line in out.splitlines())


def test_a_concealed_subject_keeps_the_boards_code(monkeypatch, capsys):
    body = {"success": False, "code": "STATS_SUBJECT_NOT_FOUND", "error": "No such Account or Group"}
    monkeypatch.setattr(cli, "resource_api", answering([], 404, body))
    code = run(cli.cmd_telemetry_stats, Args(account=[CONNECTOR]))
    assert code != 0
    captured = capsys.readouterr()
    assert "STATS_SUBJECT_NOT_FOUND" in captured.out + captured.err


# ── Card 89796bca (owner ruling E1432): "My agents" by default, a switch to everything you may see ──

def test_sessions_header_names_the_set_the_board_answered(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, dict(SESSIONS, whose="mine", canWiden=False)))
    assert run(cli.cmd_telemetry_sessions, Args(whose="all")) == 0
    out = capsys.readouterr().out
    # A non-root caller that asked for all is told the board answered mine.
    assert "Telemetry sessions visible to you (whose mine: your Account): 1 of 1" in out
    assert "account" not in out.split("\n", 1)[1]


def test_an_answer_without_whose_reads_as_mine(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, SESSIONS))
    assert run(cli.cmd_telemetry_sessions, Args()) == 0
    assert "(whose mine: your Account)" in capsys.readouterr().out


def test_the_wide_view_names_each_rows_account_inert(monkeypatch, capsys):
    rows = [session_row(account={"id": CONNECTOR, "displayName": HOSTILE, "own": False}),
            session_row(sessionRef="rhs_" + "b" * 27, account={"id": "x", "displayName": "Me", "own": True})]
    monkeypatch.setattr(cli, "resource_api", answering([], 200, dict(SESSIONS, sessions=rows, whose="all", canWiden=True)))
    assert run(cli.cmd_telemetry_sessions, Args(whose="all")) == 0
    out = capsys.readouterr().out
    assert "(whose all: every Account)" in out
    assert "account you" in out
    assert "account Evil" in out and "" not in out and "‮" not in out


def test_presence_header_and_account_in_the_wide_view(monkeypatch, capsys):
    body = {"success": True, "whose": "all", "canWiden": True,
            "sources": [presence_source(adapterHealth=None, account={"id": CONNECTOR, "displayName": "Bea", "own": False})]}
    monkeypatch.setattr(cli, "resource_api", answering([], 200, body))
    assert run(cli.cmd_telemetry_presence, Args(whose="all")) == 0
    out = capsys.readouterr().out
    assert "Telemetry sources visible to you (whose all: every Account): 1" in out
    assert "account Bea" in out


def test_json_carries_whose_and_can_widen_unchanged(monkeypatch, capsys):
    monkeypatch.setattr(cli, "resource_api", answering([], 200, dict(SESSIONS, whose="mine", canWiden=False)))
    assert run(cli.cmd_telemetry_sessions, Args(json=True)) == 0
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["whose"] == "mine" and parsed["canWiden"] is False
    assert parsed["sessions"] == SESSIONS["sessions"]


def test_an_invalid_whose_keeps_the_boards_code(monkeypatch, capsys):
    refusal = {"success": False, "code": "INVALID_SESSION_WHOSE", "error": "whose must be mine or all when given (mine is the default)."}
    monkeypatch.setattr(cli, "resource_api", answering([], 400, refusal))
    code = run(cli.cmd_telemetry_sessions, Args(whose="everyone"))
    assert code != 0
    captured = capsys.readouterr()
    assert "INVALID_SESSION_WHOSE" in captured.out + captured.err


def test_whose_is_a_parsed_flag_on_presence_and_sessions_only():
    parser_help = subprocess.run([sys.executable, CLI_PATH, "telemetry", "sessions", "--help"], capture_output=True, text=True, timeout=60)
    assert "--whose mine|all" in parser_help.stdout
    assert "credentials are never issued with root" in " ".join(parser_help.stdout.split())
    presence_help = subprocess.run([sys.executable, CLI_PATH, "telemetry", "presence", "--help"], capture_output=True, text=True, timeout=60)
    assert "--whose mine|all" in presence_help.stdout
    session_help = subprocess.run([sys.executable, CLI_PATH, "telemetry", "session", "--help"], capture_output=True, text=True, timeout=60)
    assert "--whose" not in session_help.stdout


# ── Stats & Analytics v2 S4 (card 529a9c61): `stats work` and `stats compare` ──

@pytest.mark.parametrize("command, args, path", [
    ("cmd_stats_work", {}, "/stats/work"),
    ("cmd_stats_work", {"range": "7d", "by": "project", "account": [CONNECTOR], "group": ["g1"],
                        "stats_connector": CONNECTOR, "project": CONNECTOR, "action": "relayhall_task_claim"},
     f"/stats/work?range=7d&by=project&account={CONNECTOR}&group=g1&connector={CONNECTOR}&project={CONNECTOR}&action=relayhall_task_claim"),
    ("cmd_stats_compare", {"subject": [f"account:{CONNECTOR}", f"group:{CONNECTOR}"], "range": "30d"},
     f"/stats/compare?subject=account%3A{CONNECTOR}%2Cgroup%3A{CONNECTOR}&range=30d"),
])
def test_stats_work_and_compare_send_one_get_with_given_flags(monkeypatch, capsys, command, args, path):
    calls = []
    monkeypatch.setattr(cli, "resource_api", answering(calls, 200, {"success": True}))
    assert run(getattr(cli, command), Args(**args)) == 0
    assert calls == [("GET", path, None)]


def test_stats_work_and_compare_render_inert_and_escape_json(monkeypatch, capsys):
    work_body = {
        "success": True, "audience": "estate", "range": "365d", "by": "project", "grain": "week",
        "from": "2025-12-07", "to": "2026-12-07", "hasBackfilledDays": True, "hasGapDays": True,
        "totals": {"tasksCreated": 4, "tasksCompleted": 5, "reportsCreated": 2, "reportsWithHandover": 1,
                   "comments": 3, "handovers": 1, "mcpActions": None, "mcpActionErrors": None,
                   "knowledgeNotes": 1, "knowledgeDocuments": 1, "knowledgeSearches": 2,
                   "activeProjects": 1, "openProjects": 1},
        "series": [{"key": CONNECTOR, "label": HOSTILE, "unstated": False, "folded": False,
                    "points": [{"bucket": "2026-11-30", "partial": True, "value": None}]}],
        "actionsByTool": [{"toolName": "relayhall_task_claim", "actions": 2, "errors": 1}],
        "projects": [{"projectId": CONNECTOR, "name": HOSTILE, "total": 9}],
    }
    monkeypatch.setattr(cli, "resource_api", answering([], 200, work_body))
    assert run(cli.cmd_stats_work, Args()) == 0
    out = capsys.readouterr().out
    assert "MCP actions: not recorded" in out
    assert "includes backfilled days" in out
    assert "1 buckets not recorded" in out
    assert "\x1b" not in out and "‮" not in out

    cmp_body = {
        "success": True, "audience": "estate", "range": "7d", "from": "2026-11-30", "to": "2026-12-07",
        "overlap": True, "overlapNote": "Groups overlap; totals are not additive",
        "membershipNote": "Group figures use current membership",
        "subjects": [{"subject": f"group:{CONNECTOR}", "kind": "group", "id": CONNECTOR, "label": HOSTILE,
                      "memberCount": 3, "ai": {"events": 2, "allTokens": 100},
                      "work": {"tasksCreated": 1, "tasksCompleted": 2, "reportsCreated": 0, "mcpActions": None, "openProjects": 1}}],
    }
    monkeypatch.setattr(cli, "resource_api", answering([], 200, cmp_body))
    assert run(cli.cmd_stats_compare, Args(subject=[f"group:{CONNECTOR}"])) == 0
    cmp_out = capsys.readouterr().out
    assert "overlap=yes" in cmp_out and "Groups overlap" in cmp_out and "3 members" in cmp_out
    assert "\x1b" not in cmp_out and "‮" not in cmp_out

    monkeypatch.setattr(cli, "resource_api", answering([], 200, cmp_body))
    assert run(cli.cmd_stats_compare, Args(json=True)) == 0
    raw_json = capsys.readouterr().out
    assert "\\u202e" in raw_json and json.loads(raw_json) == cmp_body
