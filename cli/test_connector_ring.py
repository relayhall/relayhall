"""The connector's ring (owner ruling E462, slice S5; universal harness connector
design v1.5 sections 6.1-6.7): the wake receiver, catch-up, the local policy,
the Agent per run, the harness runners and notifications.

Every test drives the real Ring over the stub board (real HTTP on 127.0.0.1)
with the machine-facing seams doubled: the wake socket (FakeSocket, or the real
WebSocket client against WakeEndpoint), the harness spawn (RecordingSpawn
answering the recorded stream format), publisher trust, notifications. The
end-to-end tests at the bottom start a REAL stand-in harness process that
starts the REAL per-run proxy (`relayhall connector mcp --run`).
"""
import http.server
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import urllib.parse as urllib_parse
from pathlib import Path

import pytest

import relayhall_connector as connector
import relayhall_connector_custody as custody_module
import relayhall_connector_ring as ring_module
from connector_testkit import (AGENT_TOKEN, APPROVAL_ID, CLAUDE_STREAM, CODEX_STREAM, HANDLE, OTHER_SERVICE,
                               PRINCIPAL_ID, PROJECT_ID, SERVICE_ID, TASK_ID, TASK_TITLE, TOKEN, WAKE_ID, FakeRunTrust,
                               FakeSocket, RecordingNotifier, RecordingSpawn, RingRoutes, StubBoard, WakeEndpoint,
                               all_files, assigned_task, codex_stderr, install_for_ring, make_ring, output, run_verb,
                               wait_for, write_ring_policy)
from relayhall_connector_ws import WebSocket, WebSocketError, socket_url

OTHER_TASK = "7a5c0000-0000-4000-8000-0000000000b2"


@pytest.fixture
def board():
    with StubBoard() as stub:
        yield stub


@pytest.fixture
def setup(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board)
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir)
    return {"rt": rt, "routes": routes, "workdir": workdir, "board": board, "tmp": tmp_path}


def wake(kind="implement", task_id=TASK_ID, wake_id=WAKE_ID):
    return {"type": "wake", "wakeId": wake_id, "taskId": task_id, "kind": kind, "cursor": "7", "attempt": 1}


def started_ring(s, **kwargs):
    sock = kwargs.pop("sock", None) or FakeSocket()
    ring = make_ring(s["rt"], sock=sock, run_root=str(s["tmp"]), **kwargs)
    ring.start()
    ring.socket = sock
    ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
    return ring, sock


def settle(ring):
    assert wait_for(ring.idle), ring.events
    return ring


def outcomes(sock):
    return [(f["outcome"], f["reason"]) for f in sock.of("wake.outcome")]


def in_progress(routes, task_id=TASK_ID):
    return lambda: routes.tasks[task_id].update(status="in-progress")


# ── the local policy ───────────────────────────────────────────────────────────

def test_policy_defaults_and_bounds():
    policy = ring_module.validate_policy({"schemaVersion": "rh.connector-ring/1", "enabled": True})
    # TRM Shepherd execution delta v2 section 4.1: the Shepherd kinds default to notify (no runs), and without an
    # opt-in the ring stays on ?wake=2 (test_connector_ring_shepherd.py measures the opt-in).
    assert policy["kinds"] == {"implement": "run", "verify": "run", "stuck": "notify", "armable": "notify",
                               "orchestrate": "notify", "possibly_stalled": "notify", "review_waiting": "notify"}
    assert policy["shepherdOptIn"] is False and ring_module.wake_protocol(policy) == 2
    assert (policy["maxConcurrentRuns"], policy["runTimeoutMinutes"], policy["workdirs"], policy["hold"]) == (1, 60, [], False)
    assert policy["claude"]["permissionMode"] == "acceptEdits"
    assert policy["codex"]["sandbox"] == "workspace-write"


@pytest.mark.parametrize("change, where", [
    ({"unknown": 1}, "unknown-field"),
    ({"schemaVersion": "rh.connector-ring/2"}, "schemaVersion"),
    ({"enabled": "yes"}, "enabled"),
    ({"kinds": {"stuck": "run"}}, "kinds.stuck"),
    ({"kinds": {"review": "run"}}, "kinds"),
    ({"maxConcurrentRuns": 0}, "maxConcurrentRuns"),
    ({"maxConcurrentRuns": 5}, "maxConcurrentRuns"),
    ({"runTimeoutMinutes": 241}, "runTimeoutMinutes"),
    ({"workdirs": [{"path": "relative/dir"}]}, "workdirs[0].path"),
    ({"workdirs": [{"path": "/abs", "projects": ["not-a-uuid"]}]}, "workdirs[0].projects"),
    ({"serviceId": "x"}, "serviceId"),
    ({"claude": {"permissionMode": "bypassPermissions"}}, "claude.permissionMode"),
    ({"codex": {"sandbox": "danger-full-access"}}, "codex.sandbox"),
])
def test_policy_refuses_what_it_does_not_know(change, where):
    raw = dict({"schemaVersion": "rh.connector-ring/1", "enabled": True}, **change)
    with pytest.raises(ring_module.RingError) as caught:
        ring_module.validate_policy(raw)
    assert (caught.value.code, caught.value.board_code) == ("RING_POLICY_INVALID", where)


def test_no_policy_file_means_no_ring(tmp_path):
    assert ring_module.load_policy(tmp_path) is None


def test_run_scopes_never_ask_for_more_than_the_connector_holds():
    held = ["tasks:read", "tasks:write", "reports:read", "telemetry:write"]
    assert ring_module.run_scopes("implement", held) == ["tasks:read", "tasks:write", "reports:read", "telemetry:write"]
    assert ring_module.run_scopes("verify", [*connector.HARNESS_SCOPES, "tasks:verify"]) == ring_module.VERIFY_SCOPES
    assert ring_module.run_scopes("verify", connector.HARNESS_SCOPES) == ["tasks:read", "tasks:write", "reports:read", "reports:write", "telemetry:write"]


def test_run_scopes_refuse_an_admin_scope(monkeypatch):
    monkeypatch.setattr(ring_module, "IMPLEMENT_SCOPES", ring_module.IMPLEMENT_SCOPES + ["tasks:admin"])
    with pytest.raises(ring_module.RingError) as caught:
        ring_module.run_scopes("implement", ["tasks:admin"])
    assert caught.value.code == "AGENT_SCOPE_REFUSED"


def live_n14_source():
    return (Path(__file__).resolve().parents[1] / "backend" / "src" / "__tests__"
            / "connectorRunClaimLive.test.ts").read_text(encoding="utf-8")


def test_implement_scopes_match_the_live_n14_drill():
    block = live_n14_source().split("const IMPLEMENT_SCOPES = [", 1)[1].split("];", 1)[0]
    assert [part.strip().strip("'") for part in block.replace("\n", "").split(",") if part.strip()] \
        == ring_module.IMPLEMENT_SCOPES


def test_the_implement_mint_body_is_the_live_n14_drills_daemon_body():
    """The live suite proves the claim/finish path with the daemon's EXACT body: no `via`, no `warrantId`."""
    source, literal = live_n14_source(), "const DAEMON_IMPLEMENT_MINT = (taskId: string) => ({"
    assert literal in source
    block = source.split(literal, 1)[1].split("});", 1)[0]
    pairs = dict(re.findall(r"(\w+): ([^,\n]+)", block))
    body = ring_module.mint_body("implement", TASK_ID, ring_module.IMPLEMENT_SCOPES)
    assert sorted(pairs) == sorted(body) == ["label", "requestedScopes", "role", "targetTaskId"]
    assert (pairs["targetTaskId"], pairs["requestedScopes"]) == ("taskId", "IMPLEMENT_SCOPES")
    assert (pairs["role"].strip("'"), pairs["label"].strip("'")) == (body["role"], body["label"])
    assert body["targetTaskId"] == TASK_ID and body["requestedScopes"] == ring_module.IMPLEMENT_SCOPES
    assert ring_module.mint_body("verify", TASK_ID, ring_module.VERIFY_SCOPES)["via"] == "warrant"


# ── the WebSocket client against a real endpoint ───────────────────────────────

def test_websocket_client_speaks_rfc6455_with_the_bearer_in_a_header(board):
    endpoint = WakeEndpoint(board)
    url = socket_url(board.origin, "/api/events/ws?cursor=0&wake=2")
    sock = WebSocket.connect(url, {"Authorization": f"Bearer {TOKEN}"}, 10)
    endpoint.send({"type": "wake.status", "enabled": True})
    assert json.loads(sock.recv(10)) == {"type": "wake.status", "enabled": True}
    sock.send_text(json.dumps({"type": "wake.ack", "wakeId": WAKE_ID}))
    assert wait_for(lambda: endpoint.received)
    assert endpoint.received == [{"type": "wake.ack", "wakeId": WAKE_ID}]
    endpoint.end()
    with pytest.raises(WebSocketError):
        while True:
            sock.recv(10)
    shake = endpoint.handshakes[0]
    assert shake["path"] == "/api/events/ws?cursor=0&wake=2" and TOKEN not in shake["path"]
    assert shake["headers"]["Authorization"] == f"Bearer {TOKEN}"


def test_websocket_refusal_is_named_by_status(board):
    endpoint = WakeEndpoint(board)
    endpoint.refuse_status = 401
    with pytest.raises(WebSocketError) as caught:
        WebSocket.connect(socket_url(board.origin, "/api/events/ws?wake=2"), {"Authorization": "Bearer x"}, 10)
    assert (caught.value.code, caught.value.status) == ("WS_HANDSHAKE_REFUSED", 401)


def test_plain_ws_is_refused_off_loopback():
    with pytest.raises(WebSocketError) as caught:
        socket_url("http://board.example", "/api/events/ws")
    assert caught.value.code == "WS_BOARD_NOT_HTTPS"
    assert socket_url("https://board.example", "/api/events/ws?wake=2") == "wss://board.example/api/events/ws?wake=2"


# ── receiving ──────────────────────────────────────────────────────────────────

def test_a_wake_is_acknowledged_before_anything_is_decided(setup):
    gate = threading.Event()
    s = setup
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, gate=gate, on_start=in_progress(s["routes"])))
    ring.on_message(sock, json.dumps(wake()))
    assert sock.sent[0] == {"type": "wake.ack", "wakeId": WAKE_ID}
    gate.set()
    settle(ring)


def test_no_frame_is_sent_before_wake_status_enabled(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    sock = FakeSocket()
    ring = make_ring(s["rt"], sock=sock, run_root=str(s["tmp"]))
    ring.start()
    ring.on_message(sock, json.dumps(wake()))
    ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": False, "reason": "NOT_A_PUBLISHED_CONNECTOR"}))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert sock.sent == [] and s["routes"].mints == []


def test_a_malformed_wake_is_not_a_wake(setup):
    ring, sock = started_ring(setup)
    for frame in (dict(wake(), extra=1), dict(wake(), kind="review"), dict(wake(), taskId="../x"),
                  dict(wake(), attempt=True)):
        ring.on_message(sock, json.dumps(frame))
    settle(ring)
    assert sock.sent == [] and setup["routes"].mints == []


def test_the_cursor_only_moves_forward(setup):
    ring, sock = started_ring(setup)
    ring.on_message(sock, json.dumps({"type": "events", "events": [], "nextCursor": "40"}))
    ring.on_message(sock, json.dumps({"type": "events", "events": [], "nextCursor": "12"}))
    assert ring.state.cursor == "40"
    assert ring_module.RingState(ring.folder).cursor == "40"


# ── an implement run ───────────────────────────────────────────────────────────

def test_an_implement_wake_runs_claude_under_a_minted_agent(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(routes))
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    mint = routes.mints[0]
    assert (mint["who"], mint["role"], mint["targetTaskId"]) == ("connector", "implementer", TASK_ID)
    assert mint["requestedScopes"] == ring_module.IMPLEMENT_SCOPES
    # N14: the Agent claims with an empty body (the WRITE door), never the connector, never the epoch door.
    assert routes.claims == [{"who": "agent", "body": {}}]
    call = spawn.calls[0]
    argv = call["argv"]
    assert argv[:3] == ["/opt/fake/harness", "-p", argv[2]] and TASK_ID in argv[2] and TASK_TITLE not in argv[2]
    assert "--strict-mcp-config" in argv and argv[argv.index("--output-format") + 1] == "stream-json"
    config = json.loads(call["files"]["mcp.json"])
    assert list(config["mcpServers"]) == ["relayhall"]
    entry = config["mcpServers"]["relayhall"]
    assert entry["args"][-4:-1] == ["connector", "mcp", "--run"] and Path(entry["args"][-1]) == call["folder"]
    assert Path(call["cwd"]) == s["workdir"]
    # The run's evidence under the Agent, then the Agent revoked by the connector, then the folder gone.
    assert [r["who"] for r in routes.reports] == ["agent"]
    assert routes.revoked == [{"who": "connector", "credentialId": "a9e7c300-0000-4000-8000-0000000c0001"}]
    assert not call["folder"].exists()
    assert ring.state.active == {}


def test_a_codex_run_uses_exec_json_and_ignores_the_user_config(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir)
    routes.add_task(assigned_task())
    spawn = RecordingSpawn(CODEX_STREAM, on_start=in_progress(routes))
    sock = FakeSocket()
    ring = make_ring(rt, sock=sock, spawn=spawn, run_root=str(tmp_path))
    ring.start()
    ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert len(spawn.calls) == 1, ring.events
    argv = spawn.calls[0]["argv"]
    assert argv[1:5] == ["exec", "--json", "--ignore-user-config", "--skip-git-repo-check"]
    assert argv[argv.index("-C") + 1] == str(workdir)
    entry = argv[argv.index("-c") + 1]
    assert entry.startswith("mcp_servers.relayhall={command=") and '"--run"' in entry
    assert 'default_tools_approval_mode="approve"' in entry
    assert outcomes(sock) == [("started", None), ("finished", None)]
    assert spawn.calls[0]["files"].keys() == {"run.json", "agent.cred"}


def test_a_codex_build_that_cannot_isolate_is_refused_before_any_mint(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir)
    routes.add_task(assigned_task())
    sock = FakeSocket()
    notifier = RecordingNotifier()
    ring = make_ring(rt, sock=sock, isolation=False, notifier=notifier, run_root=str(tmp_path))
    ring.start()
    ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "HARNESS_CONFIG_NOT_ISOLATED")]
    assert routes.mints == [] and notifier.sent[0]["reason"] == "HARNESS_CONFIG_NOT_ISOLATED"


def test_codex_isolation_probe_reads_the_documented_flag(tmp_path):
    def runner(present):
        return lambda argv, env, timeout, prefix: (0, b"  --ignore-user-config\n" if present else b"  --json\n")
    assert ring_module.codex_isolates("codex", {}, runner=runner(True)) is True
    assert ring_module.codex_isolates("codex", {}, runner=runner(False)) is False


def test_an_untrusted_binary_never_runs(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn, trust_gate=FakeRunTrust("/x", refuse="SIGNER_MISMATCH"))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "UNTRUSTED_BINARY")]
    assert s["routes"].mints == [] and spawn.calls == []


def test_a_binary_that_changes_during_the_run_is_named(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(s["routes"])),
                              trust_gate=FakeRunTrust("/x", change_after_run=True))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", "RUN_BINARY_CHANGED")]


def test_a_task_outside_every_working_folder_is_refused_and_the_person_told(setup):
    s = setup
    s["routes"].phases[assigned_task()["phaseId"]] = "9a0ec700-0000-4000-8000-0000000000ff"
    s["routes"].add_task(assigned_task())
    notifier = RecordingNotifier()
    ring, sock = started_ring(s, notifier=notifier)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "WORKDIR_NOT_CONFIGURED")]
    assert s["routes"].mints == [] and notifier.sent == [{"taskId": TASK_ID, "kind": "implement",
                                                          "reason": "WORKDIR_NOT_CONFIGURED"}]


def test_a_local_hold_starts_nothing_and_keeps_the_task_pending(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], hold=True)
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "USAGE_HOLD")]
    assert s["routes"].mints == [] and ring.state.pending == {TASK_ID: "implement"}


def test_at_most_n_runs_and_the_rest_wait_for_the_next_reconcile(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    routes.add_task(assigned_task(OTHER_TASK))
    gate = threading.Event()
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, gate=gate))
    ring.on_message(sock, json.dumps(wake()))
    assert wait_for(lambda: ("started", None) in outcomes(sock))
    ring.on_message(sock, json.dumps(wake(task_id=OTHER_TASK, wake_id="3a4e0000-0000-4000-8000-0000000000b2")))
    assert wait_for(lambda: ("refused", "AT_CAPACITY") in outcomes(sock))
    assert ring.state.pending == {OTHER_TASK: "implement"}
    gate.set()
    settle(ring)
    ring.reconcile()
    settle(ring)
    assert len(routes.mints) == 2 and ring.state.pending == {}


