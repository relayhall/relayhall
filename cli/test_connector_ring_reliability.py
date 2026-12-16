"""Reliability tests for connector ring VERIFY_ALREADY_ATTEMPTED deduplication,
runs_gate capacity wakeup, and concurrent spawn stagger.

Kept separate from connector-ring-mutations.py's exact-set SUITES so mutation
drills asserting `{VERIFY_ONCE}` and `{NOTIFY_ONCE, VERIFY_ONCE}` stay isolated.
"""
import json
import threading
import time

import pytest

import relayhall_connector_ring as ring_module
from connector_testkit import (CLAUDE_STREAM, CODEX_STREAM, HANDLE, OTHER_SERVICE, PRINCIPAL_ID,
                               SERVICE_ID, TASK_ID, FakeSocket, RecordingNotifier, RecordingSpawn, RingRoutes,
                               StubBoard, assigned_task, codex_stderr, install_for_ring, make_ring, wait_for,
                               write_ring_policy)

OTHER_TASK = "99999999-9999-4999-8999-999999999999"


@pytest.fixture
def board():
    with StubBoard() as stub:
        yield stub


def test_verify_already_attempted_notifies_once_per_attempt_even_if_since_shifts(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID)
    verify_task = assigned_task(status="review", service=OTHER_SERVICE,
                                owner="0aaa0000-0000-4000-8000-00000000000a",
                                verifier=PRINCIPAL_ID, mode="service")
    routes.add_task(verify_task)
    routes.actions = [{"key": f"verify:{TASK_ID}", "kind": "verify", "seen": False, "reasons": ["verifier"],
                       "since": "2026-10-24T20:00:00.000Z", "object": {"type": "task", "id": TASK_ID, "title": None},
                       "project": None, "href": f"/tasks/{TASK_ID}", "detail": {}}]
    notifier = RecordingNotifier()
    spawn = RecordingSpawn(CODEX_STREAM, stderr=codex_stderr(("relayhall",)))
    ring = make_ring(rt, sock=None, spawn=spawn, notifier=notifier, run_root=str(tmp_path),
                     mcp_ready_check=lambda _folder: True)
    ring.start()

    # Initial verify attempt leaves the task in review and records `attempted`
    ring.reconcile()
    assert wait_for(ring.idle), ring.events
    assert len(spawn.calls) == 1
    assert TASK_ID in ring.state.attempted
    assert ring.state.runs[-1]["code"] is None
    assert notifier.sent == []

    # Repeated reconciles notify VERIFY_ALREADY_ATTEMPTED at most once per attempted run, even if `since` shifts
    for offset_min in ("00", "01", "02"):
        routes.actions[0]["since"] = f"2026-10-24T20:{offset_min}:00.000Z"
        ring.reconcile()
        assert wait_for(ring.idle), ring.events
    assert notifier.sent == [{"taskId": TASK_ID, "kind": "verify", "reason": "VERIFY_ALREADY_ATTEMPTED"}]
    ring.stop()


def test_serve_wakes_pending_immediately_when_runs_gate_releases(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="claude-code")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID, maxConcurrentRuns=1)
    routes.add_task(assigned_task(TASK_ID))
    gate = threading.Event()

    class FirstTaskBlockedSpawn:
        def __init__(self):
            self.calls = []

        def __call__(self, argv, env, cwd=None, **_kwargs):
            self.calls.append(argv)
            if len(self.calls) == 1:
                gate.wait(timeout=10)
            return RecordingSpawn(CLAUDE_STREAM)(argv, env, cwd=cwd, **_kwargs)

    sock = FakeSocket()
    ring = make_ring(rt, sock=sock, spawn=FirstTaskBlockedSpawn(), run_root=str(tmp_path),
                     reconcile_seconds=300, contact_seconds=300, mcp_ready_check=lambda _f: True)
    ring.state.update(lambda s: setattr(s, "cursor", "1"))
    t = threading.Thread(target=lambda: ring.serve(), daemon=True)
    t.start()
    try:
        assert wait_for(lambda: ring.socket is sock)
        sock.push({"type": "wake.status", "enabled": True})
        sock.push({
            "type": "wake", "wakeId": "11110000-0000-4000-8000-000000000001",
            "taskId": TASK_ID, "kind": "implement", "cursor": "2", "attempt": 1,
        })
        assert wait_for(lambda: any(tid == TASK_ID for _k, tid in ring.running))
        routes.add_task(assigned_task(OTHER_TASK))
        sock.push({
            "type": "wake", "wakeId": "11110000-0000-4000-8000-000000000002",
            "taskId": OTHER_TASK, "kind": "implement", "cursor": "3", "attempt": 1,
        })
        assert wait_for(lambda: OTHER_TASK in ring.state.pending)
        released_at = time.monotonic()
        gate.set()
        assert wait_for(lambda: len(routes.mints) == 2 and not ring.state.pending, seconds=5.0)
        elapsed = time.monotonic() - released_at
        assert elapsed < 4.5
    finally:
        gate.set()
        ring.stop()
        t.join(timeout=5)


