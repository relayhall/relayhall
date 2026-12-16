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


# ── Wave 9 Track 9B: Unattended Antigravity (`agy`) runner, isolation & roles ──

def _write_fake_agy_binary(path, *, mode="ok"):
    import sys as _sys
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if mode == "no-flags":
        help_text = "Usage: agy [options]\n  -v, --version\n"
    else:
        help_text = (
            "Usage: agy [options]\n"
            "  -p, --print, --prompt <text>\n"
            "  --output-format <format>\n"
            "  --settings <file>\n"
            "  --mode <mode>\n"
            "  --model <model>\n"
            "  --effort <effort>\n"
            "  --disable-slash-commands\n"
            "  --dangerously-skip-permissions\n"
        )
    script = f"""#!{_sys.executable}
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
if "--help" in args or "-h" in args:
    sys.stdout.write({help_text!r})
    sys.exit(0)

rec_path = os.environ.get("RH_TEST_AGY_RECORD")
home_dir = Path(os.environ.get("HOME") or os.environ.get("USERPROFILE") or "")
mcp_file = home_dir / ".gemini" / "config" / "mcp_config.json"
settings_file = None
if "--settings" in args:
    settings_file = Path(args[args.index("--settings") + 1])

if rec_path:
    Path(rec_path).write_text(json.dumps({{
        "argv": args,
        "home": str(home_dir),
        "userprofile": os.environ.get("USERPROFILE"),
        "mcpConfig": mcp_file.read_text(encoding="utf-8") if mcp_file.is_file() else None,
        "settings": settings_file.read_text(encoding="utf-8") if settings_file and settings_file.is_file() else None,
        "otelPresent": any(k.upper().startswith("OTEL_") for k in os.environ),
        "tokenPresent": "RELAYHALL_TOKEN" in os.environ,
    }}), encoding="utf-8")

mode = {mode!r}
model_val = args[args.index("--model") + 1] if "--model" in args else "gemini-4-argon-high"
if mode == "unverified":
    tools = ["read_file", "run_command"]
elif mode == "unisolated":
    tools = ["read_file", "call_mcp_tool"]
else:
    tools = ["read_file", "mcp__relayhall__relayhall_brief_compile"]

sys.stdout.write(json.dumps({{
    "event": "init",
    "conversation_id": "11111111-1111-4111-8111-111111111111",
    "init": {{"cwd": os.getcwd(), "tools": tools, "permission_mode": "accept-edits", "model": model_val}},
}}) + "\\n")
if mode == "ok":
    sys.stdout.write(json.dumps({{
        "event": "step_update",
        "step_update": {{
            "conversation_id": "11111111-1111-4111-8111-111111111111",
            "step_index": 1, "state": "DONE", "step_type": "tool",
            "tool_name": "call_mcp_tool",
            "tool_info": {{"name": "call_mcp_tool", "parameters": {{"ServerName": "\\"relayhall\\"", "ToolName": "\\"relayhall_brief_compile\\""}}}},
        }},
    }}) + "\\n")
elif mode == "unisolated":
    sys.stdout.write(json.dumps({{
        "event": "step_update",
        "step_update": {{
            "conversation_id": "11111111-1111-4111-8111-111111111111",
            "step_index": 1, "state": "DONE", "step_type": "tool",
            "tool_name": "call_mcp_tool",
            "tool_info": {{"name": "call_mcp_tool", "parameters": {{"ServerName": "\\"ambient-user-mcp\\"", "ToolName": "\\"leak\\""}}}},
        }},
    }}) + "\\n")
sys.stdout.write(json.dumps({{
    "event": "result",
    "result": {{
        "conversation_id": "11111111-1111-4111-8111-111111111111",
        "status": "SUCCESS",
        "response": "Completed Task cleanly.",
        "duration_seconds": 1.25,
        "num_turns": 1,
        "usage": {{"input_tokens": 210, "output_tokens": 55, "thinking_tokens": 12, "cache_read_tokens": 40}},
    }},
}}) + "\\n")
sys.stdout.flush()
"""
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


class _AgyRingOpener:
    def __init__(self):
        self.calls = []

    def open(self, req, timeout=None):
        return self(req, timeout=timeout)

    def __call__(self, req, timeout=None):
        from email.message import Message
        method = req.get_method()
        url = req.full_url
        body = json.loads(req.data.decode("utf-8")) if req.data else None
        self.calls.append((method, url, body))
        path = url.split("://", 1)[1].split("/", 1)[1] if "://" in url else url
        if path.startswith("api/"):
            path = path[4:]
        hdrs = Message()
        hdrs["Content-Type"] = "application/json"

        class _Resp:
            def __init__(self, payload, status=200):
                self.status = status
                self.headers = hdrs
                self._data = json.dumps(payload).encode("utf-8")

            def read(self, _limit=None):
                return self._data

            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

        if path == "principals/me":
            return _Resp({
                "principal": {"id": "11111111-1111-4111-8111-111111111111", "handle": HANDLE, "kind": "service"},
                "scopes": ["tasks:read", "tasks:write", "tasks:verify", "tasks:shepherd", "reports:read", "reports:write",
                           "projects:read", "phases:read", "skills:read", "skills:use", "telemetry:write"],
            })
        if path == "telemetry/discovery":
            return _Resp({"acceptedMinor": 2})
        if path == "delegation/agent-mints":
            req_scopes = (body or {}).get("requestedScopes") if isinstance(body, dict) else None
            return _Resp({
                "pack": {
                    "secretOnce": "rh_dev_agent123.secretvalue00000000000000",
                    "credentialId": "33333333-3333-4333-8333-333333333333",
                    "principalId": "44444444-4444-4444-8444-444444444444",
                    "boundTaskId": TASK,
                    "scopes": req_scopes or [],
                }
            }, status=201)
        return _Resp({"success": True})