def test_a_second_wake_for_a_task_being_run_is_answered_already_running(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    gate = threading.Event()
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, gate=gate))
    ring.on_message(sock, json.dumps(wake()))
    assert wait_for(lambda: ("started", None) in outcomes(sock))
    ring.on_message(sock, json.dumps(wake(wake_id="3a4e0000-0000-4000-8000-0000000000c3")))
    assert wait_for(lambda: ("refused", "ALREADY_RUNNING") in outcomes(sock))
    gate.set()
    settle(ring)
    assert len(s["routes"].mints) == 1


def test_a_mint_that_needs_approval_notifies_once_and_runs_when_approved(setup):
    s = setup
    routes = s["routes"]
    routes.mint_mode = "approval"
    routes.add_task(assigned_task())
    notifier = RecordingNotifier()
    ring, sock = started_ring(s, notifier=notifier, spawn=RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(routes)))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("notified", "AGENT_MINT_PENDING_APPROVAL")]
    assert ring.state.approvals == {TASK_ID: APPROVAL_ID} and ring.state.pending == {TASK_ID: "implement"}
    ring.reconcile()
    settle(ring)
    assert len([m for m in routes.mints if not m.get("collect")]) == 1  # never filed twice
    assert len(notifier.sent) == 1
    routes.approval_status = "approved"
    ring.reconcile()
    settle(ring)
    assert routes.mints[-1].get("collect") is True
    assert routes.claims == [{"who": "agent", "body": {}}] and ring.state.pending == {}


def test_a_refused_mint_is_refused_by_name(setup):
    s = setup
    s["routes"].mint_mode = "refuse"
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "AGENT_MINT_REFUSED")] and spawn.calls == []


def test_a_pack_that_is_not_bound_to_the_task_is_revoked_and_never_used(setup):
    s = setup
    s["routes"].pack_overrides = {"boundTaskId": OTHER_TASK}
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "AGENT_MINT_REFUSED")] and spawn.calls == []
    assert s["routes"].claims == [] and [r["who"] for r in s["routes"].revoked] == ["connector"]


def test_a_pack_wider_than_the_request_is_revoked_and_never_used(setup):
    s = setup
    s["routes"].pack_overrides = {"scopes": ring_module.IMPLEMENT_SCOPES + ["principals:write"]}
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "AGENT_MINT_REFUSED")] and spawn.calls == []
    assert s["routes"].claims == [] and [r["who"] for r in s["routes"].revoked] == ["connector"]


def test_a_pack_with_an_admin_scope_is_revoked_and_never_used(setup):
    s = setup
    s["routes"].pack_overrides = {"scopes": ["tasks:read", "tasks:admin"]}
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "AGENT_MINT_REFUSED")] and spawn.calls == []


def test_a_pack_holding_an_admin_scope_is_refused_even_when_it_was_asked_for(setup):
    """The :admin refusal stands on its own, beside the requested-scopes check (run_scopes never asks for one)."""
    s = setup
    ring, _sock = started_ring(s)
    pack = {"principalId": "a9e7c300-0000-4000-8000-00000000a6e9", "credentialId": "a9e7c300-0000-4000-8000-0000000c0aaa",
            "secretOnce": AGENT_TOKEN, "boundTaskId": TASK_ID, "scopes": ["tasks:read", "tasks:admin"]}
    taken = ring._pack_of({"pack": pack}, ring_module.Candidate("implement", TASK_ID), ring._board(),
                          ["tasks:read", "tasks:admin"])
    assert taken is None and [r["credentialId"] for r in s["routes"].revoked] == [pack["credentialId"]]


def test_a_refused_agent_claim_revokes_the_agent_and_starts_nothing(setup):
    s = setup
    s["routes"].claim_status = 403
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "AGENT_CLAIM_REFUSED")] and spawn.calls == []
    assert [c["who"] for c in s["routes"].claims] == ["agent"]  # the fallback (the connector claims) is never taken
    assert len(s["routes"].revoked) == 1


@pytest.mark.parametrize("spawn, code", [
    (RecordingSpawn(CLAUDE_STREAM, exit_code=3), "RUN_EXIT_NONZERO"),
    (RecordingSpawn(CLAUDE_STREAM, hang=True), "RUN_TIMEOUT"),
])
def test_exit_codes_map_to_named_outcomes(setup, spawn, code):
    s = setup
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", code)]
    assert len(s["routes"].revoked) == 1


def test_a_harness_that_cannot_start_is_refused_and_cleaned_up(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM, fail=True)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", "RUN_START_FAILED")]
    assert len(s["routes"].revoked) == 1 and not spawn.calls[0]["folder"].exists()


def test_a_custody_failure_while_reporting_still_finishes_and_revokes(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    readable = {"now": True}

    def run_started():
        routes.tasks[TASK_ID].update(status="in-progress")
        readable["now"] = False  # the person's custody stops answering mid-run (a locked session, a removed blob)
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, on_start=run_started))
    loader = ring.token_loader

    def custody():
        if not readable["now"]:
            raise custody_module.CustodyError("custody unavailable")
        return loader()
    ring.token_loader = custody
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    assert [r["who"] for r in routes.reports] == ["agent"] and len(routes.revoked) == 1


def test_any_failure_while_reporting_still_finishes_and_revokes(setup, monkeypatch):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())

    def broken(text, token):
        raise RuntimeError("the report writer broke")
    monkeypatch.setattr(ring_module, "scrub", broken)
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(routes)))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", "RUN_REPORT_FAILED")]
    assert routes.reports == [] and len(routes.revoked) == 1 and ring.state.active == {}


class ExplodingTrust(FakeRunTrust):
    def __call__(self, product):
        raise RuntimeError("not a TrustRefusal")


def test_an_unexpected_failure_before_a_run_still_answers_the_wake(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s, trust_gate=ExplodingTrust("/x"))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "RING_INTERNAL")] and s["routes"].mints == []


def test_a_finished_task_gets_a_stream_note_not_a_report(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    ring, sock = started_ring(s, spawn=RecordingSpawn(
        CLAUDE_STREAM, on_start=lambda: routes.tasks[TASK_ID].update(status="review")))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert [r["who"] for r in routes.reports] == ["agent"]  # tried, frozen (409)
    assert [n["who"] for n in routes.stream] == ["agent"]


def test_a_failed_revocation_is_retried_on_reconcile(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    s["board"].fail[("POST", "/api/credentials/a9e7c300-0000-4000-8000-0000000c0001/revoke")] = [503]
    original = routes.__call__

    def flaky(method, path, headers, body):
        queued = s["board"].fail.get((method, path))
        if queued:
            return queued.pop(0), {"code": "INJECTED_FAILURE"}
        return original(method, path, headers, body)
    s["board"].routes = flaky
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(routes)))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert ring.state.revocations == ["a9e7c300-0000-4000-8000-0000000c0001"]
    ring.reconcile()
    assert ring.state.revocations == [] and len(routes.revoked) == 1


def test_a_runs_agent_is_revoked_even_while_the_ring_stops(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    gate = threading.Event()
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, gate=gate, on_start=in_progress(routes)))
    ring.on_message(sock, json.dumps(wake()))
    assert wait_for(lambda: ("started", None) in outcomes(sock))
    ring.stopping.set()  # the daemon is told to stop while a run is still working
    gate.set()
    assert wait_for(lambda: not ring.running)
    assert len(routes.revoked) == 1 and ring.state.revocations == []


def test_a_crashed_run_is_cleaned_up_on_the_next_start(setup):
    s = setup
    folder = s["tmp"] / "rh-run-leftover"
    folder.mkdir()
    (folder / "agent.cred").write_text(AGENT_TOKEN)
    state = ring_module.RingState(connector.state_dir(s["rt"], HANDLE))
    state.update(lambda st: st.active.__setitem__("11111111-0000-4000-8000-000000000001", {
        "folder": str(folder), "credentialId": "a9e7c300-0000-4000-8000-0000000c0099", "taskId": TASK_ID}))
    ring, _ = started_ring(s)
    assert not folder.exists() and ring.state.active == {}
    assert ring.state.revocations == ["a9e7c300-0000-4000-8000-0000000c0099"]
    ring.reconcile()
    assert ring.state.revocations == []


# ── a run's MCP isolation, read back from the harness ─────────────────────────

def codex_ring(tmp_path, board, stderr=None, notifier=None, exit_code=0):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir)
    routes.add_task(assigned_task())
    spawn = RecordingSpawn(CODEX_STREAM, on_start=in_progress(routes), stderr=stderr, exit_code=exit_code)
    sock = FakeSocket()
    ring = make_ring(rt, sock=sock, spawn=spawn, notifier=notifier, run_root=str(tmp_path))
    ring.start()
    ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    return ring, sock, routes, spawn


def test_a_codex_run_records_the_mcp_servers_it_started(tmp_path, board):
    ring, sock, routes, spawn = codex_ring(tmp_path, board)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    assert ring.state.runs[-1]["mcpServers"] == ["relayhall"]
    assert "MCP servers the harness started: relayhall\n" in routes.reports[0]["body"]["content"]
    assert spawn.calls[0]["env"]["RUST_LOG"] == ring_module.CODEX_LOG_FILTER


def test_a_codex_run_that_started_another_mcp_server_is_unisolated(tmp_path, board):
    notifier = RecordingNotifier()
    ring, sock, routes, _spawn = codex_ring(tmp_path, board, stderr=codex_stderr(("usermarker", "projmarker", "relayhall")),
                                            notifier=notifier)
    assert outcomes(sock) == [("started", None), ("finished", "RUN_UNISOLATED")]
    assert ring.state.runs[-1]["mcpServers"] == ["projmarker", "relayhall", "usermarker"]
    content = routes.reports[0]["body"]["content"]
    assert "projmarker, relayhall, usermarker" in content and "refuses this run's output" in content
    assert "Finished the Task." not in content and "Last output" not in content  # nothing it returned is passed on
    assert notifier.sent == [{"taskId": TASK_ID, "kind": "implement", "reason": "RUN_UNISOLATED"}]
    assert len(routes.revoked) == 1


def test_a_run_that_names_no_mcp_servers_is_unverified(tmp_path, board):
    ring, sock, routes, _spawn = codex_ring(tmp_path, board, stderr=[b"Reading additional input from stdin...\n"])
    assert outcomes(sock) == [("started", None), ("finished", "RUN_MCP_UNVERIFIED")]
    content = routes.reports[0]["body"]["content"]
    assert "not reported" in content and "did not say which MCP servers" in content
    assert "Finished the Task." not in content and "Last output" not in content


def assert_withheld_but_named(sock, routes, code, notifier):
    """The run's failure is still the outcome, yet nothing it printed reaches the board: the isolation verdict alone
    decides what is evidence, and the person is told the verdict (the failure's code is not one that tells them)."""
    assert outcomes(sock) == [("started", None), ("finished", code)]
    assert notifier.sent == [{"taskId": TASK_ID, "kind": "implement", "reason": "RUN_MCP_UNVERIFIED"}]
    content = routes.reports[0]["body"]["content"]
    assert f"outcome {code}" in content and "MCP servers the harness started: not reported" in content
    assert "refuses this run's output" in content and "did not say which MCP servers" in content
    assert "Finished the Task." not in content and "Harness result" not in content and "Last output" not in content
    assert len(routes.revoked) == 1


def test_a_failed_codex_run_that_names_no_mcp_servers_still_withholds_its_output(tmp_path, board):
    notifier = RecordingNotifier()
    _ring, sock, routes, _spawn = codex_ring(tmp_path, board, stderr=[b"Reading additional input from stdin...\n"],
                                             exit_code=3, notifier=notifier)
    assert_withheld_but_named(sock, routes, "RUN_EXIT_NONZERO", notifier)


@pytest.mark.parametrize("failure, code", [({"exit_code": 3}, "RUN_EXIT_NONZERO"), ({"hang": True}, "RUN_TIMEOUT")],
                         ids=["exit-3", "timeout"])
def test_a_failed_claude_run_that_names_no_mcp_servers_still_withholds_its_output(setup, failure, code):
    s = setup
    s["routes"].add_task(assigned_task())
    no_init = CLAUDE_STREAM[1:]  # the stream without its system/init event: no record of the servers it started
    notifier = RecordingNotifier()
    ring, sock = started_ring(s, spawn=RecordingSpawn(no_init, on_start=in_progress(s["routes"]), **failure),
                              notifier=notifier)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert ring.state.runs[-1]["mcpServers"] is None
    assert_withheld_but_named(sock, s["routes"], code, notifier)


def claude_stream_with(*inits):
    lines = [dict(CLAUDE_STREAM[0], mcp_servers=[{"name": n, "status": "connected"} for n in servers])
             for servers in inits]
    return lines + CLAUDE_STREAM[1:]


@pytest.mark.parametrize("inits", [(("relayhall", "notes"),), (("relayhall", "notes"), ("relayhall",))],
                         ids=["one-init", "a-later-init"])
def test_a_claude_run_that_started_another_mcp_server_is_unisolated(setup, inits):
    s = setup
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s, spawn=RecordingSpawn(claude_stream_with(*inits), on_start=in_progress(s["routes"])))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", "RUN_UNISOLATED")]
    assert ring.state.runs[-1]["mcpServers"] == ["notes", "relayhall"]


def test_the_codex_session_line_is_read_and_nothing_else_is():
    summary = {}
    for line in codex_stderr(("relayhall",)) + [b'INFO x: mcp_servers="other"\n',
                                                b"\x1b[2m" + codex_stderr(("relayhall", "late"))[1] + b"\x1b[0m"]:
        ring_module.summarise_stderr("codex", line, summary)
    # The servers of every session line, and the run's model from the first one (telemetry design S-A), and its
    # reasoning effort from the first one too: this recorded 0.164 line states none, so None (slice S-D1).
    seen = {"mcpServers": ["late", "relayhall"], "model": "gpt-model", "reasoningEffort": None}
    assert summary == seen
    ring_module.summarise_stderr("claude-code", codex_stderr(("x",))[1], summary)
    assert summary == seen
    assert ring_module.isolation_verdict({}) == "RUN_MCP_UNVERIFIED"
    assert ring_module.isolation_verdict({"mcpServers": ["relayhall"]}) is None


def test_the_owned_child_hands_stderr_to_the_sink_and_never_blocks_on_it():
    import relayhall_connector_proc as proc
    seen = []
    script = ("import sys\nfor _ in range(2048):\n    sys.stderr.write('x' * 1023 + '\\n')\nsys.stderr.flush()\n"
              "print('{\"done\": true}', flush=True)\n")
    env = {k: v for k, v in os.environ.items() if k != "RELAYHALL_TOKEN"}
    child = proc.OwnedChild([sys.executable, "-c", script], env, stderr_sink=seen.append, code_prefix="RUN")
    lines = []
    try:
        while True:
            lines.append(child.next_line(time.monotonic() + 30))
    except proc.ChildError as error:
        ended = error.code
    finally:
        child.close()
    assert (ended, lines) == ("RUN_EXITED", [b'{"done": true}\n'])
    assert len(seen) == 2048 and seen[0] == b"x" * 1023 + b"\n"


# The real Codex (owner ruling E462 S5 leftovers): which MCP servers a run starts, measured by marker servers that
# record their own start, and read back by the ring from Codex's own output. Runs only where a codex-cli binary is
# named (RH_TEST_CODEX_BINARY), against a loopback stand-in for the model API, under a temporary HOME/CODEX_HOME.
MARKER_MCP = (
    "import json, os, sys\n"
    "name, folder = sys.argv[1], sys.argv[2]\n"
    "open(os.path.join(folder, 'started-' + name), 'w').write(name)\n"
    "for line in sys.stdin:\n"
    "    message = json.loads(line)\n"
    "    if 'id' not in message:\n"
    "        continue\n"
    "    method = message.get('method')\n"
    "    if method == 'initialize':\n"
    "        result = {'protocolVersion': message['params'].get('protocolVersion', '2025-06-18'),\n"
    "                  'capabilities': {'tools': {}}, 'serverInfo': {'name': name, 'version': '1'}}\n"
    "    else:\n"
    "        result = {'tools': []} if method == 'tools/list' else {}\n"
    "    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': message['id'], 'result': result}) + '\\n')\n"
    "    sys.stdout.flush()\n")


class ResponsesStandIn(http.server.BaseHTTPRequestHandler):
    """POST /v1/responses: one short assistant message, as server-sent events. Nothing leaves the loopback."""

    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        events = [{"type": "response.created", "response": {"id": "resp_1"}},
                  {"type": "response.output_item.done", "item": {
                      "type": "message", "role": "assistant", "id": "msg_1",
                      "content": [{"type": "output_text", "text": "stand-in answer"}]}},
                  {"type": "response.completed", "response": {"id": "resp_1", "usage": {
                      "input_tokens": 1, "input_tokens_details": None, "output_tokens": 1,
                      "output_tokens_details": None, "total_tokens": 2}}}]
        data = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