def test_max_concurrent_runs_applies_spawn_stagger(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="claude-code")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID, maxConcurrentRuns=2)
    routes.add_task(assigned_task(TASK_ID))
    routes.add_task(assigned_task(OTHER_TASK))
    sleep_calls = []
    ring = make_ring(rt, sock=None, spawn=RecordingSpawn(CLAUDE_STREAM), run_root=str(tmp_path),
                     sleep=lambda s: (sleep_calls.append(s), time.sleep(min(s, 0.01))),
                     spawn_stagger_seconds=0.25, mcp_ready_check=lambda _f: True)
    ring.start()
    try:
        ring.submit(ring_module.Candidate("implement", TASK_ID, source="wake",
                                          wake_id="22220000-0000-4000-8000-000000000001"))
        ring.submit(ring_module.Candidate("implement", OTHER_TASK, source="wake",
                                          wake_id="22220000-0000-4000-8000-000000000002"))
        assert wait_for(lambda: len(routes.mints) == 2 and ring.idle())
        assert any(0 < s <= 0.25 for s in sleep_calls)
    finally:
        ring.stop()


def test_verify_zero_tool_calls_with_ready_file_retries_as_mcp_unreachable(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID)
    verify_task = assigned_task(status="review", service=OTHER_SERVICE,
                                owner="0aaa0000-0000-4000-8000-00000000000a",
                                verifier=PRINCIPAL_ID, mode="service")
    routes.add_task(verify_task)
    routes.actions = [{"key": f"verify:{TASK_ID}", "kind": "verify", "seen": False, "reasons": ["verifier"],
                       "since": "2026-10-24T20:00:00.000Z", "object": {"type": "task", "id": TASK_ID, "title": None},
                       "project": None, "href": f"/tasks/{TASK_ID}", "detail": {}}]
    notifier = RecordingNotifier()
    spawn = RecordingSpawn(CODEX_STREAM, stderr=codex_stderr(("relayhall",)))
    tool_calls_mode = [0]

    def probe_ready(folder):
        (folder / "mcp-ready.json").write_text(
            json.dumps({"schemaVersion": 1, "ready": True, "toolCalls": tool_calls_mode[0]}),
            encoding="utf-8",
        )
        return True

    ring = make_ring(rt, sock=None, spawn=spawn, notifier=notifier, run_root=str(tmp_path),
                     mcp_ready_check=probe_ready)
    ring.start()
    try:
        # Clean exit 0 with ready=True but 0 MCP tools/call invocations -> RUN_MCP_UNREACHABLE (pending, NOT attempted)
        ring.reconcile()
        assert wait_for(ring.idle), ring.events
        assert len(spawn.calls) == 1
        assert ring.state.runs[-1]["code"] == "RUN_MCP_UNREACHABLE"
        assert TASK_ID not in ring.state.attempted
        assert ring.state.pending.get(TASK_ID) == "verify"
        assert notifier.sent == []

        # Next reconcile where tools/call >= 1 succeeds cleanly and records attempted
        tool_calls_mode[0] = 2
        ring.reconcile()
        assert wait_for(ring.idle), ring.events
        assert len(spawn.calls) == 2
        assert ring.state.runs[-1]["code"] is None
        assert TASK_ID in ring.state.attempted
        assert TASK_ID not in ring.state.pending
    finally:
        ring.stop()


