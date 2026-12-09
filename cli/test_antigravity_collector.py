"""Antigravity sessions in the connector (telemetry design v3 sections 2.1 to 2.4 and 2.5 (1-2); E961 TQ2 A).

- The Tier-0 firewall (M-AGY-1): only the allowlist leaves a transcript line. Hostile, malformed, oversized and
  injected fields are dropped; prose planted in every place a transcript can carry it (content, thinking, media,
  error text, swarm briefs, other tools' arguments, other servers, non-UUID task arguments, model and timestamp
  fields) reaches no request body and no local file.
- `json_unquote_scalar` (Antigravity double-encodes ServerName and ToolName) and truncation-safe Task UUIDs
  (a cut `Arguments` string never aborts the step and yields only key-prefixed UUIDs).
- Streaming and idempotency (M-AGY-2): a RUNNING step is never sent; event ids are deterministic and the same on
  replay; the watermark resumes, re-reads a shrunk transcript with the same ids, and does not advance past
  events the board did not take.
- `/swarm` parents from conversation_summaries.parent_conversation_id (read-only), 1.2 fields only to a board
  that accepts minor 2, multi-account collector.json, the `unsupported` quota row always posted.
"""
import json
import os
import re
import sqlite3
from pathlib import Path

import pytest

import relayhall_connector as connector
import relayhall_connector_antigravity as A
import relayhall_connector_collector as C
from connector_testkit import HANDLE, TOKEN, StubBoard, all_files, make_runtime, output, run_verb

HERE = Path(__file__).resolve().parent
NOW = 1795000000.0  # a fixed wall clock for the collector
CONV = "0a1b2c3d-0000-4000-8000-00000000c0a1"
WORKER = "0a1b2c3d-0000-4000-8000-00000000c0a2"
TASK = "7a5c0000-0000-4000-8000-000000007a5c"
TASK2 = "7a5c0000-0000-4000-8000-000000007a5d"
FOREIGN = "f0f0f0f0-0000-4000-8000-0000000f0f0f"
# Every hostile marker planted below. None may appear in anything the connector sends or writes.
MARKERS = ["PROMPT-TEXT-MARKER", "THINKING-MARKER", "MEDIA-MARKER", "ERROR-TEXT-MARKER", "SWARM-BRIEF-MARKER",
           "RUN-COMMAND-MARKER", "FILE-PATH-MARKER", "OTHER-SERVER-MARKER", "NOTES-MARKER", "INJECT-MARKER",
           "person@example.test", "TRUNCATED-FIELDS-MARKER", "CSRF-MARKER"]


def quoted(value):
    return json.dumps(value)


def mcp_call(tool, arguments, server="relayhall", quote=True):
    return {"name": "call_mcp_tool", "args": {"ServerName": quoted(server) if quote else server,
                                              "ToolName": quoted(tool) if quote else tool,
                                              "Arguments": arguments if isinstance(arguments, str)
                                              else json.dumps(arguments)}}


def planner(step, status="DONE", model="gemini-4-argon-high", tokens=(100, 50, 20), tool_calls=None,
            created="2026-11-20T09:00:00.123456Z", **extra):
    record = {"step_index": step, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": status,
              "created_at": created, "model": model, "input_tokens": tokens[0], "cache_read_tokens": tokens[1],
              "output_tokens": tokens[2], "tool_calls": tool_calls or [],
              "content": "PROMPT-TEXT-MARKER a response", "thinking": "THINKING-MARKER", "media": ["MEDIA-MARKER"],
              "error": "ERROR-TEXT-MARKER", "truncated_fields": ["TRUNCATED-FIELDS-MARKER"]}
    record.update(extra)
    return record


def user_input(step, created="2026-11-20T08:59:00Z"):
    return {"step_index": step, "type": "USER_INPUT", "status": "DONE", "created_at": created,
            "content": "PROMPT-TEXT-MARKER person@example.test"}


HOSTILE_CALLS = [
    mcp_call("relayhall_task_get", {"task": TASK, "notes": "NOTES-MARKER"}),
    mcp_call("relayhall_task_update", {"task": "INJECT-MARKER " + TASK, "description": "INJECT-MARKER"}),
    mcp_call("relayhall_report_create", {"task": FOREIGN, "content": "NOTES-MARKER"}),  # not a Task tool
    mcp_call("relayhall_task_get", {"task": FOREIGN}, server="OTHER-SERVER-MARKER"),
    {"name": "run_command", "args": {"CommandLine": "RUN-COMMAND-MARKER", "task": FOREIGN}},
    {"name": "write_file", "args": {"TargetFile": "FILE-PATH-MARKER", "task": FOREIGN}},
    {"name": "swarm", "args": {"brief": "SWARM-BRIEF-MARKER", "title": "SWARM-BRIEF-MARKER", "task": FOREIGN}},
]


# ── unit: the allowlist ───────────────────────────────────────────────────────

def test_json_unquote_scalar_reads_the_double_encoded_names():
    assert A.json_unquote_scalar('"relayhall"') == "relayhall"
    assert A.json_unquote_scalar('"relayhall_task_get"') == "relayhall_task_get"
    assert A.json_unquote_scalar("relayhall") == "relayhall"  # a bare name is itself
    for hostile in (None, 7, True, ["relayhall"], {"x": 1}, '"\\x"', '"' + "a" * 400 + '"', "a" * 300):
        assert A.json_unquote_scalar(hostile) is None
    assert A.json_unquote_scalar('"rel') == '"rel'  # not a literal: compared as it is, so it matches nothing
    assert A.json_unquote_scalar('"\\"relayhall\\""') == '"relayhall"'  # unquoted once, never twice


def test_verbatim_comparison_would_match_nothing():
    """The design's finding: comparing ServerName verbatim matches 0 % of calls."""
    ids, _ = A.call_refs([mcp_call("relayhall_task_get", {"task": TASK})])
    assert ids == [TASK]
    raw = mcp_call("relayhall_task_get", {"task": TASK})
    assert raw["args"]["ServerName"] != "relayhall"