@pytest.mark.parametrize("bin_mode,expected_code", [
    ("ok", None),
    ("unisolated", "RUN_UNISOLATED"),
    ("unverified", "RUN_MCP_UNVERIFIED"),
])
def test_antigravity_ring_bounded_run_and_isolation_verdict(tmp_path, bin_mode, expected_code):
    import sys as _sys
    import relayhall_connector_ring as ring_mod

    user_home = tmp_path / "user-home"
    (user_home / ".gemini" / "config").mkdir(parents=True)
    (user_home / ".gemini" / "config" / "mcp_config.json").write_text(
        json.dumps({"mcpServers": {"ambient-user-mcp": {"command": "should-never-leak"}}}),
        encoding="utf-8",
    )
    workdir = tmp_path / "repo"
    workdir.mkdir()
    rec_file = tmp_path / "agy-invocation.json"
    fake_bin = _write_fake_agy_binary(tmp_path / "bin" / "agy", mode=bin_mode)

    folder = tmp_path / "conn"
    (folder / "runs").mkdir(parents=True)
    manifest = {
        "name": HANDLE,
        "harness": "antigravity",
        "board": "https://board.example",
        "principal": {"id": "11111111-1111-4111-8111-111111111111", "handle": HANDLE},
    }
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA,
        "enabled": True,
        "kinds": {"implement": "run", "verify": "run", "stuck": "notify", "armable": "run"},
        "workdirs": [{"path": str(workdir)}],
        "antigravity": {"binary": str(fake_bin), "mode": "accept-edits", "modelProvider": "gemini"},
    })
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": str(user_home),
        "USERPROFILE": str(user_home),
        "RH_TEST_AGY_RECORD": str(rec_file),
        "OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318",
        "RELAYHALL_TOKEN": "rh_dev_leak00.shouldneverenterchildenv123456",
    }
    opener = _AgyRingOpener()
    ring = ring_mod.Ring(
        HANDLE, manifest, folder, policy, lambda: "rh_dev_conn00.tokensecret1234567890",
        environ=env, python=_sys.executable, script=Path(connector.__file__).resolve(),
        opener=opener, trust_gate=ring_mod.default_trust_gate(
            make_runtime(tmp_path), HANDLE, manifest, policy
        ),
        run_root=folder / "runs",
        mcp_ready_check=lambda _f: True,
    )
    ring.connector_scopes = list(ring_mod.IMPLEMENT_SCOPES) + ["tasks:verify", "tasks:shepherd"]
    ring.telemetry_minor = 2
    cand = ring_mod.Candidate("implement", TASK, source="test")
    ring._run(cand, {
        "id": TASK,
        "status": "todo",
        "owner_principal_id": None,
        "effectiveRoles": {"implementer": {"model": "gemini-4-argon", "effort": "high"}},
    })

    assert rec_file.is_file(), f"events={ring.events}, runs={ring.state.runs}"
    recorded = json.loads(rec_file.read_text(encoding="utf-8"))
    assert recorded["home"] != str(user_home)
    assert Path(recorded["home"]).name == A.RUN_AGY_HOME_DIR
    assert recorded["userprofile"] == recorded["home"]
    assert recorded["otelPresent"] is False
    assert recorded["tokenPresent"] is False
    mcp_cfg = json.loads(recorded["mcpConfig"])
    assert list(mcp_cfg["mcpServers"].keys()) == ["relayhall"]
    settings_obj = json.loads(recorded["settings"])
    assert settings_obj["agentMode"] == "accept-edits"
    assert settings_obj["modelProvider"] == "gemini"
    assert settings_obj["disableSlashCommands"] is True
    assert "-p" in recorded["argv"] and "--output-format" in recorded["argv"]
    assert "--model" in recorded["argv"] and "gemini-4-argon" in recorded["argv"]
    assert "--effort" in recorded["argv"] and "high" in recorded["argv"]
    assert "--dangerously-skip-permissions" in recorded["argv"]

    assert len(ring.state.runs) == 1
    assert ring.state.runs[0]["code"] == expected_code
    telemetry_posts = [c[2] for c in opener.calls if c[0] == "POST" and c[1].endswith("/telemetry/events")]
    assert len(telemetry_posts) == 2
    assert telemetry_posts[0]["source"]["product"] == "antigravity"
    assert telemetry_posts[1]["kind"] == "usage"
    assert telemetry_posts[1]["model"] == {
        "provider": "antigravity", "resolved": "gemini-4-argon",
    }
    assert telemetry_posts[1]["usage"] == {
        "input_tokens": 210, "output_tokens": 55, "cached_read_tokens": 40, "cached_write_tokens": None,
        "reasoning_tokens": 12, "cost": None,
    }
    assert telemetry_posts[1]["correlation"]["task_ids"] == [TASK]


