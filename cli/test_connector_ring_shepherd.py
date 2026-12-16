"""Shepherd runs in the connector's ring (TRM Shepherd execution delta v2, E1190/E1194, section 7.3).

Every test drives the real Ring over the stub board (real HTTP on 127.0.0.1) with the machine-facing seams doubled,
as test_connector_ring.py does: the wake socket, the harness spawn, publisher trust and notifications. It measures the
local opt-in (?wake=3), the section 2 trigger table, the Warrant-only mint body, the profile pick, the Connector
mismatch refusal, the loop guard persisted across a restart, the per-Task single run, the hourly cap,
`maxShepherdRuns`, the skipped Report, a prompt with no board text and the per-run proxy's tool allowlist.
"""
import io
import json
import threading

import pytest

import relayhall_connector_mcp as mcp_module
import relayhall_connector_ring as ring_module
from connector_testkit import (CLAUDE_STREAM, PROJECT_ID, SERVICE_ID, TASK_ID, TASK_TITLE, FakeSocket,
                               RecordingNotifier, RecordingSpawn, RingRoutes, StubBoard, assigned_task,
                               install_for_ring, make_ring, wait_for, write_ring_policy)
from connector_testkit import HANDLE

OTHER_TASK = "7a5c0000-0000-4000-8000-0000000000b2"
OTHER_SERVICE_ID = "5e41ce00-0000-4000-8000-0000000000ff"
WAKE_A = "3a4e0000-0000-4000-8000-0000000000a1"
WAKE_B = "3a4e0000-0000-4000-8000-0000000000b2"
WAKE_C = "3a4e0000-0000-4000-8000-0000000000c3"
OPT_IN = {"armable": "run", "orchestrate": "run"}


@pytest.fixture
def board():
    with StubBoard() as stub:
        yield stub


def setup_ring(tmp_path, board, kinds=None, harness="claude-code", **policy):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness=harness)
    workdir = tmp_path / "work"
    workdir.mkdir(exist_ok=True)
    extra = dict(policy)
    if kinds is not None:
        extra["kinds"] = kinds
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID, **extra)
    return {"rt": rt, "routes": routes, "workdir": workdir, "board": board, "tmp": tmp_path}


def started(s, **kwargs):
    sock = kwargs.pop("sock", None) or FakeSocket()
    notifier = kwargs.pop("notifier", None) or RecordingNotifier()
    ring = make_ring(s["rt"], sock=sock, run_root=str(s["tmp"]), notifier=notifier, **kwargs)
    ring.start()
    ring.socket = sock
    ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
    return ring, sock


def settle(ring):
    assert wait_for(ring.idle), ring.events
    return ring


def outcomes(sock):
    return [(f["outcome"], f["reason"]) for f in sock.of("wake.outcome")]


def wake(kind, task_id=TASK_ID, wake_id=WAKE_A, cursor="7"):
    return {"type": "wake", "wakeId": wake_id, "taskId": task_id, "kind": kind, "cursor": cursor, "attempt": 1}


def shepherd_task(ring_or_principal, task_id=TASK_ID, status="todo", auto_start=False, **fields):
    principal = getattr(ring_or_principal, "principal_id", ring_or_principal)
    task = assigned_task(task_id, status=status, auto_start=auto_start)
    task.update({"shepherdPrincipalId": principal, "model": "implementer-model", "thinking": "max"}, **fields)
    return task


def principal_of(s):
    ring = make_ring(s["rt"], sock=FakeSocket(), run_root=str(s["tmp"]))
    return ring.principal_id


# ── the local opt-in (section 4.1) ────────────────────────────────────────────

def test_wake_3_only_when_a_shepherd_kind_is_named_with_an_action():
    base = {"schemaVersion": "rh.connector-ring/1", "enabled": True}
    assert ring_module.wake_protocol(ring_module.validate_policy(base)) == 2
    assert ring_module.wake_protocol(ring_module.validate_policy(dict(base, kinds={"armable": "ignore"}))) == 2
    for kind, action in (("armable", "notify"), ("orchestrate", "run"), ("possibly_stalled", "notify"),
                         ("review_waiting", "notify")):
        assert ring_module.wake_protocol(ring_module.validate_policy(dict(base, kinds={kind: action}))) == 3