def test_only_allowlisted_task_tools_and_keys_contribute_uuids():
    ids, swarm = A.call_refs(HOSTILE_CALLS)
    assert ids == [TASK] and swarm is True
    every_key = {key: f"7a5c0000-0000-4000-8000-00000000000{n}" for n, key in enumerate(A.TASK_ARGUMENT_KEYS)}
    ids, _ = A.call_refs([mcp_call("relayhall_task_dependency_add", dict(every_key, other=TASK))])
    assert ids == list(every_key.values())
    upper, _ = A.call_refs([mcp_call("relayhall_lease_claim", {"task": TASK.upper()})])
    assert upper == [TASK]
    nested, _ = A.call_refs([mcp_call("relayhall_task_get", {"filter": {"task": TASK}})])
    assert nested == []  # top-level allowlisted keys only, when the arguments parse
    unquoted, _ = A.call_refs([mcp_call("relayhall_task_get", {"task": TASK}, quote=False)])
    assert unquoted == [TASK]


def test_truncated_arguments_never_abort_and_yield_only_key_prefixed_uuids():
    cut = ('{"task": "%s", "description": "INJECT-MARKER %s", "reportId": "%s", "id":"%s", '
           '"body": "<truncated 9182 bytes>') % (TASK.upper(), FOREIGN, FOREIGN, TASK2)
    ids, _ = A.call_refs([mcp_call("relayhall_task_stream_append", cut)])
    assert ids == [TASK, TASK2]
    ids, _ = A.call_refs([mcp_call("relayhall_report_get", cut)])  # not a Task tool: nothing, even truncated
    assert ids == []
    record = A.parse_record(json.dumps(planner(3, tool_calls=[mcp_call("relayhall_task_get", cut)])).encode())
    assert record["usage"] == {"input_tokens": 100, "cached_read_tokens": 50, "output_tokens": 20}
    assert record["taskIds"] == [TASK, TASK2] and record["model"] == "gemini-4-argon-high"


def test_at_most_sixteen_task_ids_newest_kept():
    many = [mcp_call("relayhall_task_get", {"task": "7a5c0000-0000-4000-8000-%012d" % n}) for n in range(20)]
    ids, _ = A.call_refs(many)
    assert len(ids) == 16 and ids[-1].endswith("%012d" % 19) and ids[0].endswith("%012d" % 4)


def test_the_allowlist_matches_the_boards_task_targets():
    source = (HERE.parent / "backend" / "src" / "services" / "McpActionLog.ts")
    if not source.is_file():
        pytest.skip("the backend tree is not beside this CLI")
    text = source.read_text(encoding="utf-8")
    block = text[text.index("MCP_ACTION_TARGET_ARGUMENTS"):]
    block = block[:block.index("});")]
    board = set(re.findall(r"(relayhall_[a-z_]+): \[\[[^\]]*'task'\]", block))
    assert board and board == set(A.RELAYHALL_TASK_MCP_TOOLS)


@pytest.mark.parametrize("raw", [
    b"not json", b"[1,2]", b'"string"', b"null", b"{}", b"\xff\xfe\x00 not utf-8",
    b"[" * 100000 + b"]" * 100000,  # a nesting bomb
    json.dumps({"step_index": True, "type": "PLANNER_RESPONSE", "status": "DONE"}).encode(),
    json.dumps({"step_index": -1, "type": "PLANNER_RESPONSE", "status": "DONE"}).encode(),
    json.dumps({"step_index": 2.0, "type": "PLANNER_RESPONSE", "status": "DONE"}).encode(),
    json.dumps({"step_index": "4", "type": "PLANNER_RESPONSE", "status": "DONE"}).encode(),
    json.dumps({"step_index": 5, "type": "GENERIC", "status": "DONE", "content": "PROMPT-TEXT-MARKER"}).encode(),
    json.dumps({"step_index": 5, "type": "PROMPT-TEXT-MARKER", "status": "DONE"}).encode(),
    json.dumps({"step_index": 10 ** 12, "type": "PLANNER_RESPONSE", "status": "DONE"}).encode(),
])
def test_unusable_lines_are_dropped(raw):
    assert A.parse_record(raw) is None


def test_field_values_outside_their_kind_are_dropped():
    hostile = planner(7, status="PROMPT-TEXT-MARKER", model="gemini 4 INJECT-MARKER", tokens=(-5, 2.5, True),
                      created="yesterday PROMPT-TEXT-MARKER", tool_calls="INJECT-MARKER")
    record = A.parse_record(json.dumps(hostile).encode())
    assert record == {"step": 7, "type": "PLANNER_RESPONSE", "status": None, "createdAt": None, "model": None,
                      "usage": {}, "taskIds": [], "swarm": False}
    huge = A.parse_record(json.dumps(planner(1, tokens=(10 ** 13, float("nan"), 3))).encode())
    assert huge["usage"] == {"output_tokens": 3}
    for model in ("gemini/../../x", "a" * 81, "", "-lead", "gpt 5"):
        assert A.parse_record(json.dumps(planner(1, model=model)).encode())["model"] is None
    record = A.parse_record(json.dumps(planner(1, created="2026-11-20T10:00:00+02:00")).encode())
    assert record["createdAt"] == "2026-11-20T08:00:00.000Z"


def test_the_record_carries_only_allowlisted_keys():
    record = A.parse_record(json.dumps(planner(1, tool_calls=HOSTILE_CALLS)).encode())
    assert set(record) == {"step", "type", "status", "createdAt", "model", "usage", "taskIds", "swarm"}
    assert not any(marker in json.dumps(record) for marker in MARKERS)
    user = A.parse_record(json.dumps(user_input(0)).encode())
    assert set(user) == {"step", "type", "status", "createdAt"}


def test_provider_of_every_antigravity_model():
    assert A.agy_provider_of("gemini-4-argon-high") == "google"
    assert A.agy_provider_of("gemini-flash-worker-agy") == "google"
    assert A.agy_provider_of("claude-opus-5") == "anthropic"
    assert A.agy_provider_of("gpt-6") == "openai"
    assert A.agy_provider_of("o3-mini") == "openai"
    assert A.agy_provider_of("o4") == "openai"
    assert A.agy_provider_of("something-else") == "google"