@pytest.mark.skipif(not os.environ.get("RH_TEST_CODEX_BINARY") or shutil.which("git") is None,
                    reason="needs a real codex-cli (RH_TEST_CODEX_BINARY) and git")
@pytest.mark.parametrize("ignore_user_config", [True, False], ids=["the-rings-argv", "control-without-the-flag"])
def test_a_real_codex_starts_only_the_run_entry_and_the_ring_reads_it_back(tmp_path, ignore_user_config):
    binary = os.environ["RH_TEST_CODEX_BINARY"]
    home, codex_home, work, marks = (tmp_path / name for name in ("home", "codex-home", "work", "marks"))
    for folder in (home, codex_home, work / ".codex", marks):
        folder.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(work)], check=True)

    def marker(name):
        return f"command = {json.dumps(sys.executable)}\nargs = {json.dumps(['-c', MARKER_MCP, name, str(marks)])}\n"
    # The person's own Codex configuration (an entry of theirs, and this workdir trusted) and a PROJECT-level one in
    # the working folder: neither may reach a run.
    (codex_home / "config.toml").write_text(f"[mcp_servers.usermarker]\n{marker('usermarker')}\n"
                                            f"[projects.{json.dumps(str(work))}]\ntrust_level = \"trusted\"\n")
    (work / ".codex" / "config.toml").write_text(f"[mcp_servers.projmarker]\n{marker('projmarker')}")
    policy = ring_module.validate_policy({"schemaVersion": ring_module.RING_SCHEMA, "enabled": True,
                                          "codex": {"sandbox": "read-only"}})
    argv, files = ring_module.harness_invocation("codex", binary, tmp_path, work, policy, TASK_ID, "implement",
                                                 [sys.executable, "-c", MARKER_MCP, "relayhall", str(marks)])
    assert files == {} and "--ignore-user-config" in argv
    if not ignore_user_config:
        argv.remove("--ignore-user-config")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ResponsesStandIn)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{server.server_address[1]}/v1"
        provider = ["-c", 'model_provider="stand"', "-c",
                    'model_providers.stand={name="stand",base_url="' + base + '",wire_api="responses"}',
                    "-c", 'model="stand-model"']
        argv = argv[:-1] + provider + argv[-1:]
        env = ring_module.harness_env({"PATH": os.environ.get("PATH", ""), "HOME": str(home),
                                       "CODEX_HOME": str(codex_home)}, "codex")
        result = ring_module.supervise(argv, env, str(work), 120, "codex")
    finally:
        server.shutdown()
    started = sorted(path.name[len("started-"):] for path in marks.iterdir())
    expected = ["relayhall"] if ignore_user_config else ["projmarker", "relayhall", "usermarker"]
    assert started == expected, (result.code, result.tail[-2000:])
    assert result.summary.get("mcpServers") == expected  # the ring's read-back agrees with what really started
    assert ring_module.isolation_verdict(result.summary) == (None if ignore_user_config else "RUN_UNISOLATED")
    assert (result.code, result.exit_code) == (None, 0)


# ── catch-up (design 6.3; N20: GET /events replay) ─────────────────────────────

def history(routes, count):
    """`count` task.ready rows for Tasks this board does not hold here (somebody else's history)."""
    for n in range(count):
        routes.ready(f"{n:08x}-0000-4000-8000-0000000000ee")


def test_a_first_start_begins_at_the_feed_head_and_replays_nothing(setup):
    s = setup
    routes = s["routes"]
    history(routes, 4000)
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]))
    ring.start()
    ring.reconcile()
    settle(ring)
    assert ring.state.cursor == "4000" and ring_module.RingState(ring.folder).cursor == "4000"
    reads = [c for c in routes.calls if c["path"] == "/api/events"]
    assert 1 <= len(reads) <= 30, len(reads)  # about 2 x log2(4000) one-row reads, never the 4000 rows
    assert not [c for c in routes.calls if c["path"].startswith("/api/tasks/")]  # no Task re-read for history
    routes.ready(OTHER_TASK)  # what becomes ready from now on is found by the next pass
    ring.reconcile()
    settle(ring)
    assert ring.state.cursor == "4001"
    assert [c["path"] for c in routes.calls if c["path"].startswith("/api/tasks/")] == [f"/api/tasks/{OTHER_TASK}"]


def test_a_first_start_opens_the_wake_socket_at_the_feed_head(setup):
    s = setup
    history(s["routes"], 30)
    attempts = []

    def connect(url, headers, timeout):
        attempts.append(url)
        dropped = FakeSocket()
        dropped.end()
        return dropped
    ring = make_ring(s["rt"], run_root=str(s["tmp"]), ws_connect=connect)
    ring.serve(stop_at=time.monotonic() + 2)
    assert attempts and all("cursor=30&wake=2" in url for url in attempts), attempts


def test_a_first_start_still_finds_work_already_waiting(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    routes.ready(TASK_ID)  # it became ready before the connector's first start
    history(routes, 300)
    spawn = RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(routes))
    ring = make_ring(s["rt"], sock=None, spawn=spawn, run_root=str(s["tmp"]))
    ring.start()
    ring.reconcile()
    settle(ring)
    assert ring.state.cursor == "301" and len(spawn.calls) == 1
    assert [e["outcome"]["error_type"] for e in s["board"].events] == ["connector.trigger.started",
                                                                       "connector.trigger.finished"]


class FakeClock:
    """A clock the ring's rate gate sleeps on: a sleep moves it forward at once."""

    def __init__(self):
        self.value, self.lock = 1000.0, threading.Lock()

    def __call__(self):
        with self.lock:
            return self.value

    def sleep(self, seconds):
        with self.lock:
            self.value += max(float(seconds or 0), 0.001)


def test_a_large_backlog_is_paced_and_bounded_per_pass(setup):
    s = setup
    routes = s["routes"]
    history(routes, 4000)
    ring_module.RingState(connector.state_dir(s["rt"], HANDLE)).start_at("0")  # a saved cursor far behind the head
    clock = FakeClock()
    routes.clock = clock
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]), clock=clock, sleep=clock.sleep,
                     rate_per_minute=ring_module.RATE_PER_MINUTE, rate_burst=ring_module.RATE_BURST)
    ring.start()
    per_pass = []
    for _ in range(4):
        before = len(routes.calls)
        ring.reconcile()
        settle(ring)
        per_pass.append(len([c for c in routes.calls[before:] if c["path"].startswith("/api/tasks/")]))
    assert per_pass == [ring_module.PULL_PER_PASS] * 4  # each pass takes its share; the rest waits its turn
    assert ring.state.cursor == str(4 * ring_module.PULL_PER_PASS)  # and resumes where the last pass stopped
    stamps = sorted(c["at"] for c in routes.calls)
    busiest = max(sum(1 for t in stamps if start <= t < start + 60) for start in stamps)
    assert busiest <= ring_module.RATE_BURST + ring_module.RATE_PER_MINUTE < 300, busiest


def foreign_waiting(routes, count):
    """`count` armed Tasks waiting for ANOTHER connector's service, readable here."""
    for n in range(count):
        routes.add_task(assigned_task(f"{n:08x}-0000-4000-8000-0000000000fa", service=OTHER_SERVICE))


def test_waiting_work_never_starves_the_replay(setup):
    s = setup
    routes = s["routes"]
    foreign_waiting(routes, 60)
    history(routes, 5)
    ring_module.RingState(connector.state_dir(s["rt"], HANDLE)).start_at("0")
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]))
    ring.start()
    ring.reconcile()
    settle(ring)
    assert ring.state.cursor == "5"  # the five replayed events were taken in the same pass
    reads = [c["path"] for c in routes.calls if c["path"].startswith("/api/tasks/")]
    assert len([p for p in reads if p.endswith("0000000000fa")]) == ring_module.PULL_PER_PASS // 2


def test_another_connectors_waiting_work_is_read_once(setup):
    s = setup
    routes = s["routes"]
    foreign_waiting(routes, 60)
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]))
    ring.start()
    counts = []
    for _ in range(2):
        before = len(routes.calls)
        ring.reconcile()
        settle(ring)
        counts.append(len([c for c in routes.calls[before:] if c["path"].startswith("/api/tasks/")]))
    assert counts == [ring_module.PULL_PER_PASS // 2, 0] and ring.foreign_services == {OTHER_SERVICE}
    assert routes.mints == [] and s["board"].events == []


def waiting_offsets(routes, before):
    """The offsets the waiting-work list reads asked for since call `before`."""
    return [int(dict(urllib_parse.parse_qsl(c["query"])).get("offset", "0")) for c in routes.calls[before:]
            if c["method"] == "GET" and c["path"] == "/api/tasks"]


def test_an_armed_task_behind_many_newer_rows_is_reached_within_the_stated_passes(setup):
    """The waiting-work read is one sweep carried across passes: 350 newer unarmed todo rows (the list is newest
    first) stand before one older armed Task; a pass reads three pages of 100, so the second pass reaches it. At
    the end of the list the sweep starts again at the top."""
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())  # the oldest row: armed, waiting for this connector
    newer = 350
    for n in range(newer):
        routes.add_task(assigned_task(f"{n:08x}-0000-4000-8000-0000000000ab", auto_start=False))
    spawn = RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(routes))
    ring = make_ring(s["rt"], sock=None, spawn=spawn, run_root=str(s["tmp"]))
    ring.start()
    per_pass = ring_module.ASSIGNED_PAGES_PER_PASS * ring_module.ASSIGNED_PAGE
    stated = newer // per_pass + 1  # the pass of its sweep that reads list position `newer`
    assert stated == 2
    offsets = []
    for _ in range(stated):
        before = len(routes.calls)
        ring.reconcile()
        settle(ring)
        offsets.append(waiting_offsets(routes, before))
    assert offsets == [[0, 100, 200], [300]]  # never more than three pages a pass
    assert [r["taskId"] for r in ring.state.runs] == [TASK_ID] and len(spawn.calls) == 1
    routes.add_task(assigned_task(OTHER_TASK))  # newest now, at the top: the next sweep starts there
    before = len(routes.calls)
    ring.reconcile()
    settle(ring)
    assert waiting_offsets(routes, before) == [0, 100, 200]
    assert [r["taskId"] for r in ring.state.runs] == [TASK_ID, OTHER_TASK]


def test_a_failed_page_is_read_again_by_the_next_pass(setup):
    """The page that failed is where the next pass goes on, not the top of the list: 250 unarmed rows, the page at
    offset 100 answers 503 once."""
    s = setup
    routes = s["routes"]
    for n in range(250):
        routes.add_task(assigned_task(f"{n:08x}-0000-4000-8000-0000000000ac", auto_start=False))
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]))
    ring.start()
    routes.list_fail_offsets = {100}
    before = len(routes.calls)
    ring.reconcile()
    settle(ring)
    assert waiting_offsets(routes, before)[:2] == [0, 100] and ring.waiting_offset == 100
    routes.list_fail_offsets = set()
    before = len(routes.calls)
    ring.reconcile()
    settle(ring)
    assert waiting_offsets(routes, before) == [100, 200]  # not [0, 100, 200]
    assert ring.waiting_offset == 0  # the short page ended the sweep


def test_a_pass_out_of_share_resumes_at_the_row_it_did_not_take(setup):
    """Thirty armed Tasks of thirty other services (each point read teaches one): a pass takes its share of 25, the
    next goes on at row 25 of the same page, the one after starts again at the top and finds nothing new."""
    s = setup
    routes = s["routes"]
    for n in range(30):
        routes.add_task(assigned_task(f"{n:08x}-0000-4000-8000-0000000000fb",
                                      service=f"5e41ce00-0000-4000-8000-0000000{n:05x}"))
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]))
    ring.start()
    counts, offsets = [], []
    for _ in range(3):
        before = len(routes.calls)
        ring.reconcile()
        settle(ring)
        counts.append(len([c for c in routes.calls[before:] if c["path"].startswith("/api/tasks/")]))
        offsets.append(waiting_offsets(routes, before))
    assert counts == [ring_module.PULL_PER_PASS // 2, 5, 0] and offsets == [[0], [25], [0]]
    assert len(ring.foreign_services) == 30 and routes.mints == []


def test_a_wake_is_decided_before_pulled_work(setup):
    ring = make_ring(setup["rt"], sock=None, run_root=str(setup["tmp"]))
    for n in range(3):
        ring.submit(ring_module.Candidate("implement", f"{n:08x}-0000-4000-8000-0000000000ee", source="replay"))
    ring.submit(ring_module.Candidate("implement", TASK_ID, WAKE_ID, FakeSocket()))
    with ring.lock:
        first = ring._take_next()
    assert first.wake_id == WAKE_ID and len(ring.queue) == 3

def test_catch_up_finds_ready_work_without_a_socket_and_reports_by_telemetry(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    routes.ready(TASK_ID)
    spawn = RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(routes))
    ring = make_ring(s["rt"], sock=None, spawn=spawn, run_root=str(s["tmp"]))
    ring.start()
    ring.reconcile()
    settle(ring)
    assert len(spawn.calls) == 1 and ring.state.cursor == "1"
    kinds = [e["outcome"]["error_type"] for e in s["board"].events]
    assert kinds == ["connector.trigger.started", "connector.trigger.finished"]
    assert any(c["path"] == "/api/events" for c in routes.calls)


def test_catch_up_ignores_ready_work_assigned_elsewhere(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task(service=OTHER_SERVICE))
    routes.ready(TASK_ID)
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]))
    ring.start()
    ring.reconcile()
    settle(ring)
    assert routes.mints == [] and s["board"].events == []


def test_catch_up_reads_verify_and_stuck_items(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task(status="stuck"))
    routes.actions = [{"key": f"stuck:{TASK_ID}", "kind": "stuck", "seen": False, "reasons": ["status"],
                       "since": "2026-10-24T20:00:00.000Z", "object": {"type": "task", "id": TASK_ID, "title": TASK_TITLE},
                       "project": None, "href": f"/tasks/{TASK_ID}", "detail": {}}]
    notifier = RecordingNotifier()
    ring = make_ring(s["rt"], sock=None, notifier=notifier, run_root=str(s["tmp"]))
    ring.start()
    ring.reconcile()
    settle(ring)
    ring.reconcile()
    settle(ring)
    assert notifier.sent == [{"taskId": TASK_ID, "kind": "stuck", "reason": None}]  # once per occurrence
    assert routes.mints == []


# ── verify (design 6.8: the service Verifier) and stuck ────────────────────────

def verify_task(**kwargs):
    defaults = dict(status="review", service=OTHER_SERVICE, owner="0aaa0000-0000-4000-8000-00000000000a",
                    verifier=PRINCIPAL_ID, mode="service")
    defaults.update(kwargs)
    return assigned_task(**defaults)


def test_a_verify_wake_runs_a_verifier_agent_under_a_warrant_and_claims_nothing(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=SERVICE_ID)
    s["routes"].add_task(verify_task())
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    mint = s["routes"].mints[0]
    assert (mint["role"], mint["via"], mint["requestedScopes"]) == ("verifier", "warrant", ["tasks:read", "tasks:write", "reports:read", "reports:write", "telemetry:write"])
    assert s["routes"].claims == []
    assert "Verify the Task against its success criteria" in spawn.calls[0]["argv"][2]
    assert outcomes(sock) == [("started", None), ("finished", None)]


@pytest.mark.parametrize("task, policy, code", [
    (verify_task(service=SERVICE_ID), {"serviceId": SERVICE_ID}, "OWN_SUBTREE_IMPLEMENTED"),
    (verify_task(owner=PRINCIPAL_ID), {"serviceId": SERVICE_ID}, "OWN_SUBTREE_IMPLEMENTED"),
    (verify_task(), {}, "OWN_SERVICE_UNKNOWN"),
    (verify_task(verifier="0bbb0000-0000-4000-8000-00000000000b"), {"serviceId": SERVICE_ID}, "NOT_THE_VERIFIER"),
    (verify_task(mode="human"), {"serviceId": SERVICE_ID}, "NOT_SERVICE_VERIFICATION"),
    (verify_task(status="in-progress"), {"serviceId": SERVICE_ID}, "TASK_NOT_IN_REVIEW"),
])
def test_the_local_guard_never_verifies_own_work(setup, task, policy, code):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], **policy)
    s["routes"].add_task(task)
    ring, sock = started_ring(s)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    assert outcomes(sock) == [("refused", code)] and s["routes"].mints == []