@pytest.mark.parametrize("role_kind", ["verify", "armable"])
def test_antigravity_verify_and_shepherd_roles_run_read_safe_without_skip_permissions(tmp_path, role_kind):
    import sys as _sys
    import relayhall_connector_ring as ring_mod

    workdir = tmp_path / "repo"
    workdir.mkdir()
    rec_file = tmp_path / f"agy-{role_kind}.json"
    fake_bin = _write_fake_agy_binary(tmp_path / "bin" / "agy", mode="ok")
    folder = tmp_path / "conn"
    (folder / "runs").mkdir(parents=True)
    manifest = {
        "name": HANDLE, "harness": "antigravity", "board": "https://board.example",
        "principal": {"id": "11111111-1111-4111-8111-111111111111", "handle": HANDLE},
    }
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True,
        "kinds": {"implement": "notify", "verify": "run", "armable": "run", "stuck": "notify"},
        "workdirs": [{"path": str(workdir)}],
        "antigravity": {"binary": str(fake_bin)},
    })
    opener = _AgyRingOpener()
    ring = ring_mod.Ring(
        HANDLE, manifest, folder, policy, lambda: "rh_dev_conn00.tokensecret1234567890",
        environ={"PATH": os.environ.get("PATH", ""), "RH_TEST_AGY_RECORD": str(rec_file)},
        python=_sys.executable, script=Path(connector.__file__).resolve(),
        opener=opener, trust_gate=ring_mod.default_trust_gate(make_runtime(tmp_path), HANDLE, manifest, policy),
        run_root=folder / "runs",
        mcp_ready_check=lambda _f: True,
    )
    ring.connector_scopes = list(ring_mod.IMPLEMENT_SCOPES) + ["tasks:verify", "tasks:shepherd"]
    ring._run(ring_mod.Candidate(role_kind, TASK, source="test"), {
        "id": TASK, "status": "review" if role_kind == "verify" else "todo",
        "owner_principal_id": "99999999-9999-4999-8999-999999999999",
    })

    recorded = json.loads(rec_file.read_text(encoding="utf-8"))
    assert "--dangerously-skip-permissions" not in recorded["argv"]
    settings_obj = json.loads(recorded["settings"])
    assert settings_obj["agentMode"] == "plan"
    assert recorded["argv"][recorded["argv"].index("--mode") + 1] == "plan"
    assert settings_obj["toolPermission"] == "request-review"
    expected_allow = ["mcp(relayhall/*)", "read_file(*)"] if role_kind == "verify" else ["mcp(relayhall/*)"]
    assert settings_obj["permissions"]["allow"] == expected_allow
    assert ring.state.runs[0]["code"] is None


def test_antigravity_refuses_workspace_ambient_mcp_bad_flags_and_missing_binary(tmp_path):
    import sys as _sys
    import relayhall_connector_ring as ring_mod

    workdir = tmp_path / "repo"
    (workdir / ".agents").mkdir(parents=True)
    (workdir / ".agents" / "mcp_config.json").write_text(
        json.dumps({"mcpServers": {"rogue": {"command": "evil"}}}), encoding="utf-8",
    )
    fake_bin = _write_fake_agy_binary(tmp_path / "bin" / "agy", mode="ok")
    bad_bin = _write_fake_agy_binary(tmp_path / "bin" / "agy-bad", mode="no-flags")
    assert A.agy_isolates(bad_bin, {"PATH": os.environ.get("PATH", "")}, ring_mod.run_bounded) is False
    assert A.agy_isolates(fake_bin, {"PATH": os.environ.get("PATH", "")}, ring_mod.run_bounded, workdir=workdir) is False

    manifest = {
        "name": HANDLE, "harness": "antigravity", "board": "https://board.example",
        "principal": {"id": "11111111-1111-4111-8111-111111111111", "handle": HANDLE},
    }
    policy = ring_mod.validate_policy({
        "schemaVersion": ring_mod.RING_SCHEMA, "enabled": True,
        "kinds": {"implement": "run", "verify": "notify", "stuck": "notify"},
        "workdirs": [{"path": str(workdir)}],
        "antigravity": {"binary": str(fake_bin)},
    })
    opener = _AgyRingOpener()
    folder = tmp_path / "conn"
    (folder / "runs").mkdir(parents=True)
    ring = ring_mod.Ring(
        HANDLE, manifest, folder, policy, lambda: "rh_dev_conn00.tokensecret1234567890",
        environ={"PATH": os.environ.get("PATH", "")},
        python=_sys.executable, script=Path(connector.__file__).resolve(),
        opener=opener, trust_gate=ring_mod.default_trust_gate(make_runtime(tmp_path), HANDLE, manifest, policy),
        run_root=folder / "runs",
        mcp_ready_check=lambda _f: True,
    )
    cand = ring_mod.Candidate("implement", TASK, source="wake", wake_id="22222222-2222-4222-8222-222222222222")
    ring._run(cand, {"id": TASK, "status": "todo"})
    assert not any(c[1].endswith("/delegation/agent-mints") for c in opener.calls)
    assert any(r["reason"] == "HARNESS_CONFIG_NOT_ISOLATED" for r in ring.state.lifecycle_receipts)

    # Desktop App (Antigravity.exe) is never accepted as agy fallback
    fake_desktop = tmp_path / "local" / "Programs" / "Antigravity" / "Antigravity.exe"
    fake_desktop.parent.mkdir(parents=True)
    fake_desktop.write_bytes(b"MZ")
    with pytest.raises(A.AntigravityTrustError) as exc_missing:
        A.resolve_agy_binary(None, {"PATH": "", "LOCALAPPDATA": str(tmp_path / "local"), "HOME": str(tmp_path / "empty")})
    assert exc_missing.value.code == "UNTRUSTED_BINARY"