def test_complete_lines_reads_only_newline_terminated_lines(tmp_path):
    path = tmp_path / "t.jsonl"
    path.write_bytes(b'{"a":1}\n{"b":2}\n{"partial":')
    items, offset, oversized, at_end = A.complete_lines(path, 0, 10 ** 9)
    assert items == [b'{"a":1}', b'{"b":2}'] and offset == 16 and oversized == 0 and at_end
    path.write_bytes(b'{"a":1}\n{"b":2}\n{"partial":3}\n')
    items, offset, _, _ = A.complete_lines(path, offset, 10 ** 9)
    assert items == [b'{"partial":3}'] and offset == path.stat().st_size


def test_an_oversized_line_is_skipped_whole_and_reading_continues(tmp_path, monkeypatch):
    monkeypatch.setattr(A, "READ_BLOCK", 7)
    path = tmp_path / "t.jsonl"
    path.write_bytes(b'{"a":1}\n' + b"x" * 100 + b"PROMPT-TEXT-MARKER\n" + b'{"c":3}\n' + b"y" * 50)
    items, offset, oversized, at_end = A.complete_lines(path, 0, 10 ** 9, max_line=32)
    assert items == [b'{"a":1}', b'{"c":3}'] and oversized == 1 and at_end
    assert offset == path.stat().st_size - 50  # the unterminated tail waits
    items, offset, _, at_end = A.complete_lines(path, 0, 10 ** 9, max_line=32, max_items=1)
    assert items == [b'{"a":1}'] and offset == 8 and not at_end


# ── the whole collector over a stub board ────────────────────────────────────

class BatchBoard:
    """The board's batch and discovery routes: JSONL in, per-record results out, deduplicated on event_id."""

    def __init__(self, minor=2, declared=True):
        self.minor, self.declared = minor, declared
        self.stored = {}
        self.batches = []
        self.fail = []

    def __call__(self, command, path, headers, body):
        if path == "/api/telemetry/discovery" and command == "GET":
            if headers.get("Authorization") != f"Bearer {TOKEN}":
                return 401, {"error": "Unauthorized"}
            return 200, {"schemaFamily": "rh.ai.telemetry", "acceptedMajors": [1], "acceptedMinor": self.minor}
        if path != "/api/telemetry/events/batch" or command != "POST":
            return None
        if headers.get("Authorization") != f"Bearer {TOKEN}":
            return 401, {"error": "Unauthorized"}
        assert headers.get("Content-Type") == "application/x-ndjson"
        if self.fail:
            status = self.fail.pop(0)
            return status, {"code": "INJECTED_FAILURE"}
        lines = [json.loads(text) for text in body.decode().split("\n") if text.strip()]
        assert 0 < len(lines) <= 500 and len(body) <= 1048576
        self.batches.append(lines)
        results = []
        for index, record in enumerate(lines):
            if not self.declared:
                results.append({"index": index, "accepted": False, "code": "TELEMETRY_PRODUCT_NOT_DECLARED"})
                continue
            duplicate = record["event_id"] in self.stored
            self.stored.setdefault(record["event_id"], record)
            results.append({"index": index, "accepted": True, "duplicate": duplicate, "eventId": "x"})
        return 200, {"success": True, "received": len(lines), "results": results}

    def sent(self):
        return [record for batch in self.batches for record in batch]


def agy_registration(reg_id="agy-a", home=None, **extra):
    value = {"registrationId": reg_id, "provider": "antigravity", "sourceProduct": "antigravity",
             "providerAccountId": "agy-" + A.digest_pin(reg_id)[:24], "label": "Antigravity · " + reg_id,
             "discoveredAt": "2026-11-20T09:00:00.000Z", "accountPin": A.digest_pin(reg_id),
             "antigravityHome": home}
    value.update(extra)
    return value


def transcript(home, conv, records, mtime=NOW - 3600, raw_tail=b""):
    path = Path(home) / "brain" / conv / ".system_generated" / "logs" / "transcript.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"".join(json.dumps(r).encode() + b"\n" for r in records) + raw_tail)
    os.utime(path, (mtime, mtime))
    return path


def summaries(home, rows):
    db = sqlite3.connect(Path(home) / "conversation_summaries.db")
    db.execute("CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT, "
               "nesting_depth INTEGER, summary TEXT, title TEXT)")
    db.execute("CREATE TABLE conversation_parents (conversation_id TEXT, parent_conversation_id TEXT)")
    db.executemany("INSERT INTO conversation_summaries VALUES (?, ?, ?, 'PROMPT-TEXT-MARKER', 'NOTES-MARKER')",
                   rows)
    db.commit()
    db.close()


def setup(tmp_path, board, regs=None, wall=NOW, **kwargs):
    rt = make_runtime(tmp_path)
    assert run_verb(rt, ["install", "--harness", "antigravity", "--board", board.origin]) == 0, output(rt)
    home = Path(rt.environ["USERPROFILE"]) / ".gemini" / "antigravity"
    (home / "brain").mkdir(parents=True, exist_ok=True)
    folder = connector.state_dir(rt, HANDLE)
    regs = regs if regs is not None else [agy_registration()]
    (folder / "collector.json").write_text(json.dumps({"schemaVersion": "rh.connector-collector/1",
                                                       "harness": "antigravity", "registrations": regs}))
    clock = {"wall": wall}

    def build(name, manifest):
        import datetime
        return A.AntigravityCollector(
            name, manifest, connector.state_dir(rt, name), lambda: rt.custody().load(name), rt.child_env(),
            opener=rt.opener_for(manifest["board"]), sleep=lambda seconds: None,
            wall=lambda: datetime.datetime.fromtimestamp(clock["wall"], datetime.timezone.utc), **kwargs)
    rt.collector = build
    return rt, home, folder, clock


def collect(rt, *argv):
    return run_verb(rt, ["collect", *(argv or ("--once",))])