# ── E1190 S3: the Verifier role profile's Connector (delta v2 section 4, C8) ─────────────────────────────────────
def profiled_verify_task(service=OTHER_SERVICE, profile=None):
    task = verify_task(service=service)
    if profile is not None:
        task["roleProfiles"] = {"verifier": profile}
    return task


@pytest.mark.parametrize("profile", [
    # Names another connector's principal.
    {"serviceId": OTHER_SERVICE, "connectorPrincipalId": "0bbb0000-0000-4000-8000-00000000000b", "model": "m"},
    # Names a connector but the board gave no principal (an older board): unknown is never a match.
    {"serviceId": OTHER_SERVICE},
    {"serviceId": OTHER_SERVICE, "connectorPrincipalId": None},
])
def test_a_verifier_profile_naming_another_connector_is_refused_before_any_mint(setup, profile):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=SERVICE_ID)
    s["routes"].add_task(profiled_verify_task(profile=profile))
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    # Nothing written: no mint, no claim, no Report, no stream entry, no run; one refused outcome frame.
    assert outcomes(sock) == [("refused", "PROFILE_CONNECTOR_MISMATCH")]
    assert s["routes"].mints == [] and s["routes"].claims == [] and s["routes"].reports == []
    assert s["routes"].stream == [] and spawn.calls == []
    assert "PROFILE_CONNECTOR_MISMATCH" in ring_module.NOTIFY_PERSON
    assert "PROFILE_CONNECTOR_MISMATCH" not in ring_module.TRANSIENT


def test_a_verifier_only_connector_without_a_service_id_runs_a_matching_profile(setup):
    """C8: the comparison is principal to principal, so no policy.serviceId is needed (a Task with no implementer
    assignment, so the local own-subtree guard has nothing to resolve either)."""
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"])
    profile = {"serviceId": SERVICE_ID, "connectorPrincipalId": PRINCIPAL_ID.upper(), "model": "verifier-model",
               "effort": "high"}
    s["routes"].add_task(profiled_verify_task(service=None, profile=profile))
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    argv = spawn.calls[0]["argv"]
    # Model and effort come from the Verifier role profile.
    assert argv[argv.index("--model") + 1] == "verifier-model"
    assert argv[argv.index("--effort") + 1] == "high"


def test_a_connector_free_verifier_profile_runs_with_its_model(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=SERVICE_ID)
    s["routes"].add_task(profiled_verify_task(profile={"serviceId": None, "model": "only-model"}))
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    argv = spawn.calls[0]["argv"]
    assert argv[argv.index("--model") + 1] == "only-model"


def test_ring_passes_only_effective_model_and_effort_never_falling_back_to_unoffered_stored(setup):
    """X1 (§4.2): when the board provides effectiveModel / effectiveEffort = None on the
    role profile, the ring passes neither stored model nor stored effort to the harness."""
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=SERVICE_ID)
    profile = {
        "serviceId": SERVICE_ID,
        "connectorPrincipalId": PRINCIPAL_ID,
        "model": "stored-unoffered-model",
        "effort": "low",
        "effectiveModel": None,
        "effectiveEffort": None,
    }
    task = profiled_verify_task(service=None, profile=profile)
    task["model"] = "stored-task-model"
    task["thinking"] = "low"
    s["routes"].add_task(task)
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    argv = spawn.calls[0]["argv"]
    assert "--model" not in argv
    assert "--effort" not in argv


def test_an_agent_this_connector_minted_is_its_own_subtree(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=SERVICE_ID)
    agent = "a9e7c300-0000-4000-8000-00000000a6e9"
    ring_module.RingState(connector.state_dir(s["rt"], HANDLE)).update(lambda st: st.agents.append(agent))
    s["routes"].add_task(verify_task(owner=agent))
    ring, sock = started_ring(s)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    assert outcomes(sock) == [("refused", "OWN_SUBTREE_IMPLEMENTED")]


def test_a_verify_without_a_warrant_notifies_and_never_files_an_approval(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=SERVICE_ID)
    s["routes"].mint_mode = "approval"
    s["routes"].add_task(verify_task())
    notifier = RecordingNotifier()
    ring, sock = started_ring(s, notifier=notifier)
    ring.on_message(sock, json.dumps(wake("verify")))
    settle(ring)
    assert outcomes(sock) == [("refused", "NO_WARRANT")] and notifier.sent[0]["reason"] == "NO_WARRANT"
    assert ring.state.approvals == {}


def test_stuck_only_ever_notifies(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], kinds={"stuck": "notify"})
    s["routes"].add_task(assigned_task(status="stuck"))
    notifier = RecordingNotifier()
    ring, sock = started_ring(s, notifier=notifier)
    ring.on_message(sock, json.dumps(wake("stuck")))
    settle(ring)
    assert outcomes(sock) == [("notified", None)] and s["routes"].mints == []
    assert notifier.sent == [{"taskId": TASK_ID, "kind": "stuck", "reason": None}]


def test_a_kind_the_policy_ignores_is_refused_by_name(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], kinds={"implement": "ignore"})
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "KIND_IGNORED")] and s["routes"].mints == []


def test_an_implement_wake_for_a_task_no_longer_ready_is_refused(setup):
    s = setup
    s["routes"].add_task(assigned_task(owner="0aaa0000-0000-4000-8000-00000000000a"))
    ring, sock = started_ring(s)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "TASK_NOT_READY")] and s["routes"].mints == []


def test_a_configured_service_id_that_disagrees_with_the_board_stops_runs(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=OTHER_SERVICE)
    s["routes"].add_task(assigned_task())
    ring, sock = started_ring(s)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "RING_SERVICE_MISMATCH")] and s["routes"].mints == []


def test_an_outcome_after_the_socket_closed_goes_by_telemetry(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    gate = threading.Event()
    ring, sock = started_ring(s, spawn=RecordingSpawn(CLAUDE_STREAM, gate=gate, on_start=in_progress(s["routes"])))
    ring.on_message(sock, json.dumps(wake()))
    assert wait_for(lambda: ("started", None) in outcomes(sock))
    sock.closed = True
    gate.set()
    settle(ring)
    assert [e["outcome"]["error_type"] for e in s["board"].events] == ["connector.trigger.finished"]


def test_work_re_read_every_pass_is_reported_once(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], hold=True)
    s["routes"].add_task(assigned_task())
    s["routes"].ready(TASK_ID)
    ring = make_ring(s["rt"], sock=None, run_root=str(s["tmp"]))
    ring.start()
    for _ in range(3):
        ring.reconcile()
        settle(ring)
    kinds = [e["outcome"]["error_type"] for e in s["board"].events]
    assert kinds == ["connector.trigger.refused.USAGE_HOLD"]  # the replay once; the pending re-reads add nothing


def test_a_verify_occurrence_is_run_once_from_the_pull(setup):
    s = setup
    write_ring_policy(s["rt"], HANDLE, s["workdir"], serviceId=SERVICE_ID)
    s["routes"].add_task(verify_task())
    s["routes"].actions = [{"key": f"verify:{TASK_ID}", "kind": "verify", "seen": False, "reasons": ["verifier"],
                            "since": "2026-10-24T20:00:00.000Z", "object": {"type": "task", "id": TASK_ID, "title": None},
                            "project": None, "href": f"/tasks/{TASK_ID}", "detail": {}}]
    notifier = RecordingNotifier()
    spawn = RecordingSpawn(CLAUDE_STREAM)
    ring = make_ring(s["rt"], sock=None, spawn=spawn, notifier=notifier, run_root=str(s["tmp"]))
    ring.start()
    for _ in range(3):
        ring.reconcile()
        settle(ring)
    assert len(spawn.calls) == 1 and len(s["routes"].mints) == 1  # the item stayed open: told once, never looped
    assert notifier.sent == [{"taskId": TASK_ID, "kind": "verify", "reason": "VERIFY_ALREADY_ATTEMPTED"}]