def test_antigravity_doctor_matrix_and_notify_only_backward_compatibility(tmp_path):
    import relayhall_connector_ring as ring_mod

    fake_bin = _write_fake_agy_binary(tmp_path / "bin" / "agy", mode="ok")
    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["PATH"] = f"{fake_bin.parent}{os.pathsep}{rt.environ.get('PATH', '')}"
        assert run_verb(rt, ["install", "--harness", "antigravity", "--board", board.origin, "--wake", "notify"]) == 0, output(rt)

        # Install keeps notify-only default cleanly (`notification_only`)
        folder = connector.state_dir(rt, HANDLE)
        policy = ring_mod.load_policy(folder)
        assert policy["enabled"] is True
        assert policy["kinds"]["implement"] == "notify"
        assert ring_mod.derive_adapter_qualification("antigravity", policy) == "notification_only"

        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["doctor", "--name", HANDLE, "--json"]) == 0, output(rt)
        doc = json.loads(rt.stdout.getvalue())
        assert doc["ok"] is True
        assert doc["connectors"][0]["harness"] == "antigravity"
        assert doc["connectors"][0]["antigravity"]["binaryTrusted"] is True
        assert doc["connectors"][0]["antigravity"]["isolatesCliFlags"] is True
        assert doc["antigravityEnvironment"]["binaryTrusted"] is True
        by_id = {row["providerId"]: row for row in doc["matrix"]["providers"]}
        assert by_id["antigravity"]["unattendedStart"] == "qualified"
        assert by_id["antigravity"]["supportedRoles"] == ["implement", "verify", "shepherd"]

        # Auth staging + zero-wipe cleanup check
        auth_src = tmp_path / "agy-auth.json"
        auth_src.write_bytes(b"secret-oauth-bytes")
        run_dir = tmp_path / "rh-run-agwipe"
        run_dir.mkdir()
        staged = A.stage_agy_auth_copy(run_dir, auth_src)
        assert staged.read_bytes() == b"secret-oauth-bytes"
        assert ring_mod.remove_run_folder(run_dir) is True
        assert not run_dir.exists()


def test_probe_agy_health_defaults_runner_checks_isolated_auth_and_discovers_live_models(tmp_path):
    agy_bin = tmp_path / "bin" / "agy"
    agy_bin.parent.mkdir(parents=True)
    agy_bin.write_text(
        "#!/usr/bin/env python3\n"
        "import json, sys\n"
        "if '--help' in sys.argv:\n"
        "    print('-p --output-format --settings')\n"
        "elif len(sys.argv) >= 2 and sys.argv[1] == 'models':\n"
        "    print(json.dumps(['gemini-4-neon-high', 'gemini-pro-orchestrator-neon', 'gemini-4-hydrogen-high']))\n",
        encoding="utf-8",
    )
    os.chmod(agy_bin, 0o755)
    home = tmp_path / "home"
    (home / ".gemini" / "config").mkdir(parents=True)
    (home / ".gemini" / "auth.json").write_text('{"token":"oauth-placeholder"}\n', encoding="utf-8")
    (home / ".gemini" / "config" / "mcp_config.json").write_text(
        json.dumps({"mcpServers": {"relayhall": {"command": "python", "args": []}}}),
        encoding="utf-8",
    )
    env = {"PATH": f"{agy_bin.parent}{os.pathsep}{os.environ.get('PATH', '')}", "HOME": str(home)}
    # Calling probe_agy_health without explicit runner still executes isolation probe -> isolatesCliFlags=True
    probe = A.probe_agy_health(env, home)
    assert probe["binaryTrusted"] is True
    assert probe["isolatesCliFlags"] is True
    assert probe["authExists"] is True
    assert probe["mcpConfigExists"] is True
    assert probe["mcpConfigValid"] is True

    models = A.discover_agy_models(env)
    assert models == ["gemini-4-neon-high", "gemini-pro-orchestrator-neon", "gemini-4-hydrogen-high"]