def last_attempt(folder):
    return json.loads((folder / "collector" / "last-attempt.json").read_text())


def watermarks(folder):
    return json.loads((folder / "collector" / A.WATERMARK_FILE).read_text())


ALLOWED = {
    "schema_version", "event_id", "occurred_at", "source", "kind", "phase", "correlation", "model", "usage",
    "outcome"}


def assert_envelope_shape(record):
    assert set(record) <= ALLOWED
    assert set(record["source"]) == {"product", "adapter", "adapter_version", "mechanism", "instance_id"}
    assert record["source"]["product"] == "antigravity" and record["source"]["adapter"] == "antigravity-transcript"
    assert set(record["correlation"]) <= {"session_id", "parent_session_id", "task_ids"}
    assert set(record.get("model") or {}) <= {"provider", "resolved", "operation"}
    assert set(record.get("usage") or {}) <= {"input_tokens", "cached_read_tokens", "output_tokens", "requests"}
    assert set(record.get("outcome") or {}) <= {"status"}
    assert re.fullmatch(r"agy:[0-9a-f-]{36}:(start|end|step:\d+|hb:\d+)", record["event_id"])


def assert_no_markers(board, tmp_path, planted):
    for request in board.requests:
        blob = request["body"].decode("utf-8", "replace") + request["path"]
        for marker in MARKERS:
            assert marker not in blob, (marker, request["path"])
    for path in all_files(tmp_path):
        if Path(planted) in path.parents:
            continue  # the planted source itself
        data = path.read_bytes()
        for marker in MARKERS:
            assert marker.encode() not in data, (marker, path)
        assert TOKEN.encode() not in data and TOKEN.split(".")[1].encode() not in data, path
    # The token travels in exactly one place: the Authorization header of a request to the board.
    for request in board.requests:
        assert TOKEN.split(".")[1] not in request["body"].decode("utf-8", "replace") + request["path"]
        assert all(TOKEN.split(".")[1] not in value for key, value in request["headers"].items()
                   if key.lower() != "authorization")


def test_sessions_flow_end_to_end_and_nothing_outside_the_allowlist_leaves(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, CONV, [user_input(0), planner(1, tool_calls=HOSTILE_CALLS), planner(2, status="ERROR"),
                                planner(3, status="RUNNING", tool_calls=[mcp_call("relayhall_task_get",
                                                                                  {"task": TASK2})])],
                   raw_tail=b'{"step_index": 4, "type": "PLANNER_RESPONSE", "content": "PROMPT-TEXT-MARKER')
        transcript(home, WORKER, [planner(0, model="claude-opus-5", tool_calls=[
            mcp_call("relayhall_task_finish", '{"task":"%s","notes":"<truncated 77 bytes>' % TASK2)])])
        summaries(home, [(WORKER, CONV, 1), (CONV, None, 0)])
        (home / "brain" / "not-a-uuid").mkdir()
        (home / "presence").mkdir()
        (home / "presence" / (CONV + ".lock")).write_text("CSRF-MARKER")
        os.utime(home / "presence" / (CONV + ".lock"), (NOW - 3600, NOW - 3600))
        assert collect(rt) == 0, output(rt)
        sent = batch.sent()
        for record in sent:
            assert_envelope_shape(record)
            assert record["schema_version"] == "rh.ai.telemetry/1.2"
        ids = [r["event_id"] for r in sent]
        assert ids == [f"agy:{CONV}:start", f"agy:{CONV}:step:1", f"agy:{CONV}:step:2", f"agy:{CONV}:end",
                       f"agy:{WORKER}:start", f"agy:{WORKER}:step:0", f"agy:{WORKER}:end"]
        by_id = {r["event_id"]: r for r in sent}
        step = by_id[f"agy:{CONV}:step:1"]
        assert step == {
            "schema_version": "rh.ai.telemetry/1.2", "event_id": f"agy:{CONV}:step:1",
            "source": {"product": "antigravity", "adapter": "antigravity-transcript", "adapter_version": A.ADAPTER_VERSION,
                       "mechanism": "pull", "instance_id": agy_registration()["providerAccountId"]},
            "kind": "model_call", "phase": "completed", "correlation": {"session_id": CONV, "task_ids": [TASK]},
            "occurred_at": "2026-11-20T09:00:00.123Z",
            "model": {"provider": "google", "resolved": "gemini-4-argon-high", "operation": "chat"},
            "usage": {"input_tokens": 100, "cached_read_tokens": 50, "output_tokens": 20, "requests": 1},
            "outcome": {"status": "ok"}}
        failed = by_id[f"agy:{CONV}:step:2"]
        assert failed["phase"] == "failed" and failed["outcome"] == {"status": "error"}
        assert by_id[f"agy:{CONV}:start"]["occurred_at"] == "2026-11-20T08:59:00.000Z"
        worker = by_id[f"agy:{WORKER}:step:0"]
        assert worker["correlation"] == {"session_id": WORKER, "parent_session_id": CONV, "task_ids": [TASK2]}
        assert worker["model"]["provider"] == "anthropic"
        assert by_id[f"agy:{WORKER}:end"]["correlation"]["task_ids"] == [TASK2]
        # The quota row: always posted, honestly unsupported (TQ1 held).
        quota = board.quota_posts()
        assert len(quota) == 1 and quota[0]["status"] == "unsupported" and quota[0]["windows"] == []
        assert quota[0]["provider"] == "antigravity" and quota[0]["sourceProduct"] == "antigravity"
        assert "errorCode" not in quota[0]
        record = last_attempt(folder)
        assert record["status"] == "ok" and record["telemetryMinor"] == 2
        sessions = record["registrations"][0]["sessions"]
        assert sessions["running"] == 1 and sessions["events"] == 7 and sessions["accepted"] == 7
        marks = watermarks(folder)["registrations"]["agy-a"]["conversations"]
        assert set(marks) == {CONV, WORKER}
        assert marks[CONV]["swarm"] is True and marks[CONV]["endedEmitted"] is True
        assert marks[CONV]["byteOffset"] < marks[CONV]["fileSize"]  # the unterminated tail is not consumed
        assert marks[WORKER]["lastParentSessionId"] == CONV
        assert_no_markers(board, tmp_path, home)
        assert TOKEN not in output(rt) and all(marker not in output(rt) for marker in MARKERS)
        assert run_verb(rt, ["status"]) == 0 and TOKEN not in output(rt)