def test_the_daemon_loop_receives_reconnects_with_back_off_and_stops(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    first = FakeSocket([{"type": "wake.status", "enabled": True}, wake()])
    attempts, pauses = [], []
    # The back-off is counted on the ring's OWN clock: a fake one that moves only when the ring sleeps. A wall-clock
    # window let a loaded runner spend it all on the first session, so the loop stopped before any reconnect.
    clock = FakeClock()

    def sleep(seconds):
        pauses.append(seconds)
        clock.sleep(seconds)

    def connect(url, headers, timeout):
        attempts.append(url)
        if len(attempts) == 1:
            return first
        if len(attempts) > 20:
            ring.stopping.set()  # a lost back-off never advances the fake clock: end the spin here, then fail below
        dropped = FakeSocket()  # a socket the board drops at once (a refusal, a proxy that drops upgrades)
        dropped.end()
        return dropped
    wake_claimed = threading.Event()
    mark_in_progress = in_progress(s["routes"])

    def on_start():
        mark_in_progress()
        wake_claimed.set()

    ring = make_ring(s["rt"], spawn=RecordingSpawn(CLAUDE_STREAM, on_start=on_start),
                     run_root=str(s["tmp"]), ws_connect=connect, clock=clock, sleep=sleep)
    real_reconcile = ring.reconcile

    def reconcile_after_wake():
        # Wait until the initial wake has claimed the task in-flight so boot reconcile does not steal it
        # without a wakeId (causing the initial wake to be refused as ALREADY_RUNNING under CI load).
        if wake_claimed.wait(20):
            return real_reconcile()
        return None

    ring.reconcile = reconcile_after_wake
    done = threading.Thread(target=ring.serve, kwargs={"stop_at": clock() + 8}, daemon=True)
    done.start()
    try:
        assert wait_for(lambda: ("finished", None) in outcomes(first), 20), ring.events
        assert pauses == []  # the live socket never paused, so the 8 s window opens when the board drops it
        first.end()
        done.join(20)
    finally:
        wake_claimed.set()
        ring.stopping.set()
    assert not done.is_alive()
    assert first.sent[0] == {"type": "wake.ack", "wakeId": WAKE_ID}
    assert 2 <= len(attempts) <= 6, len(attempts)  # back-off: a closed socket never turns into a tight reconnect loop
    # Every reconnect waited first, and each wait doubled (jitter: a half to the whole step). Only the last wait
    # may be cut short, where it meets the end of the window.
    assert len(pauses) == len(attempts) - 1, (pauses, len(attempts))
    for step, pause in enumerate(pauses[:-1]):
        assert 0.5 * 2 ** step <= pause <= 2 ** step, pauses
    assert "wake=2" in attempts[0] and TOKEN not in attempts[0]


def test_the_collector_cycle_never_blocks_the_receiver(setup):
    release = threading.Event()
    ring = make_ring(setup["rt"], sock=None, run_root=str(setup["tmp"]), collector_cycle=lambda: release.wait(20))
    ring.start()
    import time as _time
    began = _time.monotonic()
    ring.reconcile()
    ring.reconcile()
    assert _time.monotonic() - began < 5
    release.set()
    ring.collector_thread.join(5)


def test_the_default_trust_gate_is_the_collectors_publisher_trust(setup):
    from connector_testkit import FakeTrust, use_collector
    rt = setup["rt"]
    fake = use_collector(rt, trust_checker=FakeTrust(binary="/opt/trusted/claude"))
    policy = ring_module.load_policy(connector.state_dir(rt, HANDLE))
    gate = ring_module.default_trust_gate(rt, HANDLE, connector.load_manifest(rt, HANDLE), policy)
    verified = gate("claude-code")
    assert verified["runBinary"] == "/opt/trusted/claude" and fake.checks == 1
    assert gate.recheck("claude-code", verified) == verified and fake.rechecks == 1


# ── notifications ──────────────────────────────────────────────────────────────

def test_the_toast_names_the_short_id_the_kind_and_the_link_and_never_free_text():
    xml = ring_module.toast_xml("https://board.example", TASK_ID, "verify", "NO_WARRANT")
    expected_link = f"https://board.example/dashboard/tasks/{TASK_ID}"
    assert "Task 7a5c0000 (NO_WARRANT)" in xml
    assert f'launch="{expected_link}"' in xml
    assert f'<action content="Open Task" activationType="protocol" arguments="{expected_link}"/>' in xml
    assert f"<text>{expected_link}</text>" not in xml
    assert '<text placement="attribution">board.example</text>' in xml
    assert "verification is waiting" in xml and TASK_TITLE not in xml


def test_the_windows_notifier_passes_only_the_toast(tmp_path):
    seen = []
    notifier = ring_module.Notifier("https://board.example", platform="win32",
                                    runner=lambda xml: seen.append(xml) or (0, b""))
    assert notifier.notify(TASK_ID, "stuck") is True and "a Task is stuck" in seen[0]
    assert "Open Task" in seen[0]
    assert ring_module.Notifier("https://board.example", platform="freebsd13").notify(TASK_ID, "stuck") is False


def test_macos_osascript_and_linux_notify_send_notifications(tmp_path):
    mac_calls = []
    mac_notifier = ring_module.Notifier(
        "https://board.example",
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        runner=lambda argv: mac_calls.append(list(argv)) or (0, b""),
        which_fn=lambda cmd: "/usr/bin/osascript" if cmd == "osascript" else None,
    )
    assert mac_notifier.notify(TASK_ID, "verify", "NO_WARRANT") is True
    assert len(mac_calls) == 1
    assert mac_calls[0][0].endswith("/RelayHall.app/Contents/MacOS/relayhall-notify")
    assert mac_calls[0][1] == "-e"
    assert mac_calls[0][3] == "RelayHall"
    assert mac_calls[0][4] == "verification is waiting"
    assert f"Task {TASK_ID[:8]} (NO_WARRANT)" in mac_calls[0][5]
    assert "board.example" in mac_calls[0][5]
    assert f"https://board.example/dashboard/tasks/{TASK_ID}" not in mac_calls[0][5]
    assert TASK_TITLE not in " ".join(mac_calls[0])

    # Unavailable icon/registration falls back cleanly to /usr/bin/osascript.
    mac_fb_calls = []
    mac_fallback = ring_module.Notifier(
        "https://board.example",
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        runner=lambda argv: mac_fb_calls.append(list(argv)) or (0, b""),
        which_fn=lambda cmd: "/usr/bin/osascript" if cmd == "osascript" else None,
        icon_resolver=lambda **_: None,
        macos_app_registrar=lambda *_, **__: None,
    )
    assert mac_fallback.notify(TASK_ID, "verify", "NO_WARRANT") is True
    assert mac_fb_calls[0][0] == "/usr/bin/osascript"

    lin_calls = []
    lin_notifier = ring_module.Notifier(
        "https://board.example",
        platform="linux",
        runner=lambda argv: lin_calls.append(list(argv)) or (0, b""),
        which_fn=lambda cmd: "/usr/bin/notify-send" if cmd == "notify-send" else None,
        icon_resolver=lambda **_: "/tmp/relayhall-icon.png",
    )
    assert lin_notifier.notify(TASK_ID, "stuck") is True
    assert lin_calls == [[
        "/usr/bin/notify-send",
        "-a",
        "RelayHall",
        "-i",
        "/tmp/relayhall-icon.png",
        "RelayHall: a Task is stuck",
        f"Task {TASK_ID[:8]} - board.example",
    ]]
    assert TASK_TITLE not in " ".join(lin_calls[0])

    # Missing notify-send or failing helper returns False cleanly (never raises).
    assert ring_module.Notifier("https://board.example", platform="linux", which_fn=lambda _: None).notify(TASK_ID, "stuck") is False
    assert ring_module.Notifier(
        "https://board.example", platform="linux",
        runner=lambda argv: (1, b"no dbus"),
        which_fn=lambda _: "/usr/bin/notify-send",
    ).notify(TASK_ID, "stuck") is False


# ── supervision of a real process tree ─────────────────────────────────────────

@pytest.mark.skipif(sys.platform == "win32", reason="the POSIX session kill; Windows uses the Job Object")
def test_a_timeout_ends_the_whole_process_tree(tmp_path):
    marker = tmp_path / "grandchild.pid"
    script = ("import subprocess,sys,time;"
              f"p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(300)']);"
              f"open({str(marker)!r},'w').write(str(p.pid));print('{{}}',flush=True);time.sleep(300)")
    result = ring_module.supervise([sys.executable, "-c", script], {"PATH": os.environ.get("PATH", "")},
                                   str(tmp_path), 2, "claude-code")
    assert result.code == "RUN_TIMEOUT"
    pid = int(marker.read_text())

    def gone():
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        try:
            return open(f"/proc/{pid}/stat").read().split()[2] == "Z"
        except (FileNotFoundError, ProcessLookupError):
            return True  # reaped between the kill probe and the read: gone
    assert wait_for(gone, 10)


# ── the per-run proxy and its folder ───────────────────────────────────────────

@pytest.mark.skipif(sys.platform == "win32", reason="POSIX folder modes")
def test_the_per_run_proxy_refuses_a_folder_others_can_read(tmp_path):
    folder = tmp_path / "rh-run-open"
    folder.mkdir()
    folder.chmod(0o755)
    (folder / "run.json").write_text(json.dumps({"schemaVersion": "rh.connector-run/1",
                                                  "runId": "11111111-0000-4000-8000-000000000001",
                                                  "board": "http://127.0.0.1:1"}))
    with pytest.raises(ring_module.RingError) as caught:
        ring_module.check_run_folder(folder)
    assert caught.value.code == "RUN_FOLDER_NOT_PRIVATE"


def test_the_run_credential_file_is_owner_only_and_removed(tmp_path):
    folder = tmp_path / "rh-run-x"
    folder.mkdir()
    ring_module.store_run_credential(folder, "11111111-0000-4000-8000-000000000001", AGENT_TOKEN, platform="linux")
    if sys.platform != "win32":
        assert stat.S_IMODE((folder / "agent.cred").stat().st_mode) == 0o600
    assert ring_module.load_run_credential(folder, "11111111-0000-4000-8000-000000000001", platform="linux") == AGENT_TOKEN
    assert ring_module.remove_run_folder(folder) and not folder.exists()


# ── the verbs ──────────────────────────────────────────────────────────────────

def test_connector_run_with_an_enabled_ring_serves_the_ring(setup):
    s = setup
    rt = s["rt"]
    served = []

    class StubRing:
        def serve(self):
            served.append(True)
            return 0

        def stop(self):
            pass
    rt.ring = lambda name, manifest, policy: StubRing()
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0
    assert served == [True] and "ring stopped" in output(rt)


def test_the_harness_environment_carries_no_credential():
    saved = "rh_live_" + "zz88zz88zz88" + "." + "SavedKeyTheRunMustNotSee" + "000"
    env = ring_module.harness_env({"RELAYHALL_TOKEN": TOKEN, "SAVED_BOARD_KEY": saved, "PATH": "/bin"}, "claude-code")
    assert env == {"PATH": "/bin", "DISABLE_AUTOUPDATER": "1"}
    assert ring_module.harness_env({"PATH": "/bin", "OTHER": f"Bearer {saved}", "RUST_LOG": "trace"}, "codex") \
        == {"PATH": "/bin", "RUST_LOG": ring_module.CODEX_LOG_FILTER, "NO_COLOR": "1"}


def test_the_board_client_calls_only_its_routes():
    client = ring_module.Board("http://127.0.0.1:9", "x")
    for method, path in (("DELETE", f"/tasks/{TASK_ID}"), ("PATCH", f"/tasks/{TASK_ID}"), ("GET", "/grants"),
                         ("POST", "/warrants"), ("GET", f"/tasks/{TASK_ID}/../../credentials")):
        with pytest.raises(ring_module.RingError) as caught:
            client.call(method, path)
        assert caught.value.code == "BOARD_ROUTE"


def test_a_second_daemon_for_the_same_connector_stands_down(setup):
    import relayhall_connector_collector as collector_module
    rt = setup["rt"]
    rt.ring = lambda *a: pytest.fail("a second daemon must not start a ring")
    lock = connector.state_dir(rt, HANDLE) / ring_module.STATE_DIR / "ring.lock"
    with collector_module.exclusive(lock):
        assert run_verb(rt, ["run", "--name", HANDLE]) == collector_module.EXIT_BUSY
    assert "ring already running" in output(rt)


def test_connector_run_without_a_ring_is_one_bounded_cycle(tmp_path, board):
    rt = install_for_ring(tmp_path, board)
    rt.ring = lambda *a: pytest.fail("no ring without ring.json")
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0
    assert "collector not configured" in output(rt) and rt.hard_exits == []


def test_a_one_cycle_run_still_ends_itself_after_fifteen_minutes(tmp_path, board, monkeypatch):
    rt = install_for_ring(tmp_path, board)
    (connector.state_dir(rt, HANDLE) / "collector.json").write_text("{}")
    release = threading.Event()

    class HungCollector:
        def run(self, mode):
            release.wait(20)
            return {"status": "ok"}

        def exit_code(self, record):
            return 0
    rt.collector = lambda name, manifest: HungCollector()
    monkeypatch.setattr(connector, "ONESHOT_LIMIT_SECONDS", 0.2)
    rt.hard_exit = lambda code: (rt.hard_exits.append(code), release.set())
    assert run_verb(rt, ["run", "--name", HANDLE]) == 0
    assert rt.hard_exits == [connector.EXIT_ONESHOT_WATCHDOG]


def test_check_reports_the_ring_policy_the_task_limit_and_wake(setup):
    rt = setup["rt"]
    assert run_verb(rt, ["check", "--name", HANDLE]) == 0, output(rt)
    text = output(rt)
    assert "ok    ring policy: enabled" in text and "ok    wake: wake=2 enabled" in text
    assert "ok    ring task" in text
    assert rt.ws_calls[0]["url"].endswith("/api/events/ws?wake=2") and TOKEN not in rt.ws_calls[0]["url"]


def test_check_fails_on_an_invalid_ring_policy(setup):
    rt = setup["rt"]
    (connector.state_dir(rt, HANDLE) / "ring.json").write_text(json.dumps({"schemaVersion": "nope"}))
    assert run_verb(rt, ["check", "--name", HANDLE]) == connector.EXIT_FAILED
    assert "FAIL  ring policy" in output(rt)


def test_the_task_no_longer_stops_the_daemon_after_fifteen_minutes(tmp_path, board):
    rt = install_for_ring(tmp_path, board)
    xml = next(iter(rt.scheduler.tasks.values()))
    assert "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>" in xml


def test_status_shows_the_ring(setup):
    rt = setup["rt"]
    assert run_verb(rt, ["status", "--name", HANDLE]) == 0
    assert "ring       enabled; 0 run(s) active, 0 pending" in output(rt)


# ── end to end: a real stand-in harness starts the real per-run proxy ──────────

def wrapper(tmp_path):
    """An executable that runs the stand-in harness (what publisher trust would hand the ring as runBinary)."""
    script = tmp_path / "bin" / "harness"
    script.parent.mkdir()
    fake = Path(__file__).resolve().parent / "connector_fake_harness.py"
    script.write_text(f"#!/bin/sh\nexec {sys.executable} {fake} \"$@\"\n")
    script.chmod(0o700)
    return script


@pytest.mark.skipif(sys.platform == "win32", reason="a POSIX wrapper script stands in for the trusted binary")
@pytest.mark.parametrize("harness", ["claude-code", "codex"])
def test_end_to_end_the_run_reaches_the_board_only_as_its_agent(tmp_path, board, harness):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness=harness)
    workdir = tmp_path / "work"
    workdir.mkdir()
    reports = tmp_path / "reports"
    reports.mkdir()
    write_ring_policy(rt, HANDLE, workdir)
    rt.environ["FAKE_HARNESS_REPORT"] = str(reports)
    rt.environ["RELAYHALL_TOKEN"] = TOKEN  # a token in the person's shell must never reach a run
    routes.add_task(assigned_task())
    rt.python = sys.executable
    sock = FakeSocket()
    import relayhall_connector_proc as proc
    ring = make_ring(rt, sock=sock, spawn=proc.OwnedChild, trust_gate=FakeRunTrust(str(wrapper(tmp_path))),
                     run_root=str(tmp_path / "runs"))
    (tmp_path / "runs").mkdir()
    ring.start()
    ring.on_message(sock, json.dumps({"type": "wake.status", "enabled": True}))
    before = len(board.mcp_requests())
    ring.on_message(sock, json.dumps(wake()))
    assert wait_for(ring.idle, 60), ring.events
    assert outcomes(sock) == [("started", None), ("finished", None)], ring.events
    report = json.loads(next(reports.iterdir()).read_text())
    assert report["servers"] == ["relayhall"]
    proxy = report["proxy"]
    assert proxy["initialized"] and proxy["proxyExit"] == 0, proxy
    whoami = json.loads(proxy["whoami"]["result"]["content"][0]["text"])
    assert whoami["principal"]["id"] == "a9e7c300-0000-4000-8000-000000000001"  # the run's Agent, not the connector
    run_requests = board.mcp_requests()[before:]
    assert run_requests and {r["headers"]["Authorization"] for r in run_requests} == {f"Bearer {AGENT_TOKEN}"}
    # Census: neither credential is in the harness's argv or environment, and no file holds either afterwards.
    assert AGENT_TOKEN not in json.dumps(report["argv"]) and TOKEN not in json.dumps(report["argv"])
    assert AGENT_TOKEN not in json.dumps(report["env"]) and TOKEN not in json.dumps(report["env"])
    assert "RELAYHALL_TOKEN" not in report["env"]
    assert list((tmp_path / "runs").iterdir()) == []
    for path in all_files(tmp_path):
        data = path.read_bytes()
        assert AGENT_TOKEN.encode() not in data and TOKEN.encode() not in data, path
    assert AGENT_TOKEN not in json.dumps(ring.events) and TOKEN not in json.dumps(ring.events)
    assert [r["who"] for r in routes.revoked] == ["connector"]
    assert ring.state.runs[-1]["mcpServers"] == ["relayhall"]  # read back from the harness's own output
    # The run's usage reached the board under its Agent too: a start and a usage envelope, nothing else.
    run_id = ring.state.runs[-1]["runId"]
    assert [(t["authorization"], t["body"]["event_id"]) for t in routes.telemetry] == [
        (f"Bearer {AGENT_TOKEN}", f"ring:{run_id}:start"), (f"Bearer {AGENT_TOKEN}", f"ring:{run_id}:usage")]


# ── a run's usage on the board (telemetry design S-A) ──────────────────────────

CANARY = "CANARY-5e1f0c"  # in the prompt the harness echoes, its result text and a tool input: never posted
CLAUDE_SESSION = "1e22b7a1-0000-4000-8000-00000000c5a1"  # the harness's own session id: never posted
CODEX_THREAD = "01a16fc0-0000-4000-8000-00000000c5a2"
# Claude Code's stream with a `result.usage` and `total_cost_usd`, in the shape Claude Code 2.1.246 builds its result
# message (read from the installed build; the recorded CLAUDE_STREAM has a cost and no usage object).
CLAUDE_USAGE_STREAM = [
    {"type": "system", "subtype": "init", "cwd": f"/work/{CANARY}", "session_id": CLAUDE_SESSION,
     "tools": ["Bash", "Edit", "Read"], "mcp_servers": [{"name": "relayhall", "status": "connected"}],
     "model": "claude-model-4", "permissionMode": "acceptEdits", "apiKeySource": "none"},
    {"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": f"Do the Task {CANARY}"}]},
     "parent_tool_use_id": None, "session_id": CLAUDE_SESSION},
    {"type": "assistant", "message": {"id": "b9f43965-0000-4000-8000-0000000000a1", "model": "claude-model-4",
                                      "role": "assistant", "type": "message",
                                      "content": [{"type": "tool_use", "id": "toolu_01", "name": "Bash",
                                                   "input": {"command": f"cat /work/{CANARY}.txt"}}]},
     "parent_tool_use_id": None, "session_id": CLAUDE_SESSION},
    {"type": "result", "subtype": "success", "is_error": False, "duration_ms": 359, "duration_api_ms": 210,
     "num_turns": 3, "result": f"Finished the Task {CANARY}", "stop_reason": "end_turn", "session_id": CLAUDE_SESSION,
     "total_cost_usd": 0.0421,
     "usage": {"input_tokens": 1200, "output_tokens": 340, "cache_creation_input_tokens": 50,
               "cache_read_input_tokens": 9000, "server_tool_use": {"web_search_requests": 0, "web_fetch_requests": 0},
               "service_tier": "standard"},
     "modelUsage": {"claude-model-4": {"inputTokens": 1200, "outputTokens": 340}}, "permission_denials": []},
]
# Codex's stream over THREE turns. Codex prints the THREAD's running total on each turn.completed (recorded,
# cli/harness_recordings): per turn 100/200/300 input, so the totals read 100, 300, 600. Reasoning tokens are
# printed on two of them; the middle turn prints its counts as strings, as Codex sometimes does.
CODEX_USAGE_STREAM = [
    {"type": "thread.started", "thread_id": CODEX_THREAD},
    {"type": "turn.started"},
    {"type": "item.completed", "item": {"id": "item_0", "type": "user_message", "text": f"Do the Task {CANARY}"}},
    {"type": "item.completed", "item": {"id": "item_1", "type": "command_execution",
                                        "command": f"bash -lc 'cat {CANARY}.txt'", "aggregated_output": CANARY,
                                        "exit_code": 0, "status": "completed"}},
    {"type": "turn.completed", "usage": {"input_tokens": 100, "cached_input_tokens": 20, "output_tokens": 7,
                                         "reasoning_output_tokens": 3}},
    {"type": "turn.started"},
    {"type": "item.completed", "item": {"id": "item_2", "type": "agent_message", "text": f"Finished {CANARY}"}},
    {"type": "turn.completed", "usage": {"input_tokens": "300", "cached_input_tokens": "60", "output_tokens": "18"}},
    {"type": "turn.started"},
    {"type": "turn.completed", "usage": {"input_tokens": 600, "cached_input_tokens": "120", "output_tokens": 31,
                                         "reasoning_output_tokens": 8}},
]
ENVELOPE_KEYS = {"schema_version", "event_id", "occurred_at", "source", "correlation", "kind", "phase"}
USAGE_ENVELOPE_KEYS = ENVELOPE_KEYS | {"model", "usage", "timing", "outcome"}
USAGE_KEYS = {"input_tokens", "output_tokens", "cached_read_tokens", "cached_write_tokens", "reasoning_tokens", "cost"}


def usage_run(s, lines, statuses=(), retry_after="0", sleeps=None, **spawn_kwargs):
    """One implement run over the stub board; returns (ring, sock, routes, spawn, the posts seen at spawn time)."""
    routes = s["routes"]
    routes.telemetry_statuses = list(statuses)
    routes.telemetry_retry_after = retry_after
    at_spawn = []

    def started():
        routes.tasks[TASK_ID].update(status="in-progress")
        at_spawn.append(len(routes.telemetry))
    spawn = RecordingSpawn(lines, on_start=started, **spawn_kwargs)
    extra = {} if sleeps is None else {"telemetry_sleep": sleeps.append}
    ring, sock = started_ring(s, spawn=spawn, **extra)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    return ring, sock, routes, spawn, at_spawn


@pytest.fixture
def codex_setup(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir)
    return {"rt": rt, "routes": routes, "workdir": workdir, "board": board, "tmp": tmp_path}


def report_content(routes):
    """The one run Report the Agent saved (asserted, so a run without one is a failed assertion)."""
    assert [r["who"] for r in routes.reports] == ["agent"]
    return routes.reports[0]["body"]["content"]


def assert_nothing_but_numbers_and_ids(routes):
    """No canary, no harness session id, no attributes, no credential: the posted BYTES, every post."""
    assert routes.telemetry
    for post in routes.telemetry:
        raw = post["raw"]
        assert CANARY.encode() not in raw and b"Finished" not in raw and b"Bash" not in raw and b"/work" not in raw
        assert CLAUDE_SESSION.encode() not in raw and CODEX_THREAD.encode() not in raw
        assert b"01a170bf-0000-7000-8000-00000000c0de" not in raw  # Codex's conversation id on its stderr line
        assert AGENT_TOKEN.encode() not in raw and TOKEN.encode() not in raw
        assert "attributes" not in post["body"]