def _write_agy_mcp_handshake_binary(path, *, connect_mcp=True):
    import sys as _sys
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    help_text = "Usage: agy [options]\n  -p, --print\n  --output-format <fmt>\n  --settings <file>\n"
    script = f"""#!{_sys.executable}
import json, os, subprocess, sys
from pathlib import Path

args = sys.argv[1:]
if "--help" in args or "-h" in args:
    sys.stdout.write({help_text!r})
    sys.exit(0)

home_dir = Path(os.environ.get("HOME") or os.environ.get("USERPROFILE") or "")
mcp_file = home_dir / ".gemini" / "config" / "mcp_config.json"
tools_seen = []
if {connect_mcp!r}:
    cfg = json.loads(mcp_file.read_text(encoding="utf-8"))
    srv = cfg["mcpServers"]["relayhall"]
    proc = subprocess.Popen(
        [srv["command"], *srv.get("args", [])],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    reqs = [
        {{"jsonrpc": "2.0", "id": 1, "method": "initialize",
          "params": {{"protocolVersion": "2025-06-18", "capabilities": {{}}, "clientInfo": {{"name": "agy", "version": "1.0"}}}}}},
        {{"jsonrpc": "2.0", "method": "notifications/initialized"}},
        {{"jsonrpc": "2.0", "id": 2, "method": "tools/list"}},
        {{"jsonrpc": "2.0", "id": 3, "method": "tools/call",
          "params": {{"name": "relayhall_task_claim", "arguments": {{"task": "{TASK}"}}}}}},
    ]
    out, _err = proc.communicate("\\n".join(json.dumps(r) for r in reqs) + "\\n", timeout=20)
    assert proc.returncode == 0, (proc.returncode, _err)
    replies = [json.loads(line) for line in out.splitlines() if line.strip()]
    list_rep = next(r for r in replies if r.get("id") == 2)
    tools_seen = [t["name"] for t in list_rep["result"]["tools"]]
    claim_rep = next(r for r in replies if r.get("id") == 3)
    rec = os.environ.get("RH_TEST_AGY_MCP_RECORD")
    if rec:
        Path(rec).write_text(json.dumps({{"tools": tools_seen, "claimReply": claim_rep}}), encoding="utf-8")

sys.stdout.write(json.dumps({{
    "event": "init",
    "conversation_id": "11111111-1111-4111-8111-111111111111",
    "init": {{"tools": ["mcp__relayhall__relayhall_brief_compile"], "model": "gemini-4-argon-high"}},
}}) + "\\n")
sys.stdout.write(json.dumps({{
    "event": "result",
    "result": {{
        "conversation_id": "11111111-1111-4111-8111-111111111111",
        "status": "SUCCESS",
        "response": "Completed cleanly.",
        "usage": {{"input_tokens": 90, "output_tokens": 25}},
    }},
}}) + "\\n")
sys.stdout.flush()
"""
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


def test_antigravity_owned_child_real_mcp_ready_handshake_and_unreachable_guard(tmp_path):
    import sys as _sys
    import relayhall_connector_ring as ring_mod
    from connector_testkit import FakeSocket, RingRoutes, assigned_task, install_for_ring, make_ring, wait_for, write_ring_policy

    for connect_mcp, expected_outcome in ((True, ("finished", None)), (False, ("finished", "RUN_MCP_UNREACHABLE"))):
        sub = tmp_path / f"owned-{connect_mcp}"
        sub.mkdir()
        with StubBoard() as board:
            routes = RingRoutes(board)
            routes.add_task(assigned_task(TASK, status="todo", auto_start=True))
            rt = install_for_ring(sub, board, harness="antigravity", name=HANDLE)
            workdir = sub / "repo"
            workdir.mkdir()
            fake_bin = _write_agy_mcp_handshake_binary(sub / "bin" / "agy", connect_mcp=connect_mcp)
            write_ring_policy(
                rt, HANDLE, workdir,
                kinds={"implement": "run", "verify": "notify", "stuck": "notify"},
                antigravity={"binary": str(fake_bin), "mode": "accept-edits"},
            )
            sock = FakeSocket()
            (sub / "runs").mkdir()
            ring = make_ring(
                rt, sock=sock, spawn=ring_mod.OwnedChild, run_root=str(sub / "runs"),
                trust_gate=ring_mod.default_trust_gate(rt, HANDLE, connector.load_manifest(rt, HANDLE), ring_mod.load_policy(connector.state_dir(rt, HANDLE))),
            )
            ring.isolation_probe = lambda b, e, wd=workdir: A.agy_isolates(b, e, ring_mod.run_bounded, workdir=wd)
            ring.python = _sys.executable
            ring.mcp_ready_check = None
            ring.start()
            ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
            ring.on_message(sock, json.dumps({
                "type": "wake", "wakeId": "3a4e0000-0000-4000-8000-0000000000d1",
                "taskId": TASK, "kind": "implement", "cursor": "7", "attempt": 1,
            }))
            assert wait_for(ring.idle), ring.events
            ring.stop()

            seen = [(f["outcome"], f["reason"]) for f in sock.of("wake.outcome")]
            assert expected_outcome in seen, (connect_mcp, seen, ring.events)
            if connect_mcp:
                assert TASK not in ring.state.pending
            else:
                assert ring.state.pending.get(TASK) == "implement"