def test_reconcile_does_not_starve_unattempted_actions_past_pull_per_pass_limit(tmp_path, board):
    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID, notify=True)

    stale_ids = [f"10000000-0000-4000-8000-{i:012x}" for i in range(55)]
    fresh_id = "20000000-0000-4000-8000-000000000055"
    for tid in stale_ids + [fresh_id]:
        routes.add_task(assigned_task(task_id=tid, status="review", service=OTHER_SERVICE,
                                      owner="0aaa0000-0000-4000-8000-00000000000a",
                                      verifier=PRINCIPAL_ID, mode="service"))

    since_old = "2026-10-24T20:00:00.000Z"
    attempted_ts = "2026-10-25T10:00:00.000Z"
    routes.actions = [
        {"key": f"verify:{tid}", "kind": "verify", "seen": False, "reasons": ["verifier"],
         "since": since_old, "object": {"type": "task", "id": tid, "title": None},
         "project": None, "href": f"/tasks/{tid}", "detail": {}}
        for tid in stale_ids + [fresh_id]
    ]

    notifier = RecordingNotifier()
    spawn = RecordingSpawn(CODEX_STREAM, stderr=codex_stderr(("relayhall",)))
    ring = make_ring(rt, sock=None, spawn=spawn, notifier=notifier, run_root=str(tmp_path),
                     mcp_ready_check=lambda _f: True)

    def seed_settled(s):
        for tid in stale_ids:
            s.attempted[tid] = attempted_ts
            s.notified[f"verify:{tid}:VERIFY_ALREADY_ATTEMPTED:attempted:{attempted_ts}"] = attempted_ts
            s.notified[f"verify:{tid}:VERIFY_ALREADY_ATTEMPTED"] = since_old
            s.reported[f"verify:{tid}"] = "refused:VERIFY_ALREADY_ATTEMPTED"

    ring.state.update(seed_settled)
    ring.start()
    try:
        # 55 settled VERIFY_ALREADY_ATTEMPTED items (> PULL_PER_PASS=50) must NEVER starve item #56 (fresh_id)
        ring.reconcile()
        assert wait_for(ring.idle), ring.events
        assert len(spawn.calls) == 1
        assert fresh_id in ring.state.attempted
        assert [r["taskId"] for r in ring.state.runs] == [fresh_id]

        # Now test re-verification when a previously attempted task gets updatedAt > attempted
        routes.tasks[stale_ids[0]]["updatedAt"] = "2026-10-26T00:00:00.000Z"
        ring.submit(ring_module.Candidate("verify", stale_ids[0], source="actions", since=since_old))
        assert wait_for(ring.idle), ring.events
        assert len(spawn.calls) == 2
        assert ring.state.runs[-1]["taskId"] == stale_ids[0]

        # And when a task re-enters review (new since > attempted), reconcile() pulls and re-verifies it
        routes.actions[1]["since"] = "2026-10-27T00:00:00.000Z"
        ring.reconcile()
        assert wait_for(ring.idle), ring.events
        assert len(spawn.calls) == 3
        assert ring.state.runs[-1]["taskId"] == stale_ids[1]
    finally:
        ring.stop()