def test_a_claude_run_posts_its_usage_under_its_agent_before_the_report_and_the_revoke(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    ring, sock, routes, _spawn, at_spawn = usage_run(s, CLAUDE_USAGE_STREAM)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    run = ring.state.runs[-1]
    run_id = run["runId"]
    assert len(routes.telemetry) == 2
    start, end = [t["body"] for t in routes.telemetry]
    # Both under the run's Agent, never the connector's token; the start before the harness ran.
    assert [t["authorization"] for t in routes.telemetry] == [f"Bearer {AGENT_TOKEN}"] * 2
    assert at_spawn == [1]
    source = {"product": "claude-code", "adapter": "relayhall-connector-ring", "adapter_version": ring_module.collector_module.COLLECTOR_VERSION,
              "mechanism": "push"}
    assert set(start) == ENVELOPE_KEYS
    assert dict(start, occurred_at=None) == {
        "schema_version": "rh.ai.telemetry/1.0", "event_id": f"ring:{run_id}:start", "occurred_at": None,
        "source": source, "correlation": {"session_id": run_id}, "kind": "session", "phase": "started"}
    assert set(end) == USAGE_ENVELOPE_KEYS and set(end["usage"]) == USAGE_KEYS
    assert dict(end, occurred_at=None) == {
        "schema_version": "rh.ai.telemetry/1.0", "event_id": f"ring:{run_id}:usage", "occurred_at": None,
        "source": source, "correlation": {"session_id": run_id}, "kind": "usage", "phase": "completed",
        "model": {"provider": "anthropic", "resolved": "claude-model-4"},
        "usage": {"input_tokens": 1200, "output_tokens": 340, "cached_read_tokens": 9000, "cached_write_tokens": 50,
                  "reasoning_tokens": None, "cost": {"amount": 0.0421, "currency": "USD", "basis": "estimated"}},
        "timing": {"duration_ms": run["durationMs"]}, "outcome": {"status": "ok"}}
    assert isinstance(run["durationMs"], int) and run["durationMs"] != 359  # the ring's own clock, not the harness's
    assert_nothing_but_numbers_and_ids(routes)
    # Order: start, usage, then the Report, then the revoke (the Agent still holds its credential for both posts).
    paths = [c["path"] for c in routes.calls]
    posts = [i for i, p in enumerate(paths) if p == "/api/telemetry/events"]
    reports = [i for i, p in enumerate(paths) if p == f"/api/tasks/{TASK_ID}/reports"]
    revokes = [i for i, p in enumerate(paths) if p.endswith("/revoke")]
    assert len(posts) == 2 and len(reports) == 1 and len(revokes) == 1 and posts[1] < reports[0] < revokes[0]
    assert "usage not delivered" not in report_content(routes)


def test_a_codex_run_posts_the_last_cumulative_usage_never_a_sum(codex_setup):
    s = codex_setup
    s["routes"].add_task(assigned_task())
    ring, sock, routes, _spawn, at_spawn = usage_run(s, CODEX_USAGE_STREAM)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    run_id = ring.state.runs[-1]["runId"]
    assert len(routes.telemetry) == 2
    start, end = [t["body"] for t in routes.telemetry]
    assert [t["authorization"] for t in routes.telemetry] == [f"Bearer {AGENT_TOKEN}"] * 2 and at_spawn == [1]
    assert (start["event_id"], start["source"]["product"], start["correlation"]) == (
        f"ring:{run_id}:start", "codex", {"session_id": run_id})
    assert end["event_id"] == f"ring:{run_id}:usage" and end["correlation"] == {"session_id": run_id}
    # The model from Codex's session-start line on stderr; the counts are the LAST turn's running total (a sum of
    # the three would read 1000 input); no cost (Codex prints none) and no cache-write count: null, never 0.
    assert end["model"] == {"provider": "openai", "resolved": "gpt-model"}
    assert end["usage"] == {"input_tokens": 600, "output_tokens": 31, "cached_read_tokens": 120,
                            "cached_write_tokens": None, "reasoning_tokens": 8, "cost": None}
    assert (end["phase"], end["outcome"]) == ("completed", {"status": "ok"})
    assert end["timing"] == {"duration_ms": ring.state.runs[-1]["durationMs"]}
    assert_nothing_but_numbers_and_ids(routes)


@pytest.mark.parametrize("harness", ["claude-code", "codex"])
def test_a_value_the_harness_did_not_print_is_null_never_zero(request, harness):
    s = request.getfixturevalue("setup" if harness == "claude-code" else "codex_setup")
    s["routes"].add_task(assigned_task())
    if harness == "claude-code":
        # No model on the init, no usage object and no cost on the result.
        lines = [dict(CLAUDE_STREAM[0], model=None), CLAUDE_STREAM[1],
                 {k: v for k, v in CLAUDE_STREAM[2].items() if k != "total_cost_usd"}]
        stderr = None
    else:
        # Turns that print no usage (or a count that is not a number), and a session line that names no model.
        lines = [CODEX_STREAM[0], {"type": "turn.started"}, {"type": "turn.completed"},
                 {"type": "turn.completed", "usage": {"output_tokens": "many"}}]
        stderr = [codex_stderr()[1].replace(b" model=gpt-model", b"")]
    _ring, _sock, routes, _spawn, _ = usage_run(s, lines, stderr=stderr)
    assert [t["body"]["kind"] for t in routes.telemetry] == ["session", "usage"]
    end = routes.telemetry[1]["body"]
    assert end["usage"] == dict.fromkeys(USAGE_KEYS)
    assert end["model"]["resolved"] is None


# Real `codex exec --json` stdout (S-B0, cli/harness_recordings): x1 is one fresh run (turn one of a thread); x2 is
# `codex exec resume` of the SAME thread (turn two), whose turn.completed already includes turn one.
RECORDINGS = Path(__file__).resolve().parent / "harness_recordings"


def recorded_codex_events(name):
    return json.loads((RECORDINGS / name).read_text(encoding="utf-8"))["events"]


def codex_usage_of(events):
    """The usage the ring folds from these stdout events, line by line as it reads them."""
    summary = {}
    for event in events:
        ring_module.summarise_stream("codex", json.dumps(event), summary)
    return summary.get("usage")


X1_USAGE = {"input": 18324, "output": 5, "cachedRead": 12416, "cachedWrite": None, "reasoning": 0}
X2_USAGE = {"input": 36805, "output": 10, "cachedRead": 30592, "cachedWrite": None, "reasoning": 0}


def test_a_recorded_single_turn_codex_run_reports_exactly_its_one_turn():
    assert codex_usage_of(recorded_codex_events("codex-exec-x1.json")) == X1_USAGE


def test_recorded_cumulative_codex_turns_give_the_last_figure_never_the_sum():
    first, resumed = recorded_codex_events("codex-exec-x1.json"), recorded_codex_events("codex-exec-x2-resume.json")
    # Both turns of the thread in one stream: the last running total (36805), never 18324 + 36805.
    assert codex_usage_of(first + resumed) == X2_USAGE
    # The resumed process alone prints the THREAD total (it includes turn one's 18324): the ring never resumes, and
    # a ring that did would have to subtract the total the thread had before the run.
    assert codex_usage_of(resumed) == X2_USAGE


def test_codex_counts_printed_as_strings_or_integers_both_parse():
    events = recorded_codex_events("codex-exec-x1.json")
    done = next(e for e in events if e["type"] == "turn.completed")
    done["usage"] = {"input_tokens": "18324", "cached_input_tokens": 12416, "output_tokens": "5",
                     "reasoning_output_tokens": "0"}
    assert codex_usage_of(events) == X1_USAGE


@pytest.mark.parametrize("bad", ["-5", "1.5", "12a", " 5", "", "\u0665", 1.5, -3, True, None, [5], {"n": 5}])
def test_a_malformed_codex_count_is_absent_never_guessed(bad):
    first, resumed = recorded_codex_events("codex-exec-x1.json"), recorded_codex_events("codex-exec-x2-resume.json")
    last = next(e for e in resumed if e["type"] == "turn.completed")
    last["usage"]["input_tokens"] = bad
    usage = codex_usage_of(first + resumed)
    # The malformed count is None: never 0, and never the earlier turn's 18324 standing in for it.
    assert usage["input"] is None
    assert usage == dict(X2_USAGE, input=None)


@pytest.mark.parametrize("spawn_kwargs, phase, status", [
    ({"exit_code": 3}, "failed", "error"), ({"hang": True}, "failed", "cancelled"), ({"fail": True}, "failed", "error")],
    ids=["exit-3", "timeout", "start-failed"])
def test_a_failed_run_still_posts_its_usage_with_its_outcome(setup, spawn_kwargs, phase, status):
    s = setup
    s["routes"].add_task(assigned_task())
    _ring, _sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM, **spawn_kwargs)
    assert [t["body"]["kind"] for t in routes.telemetry] == ["session", "usage"]
    end = routes.telemetry[1]["body"]
    assert (end["phase"], end["outcome"]) == (phase, {"status": status})
    assert len(routes.revoked) == 1


def test_a_claude_run_the_harness_marks_as_an_error_posts_an_error_outcome(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    lines = CLAUDE_USAGE_STREAM[:-1] + [dict(CLAUDE_USAGE_STREAM[-1], is_error=True, subtype="error_max_turns")]
    _ring, _sock, routes, _spawn, _ = usage_run(s, lines)
    assert [t["body"]["kind"] for t in routes.telemetry] == ["session", "usage"]
    end = routes.telemetry[1]["body"]
    assert (end["phase"], end["outcome"], end["usage"]["input_tokens"]) == ("failed", {"status": "error"}, 1200)


def test_a_refused_usage_post_is_not_retried_and_the_report_says_so(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    sleeps = []
    _ring, sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM, statuses=[200, 403], sleeps=sleeps)
    assert [t["body"]["kind"] for t in routes.telemetry] == ["session", "usage"]  # the 403 was not tried again
    assert sleeps == []
    assert outcomes(sock) == [("started", None), ("finished", None)]  # telemetry never fails the run
    assert "usage not delivered (TELEMETRY_PRODUCT_NOT_DECLARED)" in report_content(routes)
    assert len(routes.revoked) == 1


@pytest.mark.parametrize("statuses, posts, line", [
    ([200, 429], 3, None), ([200, 429, 429], 3, "usage not delivered (RATE_LIMITED)")], ids=["then-taken", "twice"])
def test_a_rate_limited_usage_post_waits_its_retry_after_once(setup, statuses, posts, line):
    s = setup
    s["routes"].add_task(assigned_task())
    sleeps = []
    _ring, sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM, statuses=statuses, retry_after="2",
                                               sleeps=sleeps)
    assert len(routes.telemetry) == posts and sleeps == [2]
    assert len({t["raw"] for t in routes.telemetry[1:]}) == 1  # the same envelope, the same fixed event id
    content = report_content(routes)
    assert (line in content) if line else ("usage not delivered" not in content)
    assert outcomes(sock) == [("started", None), ("finished", None)]


@pytest.mark.parametrize("statuses, posts, line", [
    ([200, 503, 502], 4, None), ([200, 503, 500, 502], 4, "usage not delivered (INJECTED_FAILURE)")],
    ids=["then-taken", "three-times"])
def test_a_usage_post_that_meets_a_5xx_is_tried_three_times_with_back_off(setup, statuses, posts, line):
    s = setup
    s["routes"].add_task(assigned_task())
    sleeps = []
    _ring, sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM, statuses=statuses, sleeps=sleeps)
    assert len(routes.telemetry) == posts and sleeps == list(ring_module.TELEMETRY_BACKOFF)
    assert len({t["raw"] for t in routes.telemetry[1:]}) == 1
    content = report_content(routes)
    assert (line in content) if line else ("usage not delivered" not in content)
    assert outcomes(sock) == [("started", None), ("finished", None)] and len(routes.revoked) == 1


class TelemetryBoard:
    """A run's board client for the post itself: answers (or raises) in turn, and records every envelope."""

    def __init__(self, *answers):
        self.answers, self.sent = list(answers), []

    def request(self, method, path, body=None, idempotency_key=None):
        self.sent.append((method, path, json.dumps(body)))
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


def test_a_network_failure_is_tried_three_times_and_any_other_failure_is_absorbed(setup):
    ring = make_ring(setup["rt"], run_root=str(setup["tmp"]))
    envelope = ring_module.start_envelope("claude-code", "9c1d0000-0000-4000-8000-00000000c5a3")
    down = ring_module.RingError("BOARD_UNAVAILABLE")
    board = TelemetryBoard(down, down, down)
    assert ring._post_usage(board, envelope, "run") == "BOARD_UNAVAILABLE" and len(board.sent) == 3
    board = TelemetryBoard(down, (200, {"success": True, "duplicate": True}, None))
    assert ring._post_usage(board, envelope, "run") is None and len(board.sent) == 2  # a replay is taken
    board = TelemetryBoard(RuntimeError("anything at all"))
    assert ring._post_usage(board, envelope, "run") == "TELEMETRY_INTERNAL"
    board = TelemetryBoard((400, {"code": "INVALID_ENVELOPE"}, None))
    assert ring._post_usage(board, envelope, "run") == "INVALID_ENVELOPE" and len(board.sent) == 1
    assert {(m, p) for m, p, _ in board.sent} == {("POST", "/telemetry/events")}


def test_telemetry_that_fails_outright_never_fails_the_run(setup, monkeypatch):
    s = setup
    s["routes"].add_task(assigned_task())
    real = ring_module.Board.request

    def broken(self, method, path, body=None, idempotency_key=None):
        if path == "/telemetry/events":
            raise RuntimeError("the telemetry client broke")
        return real(self, method, path, body, idempotency_key)
    monkeypatch.setattr(ring_module.Board, "request", broken)
    _ring, sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM)
    assert outcomes(sock) == [("started", None), ("finished", None)]
    assert "usage not delivered (TELEMETRY_INTERNAL)" in report_content(routes)
    assert len(routes.revoked) == 1


def test_the_usage_envelopes_pass_the_boards_validator_grammar():
    """The receiver's grammar for what these envelopes carry (backend telemetryEnvelopeValidator: IDENTIFIER_RE for
    event ids, CORRELATION_ID_RE, MODEL_NAME_RE, VERSION_RE, PRODUCT_RE), read from the backend source."""
    source = (Path(__file__).resolve().parents[1] / "backend" / "src" / "utils" /
              "telemetryEnvelopeValidator.ts").read_text(encoding="utf-8")

    def grammar(name):
        found = re.search(rf"const {name} = /(.+)/;", source)
        assert found, name
        return re.compile(found.group(1))
    run_id = "9c1d0000-0000-4000-8000-00000000c5a4"
    result = ring_module.RunResult()
    result.summary = {"model": "claude-model-4", "usage": {"input": 1}}
    result.duration_ms = 5
    for envelope in (ring_module.start_envelope("claude-code", run_id),
                     ring_module.usage_envelope("codex", run_id, result)):
        assert grammar("IDENTIFIER_RE").fullmatch(envelope["event_id"])
        assert grammar("CORRELATION_ID_RE").fullmatch(envelope["correlation"]["session_id"])
        assert grammar("VERSION_RE").fullmatch(envelope["source"]["adapter_version"])
        assert grammar("PRODUCT_RE").fullmatch(envelope["source"]["adapter"])
        assert grammar("PRODUCT_RE").fullmatch(envelope["source"]["product"])
    model = ring_module.usage_envelope("claude-code", run_id, result)["model"]
    assert all(grammar("MODEL_NAME_RE").fullmatch(v) for v in model.values())
    assert ring_module.model_id("a model with spaces") is None and ring_module.model_id("x" * 81) is None


# ── review follow-up (Report 4b24bcfd): the board client, the revoke, the Codex model, the caps ──────────────

RUN_CREDENTIAL_ID = "a9e7c300-0000-4000-8000-0000000c0001"
REVOKE_ROUTE = f"/api/credentials/{RUN_CREDENTIAL_ID}/revoke"
UNICODE_DIGIT = "²"  # a superscript two: str.isdigit() is true for it, int() refuses it


def assert_run_ended_and_cleaned(ring, sock, spawn):
    assert outcomes(sock) == [("started", None), ("finished", None)], ring.events
    assert ring.state.active == {} and not spawn.calls[0]["folder"].exists()


def test_a_unicode_digit_retry_after_on_a_telemetry_post_is_no_number(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    sleeps = []
    ring, sock, routes, spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM, statuses=[200, 429, 429],
                                             retry_after=UNICODE_DIGIT, sleeps=sleeps)
    assert len(routes.telemetry) == 3 and sleeps == [1]  # no number: the default one-second wait, once
    assert "usage not delivered (RATE_LIMITED)" in report_content(routes)
    assert_run_ended_and_cleaned(ring, sock, spawn)
    assert [c["who"] for c in routes.calls if c["path"] == REVOKE_ROUTE] == ["connector"]


def test_a_unicode_digit_retry_after_on_an_ordinary_board_call_is_a_status(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    s["routes"].overrides[("POST", f"/api/tasks/{TASK_ID}/reports")] = [
        (503, {"code": "INJECTED_FAILURE"}, {"Retry-After": UNICODE_DIGIT})]
    ring, sock, routes, spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM)
    # The Report answered 503 (a status, not an exception): the run's note went to the stream instead.
    assert [c.get("override") for c in routes.calls if c["path"] == f"/api/tasks/{TASK_ID}/reports"] == [503]
    assert [n["who"] for n in routes.stream] == ["agent"] and ring.state.runs[-1]["evidence"] == "stream"
    assert_run_ended_and_cleaned(ring, sock, spawn)


def test_a_unicode_digit_retry_after_on_the_revoke_is_a_failed_revoke_retried(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    s["routes"].overrides[("POST", REVOKE_ROUTE)] = [(503, {"code": "INJECTED_FAILURE"}, {"Retry-After": UNICODE_DIGIT})]
    ring, sock, routes, spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM)
    assert_run_ended_and_cleaned(ring, sock, spawn)
    retried = [e for e in ring.events if e.get("what") == "agent.revoke.retry"]
    assert [(e["credentialId"], e["status"], e["failure"]) for e in retried] == [(RUN_CREDENTIAL_ID, 503, None)]
    assert ring.state.revocations == [RUN_CREDENTIAL_ID]