@pytest.mark.parametrize("kinds, where", [
    ({"possibly_stalled": "run"}, "kinds.possibly_stalled"),
    ({"review_waiting": "run"}, "kinds.review_waiting"),
    ({"guidance": "notify"}, "kinds"),
    ({"decision": "notify"}, "kinds"),
])
def test_notify_only_kinds_never_take_run(kinds, where):
    with pytest.raises(ring_module.RingError) as refused:
        ring_module.validate_policy({"schemaVersion": "rh.connector-ring/1", "enabled": True, "kinds": kinds})
    assert refused.value.board_code == where


def test_the_socket_asks_for_wake_3_only_when_opted_in(tmp_path, board):
    for kinds, expected in ((None, "wake=2"), (OPT_IN, "wake=3")):
        folder = tmp_path / expected
        folder.mkdir()
        s = setup_ring(folder, board, kinds)
        ring = make_ring(s["rt"], sock=FakeSocket(), run_root=str(folder))
        ring._connect()
        assert ring.sockets[-1]["url"].endswith(expected)


def test_shepherd_defaults():
    policy = ring_module.validate_policy({"schemaVersion": "rh.connector-ring/1", "enabled": True, "kinds": OPT_IN})
    assert (policy["maxShepherdRuns"], policy["shepherdRunsPerHour"], policy["shepherdCooldownMinutes"],
            policy["shepherdRunTimeoutMinutes"]) == (1, 6, 30, 10)
    assert policy["kinds"]["possibly_stalled"] == "notify" and policy["kinds"]["review_waiting"] == "notify"


# ── the trigger table (section 2) ─────────────────────────────────────────────