def test_a_board_below_minor_two_gets_no_task_ids_and_no_parent(tmp_path):
    batch = BatchBoard(minor=1)
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, WORKER, [planner(0, tool_calls=[mcp_call("relayhall_task_get", {"task": TASK})])])
        summaries(home, [(WORKER, CONV, 1)])
        assert collect(rt) == 0, output(rt)
        for record in batch.sent():
            assert record["schema_version"] == "rh.ai.telemetry/1.0"
            assert record["correlation"] == {"session_id": WORKER}


def test_a_board_without_discovery_is_a_one_zero_board(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = lambda c, p, h, b: ((404, {"error": "Not Found"}) if p.endswith("/discovery")
                                           else batch(c, p, h, b))
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, WORKER, [planner(0, tool_calls=[mcp_call("relayhall_task_get", {"task": TASK})])])
        assert collect(rt) == 0, output(rt)
        assert batch.sent() and all("task_ids" not in r["correlation"] for r in batch.sent())


def test_a_running_step_is_sent_once_settled_and_never_before(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, clock = setup(tmp_path, board)
        path = transcript(home, CONV, [planner(0), planner(1, status="RUNNING")], mtime=NOW - 30)
        assert collect(rt) == 0, output(rt)
        assert [r["event_id"] for r in batch.sent()] == [f"agy:{CONV}:start", f"agy:{CONV}:step:0",
                                                         f"agy:{CONV}:hb:{int(NOW // 300)}"]
        with open(path, "ab") as handle:
            handle.write(json.dumps(planner(1, status="DONE", tokens=(7, 8, 9))).encode() + b"\n")
        os.utime(path, (NOW + 10, NOW + 10))
        clock["wall"] = NOW + 20
        batch.batches.clear()
        assert collect(rt) == 0, output(rt)
        assert [r["event_id"] for r in batch.sent()] == [f"agy:{CONV}:step:1"]  # same 5-minute bucket: no hb
        assert batch.sent()[0]["usage"]["input_tokens"] == 7


def test_heartbeats_while_active_then_one_end_after_fifteen_idle_minutes(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, clock = setup(tmp_path, board)
        transcript(home, CONV, [planner(0)], mtime=NOW - 600)
        (home / "presence").mkdir()
        lock = home / "presence" / (CONV + ".lock")
        lock.write_text("")
        os.utime(lock, (NOW - 60, NOW - 60))  # the lock moved a minute ago: active
        assert collect(rt) == 0
        assert [r["event_id"] for r in batch.sent()][-1] == f"agy:{CONV}:hb:{int(NOW // 300)}"
        clock["wall"] = NOW + 300
        batch.batches.clear()
        assert collect(rt) == 0
        assert [r["event_id"] for r in batch.sent()] == [f"agy:{CONV}:hb:{int((NOW + 300) // 300)}"]
        for later in (NOW + 1000, NOW + 2000):
            clock["wall"] = later
            batch.batches.clear()
            assert collect(rt) == 0
            assert [r["event_id"] for r in batch.sent()] == ([f"agy:{CONV}:end"] if later == NOW + 1000 else [])
        assert batch.stored[f"agy:{CONV}:end"]["occurred_at"] == C._iso_from_epoch(NOW - 60)


def test_event_ids_and_step_payloads_are_identical_on_replay(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, clock = setup(tmp_path, board)
        transcript(home, CONV, [user_input(0), planner(1, tool_calls=HOSTILE_CALLS), planner(2)])
        summaries(home, [(CONV, WORKER, 1)])
        assert collect(rt) == 0
        first = batch.sent()
        (folder / "collector" / A.WATERMARK_FILE).unlink()
        batch.batches.clear()
        clock["wall"] = NOW + 7
        assert collect(rt) == 0
        assert batch.sent() == first  # same ids, same bytes; the board counts them as duplicates
        assert last_attempt(folder)["registrations"][0]["sessions"]["duplicates"] == len(first)


def test_the_watermark_resumes_and_a_shrunk_transcript_is_read_again_with_the_same_ids(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, clock = setup(tmp_path, board)
        path = transcript(home, CONV, [planner(0), planner(1)])
        assert collect(rt) == 0
        batch.batches.clear()
        assert collect(rt) == 0
        assert batch.batches == []  # nothing new: nothing posted
        with open(path, "ab") as handle:
            handle.write(json.dumps(planner(2)).encode() + b"\n")
        os.utime(path, (NOW - 3600, NOW - 3600))
        assert collect(rt) == 0
        assert [r["event_id"] for r in batch.sent()] == [f"agy:{CONV}:step:2"]
        path.write_bytes(json.dumps(planner(0)).encode() + b"\n")  # rewritten shorter
        os.utime(path, (NOW - 3600, NOW - 3600))
        batch.batches.clear()
        assert collect(rt) == 0
        assert [r["event_id"] for r in batch.sent()] == [f"agy:{CONV}:step:0"]
        assert last_attempt(folder)["registrations"][0]["sessions"]["resets"] == 1


def test_a_batch_the_board_did_not_take_does_not_move_the_watermark(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, CONV, [planner(0), planner(1)])
        batch.fail = [500]
        assert collect(rt) == 1, output(rt)
        entry = last_attempt(folder)["registrations"][0]
        assert entry["result"] == "refused" and entry["failureCode"] == "HTTP_STATUS"
        assert not (folder / "collector" / A.WATERMARK_FILE).exists() or \
            CONV not in watermarks(folder)["registrations"].get("agy-a", {}).get("conversations", {})
        assert collect(rt) == 0, output(rt)
        assert [r["event_id"] for r in batch.sent()] == [f"agy:{CONV}:start", f"agy:{CONV}:step:0",
                                                         f"agy:{CONV}:step:1", f"agy:{CONV}:end"]


def test_an_undeclared_product_is_named_and_nothing_is_marked_read(tmp_path):
    batch = BatchBoard(declared=False)
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, CONV, [planner(0)])
        assert collect(rt) == 1
        entry = last_attempt(folder)["registrations"][0]
        assert entry["failureCode"] == "SESSIONS_PRODUCT_NOT_DECLARED"
        assert board.events and board.events[-1]["outcome"]["error_type"] == \
            "connector.collector.refused.SESSIONS_PRODUCT_NOT_DECLARED"
        assert board.events[-1]["source"]["product"] == "antigravity"
        batch.declared = True
        batch.batches.clear()
        assert collect(rt) == 0
        assert [r["event_id"] for r in batch.sent()][:2] == [f"agy:{CONV}:start", f"agy:{CONV}:step:0"]


def test_events_beyond_one_cycle_resume_in_the_next(tmp_path, monkeypatch):
    monkeypatch.setattr(A, "MAX_EVENTS_PER_CYCLE", 6)
    monkeypatch.setattr(A, "BATCH_MAX_RECORDS", 4)
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, CONV, [planner(n) for n in range(10)])
        assert collect(rt) == 0
        first = [r["event_id"] for r in batch.sent()]
        assert len(first) <= 6 and all(len(b) <= 4 for b in batch.batches)
        for _ in range(4):
            assert collect(rt) == 0
        ids = [r["event_id"] for r in batch.sent()]
        assert sorted(set(ids)) == sorted({f"agy:{CONV}:start", f"agy:{CONV}:end"}
                                          | {f"agy:{CONV}:step:{n}" for n in range(10)})
        assert len(ids) == len(set(ids))  # each sent once


def test_two_accounts_each_read_their_own_folder(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        other = tmp_path / "profile-b" / "antigravity"
        regs = [agy_registration("agy-a"), agy_registration("agy-b", home=str(other))]
        rt, home, folder, _ = setup(tmp_path, board, regs=regs)
        transcript(home, CONV, [planner(0)])
        transcript(other, WORKER, [planner(0)])
        assert collect(rt) == 0, output(rt)
        by_session = {r["correlation"]["session_id"]: r["source"]["instance_id"] for r in batch.sent()}
        assert by_session == {CONV: regs[0]["providerAccountId"], WORKER: regs[1]["providerAccountId"]}
        assert len(board.quota_posts()) == 2 and {q["status"] for q in board.quota_posts()} == {"unsupported"}


def test_no_antigravity_folder_still_posts_the_quota_row(tmp_path):
    with StubBoard() as board:
        board.routes = BatchBoard()
        rt, home, folder, _ = setup(tmp_path, board, regs=[agy_registration(home=str(tmp_path / "absent"))])
        assert collect(rt) == 0, output(rt)
        assert board.quota_posts()[0]["status"] == "unsupported"
        assert last_attempt(folder)["registrations"][0]["sessions"]["source"] == "absent"


def test_check_posts_nothing_and_writes_no_watermark(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, CONV, [planner(0)])
        assert collect(rt, "--check") == 0, output(rt)
        assert batch.batches == [] and board.quota_posts() == []
        assert not (folder / "collector" / A.WATERMARK_FILE).exists()
        assert last_attempt(folder)["registrations"][0]["sessions"]["events"] == 3


@pytest.mark.skipif(os.name == "nt", reason="symbolic links need privileges on Windows")
def test_a_symlinked_transcript_or_folder_is_not_read(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        elsewhere = transcript(tmp_path / "elsewhere", CONV, [planner(0)])
        target = home / "brain" / CONV / ".system_generated" / "logs"
        target.mkdir(parents=True)
        (target / "transcript.jsonl").symlink_to(elsewhere)
        (home / "brain" / WORKER).symlink_to(elsewhere.parents[2], target_is_directory=True)
        assert collect(rt) == 0, output(rt)
        assert batch.batches == []


def test_a_broken_summaries_database_only_loses_the_parent(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, WORKER, [planner(0)])
        (home / "conversation_summaries.db").write_bytes(b"PROMPT-TEXT-MARKER not a database")
        assert collect(rt) == 0, output(rt)
        assert all("parent_session_id" not in r["correlation"] for r in batch.sent())
        assert last_attempt(folder)["registrations"][0]["sessions"]["notes"] == ["SUMMARIES_UNREADABLE"]


def test_the_parent_comes_from_the_summaries_and_never_their_text(tmp_path):
    home = tmp_path / "agy"
    home.mkdir()
    summaries(home, [(WORKER, CONV, 1), (CONV, None, 0), ("not-a-uuid", CONV, 1), (TASK, TASK, 1),
                     (TASK2, "PROMPT-TEXT-MARKER", 1)])
    parents, note = A.read_parents(home)
    assert parents == {WORKER: CONV} and note is None
    db = sqlite3.connect(home / "conversation_summaries.db")
    db.execute("INSERT INTO conversation_parents VALUES (?, ?)", (CONV, TASK))
    db.execute("INSERT INTO conversation_parents VALUES (?, ?)", (WORKER, TASK))  # summaries win
    db.commit()
    db.close()
    parents, _ = A.read_parents(home)
    assert parents == {WORKER: CONV, CONV: TASK}
    before = (home / "conversation_summaries.db").read_bytes()
    A.read_parents(home)
    assert (home / "conversation_summaries.db").read_bytes() == before  # opened read-only


def test_the_held_daemon_quota_mode_is_refused_by_name_and_reads_nothing_of_the_daemon(tmp_path):
    """TQ1 is held: no hub file, no port, no token is touched; the row stays honestly unsupported."""
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board, regs=[agy_registration(quotaMode="local-daemon-rpc")])
        (home / "daemon").mkdir()
        hub = home / "daemon" / "hub_55131.json"
        hub.write_text(json.dumps({"pid": 1, "httpPort": 1, "csrfToken": "CSRF-MARKER"}))
        os.chmod(hub, 0)  # any attempt to read it would fail loudly
        transcript(home, CONV, [planner(0)])
        assert collect(rt) == 1
        entry = last_attempt(folder)["registrations"][0]
        assert entry["failureCode"] == "QUOTA_MODE_UNAVAILABLE"
        assert board.quota_posts()[0]["status"] == "unsupported" and batch.sent()
        assert board.events[-1]["outcome"]["error_type"] == "connector.collector.refused.QUOTA_MODE_UNAVAILABLE"
        os.chmod(hub, 0o600)
        assert_no_markers(board, tmp_path, home)


@pytest.mark.parametrize("change, code", [
    ({"quotaMode": "sometimes"}, "REGISTRATION_SHAPE"),
    ({"quotaMode": None}, "REGISTRATION_SHAPE"),
    ({"antigravityHome": "relative/path"}, "REGISTRATION_SHAPE"),
    ({"provider": "google"}, "REGISTRATION_SHAPE"),
    ({"configDir": "/somewhere"}, "REGISTRATION_SHAPE"),
    ({"email": "person@example.test"}, "REGISTRATION_SHAPE"),
])
def test_the_configuration_is_closed(tmp_path, change, code):
    with StubBoard() as board:
        board.routes = BatchBoard()
        rt, home, folder, _ = setup(tmp_path, board, regs=[agy_registration(**change)])
        assert collect(rt) == 1
        assert code in output(rt)
        assert board.quota_posts() == []


def test_two_registrations_on_one_folder_are_refused(tmp_path):
    with StubBoard() as board:
        board.routes = BatchBoard()
        same = str(tmp_path / "x")
        rt, home, folder, _ = setup(tmp_path, board, regs=[agy_registration("agy-a", home=same),
                                                           agy_registration("agy-b", home=same + os.sep)])
        assert collect(rt) == 1 and "REGISTRATION_DUPLICATE" in output(rt)
        assert board.quota_posts() == []


def test_the_connector_runtime_builds_the_antigravity_collector(tmp_path):
    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        assert run_verb(rt, ["install", "--harness", "antigravity", "--board", board.origin]) == 0, output(rt)
        manifest = connector.load_manifest(rt, HANDLE)
        assert isinstance(connector.Runtime.collector(rt, HANDLE, manifest), A.AntigravityCollector)
        other = dict(manifest, harness="claude-code")
        built = connector.Runtime.collector(rt, HANDLE, other)
        assert type(built) is C.Collector


def test_the_watermark_file_holds_only_ids_offsets_counters_and_times(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        transcript(home, CONV, [planner(0, tool_calls=HOSTILE_CALLS)])
        assert collect(rt) == 0
        marks = watermarks(folder)
        state = marks["registrations"]["agy-a"]["conversations"][CONV]
        assert set(state) == set(A.new_state())
        assert A.clean_state(state) == state
        # A watermark someone edited by hand is dropped, never trusted.
        state["lastTaskIds"] = ["PROMPT-TEXT-MARKER"]
        (folder / "collector" / A.WATERMARK_FILE).write_text(json.dumps(marks))
        assert A.load_watermarks(folder / "collector" / A.WATERMARK_FILE) == {"agy-a": {}}


def _varint(value):
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _pb_field(field_num, wire_type, payload):
    tag = _varint((field_num << 3) | wire_type)
    if wire_type == 0:
        return tag + _varint(payload)
    if wire_type == 2:
        return tag + _varint(len(payload)) + payload
    raise ValueError(wire_type)


def conversation_db(home, conv, rows):
    db_path = Path(home) / "conversations" / f"{conv}.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(db_path)
    db.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, "
               "metadata BLOB, step_payload BLOB)")
    db.executemany("INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)", rows)
    db.commit()
    db.close()
    return db_path


def test_parse_record_accepts_real_observed_shapes_and_ignores_non_model_steps():
    # Observed post-2026-11-18 PLANNER_RESPONSE shape
    real_pr = {
        "step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
        "created_at": "2026-11-26T10:00:00Z", "model": "gemini-4-hydrogen-high",
        "input_tokens": 1200, "cache_read_tokens": 45000, "output_tokens": 340,
        "thinking": "THINKING-MARKER", "tool_calls": [],
    }
    parsed = A.parse_record(json.dumps(real_pr).encode())
    assert parsed["model"] == "gemini-4-hydrogen-high"
    assert parsed["usage"] == {"input_tokens": 1200, "cached_read_tokens": 45000, "output_tokens": 340}

    # Observed pre-2026-11-18 PLANNER_RESPONSE shape (no model key)
    pre_pr = {
        "step_index": 2, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
        "created_at": "2026-11-09T11:19:04Z",
        "input_tokens": 12800, "cache_read_tokens": 0, "output_tokens": 563,
        "thinking": "THINKING-MARKER", "tool_calls": [],
    }
    assert A.parse_record(json.dumps(pre_pr).encode())["model"] is None

    # Field variations (model_name, metadata.model) still pass allowlist and reject hostile strings
    assert A.parse_record(json.dumps({"step_index": 3, "type": "PLANNER_RESPONSE", "status": "DONE",
                                      "model_name": "gemini-4-neon-high"}).encode())["model"] == "gemini-4-neon-high"
    assert A.parse_record(json.dumps({"step_index": 4, "type": "PLANNER_RESPONSE", "status": "DONE",
                                      "metadata": {"model": "claude-opus-5"}}).encode())["model"] == "claude-opus-5"
    assert A.parse_record(json.dumps({"step_index": 5, "type": "PLANNER_RESPONSE", "status": "DONE",
                                      "model_name": "gemini 4 INJECT-MARKER"}).encode())["model"] is None

    # Non-model records (GENERIC, CHECKPOINT, EPHEMERAL_MESSAGE) never become model_call events
    for non_model in (
        {"step_index": 6, "type": "GENERIC", "status": "DONE", "content": "PROMPT-TEXT-MARKER"},
        {"step_index": 7, "type": "CHECKPOINT", "status": "DONE", "source": "SYSTEM",
         "input_tokens": 2084, "cache_read_tokens": 255150, "output_tokens": 9667},
        {"step_index": 8, "type": "EPHEMERAL_MESSAGE", "status": "DONE", "content": "PROMPT-TEXT-MARKER"},
    ):
        assert A.parse_record(json.dumps(non_model).encode()) is None


def test_protobuf_enum_lookup_and_read_step_models_are_readonly_and_safe(tmp_path):
    assert A.model_name_from_enum(1418) == "gemini-4-argon-medium"
    assert A.model_name_from_enum(1525) == "gemini-4-hydrogen-high"
    assert A.model_name_from_enum(1669) == "gemini-flash-worker-agy"
    assert A.model_name_from_enum(1401) == "MODEL_PLACEHOLDER_M401"
    assert A.model_name_from_enum(0) is None
    assert A.model_name_from_enum(True) is None

    # Protobuf blob carrying string prose in another field alongside varint field 11
    blob_argon_med = _pb_field(1, 2, b"PROMPT-TEXT-MARKER") + _pb_field(11, 0, 1418) + _pb_field(12, 2, b"NOTES-MARKER")
    blob_worker = _pb_field(9, 2, _pb_field(1, 0, 1669)) + _pb_field(11, 0, 1669)
    blob_checkpoint = _pb_field(1, 2, b"PROMPT-TEXT-MARKER")  # no field 11
    assert A._protobuf_varint_field(blob_argon_med, 11) == 1418
    assert A._protobuf_varint_field(blob_checkpoint, 11) is None
    assert A._protobuf_varint_field(b"\xff" * 16, 11) is None
    assert A._protobuf_varint_field(b"x" * (A.MAX_METADATA_BYTES + 1), 11) is None

    db_path = conversation_db(tmp_path, CONV, [
        (1, 15, blob_argon_med, b"PROMPT-TEXT-MARKER"),
        (3, 15, blob_worker, b"THINKING-MARKER"),
        (4, 23, blob_argon_med, b"CHECKPOINT-IGNORED"),  # step_type != 15 ignored
    ])
    before = db_path.read_bytes()
    assert A.read_step_models(tmp_path, CONV) == {1: "gemini-4-argon-medium", 3: "gemini-flash-worker-agy"}
    assert db_path.read_bytes() == before
    assert A.read_step_models(tmp_path, "not-a-uuid") == {}


def test_pre_nov18_transcript_without_model_resolves_every_model_call_from_db(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, _ = setup(tmp_path, board)
        pre_records = [
            user_input(0, created="2026-11-09T11:19:00Z"),
            {"step_index": 1, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
             "created_at": "2026-11-09T11:19:04Z", "input_tokens": 12800, "cache_read_tokens": 0,
             "output_tokens": 563, "thinking": "THINKING-MARKER", "tool_calls": []},
            {"step_index": 2, "source": "SYSTEM", "type": "CHECKPOINT", "status": "DONE",
             "created_at": "2026-11-09T11:20:00Z", "input_tokens": 200, "cache_read_tokens": 5000,
             "output_tokens": 50},
            {"step_index": 3, "source": "MODEL", "type": "PLANNER_RESPONSE", "status": "DONE",
             "created_at": "2026-11-09T11:21:00Z", "input_tokens": 3000, "cache_read_tokens": 12000,
             "output_tokens": 200, "tool_calls": []},
        ]
        transcript(home, CONV, pre_records)
        conversation_db(home, CONV, [
            (1, 15, _pb_field(11, 0, 1418), b"PROMPT-TEXT-MARKER"),
            (2, 23, _pb_field(1, 2, b"CHECKPOINT"), b"PROMPT-TEXT-MARKER"),
            (3, 15, _pb_field(11, 0, 1401), b"THINKING-MARKER"),
        ])
        assert collect(rt) == 0, output(rt)
        calls = [r for r in batch.sent() if r["kind"] == "model_call"]
        assert len(calls) == 2
        assert calls[0]["event_id"] == f"agy:{CONV}:step:1"
        assert calls[0]["model"] == {"provider": "google", "resolved": "gemini-4-argon-medium", "operation": "chat"}
        assert calls[1]["event_id"] == f"agy:{CONV}:step:3"
        assert calls[1]["model"] == {"provider": "google", "resolved": "MODEL_PLACEHOLDER_M401", "operation": "chat"}
        assert watermarks(folder)["registrations"]["agy-a"]["conversations"][CONV]["lastModel"] == "MODEL_PLACEHOLDER_M401"
        assert_no_markers(board, tmp_path, home)


def test_last_model_and_batch_fallback_populate_model_when_db_is_absent(tmp_path):
    batch = BatchBoard()
    with StubBoard() as board:
        board.routes = batch
        rt, home, folder, clock = setup(tmp_path, board)
        # Step 1 lacks model, Step 2 carries model -> Step 1 gets batch fallback, Step 2 sets lastModel
        path = transcript(home, CONV, [
            planner(1, model=None, created="2026-11-18T22:59:00Z"),
            planner(2, model="gemini-4-argon-high", created="2026-11-18T23:03:07Z"),
        ], mtime=NOW - 30)
        assert collect(rt) == 0, output(rt)
        calls = [r for r in batch.sent() if r["kind"] == "model_call"]
        assert [c["model"]["resolved"] for c in calls] == ["gemini-4-argon-high", "gemini-4-argon-high"]

        # Subsequent cycle: Step 3 omits model -> falls back to watermark state["lastModel"]
        with open(path, "ab") as handle:
            handle.write(json.dumps(planner(3, model=None, created="2026-11-18T23:05:00Z")).encode() + b"\n")
        os.utime(path, (NOW + 10, NOW + 10))
        clock["wall"] = NOW + 20
        batch.batches.clear()
        assert collect(rt) == 0, output(rt)
        calls2 = [r for r in batch.sent() if r["kind"] == "model_call"]
        assert len(calls2) == 1
        assert calls2[0]["model"] == {"provider": "google", "resolved": "gemini-4-argon-high", "operation": "chat"}