def test_any_failure_of_the_board_client_during_the_revoke_is_recorded_and_retried(setup, monkeypatch):
    s = setup
    s["routes"].add_task(assigned_task())
    real = ring_module.Board.call

    def broken(self, method, path, body=None, idempotency_key=None):
        if path.endswith("/revoke"):
            raise RuntimeError("the board client broke")
        return real(self, method, path, body, idempotency_key)
    monkeypatch.setattr(ring_module.Board, "call", broken)
    ring, sock, routes, spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM)
    assert_run_ended_and_cleaned(ring, sock, spawn)
    retried = [e for e in ring.events if e.get("what") == "agent.revoke.retry"]
    assert [(e["credentialId"], e["status"], e["failure"]) for e in retried] == [(RUN_CREDENTIAL_ID, None,
                                                                                 "RuntimeError")]
    assert ring.state.revocations == [RUN_CREDENTIAL_ID]  # queued: the next reconcile revokes it
    assert not [e for e in ring.events if e.get("what") == "agent.revoke.unrecorded"]


def codex_line(extra):
    """Codex's recorded session line with `extra` fields inserted before its own `model=` field."""
    line = codex_stderr()[1]
    return line.replace(b" terminal.type=", b" " + extra + b" terminal.type=", 1)


@pytest.mark.parametrize("extra, model", [
    (b'prompt="Do the Task model=CANARY-model-in-a-quote"', "gpt-model"),
    (b'note="a \\" model=CANARY-after-an-escaped-quote"', "gpt-model"),
    (b"", "gpt-model")], ids=["quoted", "escaped-quote", "plain"])
def test_the_codex_model_is_the_top_level_field_never_text_inside_a_quote(extra, model):
    summary = {}
    ring_module.summarise_stderr("codex", codex_line(extra), summary)
    assert summary.get("model") == model and summary["mcpServers"] == ["relayhall"]


@pytest.mark.parametrize("value", [b"g" * 81, b'"gpt model"', b"gpt\xc2\xb2"], ids=["over-long", "spaced", "non-ascii"])
def test_a_codex_model_that_is_not_a_model_id_in_full_is_null(value):
    line = codex_stderr()[1].replace(b" model=gpt-model", b" model=" + value, 1)
    summary = {}
    ring_module.summarise_stderr("codex", line, summary)
    assert "model" in summary and summary["model"] is None  # refused, never cut to 80 characters
    assert ring_module.codex_log_field(b'a=1 model="gpt-5" b=2', b"model") == "gpt-5"


def test_a_retry_after_above_the_cap_waits_only_the_cap(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    sleeps = []
    _ring, sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM, statuses=[200, 429], retry_after="120",
                                               sleeps=sleeps)
    assert len(routes.telemetry) == 3 and sleeps == [ring_module.TELEMETRY_RETRY_AFTER_MAX] == [30]
    assert outcomes(sock) == [("started", None), ("finished", None)]


class TrustThatBreaksAfterTheRun(FakeRunTrust):
    def recheck(self, product, verified):
        self.rechecks += 1
        if self.rechecks >= 2:
            raise RuntimeError("not a TrustRefusal, after the run")
        return verified


def test_a_run_that_breaks_after_it_started_still_posts_a_failed_usage_envelope(setup):
    s = setup
    routes = s["routes"]
    routes.add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_USAGE_STREAM, on_start=in_progress(routes))
    ring, sock = started_ring(s, spawn=spawn, trust_gate=TrustThatBreaksAfterTheRun("/opt/fake/harness"))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("started", None), ("finished", "RUN_SETUP_FAILED")]
    assert [(t["body"]["kind"], t["authorization"]) for t in routes.telemetry] == [
        ("session", f"Bearer {AGENT_TOKEN}"), ("usage", f"Bearer {AGENT_TOKEN}")]
    end = routes.telemetry[1]["body"]
    assert (end["phase"], end["outcome"], end["timing"]) == ("failed", {"status": "error"}, {"duration_ms": None})
    assert end["usage"] == dict.fromkeys(USAGE_KEYS) and end["model"]["resolved"] is None
    paths = [c["path"] for c in routes.calls]
    posts = [i for i, p in enumerate(paths) if p == "/api/telemetry/events"]
    revokes = [i for i, p in enumerate(paths) if p.endswith("/revoke")]
    assert len(posts) == 2 and len(revokes) == 1 and posts[1] < revokes[0]


# ── reasoning effort, envelope 1.1 (telemetry second wave, slice S-D1) ───────────────────────────────────────

NEW_BOARD = {"success": True, "schemaFamily": "rh.ai.telemetry", "acceptedMajors": [1], "acceptedMinor": 1}
OLD_BOARD = {"success": True, "schemaFamily": "rh.ai.telemetry", "acceptedMajors": [1]}


def codex_effort_stderr(value):
    """Codex's recorded session lines with a top-level `reasoning_effort=` on the session line (codex-cli 0.167 puts
    it on `codex.conversation_starts`, recorded in the S-B0 OTLP fixture codex-x1-exec.json)."""
    lines = codex_stderr()
    lines[1] = lines[1].replace(b" reasoning_summary=", b" reasoning_effort=" + value + b" reasoning_summary=", 1)
    return lines


def test_the_effort_list_is_the_boards_list():
    """The ring's fixed list is the board's own (backend TELEMETRY_REASONING_EFFORTS), read from the backend source."""
    source = (Path(__file__).resolve().parents[1] / "backend" / "src" / "types" /
              "TelemetryEnvelope.ts").read_text(encoding="utf-8")
    found = re.search(r"TELEMETRY_REASONING_EFFORTS = \[([^\]]*)\]", source)
    assert found
    assert tuple(re.findall(r"'([a-z]+)'", found.group(1))) == ring_module.REASONING_EFFORTS


@pytest.mark.parametrize("line, effort", [
    (codex_effort_stderr(b"low")[1], "low"),
    (codex_effort_stderr(b"xhigh")[1], "xhigh"),
    (codex_effort_stderr(b'"high"')[1], "high"),
    (codex_stderr()[1], None),                                          # 0.164 printed none: never guessed
    (codex_effort_stderr(b"turbo")[1], None),                           # not on the fixed list
    (codex_effort_stderr(b"High")[1], None),                            # not the list's spelling
    (codex_line(b'note="x reasoning_effort=high"'), None),              # text inside a quoted value
], ids=["low", "xhigh", "quoted", "absent", "unlisted", "case", "inside-a-quote"])
def test_the_codex_effort_is_read_only_where_its_session_line_states_it(line, effort):
    summary = {}
    ring_module.summarise_stderr("codex", line, summary)
    # The session line was read (its model, and an effort decision, stated or not): asserted first, so a ring that
    # never reads the line fails here by assertion, never by a missing key.
    assert summary.get("model") == "gpt-model" and "reasoningEffort" in summary
    assert summary["reasoningEffort"] == effort


def test_only_the_runs_first_session_line_names_its_effort():
    summary = {}
    ring_module.summarise_stderr("codex", codex_stderr()[1], summary)
    ring_module.summarise_stderr("codex", codex_effort_stderr(b"high")[1], summary)
    assert summary.get("model") == "gpt-model" and "reasoningEffort" in summary
    assert summary["reasoningEffort"] is None


def posted_usage_envelope(routes):
    """The run's usage envelope as the board took it. The run's two posts are asserted first (its start, then its
    usage), so a run that posted no usage envelope fails by assertion, never by an index or unpacking error."""
    assert [t["body"]["kind"] for t in routes.telemetry] == ["session", "usage"]
    return routes.telemetry[1]["body"]


def test_a_codex_run_sends_its_stated_effort_to_a_board_that_advertises_1_1(codex_setup):
    s = codex_setup
    s["routes"].add_task(assigned_task())
    s["routes"].discovery = NEW_BOARD
    ring, _sock, routes, _spawn, _ = usage_run(s, CODEX_USAGE_STREAM, stderr=codex_effort_stderr(b"low"))
    assert ring.telemetry_minor == 1
    assert [(c["method"], c["path"], c["who"]) for c in routes.calls if "discovery" in c["path"]] == [
        ("GET", "/api/telemetry/discovery", "connector")]  # once per start, under the connector's own token
    end = posted_usage_envelope(routes)
    start = routes.telemetry[0]["body"]
    assert start["schema_version"] == "rh.ai.telemetry/1.0" and "model" not in start
    assert end["schema_version"] == "rh.ai.telemetry/1.1"
    assert end["model"] == {"provider": "openai", "resolved": "gpt-model", "reasoning_effort": "low"}
    assert_nothing_but_numbers_and_ids(routes)


@pytest.mark.parametrize("discovery", [OLD_BOARD, None, {"acceptedMinor": "1"}, {"acceptedMinor": True}],
                         ids=["says-no-minor", "no-discovery", "minor-as-text", "minor-as-bool"])
def test_a_board_that_does_not_advertise_1_1_never_gets_the_field(codex_setup, discovery):
    s = codex_setup
    s["routes"].add_task(assigned_task())
    s["routes"].discovery = discovery
    ring, sock, routes, _spawn, _ = usage_run(s, CODEX_USAGE_STREAM, stderr=codex_effort_stderr(b"low"))
    assert ring.telemetry_minor == 0
    end = posted_usage_envelope(routes)
    assert end["schema_version"] == "rh.ai.telemetry/1.0"
    assert end["model"] == {"provider": "openai", "resolved": "gpt-model"}
    assert b"reasoning_effort" not in routes.telemetry[1]["raw"]
    assert outcomes(sock) == [("started", None), ("finished", None)]


def test_a_codex_run_that_states_no_effort_sends_none_even_to_a_1_1_board(codex_setup):
    s = codex_setup
    s["routes"].add_task(assigned_task())
    s["routes"].discovery = NEW_BOARD
    _ring, _sock, routes, _spawn, _ = usage_run(s, CODEX_USAGE_STREAM)
    end = posted_usage_envelope(routes)
    assert end["schema_version"] == "rh.ai.telemetry/1.0" and "reasoning_effort" not in end["model"]


def test_a_claude_run_never_sends_an_effort(setup):
    """Claude Code's stream states none (S-B0: no effort on `result`; one only on an OTel `api_error`), so the ring
    sends none, whatever the board advertises."""
    s = setup
    s["routes"].add_task(assigned_task())
    s["routes"].discovery = NEW_BOARD
    lines = [dict(CLAUDE_USAGE_STREAM[0], effort="high")] + CLAUDE_USAGE_STREAM[1:]
    _ring, _sock, routes, _spawn, _ = usage_run(s, lines)
    end = posted_usage_envelope(routes)
    assert end["schema_version"] == "rh.ai.telemetry/1.0" and "reasoning_effort" not in end["model"]


def test_fit_to_board_removes_only_the_1_1_field_and_only_for_an_older_board():
    run_id = "9c1d0000-0000-4000-8000-00000000c5a5"
    result = ring_module.RunResult()
    result.summary = {"model": "gpt-model", "reasoningEffort": "medium", "usage": {"input": 1}}
    stated = ring_module.usage_envelope("codex", run_id, result)
    assert stated["schema_version"] == "rh.ai.telemetry/1.1" and stated["model"]["reasoning_effort"] == "medium"
    assert ring_module.fit_to_board(stated, 1) is stated
    older = ring_module.fit_to_board(stated, 0)
    assert older["schema_version"] == "rh.ai.telemetry/1.0" and "reasoning_effort" not in older["model"]
    assert dict(older, schema_version=None, model=None) == dict(stated, schema_version=None, model=None)
    assert stated["model"]["reasoning_effort"] == "medium"  # the original is not changed
    plain = ring_module.start_envelope("codex", run_id)
    assert ring_module.fit_to_board(plain, 0) is plain
    result.summary["reasoningEffort"] = "turbo"
    assert "reasoning_effort" not in ring_module.usage_envelope("codex", run_id, result)["model"]


# ── one producer per run (E903 Finding 1, owner answer Q-A = A; telemetry design v3 section 3.1(3)) ──────────────

EXPORT_ENV = {"CLAUDE_CODE_ENABLE_TELEMETRY": "1", "OTEL_LOGS_EXPORTER": "otlp",
              "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:4999/pathpart/v1/logs",
              "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": "http/protobuf", "OTEL_RESOURCE_ATTRIBUTES": "a=b",
              "OTEL_METRICS_EXPORTER": "otlp", "otel_traces_exporter": "otlp",
              "claude_code_enable_telemetry": "1"}
NEAR_NAMES = {"HOTEL_NAME": "x", "MY_OTEL_THING": "y", "CLAUDE_CODE_ENABLE_TELEMETRY_X": "z", "PATH": "/bin"}


def export_names(env):
    return [key for key in env if key.upper().startswith("OTEL_") or key.upper() == "CLAUDE_CODE_ENABLE_TELEMETRY"]


@pytest.mark.parametrize("harness", ["claude-code", "codex"])
def test_a_run_gets_no_export_variable_from_the_daemons_environment(harness):
    """Every OTEL_ variable and the Claude Code switch leave the run's environment, for every harness and in any
    letter case (Windows environment names are case-insensitive); a name that only contains the prefix stays."""
    env = ring_module.harness_env(dict(EXPORT_ENV, **NEAR_NAMES), harness)
    assert export_names(env) == []
    assert {key: env[key] for key in NEAR_NAMES} == NEAR_NAMES


def test_a_claude_run_passes_a_settings_override_that_turns_its_export_off(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    policy = ring_module.validate_policy({"schemaVersion": "rh.connector-ring/1", "enabled": True})
    argv, files = ring_module.harness_invocation("claude-code", "/opt/fake/claude", tmp_path, work, policy, TASK_ID,
                                                 "implement", ["python", "relayhall", "connector", "mcp", "--run", "x"])
    assert "--settings" in argv
    settings = Path(argv[argv.index("--settings") + 1])
    assert settings.parent == tmp_path and settings in files
    assert json.loads(files[settings]) == {"env": {"CLAUDE_CODE_ENABLE_TELEMETRY": "0"}}
    codex_argv, codex_files = ring_module.harness_invocation(
        "codex", "/opt/fake/codex", tmp_path, work, policy, TASK_ID, "implement", ["python", "relayhall"])
    assert "--settings" not in codex_argv and "--ignore-user-config" in codex_argv and codex_files == {}


def test_a_claude_run_started_from_an_exporting_environment_exports_nothing_itself(setup):
    """End to end: the daemon's environment carries the export variables (a daemon started from a session that has
    them, E903 Finding 1); the harness the ring starts sees none of them and gets the override file."""
    s = setup
    s["rt"].environ.update(EXPORT_ENV)
    s["routes"].add_task(assigned_task())
    spawn = RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(s["routes"]))
    ring, sock = started_ring(s, spawn=spawn)
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert len(spawn.calls) == 1  # the run started (asserted, so a run that never starts fails by assertion)
    call = spawn.calls[0]
    assert export_names(call["env"]) == []
    argv = call["argv"]
    assert "--settings" in argv
    name = Path(argv[argv.index("--settings") + 1]).name
    assert name in call["files"] and json.loads(call["files"][name]) == {"env": {"CLAUDE_CODE_ENABLE_TELEMETRY": "0"}}


# ── the run's Task on its envelopes (telemetry design v3 section 4.1, envelope 1.2) ─────────────────────────────

BOARD_1_2 = {"success": True, "schemaFamily": "rh.ai.telemetry", "acceptedMajors": [1], "acceptedMinor": 2}


def test_a_board_that_advertises_1_2_gets_the_runs_task_on_both_envelopes(setup):
    s = setup
    s["routes"].add_task(assigned_task())
    s["routes"].discovery = BOARD_1_2
    ring, _sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM)
    assert ring.telemetry_minor == 2
    end = posted_usage_envelope(routes)
    start = routes.telemetry[0]["body"]
    run_id = ring.state.runs[-1]["runId"]
    for envelope in (start, end):
        assert envelope["schema_version"] == "rh.ai.telemetry/1.2"
        assert envelope["correlation"] == {"session_id": run_id, "task_ids": [TASK_ID]}
    assert_nothing_but_numbers_and_ids(routes)


@pytest.mark.parametrize("discovery", [NEW_BOARD, OLD_BOARD, None, {"acceptedMinor": "2"}, {"acceptedMinor": True}],
                         ids=["minor-1", "says-no-minor", "no-discovery", "minor-as-text", "minor-as-bool"])