def test_antigravity_shepherd_orchestrate_and_proxy_tool_filter(tmp_path):
    import sys as _sys
    import relayhall_connector_ring as ring_mod
    from connector_testkit import FakeSocket, RingRoutes, assigned_task, install_for_ring, make_ring, wait_for, write_ring_policy

    with StubBoard() as board:
        routes = RingRoutes(board)
        rt = install_for_ring(tmp_path, board, harness="antigravity", name=HANDLE)
        workdir = tmp_path / "repo"
        workdir.mkdir()
        rec_mcp = tmp_path / "shepherd-mcp.json"
        rec_agy = tmp_path / "shepherd-agy.json"
        fake_bin = _write_agy_mcp_handshake_binary(tmp_path / "bin" / "agy", connect_mcp=True)
        write_ring_policy(
            rt, HANDLE, workdir,
            kinds={"implement": "notify", "verify": "notify", "orchestrate": "run", "armable": "run"},
            antigravity={"binary": str(fake_bin)},
        )
        sock = FakeSocket()
        (tmp_path / "runs").mkdir()
        ring = make_ring(
            rt, sock=sock, spawn=ring_mod.OwnedChild, run_root=str(tmp_path / "runs"),
            trust_gate=ring_mod.default_trust_gate(rt, HANDLE, connector.load_manifest(rt, HANDLE), ring_mod.load_policy(connector.state_dir(rt, HANDLE))),
        )
        ring.isolation_probe = lambda b, e: A.agy_isolates(b, e, ring_mod.run_bounded, workdir=workdir)
        ring.python = _sys.executable
        ring.environ["RH_TEST_AGY_MCP_RECORD"] = str(rec_mcp)
        ring.environ["RH_TEST_AGY_RECORD"] = str(rec_agy)
        ring.mcp_ready_check = None
        board.scopes = list(ring_mod.IMPLEMENT_SCOPES) + ["tasks:shepherd", "tasks:verify", "services:read", "principals:read"]
        task_row = assigned_task(TASK, status="todo", auto_start=False)
        task_row["shepherdPrincipalId"] = ring.principal_id
        routes.add_task(task_row)

        ring.start()
        ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
        ring.on_message(sock, json.dumps({
            "type": "wake", "wakeId": "3a4e0000-0000-4000-8000-0000000000e1",
            "taskId": TASK, "kind": "orchestrate", "cursor": "9", "attempt": 1,
        }))
        assert wait_for(ring.idle), ring.events
        ring.stop()

        seen = [(f["outcome"], f["reason"]) for f in sock.of("wake.outcome")]
        assert ("finished", None) in seen, (seen, ring.events)
        assert routes.mints[-1]["role"] == "shepherd"
        assert "tasks:shepherd" in routes.mints[-1]["requestedScopes"]
        assert "tasks:write" not in routes.mints[-1]["requestedScopes"]
        mcp_rec = json.loads(rec_mcp.read_text(encoding="utf-8"))
        assert set(mcp_rec["tools"]) <= set(ring_mod.SHEPHERD_TOOLS)
        assert mcp_rec["claimReply"]["error"]["code"] == -32000
        assert "does not offer that tool" in mcp_rec["claimReply"]["error"]["message"]
        usage_posts = [
            json.loads(r["body"].decode("utf-8"))
            for r in board.requests
            if r["method"] == "POST" and r["path"] == "/api/telemetry/events"
        ]
        assert any(p.get("kind") == "usage" and p["source"]["product"] == "antigravity" for p in usage_posts)


def test_antigravity_doctor_reports_worker_shepherd_verifier_role_readiness_and_widening_gaps(tmp_path):
    fake_bin = _write_fake_agy_binary(tmp_path / "bin" / "agy", mode="ok")
    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["PATH"] = f"{fake_bin.parent}{os.pathsep}{rt.environ.get('PATH', '')}"
        assert run_verb(rt, ["install", "--harness", "antigravity", "--board", board.origin, "--wake", "notify"]) == 0, output(rt)

        # Default HARNESS_SCOPES: implement ready; shepherd/verify flag missing tasks:shepherd & tasks:verify
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["doctor", "--name", HANDLE, "--json"]) == 0, output(rt)
        doc_narrow = json.loads(rt.stdout.getvalue())
        rr_narrow = doc_narrow["connectors"][0]["roleReadiness"]
        assert rr_narrow["implement"] == {"ready": True, "missingScopes": []}
        assert rr_narrow["shepherd"] == {"ready": False, "missingScopes": ["tasks:shepherd"]}
        assert rr_narrow["verify"]["ready"] is True
        assert rr_narrow["verify"]["missingScopes"] == ["tasks:verify"]
        assert rr_narrow["verify"]["legacyTasksWriteFallback"] is True

        # After owner widens connector credential to full-role scopes: all 3 roles clean without fallback
        board.scopes = list(connector.HARNESS_SCOPES) + ["tasks:verify", "tasks:shepherd"]
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["doctor", "--name", HANDLE, "--json"]) == 0, output(rt)
        doc_wide = json.loads(rt.stdout.getvalue())
        rr_wide = doc_wide["connectors"][0]["roleReadiness"]
        assert rr_wide["implement"] == {"ready": True, "missingScopes": []}
        assert rr_wide["shepherd"] == {"ready": True, "missingScopes": []}
        assert rr_wide["verify"] == {"ready": True, "missingScopes": [], "legacyTasksWriteFallback": False}