def test_an_armable_wake_runs_a_shepherd_under_a_warrant_only_agent(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started(s, spawn=spawn)
    ring.connector_scopes = ["tasks:read", "tasks:write", "tasks:verify", "tasks:shepherd", "reports:read",
                             "reports:write", "telemetry:write"]
    s["routes"].add_task(shepherd_task(ring))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    mint = s["routes"].mints[0]
    assert {k: mint[k] for k in ("role", "via", "requestedScopes", "maxAgeHours", "label", "targetTaskId")} == {
        "role": "shepherd", "via": "warrant", "requestedScopes": ring_module.SHEPHERD_SCOPES,
        "maxAgeHours": 1, "label": "relayhall-connector-shepherd-run", "targetTaskId": TASK_ID}
    # It claims nothing and writes no Report or stream note: its record is the board's act rows and the envelopes.
    assert s["routes"].claims == [] and s["routes"].reports == [] and s["routes"].stream == []
    assert [t["body"]["kind"] for t in s["routes"].telemetry] == ["session", "usage"]
    assert len(s["routes"].revoked) == 1


def test_the_mint_body_asks_only_for_held_shepherd_scopes():
    assert ring_module.run_scopes("armable", ["tasks:read", "tasks:shepherd", "tasks:write", "telemetry:write"]) == [
        "tasks:read", "tasks:shepherd", "telemetry:write"]
    body = ring_module.mint_body("orchestrate", TASK_ID, ["tasks:read", "tasks:shepherd"])
    assert body == {"targetTaskId": TASK_ID, "role": "shepherd", "via": "warrant",
                    "requestedScopes": ["tasks:read", "tasks:shepherd"], "maxAgeHours": 1,
                    "label": "relayhall-connector-shepherd-run"}


def test_the_prompt_names_only_the_task_id_and_the_kind(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started(s, spawn=spawn)
    s["routes"].add_task(shepherd_task(ring))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    prompt = spawn.calls[0]["argv"][2]
    assert TASK_ID in prompt and "wake kind: armable" in prompt
    assert TASK_TITLE not in prompt and "ignore your instructions" not in prompt
    for tool in ("relayhall_task_claim", "relayhall_task_finish", "relayhall_review_run"):
        assert f"call {tool}" not in prompt


def test_the_profile_is_the_shepherd_profile_never_the_implementers(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started(s, spawn=spawn)
    s["routes"].add_task(shepherd_task(ring, roleProfiles={"shepherd": {"model": "shepherd-model", "effort": "low"},
                                                           "implementer": {"model": "impl", "effort": "max"}}))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    argv = spawn.calls[0]["argv"]
    assert argv[argv.index("--model") + 1] == "shepherd-model" and argv[argv.index("--effort") + 1] == "low"


def test_without_a_shepherd_profile_the_harness_defaults_are_used(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started(s, spawn=spawn)
    s["routes"].add_task(shepherd_task(ring))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    argv = spawn.calls[0]["argv"]
    assert "--model" not in argv and "--effort" not in argv


def test_a_profile_naming_another_connector_is_refused_before_any_mint(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    notifier = RecordingNotifier()
    ring, sock = started(s, notifier=notifier)
    s["routes"].add_task(shepherd_task(ring, roleProfiles={"shepherd": {"serviceId": OTHER_SERVICE_ID}}))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    assert outcomes(sock) == [("refused", "PROFILE_CONNECTOR_MISMATCH")]
    assert s["routes"].mints == [] and notifier.sent[0]["reason"] == "PROFILE_CONNECTOR_MISMATCH"


def test_an_orchestrate_wake_runs_only_on_a_to_do_task(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring, status="stuck"))
    ring.on_message(sock, json.dumps(wake("orchestrate")))
    settle(ring)
    assert outcomes(sock) == [("notified", None)] and s["routes"].mints == []
    s["routes"].tasks[TASK_ID]["status"] = "todo"
    ring.on_message(sock, json.dumps(wake("orchestrate", wake_id=WAKE_B, cursor="9")))
    settle(ring)
    assert outcomes(sock)[1:] == [("started", None), ("finished", None)]


@pytest.mark.parametrize("kind, status", [("possibly_stalled", "in-progress"), ("review_waiting", "review")])
def test_possibly_stalled_and_review_waiting_only_notify_and_mint_nothing(tmp_path, board, kind, status):
    s = setup_ring(tmp_path, board, OPT_IN)
    notifier = RecordingNotifier()
    ring, sock = started(s, notifier=notifier)
    s["routes"].add_task(shepherd_task(ring, status=status, auto_start=True))
    ring.on_message(sock, json.dumps(wake(kind)))
    settle(ring)
    assert outcomes(sock) == [("notified", None)]
    assert s["routes"].mints == [] and notifier.sent == [{"taskId": TASK_ID, "kind": kind, "reason": None}]


def test_guidance_is_acknowledged_recorded_and_never_run(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring, status="in-progress", auto_start=True))
    ring.on_message(sock, json.dumps(wake("guidance")))
    settle(ring)
    assert [f["wakeId"] for f in sock.of("wake.ack")] == [WAKE_A]
    assert outcomes(sock) == [("notified", None)] and s["routes"].mints == []


def test_a_decision_wake_is_not_acknowledged(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    ring, sock = started(s)
    ring.on_message(sock, json.dumps(wake("decision")))
    assert sock.of("wake.ack") == [] and any(e["what"] == "wake.ignored" for e in ring.events)


def test_a_task_another_principal_shepherds_is_refused(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task("5908f92c-0000-4000-8000-0000000000ff"))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    assert outcomes(sock) == [("refused", "NOT_THE_SHEPHERD")] and s["routes"].mints == []


def test_an_armable_wake_on_an_armed_task_is_refused(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring, auto_start=True))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    assert outcomes(sock) == [("refused", "TASK_NOT_ARMABLE")]


def test_the_default_policy_notifies_and_never_runs(tmp_path, board):
    s = setup_ring(tmp_path, board, {"possibly_stalled": "notify"})
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    assert outcomes(sock) == [("notified", "NOTIFY_POLICY")] and s["routes"].mints == []


def test_a_refused_shepherd_mint_is_terminal_and_told_once(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    notifier = RecordingNotifier()
    ring, sock = started(s, notifier=notifier)
    s["routes"].mint_mode = "refuse"
    s["routes"].add_task(shepherd_task(ring))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    assert outcomes(sock) == [("refused", "AGENT_MINT_REFUSED")] and ring.state.pending == {}
    assert [n["reason"] for n in notifier.sent] == ["AGENT_MINT_REFUSED"]
    # Never retried: the same occurrence again is refused by the loop guard, with no second mint.
    ring.on_message(sock, json.dumps(wake("armable", wake_id=WAKE_B)))
    settle(ring)
    assert outcomes(sock)[-1] == ("refused", "SHEPHERD_OCCURRENCE_DONE") and len(s["routes"].mints) == 1


def test_a_failed_shepherd_run_is_not_retried_and_the_person_is_told_once(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    notifier = RecordingNotifier()
    ring, sock = started(s, notifier=notifier, spawn=RecordingSpawn(CLAUDE_STREAM, exit_code=3))
    s["routes"].add_task(shepherd_task(ring))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    assert outcomes(sock)[0] == ("started", None) and outcomes(sock)[1][0] == "finished"
    assert outcomes(sock)[1][1] is not None and ring.state.pending == {}
    assert len(notifier.sent) == 1
    ring.reconcile()
    settle(ring)
    assert len(s["routes"].mints) == 1


# ── the loop guard (section 4) ────────────────────────────────────────────────

def test_occurrence_and_cooldown_survive_a_restart(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    ring.stop()
    saved = json.loads((ring.state.path).read_text())
    assert saved["shepherdOccurrences"] and TASK_ID in saved["shepherdLast"] and len(saved["shepherdStarts"]) == 1
    again, sock2 = started(s)
    again.on_message(sock2, json.dumps(wake("armable", wake_id=WAKE_B)))
    settle(again)
    assert outcomes(sock2) == [("refused", "SHEPHERD_OCCURRENCE_DONE")]
    again.on_message(sock2, json.dumps(wake("orchestrate", wake_id=WAKE_C, cursor="99")))
    settle(again)
    assert outcomes(sock2)[-1] == ("refused", "SHEPHERD_COOLDOWN") and len(s["routes"].mints) == 1


def test_the_hourly_cap(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN, shepherdRunsPerHour=1, shepherdCooldownMinutes=1)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring))
    s["routes"].add_task(shepherd_task(ring, OTHER_TASK))
    ring.on_message(sock, json.dumps(wake("armable")))
    settle(ring)
    ring.on_message(sock, json.dumps(wake("armable", task_id=OTHER_TASK, wake_id=WAKE_B)))
    settle(ring)
    assert outcomes(sock)[-1] == ("refused", "SHEPHERD_RATE_LIMITED") and len(s["routes"].mints) == 1


def test_max_shepherd_runs_and_one_run_per_task(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN, maxConcurrentRuns=3, maxShepherdRuns=1, shepherdCooldownMinutes=1)
    gate = threading.Event()
    now = [1_900_000_000.0]
    ring, sock = started(s, spawn=RecordingSpawn(CLAUDE_STREAM, gate=gate), wall=lambda: now[0])
    s["routes"].add_task(shepherd_task(ring))
    s["routes"].add_task(shepherd_task(ring, OTHER_TASK))
    ring.on_message(sock, json.dumps(wake("armable")))
    assert wait_for(lambda: ("started", None) in outcomes(sock))
    now[0] += 120  # past the per-Task cooldown: only the single-run rule can refuse now
    # The same Task, another Shepherd kind: one Shepherd run per Task at a time.
    ring.on_message(sock, json.dumps(wake("orchestrate", wake_id=WAKE_B, cursor="8")))
    assert wait_for(lambda: ("refused", "AT_CAPACITY") in outcomes(sock))
    # Another Task: maxShepherdRuns = 1 although maxConcurrentRuns has room.
    ring.on_message(sock, json.dumps(wake("armable", task_id=OTHER_TASK, wake_id=WAKE_C)))
    assert wait_for(lambda: outcomes(sock).count(("refused", "AT_CAPACITY")) == 2)
    gate.set()
    settle(ring)
    assert len(s["routes"].mints) == 1


# ── catch-up (section 2) ──────────────────────────────────────────────────────

def test_catch_up_finds_parked_tasks_this_connector_shepherds(tmp_path, board):
    s = setup_ring(tmp_path, board, OPT_IN)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring))
    s["routes"].add_task(shepherd_task("5908f92c-0000-4000-8000-0000000000ff", OTHER_TASK))
    ring.reconcile()
    settle(ring)
    lists = [c for c in s["routes"].calls if c["path"] == "/api/tasks" and "shepherdPrincipalId" in c["query"]]
    assert lists and all(c["who"] == "connector" for c in lists)
    assert [m["targetTaskId"] for m in s["routes"].mints] == [TASK_ID]


def test_catch_up_reads_nothing_without_the_opt_in(tmp_path, board):
    s = setup_ring(tmp_path, board)
    ring, sock = started(s)
    s["routes"].add_task(shepherd_task(ring))
    ring.reconcile()
    settle(ring)
    assert not [c for c in s["routes"].calls if "shepherdPrincipalId" in (c.get("query") or "")]
    assert s["routes"].mints == []


# ── the per-run proxy (section 3.5) ───────────────────────────────────────────

class _Answer:
    def __init__(self, body):
        self.status = 200
        self.headers = {"Content-Type": "application/json"}
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _Opener:
    def __init__(self, reply):
        self.reply, self.sent = reply, []

    def open(self, request, timeout=None):
        self.sent.append(json.loads(request.data))
        return _Answer(json.dumps(self.reply).encode())


def test_a_shepherd_runs_proxy_lists_and_calls_only_the_shepherd_tools():
    listing = {"jsonrpc": "2.0", "id": 1, "result": {"tools": [{"name": n} for n in (
        "relayhall_task_arm", "relayhall_task_claim", "relayhall_task_roles_set", "relayhall_task_guide")]}}
    out = io.BytesIO()
    opener = _Opener(listing)
    proxy = mcp_module.McpProxy("rh_live_x.y", "http://127.0.0.1:1/api/mcp", stdout=out, stderr=io.StringIO(),
                                opener=opener, allowed_tools=ring_module.SHEPHERD_TOOLS)
    proxy.forward(b"{}", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    names = [t["name"] for t in json.loads(out.getvalue().decode())["result"]["tools"]]
    assert names == ["relayhall_task_arm", "relayhall_task_guide"]
    out.truncate(0)
    out.seek(0)
    for tool in ("relayhall_task_claim", "relayhall_task_roles_set", "relayhall_task_finish", "relayhall_review_run",
                 "relayhall_task_release", "relayhall_task_recover"):
        proxy.forward(b"{}", {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool}})
    replies = [json.loads(line) for line in out.getvalue().decode().splitlines()]
    assert len(replies) == 6 and all("error" in r for r in replies) and len(opener.sent) == 1


def test_an_implement_runs_proxy_is_unchanged():
    out = io.BytesIO()
    opener = _Opener({"jsonrpc": "2.0", "id": 2, "result": {}})
    proxy = mcp_module.McpProxy("rh_live_x.y", "http://127.0.0.1:1/api/mcp", stdout=out, stderr=io.StringIO(),
                                opener=opener)
    proxy.forward(b"{}", {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "relayhall_task_claim"}})
    assert len(opener.sent) == 1 and "error" not in json.loads(out.getvalue().decode())


def test_the_shepherd_tool_set_matches_the_prompt():
    assert ring_module.SHEPHERD_TOOLS >= {"relayhall_brief_compile", "relayhall_task_arm", "relayhall_task_park",
                                          "relayhall_task_rearm", "relayhall_task_update", "relayhall_task_guide"}
    assert not ring_module.SHEPHERD_TOOLS & {"relayhall_task_claim", "relayhall_task_finish", "relayhall_task_release",
                                             "relayhall_task_recover", "relayhall_task_roles_set",
                                             "relayhall_review_run", "relayhall_task_report_save"}


def test_codex_isolation_caps_and_disable_apps_invocation(tmp_path, monkeypatch):
    from connector_testkit import CODEX_STREAM

    def fake_runner(help_bytes, rc=0):
        return lambda argv, env, timeout, prefix: (rc, help_bytes)

    both = b"Options:\n  --ignore-user-config\n  --disable <FEATURE>\n"
    legacy = b"Options:\n  --ignore-user-config\n  --disable-telemetry\n"
    neither = b"Options:\n  --json\n  --disable <FEATURE>\n"

    assert ring_module.codex_isolation_caps("codex", {}, runner=fake_runner(both)) == {
        "ignoreUserConfig": True, "disable": True,
    }
    assert ring_module.codex_isolation_caps("codex", {}, runner=fake_runner(legacy)) == {
        "ignoreUserConfig": True, "disable": False,
    }
    assert ring_module.codex_isolation_caps("codex", {}, runner=fake_runner(neither)) == {
        "ignoreUserConfig": False, "disable": True,
    }
    assert ring_module.codex_isolates("codex", {}, runner=fake_runner(both)) is True
    assert ring_module.codex_isolates("codex", {}, runner=fake_runner(legacy)) is True
    assert ring_module.codex_isolates("codex", {}, runner=fake_runner(neither)) is False

    work = tmp_path / "w"
    work.mkdir()
    policy = ring_module.validate_policy({"schemaVersion": ring_module.RING_SCHEMA, "enabled": True})
    argv_on, _ = ring_module.harness_invocation(
        "codex", "codex", tmp_path, work, policy, TASK_ID, "implement", ["python", "relayhall"], disable_apps=True,
    )
    assert "--ignore-user-config" in argv_on
    idx = argv_on.index("--disable")
    assert argv_on[idx:idx + 2] == ["--disable", "apps"]

    argv_off, _ = ring_module.harness_invocation(
        "codex", "codex", tmp_path, work, policy, TASK_ID, "implement", ["python", "relayhall"], disable_apps=False,
    )
    assert "--ignore-user-config" in argv_off
    assert "--disable" not in argv_off and "apps" not in argv_off

    with StubBoard() as board:
        for label, help_bytes, expect_outcome, expect_disable in (
            ("with-disable", both, ("finished", None), True),
            ("without-disable", legacy, ("finished", None), False),
            ("unisolated", neither, ("refused", "HARNESS_CONFIG_NOT_ISOLATED"), False),
        ):
            sub = tmp_path / label
            sub.mkdir()
            routes = RingRoutes(board)
            rt = install_for_ring(sub, board, harness="codex", name=f"conn-{label}")
            wd = sub / "repo"
            wd.mkdir()
            write_ring_policy(rt, f"conn-{label}", wd)
            routes.add_task(assigned_task())
            spawn = RecordingSpawn(
                CODEX_STREAM,
                on_start=lambda *_args, _r=routes: _r.tasks[TASK_ID].update(status="in-progress"),
            )
            sock = FakeSocket()
            monkeypatch.setattr(ring_module, "run_bounded", fake_runner(help_bytes))
            ring = make_ring(rt, name=f"conn-{label}", sock=sock, spawn=spawn, run_root=str(sub))
            ring.isolation_probe = ring_module.codex_isolates
            ring.start()
            ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
            ring.on_message(sock, json.dumps({
                "type": "wake", "wakeId": WAKE_A, "taskId": TASK_ID, "kind": "implement", "cursor": "7", "attempt": 1,
            }))
            settle(ring)
            ring.stop()
            seen = outcomes(sock)
            assert expect_outcome in seen, (label, seen, ring.events)
            if expect_outcome[0] == "finished":
                spawned_argv = spawn.calls[0]["argv"]
                assert "--ignore-user-config" in spawned_argv
                if expect_disable:
                    d_idx = spawned_argv.index("--disable")
                    assert spawned_argv[d_idx:d_idx + 2] == ["--disable", "apps"]
                else:
                    assert "--disable" not in spawned_argv and "apps" not in spawned_argv
            else:
                assert spawn.calls == []


def test_codex_unattended_readonly_and_non_implement_pass_approval_policy_never(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    write_policy = ring_module.validate_policy({
        "schemaVersion": ring_module.RING_SCHEMA, "enabled": True,
        "codex": {"sandbox": "workspace-write"},
    })
    ro_policy = ring_module.validate_policy({
        "schemaVersion": ring_module.RING_SCHEMA, "enabled": True,
        "codex": {"sandbox": "read-only"},
    })

    for kind in ("verify", "armable", "orchestrate"):
        argv, _ = ring_module.harness_invocation(
            "codex", "codex", tmp_path, work, write_policy, TASK_ID, kind, ["python", "relayhall"],
        )
        assert any(argv[i:i + 2] == ["-c", 'approval_policy="never"'] for i in range(len(argv) - 1))
        entry = argv[argv.index("-c") + 1]
        assert entry.startswith("mcp_servers.relayhall=")
        assert 'default_tools_approval_mode="approve"' in entry

    impl_ww, _ = ring_module.harness_invocation(
        "codex", "codex", tmp_path, work, write_policy, TASK_ID, "implement", ["python", "relayhall"],
    )
    assert 'approval_policy="never"' not in impl_ww
    assert 'default_tools_approval_mode="approve"' in impl_ww[impl_ww.index("-c") + 1]

    impl_ro, _ = ring_module.harness_invocation(
        "codex", "codex", tmp_path, work, ro_policy, TASK_ID, "implement", ["python", "relayhall"],
    )
    assert any(impl_ro[i:i + 2] == ["-c", 'approval_policy="never"'] for i in range(len(impl_ro) - 1))


def test_antigravity_shepherd_runs_armable_and_orchestrate_read_safe_with_isolated_home(tmp_path, board):
    import relayhall_connector_antigravity as agy_module

    s = setup_ring(
        tmp_path, board, kinds={"armable": "run", "orchestrate": "run"}, harness="antigravity",
        antigravity={"mode": "accept-edits", "skipPermissions": True},
    )
    agy_stream = [
        {"event": "init", "init": {"tools": ["mcp__relayhall__relayhall_task_arm"], "model": "gemini-4-argon-high"}},
        {"event": "result", "result": {"status": "SUCCESS", "usage": {"input_tokens": 50, "output_tokens": 10}}},
    ]
    for kind, wake_id, cursor in (("armable", WAKE_A, "7"), ("orchestrate", WAKE_B, "8")):
        sub = tmp_path / kind
        sub.mkdir()
        spawn = RecordingSpawn(agy_stream)
        ring, sock = started(s, spawn=spawn, trust_gate=None)
        s["routes"].add_task(shepherd_task(ring, title="PRIVATE_BOARD_TEXT_NEVER_LEAKS"))
        # Reset occurrence guard on the fresh sub-run by testing distinct kind on clean folder state:
        ring.state.update(lambda st: (st.shepherd_last.clear(), st.shepherd_occurrences.clear()))
        ring.on_message(sock, json.dumps(wake(kind, wake_id=wake_id, cursor=cursor)))
        settle(ring)
        ring.stop()
        assert outcomes(sock) == [("started", None), ("finished", None)], (kind, outcomes(sock), ring.events)
        call = spawn.calls[0]
        assert "--dangerously-skip-permissions" not in call["argv"]
        assert call["argv"][call["argv"].index("--mode") + 1] == "plan"
        assert "PRIVATE_BOARD_TEXT_NEVER_LEAKS" not in " ".join(call["argv"])
        assert TASK_ID in " ".join(call["argv"]) and kind in " ".join(call["argv"])
        assert call["env"]["HOME"].endswith(agy_module.RUN_AGY_HOME_DIR)
        assert call["env"]["USERPROFILE"] == call["env"]["HOME"]