def test_owned_child_codex_verify_list_only_zero_tool_calls_is_transient(tmp_path, board):
    """End-to-end OwnedChild + McpProxy: tools/list only (0 tools/call) on verify -> RUN_MCP_UNREACHABLE, retryable."""
    import sys as _sys
    from pathlib import Path
    import relayhall_connector as connector

    routes = RingRoutes(board)
    rt = install_for_ring(tmp_path, board, harness="codex")
    workdir = tmp_path / "work"
    workdir.mkdir()
    write_ring_policy(rt, HANDLE, workdir, serviceId=SERVICE_ID)
    verify_task = assigned_task(status="review", service=OTHER_SERVICE,
                                owner="0aaa0000-0000-4000-8000-00000000000a",
                                verifier=PRINCIPAL_ID, mode="service")
    routes.add_task(verify_task)
    routes.actions = [{"key": f"verify:{TASK_ID}", "kind": "verify", "seen": False, "reasons": ["verifier"],
                       "since": "2026-10-24T20:00:00.000Z", "object": {"type": "task", "id": TASK_ID, "title": None},
                       "project": None, "href": f"/tasks/{TASK_ID}", "detail": {}}]

    mode_file = tmp_path / "call-mode.txt"
    mode_file.write_text("list-only", encoding="utf-8")
    fake_codex = tmp_path / "fake_codex.py"
    fake_codex.write_text(
        "\n".join([
            "import json, os, re, subprocess, sys",
            "from pathlib import Path",
            "args = sys.argv[1:]",
            "if '--help' in args:",
            "    print('codex exec --ignore-user-config')",
            "    sys.exit(0)",
            "cfg = next(a for a in args if a.startswith('mcp_servers.relayhall='))",
            "m_cmd = re.search(r'command=\"([^\"]+)\"', cfg)",
            "m_args = re.search(r'args=\\[(.*?)\\],startup_timeout_sec', cfg)",
            "cmd = m_cmd.group(1)",
            "pargs = json.loads('[' + m_args.group(1) + ']')",
            "reqs = [",
            "    {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'codex', 'version': '1'}}},",
            "    {'jsonrpc': '2.0', 'method': 'notifications/initialized'},",
            "    {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'},",
            "]",
            f"if Path({str(mode_file)!r}).read_text(encoding='utf-8').strip() == 'with-call':",
            "    reqs.append({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {'name': 'relayhall_principal_whoami', 'arguments': {}}})",
            "proc = subprocess.Popen([cmd, *pargs], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)",
            "out, err = proc.communicate('\\n'.join(json.dumps(r) for r in reqs) + '\\n', timeout=20)",
            "assert proc.returncode == 0, err",
            "sys.stderr.write('2026-10-24T20:00:00Z INFO codex_otel.log_only: event.name=\"codex.conversation_starts\" model=\"gpt-5.4\" mcp_servers=\"relayhall\"\\n')",
            "sys.stderr.flush()",
            "sys.stdout.write(json.dumps({'type': 'turn.completed', 'usage': {'input_tokens': 10, 'output_tokens': 5}}) + '\\n')",
            "sys.stdout.flush()",
        ]),
        encoding="utf-8",
    )
    from connector_testkit import FakeRunTrust

    wrapper = tmp_path / "fake-codex"
    wrapper.write_text(f"#!{_sys.executable}\nimport runpy, sys\nrunpy.run_path({str(fake_codex)!r}, run_name='__main__')\n", encoding="utf-8")
    wrapper.chmod(0o755)

    (tmp_path / "runs").mkdir()
    ring = make_ring(
        rt, sock=None, spawn=ring_module.OwnedChild, run_root=str(tmp_path / "runs"),
        notifier=RecordingNotifier(),
        trust_gate=FakeRunTrust(str(wrapper)),
    )
    ring.python = _sys.executable
    ring.isolation_probe = lambda b, e: True
    ring.mcp_ready_check = None
    ring.start()
    try:
        # 1) Codex runs tools/list only (mcp-ready.json written with toolCalls=0) and exits 0 -> RUN_MCP_UNREACHABLE
        ring.reconcile()
        assert wait_for(ring.idle), ring.events
        assert ring.state.runs, ring.events
        assert ring.state.runs[-1]["code"] == "RUN_MCP_UNREACHABLE"
        assert ring.state.runs[-1]["mcpToolCalls"] == 0
        assert ring.state.runs[-1]["mcpDiag"] == "zero_tool_calls"
        assert any(e.get("what") == "run.mcp_unreachable" and e.get("reason") == "zero_tool_calls" for e in ring.events)
        assert TASK_ID not in ring.state.attempted
        assert ring.state.pending.get(TASK_ID) == "verify"

        # 2) Codex performs tools/call (toolCalls=1) -> clean verify finish and attempted recorded
        mode_file.write_text("with-call", encoding="utf-8")
        ring.reconcile()
        assert wait_for(ring.idle), ring.events
        assert ring.state.runs[-1]["code"] is None
        assert TASK_ID in ring.state.attempted
        assert TASK_ID not in ring.state.pending
    finally:
        ring.stop()