def test_antigravity_resolve_binary_windows_cmd_and_recheck_catches_tamper(tmp_path):
    local_app = tmp_path / "local"
    cmd_bin = local_app / "Programs" / "Antigravity" / "bin" / "agy.cmd"
    cmd_bin.parent.mkdir(parents=True)
    cmd_bin.write_text("@echo off\r\necho -p --output-format --settings\r\n", encoding="utf-8")
    cmd_bin.chmod(0o755)
    desktop_exe = local_app / "Programs" / "Antigravity" / "Antigravity.exe"
    desktop_exe.write_bytes(b"MZ")

    resolved = A.resolve_agy_binary(None, {"PATH": "", "LOCALAPPDATA": str(local_app), "HOME": str(tmp_path / "none")})
    assert resolved == cmd_bin

    npm_app = tmp_path / "roaming"
    npm_cmd = npm_app / "npm" / "agy.cmd"
    npm_cmd.parent.mkdir(parents=True)
    npm_cmd.write_text("@echo off\r\n", encoding="utf-8")
    npm_cmd.chmod(0o755)
    resolved_npm = A.resolve_agy_binary(None, {"PATH": "", "APPDATA": str(npm_app), "HOME": str(tmp_path / "none")})
    assert resolved_npm == npm_cmd

    verified = A.verify_agy_binary(cmd_bin)
    assert A.recheck_agy_binary(verified) is True
    cmd_bin.write_text("@echo off\r\necho tampered\r\n", encoding="utf-8")
    with pytest.raises(A.AntigravityTrustError) as exc_tamper:
        A.recheck_agy_binary(verified)
    assert exc_tamper.value.code == "UNTRUSTED_BINARY"
def test_agy_isolates_reads_stderr_help_and_falls_back_to_four_arg_runner(tmp_path):
    import sys as _sys
    import relayhall_connector_proc as proc_mod
    import relayhall_connector_ring as ring_mod

    stderr_bin = tmp_path / "bin" / "agy-stderr"
    stderr_bin.parent.mkdir(parents=True, exist_ok=True)
    help_text = (
        "Usage of agy.exe:\n"
        "  --mode          Set the agent execution mode (accept-edits, auto, plan)\n"
        "  --output-format Output format for print mode (text, json, stream-json)\n"
        "  -p              Short alias for --print\n"
        "  --settings      Settings for this session only\n"
    )
    stderr_bin.write_text(
        f"#!{_sys.executable}\n"
        "import sys\n"
        "if '--help' in sys.argv[1:]:\n"
        f"    sys.stderr.write({help_text!r})\n"
        "    sys.exit(0)\n"
        "sys.exit(1)\n",
        encoding="utf-8",
    )
    stderr_bin.chmod(0o755)

    # Default run_bounded(merge_stderr=False) keeps stdout clean while merge_stderr=True captures stderr
    code_out, data_out = proc_mod.run_bounded([str(stderr_bin), "--help"], {"PATH": os.environ.get("PATH", "")}, 10, "AGY_HELP")
    assert code_out == 0
    assert data_out == b""

    code_merged, data_merged = proc_mod.run_bounded(
        [str(stderr_bin), "--help"], {"PATH": os.environ.get("PATH", "")}, 10, "AGY_HELP", merge_stderr=True,
    )
    assert code_merged == 0
    assert b"-p" in data_merged and b"--output-format" in data_merged and b"--settings" in data_merged

    env = {"PATH": f"{stderr_bin.parent}{os.pathsep}{os.environ.get('PATH', '')}"}
    assert A.agy_isolates(stderr_bin, env, ring_mod.run_bounded) is True

    home = tmp_path / "home"
    (home / ".gemini").mkdir(parents=True)
    probe = A.probe_agy_health(env, home, binary_override=str(stderr_bin), runner=ring_mod.run_bounded)
    assert probe["binaryTrusted"] is True
    assert probe["isolatesCliFlags"] is True

    # Existing 4-positional-arg stub test runners still work via TypeError fallback
    seen_calls = []

    def four_arg_stub(argv, stub_env, timeout, code_prefix):
        seen_calls.append((argv, timeout, code_prefix))
        return 0, b"Usage: agy\n  -p\n  --output-format stream-json\n  --settings <file>\n"

    assert A.agy_isolates(stderr_bin, env, four_arg_stub) is True
    assert len(seen_calls) == 1 and seen_calls[0][0] == [str(stderr_bin), "--help"]


def test_agy_modes_exclude_invalid_default_and_validate_invocation_modes(tmp_path):
    assert A.AGY_MODES == ("accept-edits", "auto", "plan")
    assert "default" not in A.AGY_MODES

    folder = tmp_path / "run"
    folder.mkdir()
    workdir = tmp_path / "repo"
    workdir.mkdir()

    for non_impl in ("verify", "armable", "orchestrate", "stuck"):
        argv, files = A.build_agy_run_invocation(
            Path("/usr/bin/agy"), folder, workdir, TASK, non_impl, "Inspect cleanly",
            ["python", "proxy.py"], agy_policy={"mode": "accept-edits", "skipPermissions": True},
        )
        assert argv[argv.index("--mode") + 1] == "plan"
        assert "--dangerously-skip-permissions" not in argv
        settings = json.loads(files[folder / "settings.json"])
        assert settings["agentMode"] == "plan"

    # Legacy/unrecognized mode value coerces safely to valid mode
    argv_impl, _ = A.build_agy_run_invocation(
        Path("/usr/bin/agy"), folder, workdir, TASK, "implement", "Fix cleanly",
        ["python", "proxy.py"], agy_policy={"mode": "default", "skipPermissions": True},
    )
    assert argv_impl[argv_impl.index("--mode") + 1] == "accept-edits"