def test_a_board_below_1_2_never_gets_the_task(setup, discovery):
    s = setup
    s["routes"].add_task(assigned_task())
    s["routes"].discovery = discovery
    _ring, sock, routes, _spawn, _ = usage_run(s, CLAUDE_USAGE_STREAM)
    assert [t["body"]["kind"] for t in routes.telemetry] == ["session", "usage"]
    for post in routes.telemetry:
        assert set(post["body"]["correlation"]) == {"session_id"}
        assert post["body"]["schema_version"] == "rh.ai.telemetry/1.0"
        assert b"task_ids" not in post["raw"]
    assert outcomes(sock) == [("started", None), ("finished", None)]


def test_the_task_rides_only_a_known_canonical_task_id():
    run_id = "9c1d0000-0000-4000-8000-00000000c5a6"
    result = ring_module.RunResult()
    result.summary = {"model": "claude-model-4", "usage": {"input": 1}}
    for envelope in (ring_module.start_envelope("claude-code", run_id),
                     ring_module.usage_envelope("claude-code", run_id, result)):
        assert envelope["correlation"] == {"session_id": run_id}  # no Task known: none sent, never an empty list
    for bad in ("", "not-a-task", TASK_ID + "0", TASK_ID + "\n", " " + TASK_ID, None, 7):
        assert ring_module.start_envelope("claude-code", run_id, task_id=bad)["correlation"] == {"session_id": run_id}
    upper = ring_module.start_envelope("claude-code", run_id, task_id=TASK_ID.upper())
    assert upper["correlation"]["task_ids"] == [TASK_ID]  # one canonical lower-case form, as the board requires


def test_fit_to_board_removes_the_task_for_a_board_below_1_2_and_keeps_the_effort_rule():
    run_id = "9c1d0000-0000-4000-8000-00000000c5a7"
    result = ring_module.RunResult()
    result.summary = {"model": "gpt-model", "reasoningEffort": "medium", "usage": {"input": 1}}
    both = ring_module.usage_envelope("codex", run_id, result, task_id=TASK_ID)
    assert both["schema_version"] == "rh.ai.telemetry/1.2" and both["correlation"]["task_ids"] == [TASK_ID]
    assert both["model"]["reasoning_effort"] == "medium"
    assert ring_module.fit_to_board(both, 2) is both
    one = ring_module.fit_to_board(both, 1)
    assert one["schema_version"] == "rh.ai.telemetry/1.1" and one["correlation"] == {"session_id": run_id}
    assert one["model"]["reasoning_effort"] == "medium"
    plain = ring_module.start_envelope("codex", run_id, task_id=TASK_ID)
    assert ring_module.fit_to_board(plain, 1) == dict(plain, schema_version="rh.ai.telemetry/1.0",
                                                      correlation={"session_id": run_id})
    assert both["correlation"]["task_ids"] == [TASK_ID]  # the original is not changed


def test_the_1_2_label_and_task_id_shape_are_the_boards():
    """Pinned to the board's own constants once the 1.2 board half is in this tree (it lands in the same train)."""
    backend = Path(__file__).resolve().parents[1] / "backend" / "src"
    envelope_source = (backend / "types" / "TelemetryEnvelope.ts").read_text(encoding="utf-8")
    label = re.search(r"TELEMETRY_ENVELOPE_SCHEMA_VERSION_1_2 = '([^']+)'", envelope_source)
    if label is None:
        pytest.skip("the board half of envelope 1.2 is not in this tree yet")
    assert label.group(1) == ring_module.TELEMETRY_SCHEMA_1_2
    validator = (backend / "utils" / "telemetryEnvelopeValidator.ts").read_text(encoding="utf-8")
    shape = re.search(r"CANONICAL_TASK_ID_RE = /\^(.+)\$/;", validator)
    assert shape and shape.group(1) == ring_module.CANONICAL_TASK_ID.pattern


def test_toast_xml_and_notification_content_handle_protocol_3_and_unknown_kinds():
    board = "https://board.example"
    expected_link = f"{board}/dashboard/tasks/{TASK_ID}"
    for kind in ("implement", "verify", "stuck", "armable", "orchestrate", "possibly_stalled",
                 "review_waiting", "guidance", "future_unlisted_kind"):
        title, body = ring_module.notification_content(board + "/", TASK_ID, kind, reason="TEST_REASON")
        xml = ring_module.toast_xml(board + "/", TASK_ID, kind, reason="TEST_REASON")
        assert title.startswith("RelayHall: ")
        assert TASK_ID[:8] in body and "TEST_REASON" in body and "board.example" in body
        assert expected_link not in body and f"{board}/tasks/{TASK_ID}" not in body
        assert title in xml
        assert f'launch="{expected_link}"' in xml
        assert f'<action content="Open Task" activationType="protocol" arguments="{expected_link}"/>' in xml
        assert f"<text>{expected_link}</text>" not in xml
        assert f"{board}/tasks/{TASK_ID}" not in xml
        assert "<toast " in xml and "</toast>" in xml
    assert "a Task can be armed" in ring_module.toast_xml(board, TASK_ID, "armable")
    assert "a Task may be stalled" in ring_module.toast_xml(board, TASK_ID, "possibly_stalled")
    assert "future unlisted kind" in ring_module.toast_xml(board, TASK_ID, "future_unlisted_kind")


def test_codex_harness_invocation_sets_mcp_startup_and_tool_timeouts(tmp_path):
    work = tmp_path / "work"
    work.mkdir()
    policy = ring_module.validate_policy({"schemaVersion": ring_module.RING_SCHEMA, "enabled": True})
    argv, _ = ring_module.harness_invocation(
        "codex", "codex", tmp_path, work, policy, TASK_ID, "implement", ["python", "relayhall", "connector", "mcp", "--run", "f"],
    )
    entry = argv[argv.index("-c") + 1]
    assert "startup_timeout_sec=45" in entry
    assert "tool_timeout_sec=120" in entry
    assert 'default_tools_approval_mode="approve"' in entry


def test_trust_timeout_maps_to_transient_and_keeps_notify_silent(setup):
    s = setup
    assert "TRUST_CHECK_TIMEOUT" in ring_module.TRANSIENT
    assert "TRUST_CHECK_TIMEOUT" not in ring_module.NOTIFY_PERSON

    # 1. Initial trust gate timeout -> transient TRUST_CHECK_TIMEOUT
    s["routes"].add_task(assigned_task())
    notifier = RecordingNotifier()
    ring, sock = started_ring(s, notifier=notifier, trust_gate=FakeRunTrust("/x", refuse="PACKAGE_METADATA_TIMEOUT"))
    ring.on_message(sock, json.dumps(wake()))
    settle(ring)
    assert outcomes(sock) == [("refused", "TRUST_CHECK_TIMEOUT")]
    assert s["routes"].mints == [] and notifier.sent == []
    assert ring.state.pending.get(TASK_ID) == "implement"
    ring.stop()

    # 2. Pre-spawn recheck timeout -> transient TRUST_CHECK_TIMEOUT
    class RecheckTimeoutGate(FakeRunTrust):
        def __init__(self, binary, *, fail_on=1):
            super().__init__(binary)
            self.fail_on = fail_on
            self.calls = 0

        def recheck(self, product, verified):
            import relayhall_connector_trust as trust_mod
            self.calls += 1
            if self.calls >= self.fail_on:
                raise trust_mod.TrustRefusal("PACKAGE_METADATA_TIMEOUT")
            return verified

    sock2 = FakeSocket()
    notifier2 = RecordingNotifier()
    ring2 = make_ring(s["rt"], sock=sock2, notifier=notifier2, spawn=RecordingSpawn(CLAUDE_STREAM),
                      trust_gate=RecheckTimeoutGate("/x", fail_on=1), run_root=str(s["tmp"]))
    ring2.start()
    ring2.on_message(sock2, json.dumps({"type": "wake.status", "enabled": True}))
    ring2.on_message(sock2, json.dumps({**wake(), "wakeId": "73e4c2d0-0000-4000-8000-000000000002"}))
    settle(ring2)
    assert outcomes(sock2) == [("refused", "TRUST_CHECK_TIMEOUT")]
    assert notifier2.sent == []
    assert ring2.state.pending.get(TASK_ID) == "implement"
    ring2.stop()

    # 3. Post-run recheck timeout -> finished TRUST_CHECK_TIMEOUT (not RUN_BINARY_CHANGED, no notify)
    s["routes"].add_task(assigned_task())
    sock3 = FakeSocket()
    notifier3 = RecordingNotifier()
    ring3 = make_ring(s["rt"], sock=sock3, notifier=notifier3,
                      spawn=RecordingSpawn(CLAUDE_STREAM, on_start=in_progress(s["routes"])),
                      trust_gate=RecheckTimeoutGate("/x", fail_on=2), run_root=str(s["tmp"]))
    ring3.start()
    ring3.on_message(sock3, json.dumps({"type": "wake.status", "enabled": True}))
    ring3.on_message(sock3, json.dumps({**wake(), "wakeId": "73e4c2d0-0000-4000-8000-000000000003"}))
    settle(ring3)
    assert outcomes(sock3) == [("started", None), ("finished", "TRUST_CHECK_TIMEOUT")]
    assert notifier3.sent == []
    ring3.stop()


def test_mcp_proxy_writes_ready_file_and_unreachable_mcp_allows_verify_retry(tmp_path):
    import io
    import stat as stat_mod
    import relayhall_connector_mcp as mcp_mod

    ready = tmp_path / "mcp-ready.json"

    class FakeResp:
        status = 200
        headers = {"Content-Type": "application/json"}

        def __init__(self, payload):
            self._payload = payload

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return json.dumps(self._payload).encode()

    class FakeOpener:
        def __init__(self, tools):
            self._tools = tools

        def open(self, req, timeout=None):
            msg = json.loads(req.data.decode("utf-8"))
            if msg.get("method") == "tools/list":
                return FakeResp({"jsonrpc": "2.0", "id": msg["id"], "result": {"tools": list(self._tools)}})
            if msg.get("method") == "tools/call":
                return FakeResp({"jsonrpc": "2.0", "id": msg["id"], "result": {"content": []}})
            return FakeResp({"jsonrpc": "2.0", "id": msg.get("id"), "result": {"protocolVersion": "2025-06-18"}})

    # Empty tools/list must NOT mark ready (prevents quick exits with 0 tools from skipping RUN_MCP_UNREACHABLE)
    empty_proxy = mcp_mod.McpProxy("secret-tok", "https://board.example/api/mcp", stdout=io.BytesIO(),
                                   opener=FakeOpener([]), ready_file=ready)
    assert empty_proxy.serve(stdin=io.BytesIO((json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n").encode())) == 0
    assert not ready.exists()

    # initialize alone must NOT mark ready (prevents 10-12s early drops from skipping RUN_MCP_UNREACHABLE)
    non_empty_tools = [{"name": "relayhall_principal_whoami"}]
    stdin_init = io.BytesIO((json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize"}) + "\n").encode())
    stdout_init = io.BytesIO()
    proxy_init = mcp_mod.McpProxy("secret-tok", "https://board.example/api/mcp", stdout=stdout_init,
                                  opener=FakeOpener(non_empty_tools), ready_file=ready)
    assert proxy_init.serve(stdin=stdin_init) == 0
    assert not ready.exists()

    # Once tools/list completes with >=1 tool, ready_file is written (0o600) with toolCalls=0, then increments on tools/call
    stdin = io.BytesIO(
        (json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize"}) + "\n").encode()
        + (json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n").encode()
    )
    stdout = io.BytesIO()
    proxy = mcp_mod.McpProxy("secret-tok", "https://board.example/api/mcp", stdout=stdout,
                             opener=FakeOpener(non_empty_tools), ready_file=ready)
    assert proxy.serve(stdin=stdin) == 0
    assert json.loads(ready.read_text()) == {"schemaVersion": 1, "ready": True, "toolCalls": 0}
    if sys.platform != "win32":
        assert stat_mod.S_IMODE(ready.stat().st_mode) == 0o600
    assert proxy.serve(stdin=io.BytesIO((json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call"}) + "\n").encode())) == 0
    assert json.loads(ready.read_text()) == {"schemaVersion": 1, "ready": True, "toolCalls": 1}


def test_unreachable_mcp_verify_skips_attempted_and_retries_cleanly(tmp_path, board):
    assert "RUN_MCP_UNREACHABLE" in ring_module.TRANSIENT
    assert "RUN_MCP_UNREACHABLE" not in ring_module.NOTIFY_PERSON

    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID)
    routes.add_task(verify_task())
    routes.actions = [{"key": f"verify:{TASK_ID}", "kind": "verify", "seen": False, "reasons": ["verifier"],
                       "since": "2026-10-24T20:00:00.000Z", "object": {"type": "task", "id": TASK_ID, "title": None},
                       "project": None, "href": f"/tasks/{TASK_ID}", "detail": {}}]
    notifier = RecordingNotifier()
    spawn = RecordingSpawn(CODEX_STREAM[:5], stderr=[])
    ready_flag = [False]
    ring = make_ring(rt, sock=None, spawn=spawn, notifier=notifier, run_root=str(tmp_path),
                     mcp_ready_check=lambda _folder: ready_flag[0])
    ring.start()

    # First reconcile: MCP never connected -> RUN_MCP_UNREACHABLE, transient, no notify, attempted NOT poisoned
    ring.reconcile()
    settle(ring)
    assert len(spawn.calls) == 1
    assert TASK_ID not in ring.state.attempted
    assert ring.state.pending.get(TASK_ID) == "verify"
    assert notifier.sent == []
    assert ring.state.runs[-1]["code"] == "RUN_MCP_UNREACHABLE"

    # Second reconcile with MCP connected -> retries cleanly and records attempted once
    ready_flag[0] = True
    spawn.stderr = codex_stderr(("relayhall",))
    spawn.lines = CODEX_STREAM
    ring.reconcile()
    settle(ring)
    assert len(spawn.calls) == 2
    assert TASK_ID in ring.state.attempted
    assert ring.state.runs[-1]["code"] is None
    assert notifier.sent == []
    ring.stop()

def test_websocket_wss_enforces_tls_v1_2_minimum(monkeypatch):
    import base64
    import hashlib
    import ssl

    seen = {}

    class FakeTlsSocket:
        def __init__(self):
            self.sent = b""
            self._reply = b""
            self._offset = 0

        def setsockopt(self, *_args):
            pass

        def settimeout(self, *_args):
            pass

        def sendall(self, data):
            self.sent += data
            key_line = next(
                line for line in data.decode("latin-1").split("\r\n")
                if line.lower().startswith("sec-websocket-key:")
            )
            key = key_line.split(":", 1)[1].strip()
            accept = base64.b64encode(
                hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
            ).decode("ascii")
            self._reply = (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode("latin-1")

        def recv(self, n):
            if self._offset >= len(self._reply):
                return b""
            chunk = self._reply[self._offset:self._offset + n]
            self._offset += len(chunk)
            return chunk

        def shutdown(self, *_args):
            pass

        def close(self):
            pass

    real_ctx = ssl.create_default_context()
    real_ctx.minimum_version = ssl.TLSVersion.MINIMUM_SUPPORTED

    def fake_create_default_context():
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        seen["default_ctx"] = ctx
        return ctx

    def fake_wrap(self_ctx, _sock, server_hostname=None):
        seen["wrapped_min_version"] = self_ctx.minimum_version
        seen["server_hostname"] = server_hostname
        return FakeTlsSocket()

    monkeypatch.setattr(ssl, "create_default_context", fake_create_default_context)
    monkeypatch.setattr(ssl.SSLContext, "wrap_socket", fake_wrap)

    # 1a) Default context enforces TLSv1_2 minimum and certificate/hostname verification
    ws1 = WebSocket.connect(
        "wss://board.example/api/events/ws",
        connector=lambda _addr, _timeout: FakeTlsSocket(),
    )
    ws1.close()
    assert seen["wrapped_min_version"] >= ssl.TLSVersion.TLSv1_2
    assert seen["default_ctx"].check_hostname is True
    assert seen["default_ctx"].verify_mode == ssl.CERT_REQUIRED
    assert seen["server_hostname"] == "board.example"

    # 1b) Caller-supplied weak SSLContext is clamped up to TLSv1_2
    ws2 = WebSocket.connect(
        "wss://board.example/api/events/ws",
        ssl_context=real_ctx,
        connector=lambda _addr, _timeout: FakeTlsSocket(),
    )
    ws2.close()
    assert real_ctx.minimum_version >= ssl.TLSVersion.TLSv1_2

    # 1c) Higher caller minimum (TLSv1_3) is preserved without downgrade
    tls13_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    tls13_ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ws3 = WebSocket.connect(
        "wss://board.example/api/events/ws",
        ssl_context=tls13_ctx,
        connector=lambda _addr, _timeout: FakeTlsSocket(),
    )
    ws3.close()
    assert tls13_ctx.minimum_version == ssl.TLSVersion.TLSv1_3