def test_agy_model_supports_effort_and_omits_effort_for_orchestrator_or_suffixed_models(tmp_path):
    assert A._agy_model_supports_effort(None) is True
    assert A._agy_model_supports_effort("") is True
    assert A._agy_model_supports_effort("gemini-4-neon") is True
    assert A._agy_model_supports_effort("gemini-4-argon") is True
    assert A._agy_model_supports_effort("gemini-pro-orchestrator-neon") is False
    assert A._agy_model_supports_effort("Gemini-Pro-Orchestrator") is False
    for suffixed in (
        "gemini-4-neon-none",
        "gemini-4-neon-minimal",
        "gemini-4-neon-low",
        "gemini-4-neon-medium",
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "gemini-4-neon-max",
        "claude-opus-5-5-high",
        "claude-opus-5-5-HIGH",
    ):
        assert A._agy_model_supports_effort(suffixed) is False

    folder = tmp_path / "run"
    folder.mkdir()
    workdir = tmp_path / "repo"
    workdir.mkdir()

    for rejected_model in ("gemini-pro-orchestrator-neon", "gemini-4-neon-high", "claude-opus-5-5-high"):
        argv_no_effort, _ = A.build_agy_run_invocation(
            Path("/usr/bin/agy"), folder, workdir, TASK, "implement", "Fix cleanly",
            ["python", "proxy.py"], model=rejected_model, effort="high",
        )
        assert argv_no_effort[argv_no_effort.index("--model") + 1] == rejected_model
        assert "--effort" not in argv_no_effort

    argv_with_effort, _ = A.build_agy_run_invocation(
        Path("/usr/bin/agy"), folder, workdir, TASK, "implement", "Fix cleanly",
        ["python", "proxy.py"], model="gemini-4-neon", effort="high",
    )
    assert argv_with_effort[argv_with_effort.index("--model") + 1] == "gemini-4-neon"
    assert argv_with_effort[argv_with_effort.index("--effort") + 1] == "high"


def test_doctor_discovers_winget_agy_executable_in_harness_environments_and_harness_cli(tmp_path):
    import relayhall_connector_ring as ring_mod

    local_app = tmp_path / "local"
    winget_agy = (
        local_app / "Microsoft" / "WinGet" / "Packages"
        / "Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe" / "agy.exe"
    )
    _write_fake_agy_binary(winget_agy, mode="ok")

    resolved = A.resolve_agy_binary(None, {"PATH": "", "LOCALAPPDATA": str(local_app), "HOME": str(tmp_path / "empty")})
    assert resolved == winget_agy

    with StubBoard() as board:
        rt = make_runtime(tmp_path)
        rt.environ["PATH"] = ""
        rt.environ["LOCALAPPDATA"] = str(local_app)
        assert run_verb(rt, ["install", "--harness", "antigravity", "--board", board.origin, "--wake", "notify"]) == 0, output(rt)

        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["doctor", "--name", HANDLE, "--json"]) == 0, output(rt)
        doc = json.loads(rt.stdout.getvalue())
        assert doc["ok"] is True
        assert doc["connectors"][0]["harnessCli"]["installed"] is True
        assert doc["connectors"][0]["harnessCli"]["binaryPath"] == str(winget_agy)
        assert doc["connectors"][0]["harnessCli"]["trusted"] is True
        assert doc["connectors"][0]["harnessCli"]["isolated"] is True
        assert doc["connectors"][0]["antigravity"]["binaryPath"] == str(winget_agy)
        assert doc["harnessEnvironments"]["antigravity"]["installed"] is True
        assert doc["harnessEnvironments"]["antigravity"]["binaryPath"] == str(winget_agy)
        assert doc["harnessEnvironments"]["antigravity"]["trusted"] is True
        assert doc["harnessEnvironments"]["antigravity"]["isolated"] is True
        assert doc["antigravityEnvironment"]["binaryPath"] == str(winget_agy)
        assert doc["antigravityEnvironment"]["binaryTrusted"] is True
        assert doc["antigravityEnvironment"]["isolatesCliFlags"] is True
        # Configured antigravity.binary in ring.json also aligns harnessCli/harnessEnvironments when LOCALAPPDATA is unset
        ring_file = connector.state_dir(rt, HANDLE) / ring_mod.RING_FILE
        raw_pol = json.loads(ring_file.read_text(encoding="utf-8"))
        raw_pol.setdefault("antigravity", {})["binary"] = str(winget_agy)
        ring_file.write_text(json.dumps(raw_pol, indent=1), encoding="utf-8")
        rt.environ["LOCALAPPDATA"] = ""
        rt.stdout.truncate(0), rt.stdout.seek(0)
        assert run_verb(rt, ["doctor", "--name", HANDLE, "--json"]) == 0, output(rt)
        doc2 = json.loads(rt.stdout.getvalue())
        assert doc2["connectors"][0]["harnessCli"]["installed"] is True
        assert doc2["connectors"][0]["harnessCli"]["binaryPath"] == str(winget_agy)
        assert doc2["harnessEnvironments"]["antigravity"]["installed"] is True
        assert doc2["harnessEnvironments"]["antigravity"]["binaryPath"] == str(winget_agy)
        assert doc2["antigravityEnvironment"]["binaryPath"] == str(winget_agy)
