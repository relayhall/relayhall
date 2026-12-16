"""Tests for Q3b historical telemetry backfill importers (Claude Code 1fa0fd4b & Codex 4b5f4bcb)."""

import importlib.util
import json
import sys
import uuid
from importlib.machinery import SourceFileLoader
from pathlib import Path

import pytest

CLI_DIR = Path(__file__).resolve().parent
if str(CLI_DIR) not in sys.path:
    sys.path.insert(0, str(CLI_DIR))

import relayhall_telemetry_backfill as bf  # noqa: E402

CLI_PATH = CLI_DIR / "relayhall"
_loader = SourceFileLoader("backfill_cli_main", str(CLI_PATH))
_spec = importlib.util.spec_from_loader(_loader.name, _loader)
cli_main = importlib.util.module_from_spec(_spec)
_loader.exec_module(cli_main)

MARKERS = [
    "SECRET-PROMPT-MARKER",
    "SECRET-THINKING-MARKER",
    "SECRET-TOOL-ARGS-MARKER",
    "SECRET-STDOUT-MARKER",
    "/home/alice/private-repo",
]


def _write_jsonl(path: Path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [r if isinstance(r, str) else json.dumps(r) for r in rows]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def test_claude_code_coalesces_message_blocks_and_strips_content(tmp_path):
    sid = "11111111-2222-4333-8444-555555555555"
    f = tmp_path / "projects" / "demo" / f"{sid}.jsonl"
    _write_jsonl(f, [
        {
            "type": "user",
            "sessionId": sid,
            "timestamp": "2026-10-10T08:00:00.000Z",
            "version": "2.1.246",
            "cwd": "/home/alice/private-repo",
            "message": {"role": "user", "content": "SECRET-PROMPT-MARKER"},
        },
        # Multi-block assistant streaming lines sharing the same message.id must count ONCE.
        {
            "type": "assistant",
            "sessionId": sid,
            "uuid": "u-1",
            "requestId": "req_abc1",
            "requestedModel": "claude-sonnet-4-6",
            "perTurnEffort": "high",
            "timestamp": "2026-10-10T08:00:05.000Z",
            "message": {
                "id": "msg_01",
                "model": "claude-sonnet-4-6-20260901",
                "stop_reason": None,
                "content": [{"type": "thinking", "thinking": "SECRET-THINKING-MARKER"}],
                "usage": {"input_tokens": 100, "output_tokens": 20, "cache_read_input_tokens": 500, "cache_creation_input_tokens": 50},
            },
        },
        {
            "type": "assistant",
            "sessionId": sid,
            "uuid": "u-2",
            "requestId": "req_abc1",
            "requestedModel": "claude-sonnet-4-6",
            "perTurnEffort": "high",
            "timestamp": "2026-10-10T08:00:06.000Z",
            "message": {
                "id": "msg_01",
                "model": "claude-sonnet-4-6-20260901",
                "stop_reason": "tool_use",
                "content": [{"type": "tool_use", "name": "Bash", "input": {"command": "SECRET-TOOL-ARGS-MARKER"}}],
                "usage": {
                    "input_tokens": 100,
                    "output_tokens": 45,
                    "cache_read_input_tokens": 500,
                    "cache_creation_input_tokens": 50,
                    "output_tokens_details": {"thinking_tokens": 15},
                },
            },
        },
        "{not valid json",
        {
            "type": "cost-state",
            "sessionId": sid,
            "totalCostUSD": 0.125,
            "modelUsage": {"claude-sonnet-4-6-20260901": {"costUSD": 0.125}},
        },
    ])

    events, ignored = bf.parse_claude_code_file(f)
    assert ignored == 1
    assert [e["kind"] for e in events] == ["session", "model_call", "usage", "session"]
    assert events[0]["phase"] == "started"
    assert events[0]["occurred_at"] == "2026-10-10T08:00:00Z"

    mc = events[1]
    assert mc["event_id"] == f"cc-hist:{sid}:msg:msg_01"
    assert mc["occurred_at"] == "2026-10-10T08:00:06Z"
    assert mc["source"] == {
        "product": "claude-code",
        "adapter": "claude-code-transcript",
        "adapter_version": "2.1.246",
        "mechanism": "pull",
    }
    assert mc["model"] == {
        "operation": "chat",
        "provider": "anthropic",
        "resolved": "claude-sonnet-4-6-20260901",
        "requested": "claude-sonnet-4-6",
        "reasoning_effort": "high",
    }
    assert mc["usage"] == {
        "requests": 1,
        "input_tokens": 100,
        "output_tokens": 45,
        "cached_read_tokens": 500,
        "cached_write_tokens": 50,
        "reasoning_tokens": 15,
    }
    assert events[2]["usage"] == {"cost": {"amount": "0.125", "currency": "USD", "basis": "estimated"}}
    assert events[3]["phase"] == "completed"
    assert events[3]["occurred_at"] == "2026-10-10T08:00:06Z"

    dumped = json.dumps(events)
    for marker in MARKERS:
        assert marker not in dumped


def test_codex_deduplicates_duplicate_token_count_and_computes_deltas(tmp_path):
    sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    f = tmp_path / "sessions" / "2026" / "10" / "11" / f"rollout-2026-10-11T09-00-00-{sid}.jsonl"
    _write_jsonl(f, [
        {
            "timestamp": "2026-10-11T09:00:00.000Z",
            "type": "session_meta",
            "payload": {"id": sid, "timestamp": "2026-10-11T09:00:00.000Z", "cli_version": "0.167.0", "model_provider": "openai", "cwd": "/home/alice/private-repo"},
        },
        {
            "timestamp": "2026-10-11T09:00:01.000Z",
            "type": "turn_context",
            "payload": {"model": "gpt-5.3-codex", "effort": "medium", "cwd": "/home/alice/private-repo"},
        },
        {
            "timestamp": "2026-10-11T09:00:02.000Z",
            "type": "event_msg",
            "payload": {"type": "user_message", "message": "SECRET-PROMPT-MARKER"},
        },
        # Turn 1 token_count + duplicate echo 200ms later
        {
            "timestamp": "2026-10-11T09:00:10.100Z",
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {"input_tokens": 4000, "cached_input_tokens": 3000, "output_tokens": 50, "reasoning_output_tokens": 10},
                    "last_token_usage": {"input_tokens": 4000, "cached_input_tokens": 3000, "output_tokens": 50, "reasoning_output_tokens": 10},
                },
            },
        },
        {
            "timestamp": "2026-10-11T09:00:10.300Z",
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {"input_tokens": 4000, "cached_input_tokens": 3000, "output_tokens": 50, "reasoning_output_tokens": 10},
                    "last_token_usage": {"input_tokens": 4000, "cached_input_tokens": 3000, "output_tokens": 50, "reasoning_output_tokens": 10},
                },
            },
        },
        # Turn 2 cumulative totals -> delta must be (500, 200, 70, 5)
        {
            "timestamp": "2026-10-11T09:00:25.000Z",
            "type": "event_msg",
            "payload": {
                "type": "token_count",
                "info": {
                    "total_token_usage": {"input_tokens": 4500, "cached_input_tokens": 3200, "output_tokens": 120, "reasoning_output_tokens": 15},
                    "last_token_usage": {"input_tokens": 500, "cached_input_tokens": 200, "output_tokens": 70, "reasoning_output_tokens": 5},
                },
            },
        },
        {
            "timestamp": "2026-10-11T09:00:25.200Z",
            "type": "response_item",
            "payload": {"type": "function_call_output", "output": "SECRET-STDOUT-MARKER"},
        },
    ])

    events, ignored = bf.parse_codex_file(f)
    assert ignored == 0
    assert [e["kind"] for e in events] == ["model_call", "model_call"]
    assert events[0]["event_id"] == f"codex-hist:{sid}:step:1"
    assert events[0]["occurred_at"] == "2026-10-11T09:00:10.100000Z"
    assert events[0]["usage"] == {
        "requests": 1,
        "input_tokens": 4000,
        "cached_read_tokens": 3000,
        "output_tokens": 50,
        "reasoning_tokens": 10,
    }
    assert events[1]["event_id"] == f"codex-hist:{sid}:step:2"
    assert events[1]["occurred_at"] == "2026-10-11T09:00:25Z"
    assert events[1]["usage"] == {
        "requests": 1,
        "input_tokens": 500,
        "cached_read_tokens": 200,
        "output_tokens": 70,
        "reasoning_tokens": 5,
    }
    assert events[1]["model"] == {
        "operation": "chat",
        "provider": "openai",
        "resolved": "gpt-5.3-codex",
        "reasoning_effort": "medium",
    }

    dumped = json.dumps(events)
    for marker in MARKERS:
        assert marker not in dumped


def test_run_backfill_dry_run_watermarks_and_idempotent_reset(tmp_path):
    claude_dir = tmp_path / "claude"
    codex_dir = tmp_path / "codex"
    wm = tmp_path / "wm.json"
    _write_jsonl(claude_dir / "projects" / "p1" / "11111111-1111-4111-8111-111111111111.jsonl", [
        {
            "type": "assistant",
            "sessionId": "11111111-1111-4111-8111-111111111111",
            "timestamp": "2026-10-01T12:00:00Z",
            "message": {"id": "m1", "model": "claude-sonnet-4-6", "usage": {"input_tokens": 10, "output_tokens": 5}},
        }
    ])
    _write_jsonl(codex_dir / "sessions" / "2026" / "10" / "02" / "rollout-22222222-2222-4222-8222-222222222222.jsonl", [
        {"timestamp": "2026-10-02T12:00:00Z", "type": "session_meta", "payload": {"id": "22222222-2222-4222-8222-222222222222"}},
        {"timestamp": "2026-10-02T12:00:05Z", "type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {"input_tokens": 20, "cached_input_tokens": 0, "output_tokens": 3, "reasoning_output_tokens": 0}}}},
    ])
    env = {"CLAUDE_CONFIG_DIR": str(claude_dir), "CODEX_HOME": str(codex_dir)}

    dry = bf.run_backfill(product="all", dry_run=True, watermark_path=wm, environ=env)
    assert dry["filesDiscovered"] == 2
    assert dry["eventsPrepared"] == 4
    assert dry["eventsAttempted"] == 0
    assert not wm.exists()

    target = _Destination()
    first = bf.run_backfill(product="all", watermark_path=wm, destination=target, sleep_fn=lambda _: None, environ=env)
    assert (first["batchesSent"], first["eventsAttempted"], first["accepted"]) == (2, 4, 4)
    assert wm.exists()
    assert str(claude_dir) not in wm.read_text(encoding="utf-8")
    assert target.actor not in wm.read_text(encoding="utf-8")

    full_recheck = bf.run_backfill(
        product="all", reset_watermarks=True, watermark_path=wm,
        destination=target, sleep_fn=lambda _: None, environ=env,
    )
    assert full_recheck["eventsPrepared"] == 4
    assert full_recheck["alreadyVerified"] == 4
    assert full_recheck["filesSkippedWatermark"] == 2
    assert full_recheck["eventsAttempted"] == 0
    assert full_recheck["accepted"] == 0
    assert len(target.posts) == 2


class _Destination:
    url = "https://fixture.invalid:443/api"
    actor = "11111111-2222-4333-8444-555555555555"
    owner = "22222222-3333-4444-8555-666666666666"
    registry = "55555555-2222-4333-8444-555555555555"
    descriptor_version = 1
    content_hash = "1" * 64

    def __init__(self):
        self.posts = []

    def verify(self, plan):
        return bf.BackfillBinding(self.actor, self.owner, self.registry, self.descriptor_version, self.content_hash)

    def post(self, body):
        self.posts.append(body)
        return self.exchange(body)

    def exchange(self, body, *, refused=0, duplicates=0, reverse=False, wrong_owner=False):
        count = len(body.splitlines())
        actor = self.owner if wrong_owner else self.actor
        results = [
            {"index": index, "accepted": True, "duplicate": False,
             "eventId": str(uuid.uuid4()), "rawRef": f"rhraw/1:{actor}:{uuid.uuid4().hex:0>64}"}
            for index in range(count)
        ]
        for i in range(refused):
            results[i] = {"index": i, "accepted": False, "code": "TEST_REFUSAL"}
        for row in results[refused:refused + duplicates]:
            row.update(duplicate=True, eventId=None, rawRef=None)
        if reverse:
            results.reverse()
        response = json.dumps({"success": True, "accepted": count-refused-duplicates,
                               "received": count, "duplicates": duplicates,
                               "refused": refused, "results": results}).encode()
        return bf.BackfillExchange(bf._digest(body), 200, response, bf._digest(response))


def test_cli_telemetry_backfill_dispatch_dry_run(tmp_path, monkeypatch, capsys):
    f = tmp_path / "sess.jsonl"
    _write_jsonl(f, [
        {
            "type": "assistant",
            "sessionId": "33333333-3333-4333-8333-333333333333",
            "timestamp": "2026-10-05T15:00:00Z",
            "message": {"id": "m9", "model": "claude-sonnet-4-6", "usage": {"input_tokens": 7, "output_tokens": 2}},
        }
    ])
    monkeypatch.setattr(sys, "argv", ["relayhall", "telemetry", "backfill", "--product", "claude-code", "--path", str(f), "--dry-run", "--json"])
    cli_main.main()
    out = json.loads(capsys.readouterr().out)
    assert out["dryRun"] is True
    assert out["product"] == "claude-code"
    assert out["eventsPrepared"] == 3
    assert out["tokens"]["input"] == 7
    assert out["tokens"]["output"] == 2


START = "2026-01-01T00:00:00Z"
FIRST = "2026-01-01T00:00:01Z"
SECOND = "2026-01-01T00:00:02.123456789Z"
THIRD = "2026-01-01T00:00:03Z"
CHILD = "33333333-2222-4333-8444-555555555555"
PARENT = "44444444-2222-4333-8444-555555555555"


def _meta(sid, stamp=START, **extra):
    return {"type": "session_meta", "timestamp": stamp,
            "payload": {"id": sid, "timestamp": stamp, "model_provider": "openai", **extra}}


def _counts(inputs, cache, output, reason, explicit=False):
    value = dict(zip(bf.CODEX_FIELDS, (inputs, cache, output, reason)))
    if explicit:
        value.update(cache_write_input_tokens=0, total_tokens=inputs + output)
    return value


def _snap(stamp, total, last=None, **extra):
    info = {"total_token_usage": total, **extra}
    if last is not None:
        info["last_token_usage"] = last
    return {"type": "event_msg", "timestamp": stamp, "payload": {"type": "token_count", "info": info}}


def _history(root, sid=CHILD):
    path = root / f"rollout-{sid}.jsonl"
    _write_jsonl(path, [_meta(sid), _snap(FIRST, _counts(10, 4, 2, 1)),
                        _snap(SECOND, _counts(21, 8, 5, 1), _counts(11, 4, 3, 0))])
    return path


def test_fork_resume_cache_write_settings_and_nanosecond_cutoff(tmp_path):
    first, delta = _counts(20, 5, 4, 1, True), _counts(3, 2, 5, 2, True)
    total = _counts(23, 7, 9, 3, True)
    settings_marker = _counts(0, 0, 0, 0, True)
    settings_marker["total_tokens"] = 10
    history = tmp_path / f"rollout-{CHILD}.jsonl"
    inheritance = _meta(PARENT, "2025-12-31T00:00:00Z", cli_version="1.99.0")
    records = [
        _meta(CHILD, forked_from_id=PARENT, cli_version="1.2.3"), inheritance,
        {"type": "turn_context", "timestamp": FIRST, "payload": {"model": "gpt-test", "effort": "high"}},
        _snap(FIRST, first, first), _snap(FIRST, first, first),
        {"type": "event_msg", "timestamp": FIRST, "payload": {"type": "thread_settings_applied"}},
        _snap(FIRST, first, settings_marker, model_context_window=100),
        _meta(CHILD, "2026-01-01T00:00:02Z", forked_from_id=PARENT),
        {"type": "turn_context", "timestamp": SECOND, "payload": {"model": "gpt-test", "effort": "unsupported"}},
        _snap(SECOND, total, delta),
        _snap("2026-01-01T00:00:02.123456790Z", _counts(24, 7, 9, 3, True)),
    ]
    _write_jsonl(history, records)
    parent_history = _history(tmp_path, PARENT)
    rows, ignored = bf.parse_codex_file(history, until_epoch=bf.parse_bound(SECOND))
    parent_rows, _ = bf.parse_codex_file(parent_history)
    assert ignored == 0
    assert [r["event_id"] for r in rows] == [f"codex-hist:{CHILD}:step:{n}" for n in (1, 2)]
    assert all(r["correlation"] == {"session_id": CHILD, "parent_session_id": PARENT} for r in rows)
    assert all(r["source"]["adapter_version"] == "1.2.3" for r in rows)
    assert {r["event_id"] for r in rows}.isdisjoint(r["event_id"] for r in parent_rows)
    assert rows[0]["model"]["reasoning_effort"] == "high"
    assert "reasoning_effort" not in rows[1]["model"]
    assert rows[1]["usage"] == dict(requests=1, input_tokens=3, cached_read_tokens=2, output_tokens=5, reasoning_tokens=2)
    assert rows[1]["occurred_at"] == SECOND
    assert bf.filter_events_by_window(rows, bf.parse_bound(SECOND), bf.parse_bound(SECOND)) == rows[1:]
    assert [r["kind"] for r in rows] == ["model_call", "model_call"]
    records[5] = {"type": "event_msg", "timestamp": FIRST, "payload": {"type": "unrelated"}}
    _write_jsonl(history, records)
    with pytest.raises(bf.BackfillError, match="settings usage marker"):
        bf.parse_codex_file(history)


@pytest.mark.parametrize("problem, message", [
    ("identity", "does not match"), ("reset", "reset or decreased"), ("last", "disagrees"),
    ("cache", "Nonzero Codex"), ("unknown", "Unsupported Codex usage"), ("bad_tail", "Malformed or incomplete"),
])
def test_codex_fails_closed_on_unverified_measurement(tmp_path, problem, message):
    first = _counts(10, 2, 2, 1, True)
    total = _counts(20, 4, 4, 2, True)
    last = _counts(10, 2, 2, 1, True)
    metadata = _meta(PARENT if problem == "identity" else CHILD)
    if problem == "reset":
        total = _counts(8, 2, 2, 1, True)
    elif problem == "last":
        last = _counts(11, 2, 2, 1, True)
    elif problem == "cache":
        total["cache_write_input_tokens"] = 2
    elif problem == "unknown":
        total["other_measured_counter"] = 2
    f = tmp_path / f"rollout-{CHILD}.jsonl"
    records = [metadata, _snap(FIRST, first, first), _snap(SECOND, total, last)]
    if problem == "bad_tail":
        records.append("{")
    _write_jsonl(f, records)
    with pytest.raises(bf.BackfillError, match=message):
        bf.parse_codex_file(f)


def test_codex_legacy_turn_usage_and_timestamp_boundaries(tmp_path):
    f = tmp_path / f"rollout-{CHILD}.jsonl"
    start = {"type": "thread.started", "thread_id": CHILD, "timestamp": START}
    turn = {"type": "turn.completed", "usage": {"input_tokens": 10, "cache_write_input_tokens": 2}, "timestamp": FIRST}
    _write_jsonl(f, [start, turn])
    assert bf.parse_codex_file(f)[0][0]["usage"] == {"requests": 1, "input_tokens": 10, "cached_write_tokens": 2}
    with f.open("a", encoding="utf-8") as output:
        output.write('{"timestamp":"' + THIRD + '","record":')
    assert len(bf.parse_codex_file(f, until_epoch=bf.parse_bound(SECOND))[0]) == 1
    with pytest.raises(bf.BackfillError, match="Malformed"):
        bf.parse_codex_file(f, until_epoch=bf.parse_bound(THIRD))


def test_cross_window_coverage_destination_and_owner_isolation(tmp_path):
    f = _history(tmp_path)
    wm = tmp_path / "receipts.json"
    target = _Destination()

    def run(board=target, **kw):
        return bf.run_backfill(product="codex", custom_path=f, watermark_path=wm, destination=board, **kw)

    assert run(until=FIRST)["accepted"] == 1
    assert run(since=SECOND)["accepted"] == 1
    assert run()["alreadyVerified"] == 2
    alternate = _Destination()
    alternate.url = "https://other.fixture.invalid:443/api"
    assert run(alternate)["accepted"] == 2
    moved = _Destination()
    moved.owner = PARENT
    with pytest.raises(bf.BackfillError, match="ownership changed"):
        run(moved)
    assert not moved.posts
    changed = f.read_text().replace('"input_tokens": 21', '"input_tokens": 22').replace('"input_tokens": 11', '"input_tokens": 12')
    f.write_text(changed, encoding="utf-8")
    with pytest.raises(bf.BackfillError, match="different payload"):
        run()
    assert len(target.posts) == 2


@pytest.mark.parametrize("failure, message", [
    ("redirect", "HTTP 307"), ("lost", "lost"), ("rate", "HTTP 429"), ("unrelated", "does not match"),
    ("reordered", "ordered acceptance"), ("bad_custody", "prove custody"),
    ("partial", "refused records"), ("overlap", "reported overlap"),
])
def test_unverified_attempt_halts_and_persists_without_retry(tmp_path, failure, message):
    f = _history(tmp_path)
    wm = tmp_path / "receipts.json"
    target = _Destination()
    good_post = target.post

    def post(body):
        if failure in ("redirect", "rate", "lost"):
            target.posts.append(body)
            raise bf.BackfillError({"redirect": "HTTP 307", "rate": "HTTP 429", "lost": "lost response"}[failure])
        if failure == "unrelated":
            result = good_post(body)
            return bf.BackfillExchange("x", result.status, result.body, result.response_digest)
        target.posts.append(body)
        return target.exchange(body, refused=int(failure == "partial"), duplicates=int(failure == "overlap"),
                               reverse=failure == "reordered", wrong_owner=failure == "bad_custody")

    target.post = post
    args = dict(product="codex", custom_path=f, watermark_path=wm, destination=target, sleep_fn=lambda _: None)
    with pytest.raises(bf.BackfillError, match=message) as failed:
        bf.run_backfill(**args)
    assert failed.value.summary["eventsAttempted"] == failed.value.summary["eventsUnresolved"] == 2
    assert failed.value.summary["accepted"] == 0
    after = wm.read_bytes()
    with pytest.raises(bf.BackfillError, match="previous backfill batch is unresolved"):
        bf.run_backfill(**args, reset_watermarks=True)
    assert wm.read_bytes() == after
    assert len(target.posts) == 1


def test_exclusive_state_lock_and_legacy_state_preserved(tmp_path):
    path = tmp_path / "watermark.json"
    path.write_text('{"schemaVersion": 1, "files": {"old": {"mtimeNs": 3}}}', encoding="utf-8")
    original = path.read_bytes()
    f, target = _history(tmp_path), _Destination()
    args = dict(product="codex", custom_path=f, watermark_path=path, destination=target)
    with bf._receipt_lock(path):
        with pytest.raises(bf.BackfillError, match="Another backfill"):
            bf.run_backfill(**args)
    with pytest.raises(bf.BackfillError, match="Legacy backfill markers"):
        bf.run_backfill(**args)
    assert not target.posts and path.read_bytes() == original


def test_preflight_pins_owned_published_product(monkeypatch):
    target = bf.BackfillDestination("https://fixture.invalid/prefix/api/", "fixture-token")
    actor, owner = _Destination.actor, _Destination.owner
    registry_id = "55555555-2222-4333-8444-555555555555"
    authority = {"source": "credential", "accountPrincipalId": owner, "ownerControl": False}
    principal = {"id": actor, "parentPrincipalId": PARENT, "kind": "service", "status": "active"}
    replies = {
        "/principals/me": {"principal": principal, "authority": authority, "scopes": ["telemetry:write"]},
        "/services?kind=connector&status=published": {"services": [
            {"id": registry_id, "principalId": actor, "kind": "connector", "status": "published",
             "ownerPrincipalId": owner, "currentDescriptorVersion": 1}
        ]},
        f"/services/{registry_id}/descriptor?connectorOnly=true": {"descriptorVersion": {
            "version": 1, "retiredAt": None, "contentHash": "1" * 64,
            "descriptor": {"telemetry": {"tier": "full", "products": ["codex"]}}
        }},
    }
    monkeypatch.setattr(target, "_get", replies.__getitem__)
    assert target.verify(["codex"]) == bf.BackfillBinding(actor, owner, registry_id, 1, "1" * 64)
    assert principal["parentPrincipalId"] != owner
    authority["accountPrincipalId"] = CHILD
    with pytest.raises(bf.BackfillError, match="registry identity"):
        target.verify(["codex"])
    replies["/services?kind=connector&status=published"]["services"][0]["ownerPrincipalId"] = None
    assert target.verify(["codex"]).account == CHILD and principal["parentPrincipalId"] == PARENT
    authority.pop("accountPrincipalId")
    with pytest.raises(bf.BackfillError, match="server-derived owning Account"):
        target.verify(["codex"])
    authority["accountPrincipalId"] = owner
    with pytest.raises(bf.BackfillError, match="does not admit"):
        target.verify(["claude-code"])
    replies["/principals/me"]["principal"]["kind"] = "agent"
    with pytest.raises(bf.BackfillError, match="active owned Connector"):
        target.verify(["codex"])
    with pytest.raises(bf.BackfillError, match="requires an HTTPS destination"):
        bf.BackfillDestination("http://fixture.invalid/api", "fixture-token")


def test_a_clean_between_batch_stop_resumes_only_remaining_records(tmp_path, monkeypatch):
    target = _Destination()
    f, wm = _history(tmp_path), tmp_path / "receipts.json"
    chunk = bf.chunk_ndjson_batches
    monkeypatch.setattr(bf, "chunk_ndjson_batches", lambda items: chunk(items, max_records=1))

    def stop(_seconds):
        raise KeyboardInterrupt

    options = dict(product="codex", custom_path=f, watermark_path=wm, destination=target)
    with pytest.raises(KeyboardInterrupt):
        bf.run_backfill(**options, sleep_fn=stop)
    assert len(target.posts) == 1
    resumed = bf.run_backfill(**options)
    assert resumed["eventsAttempted"] == resumed["accepted"] == resumed["alreadyVerified"] == 1
    assert len(target.posts) == 2 and target.posts[0] != target.posts[1]


def test_ownership_change_after_send_leaves_unresolved_receipt(tmp_path):
    target = _Destination()
    f, wm = _history(tmp_path), tmp_path / "receipts.json"
    accepted = target.post

    def moved(body):
        receipt = accepted(body)
        target.owner = PARENT
        return receipt

    target.post = moved
    options = dict(product="codex", custom_path=f, watermark_path=wm, destination=target)
    with pytest.raises(bf.BackfillError, match="owning Account changed") as stopped:
        bf.run_backfill(**options)
    assert stopped.value.summary["accepted"] == 0
    assert stopped.value.summary["eventsUnresolved"] == 2
    target.owner = _Destination.owner
    with pytest.raises(bf.BackfillError, match="previous backfill batch is unresolved"):
        bf.run_backfill(**options)
    assert len(target.posts) == 1


def test_exact_legacy_turn_repeat_survives_resume_without_counting_twice(tmp_path):
    f = tmp_path / f"rollout-{CHILD}.jsonl"
    started = {"type": "thread.started", "thread_id": CHILD, "timestamp": START}
    turn = {"type": "turn.completed", "turn_id": "turn-fixture", "timestamp": FIRST,
            "usage": {"input_tokens": 21, "output_tokens": 5}}
    _write_jsonl(f, [started, turn])
    single, _ = bf.parse_codex_file(f)
    _write_jsonl(f, [started, turn, started, turn])
    repeated, _ = bf.parse_codex_file(f)
    assert single == repeated
    assert len(repeated) == 1 and repeated[0]["event_id"] == f"codex-hist:{CHILD}:step:1"
    assert "turn-fixture" not in json.dumps(repeated)


@pytest.mark.parametrize(("revision", "reason"), [
    ("conflict", "turn ID has conflicting measurements"),
    ("new_turn", "lack a proven per-turn usage format"),
    ("missing_id", "lack enough turn identity"),
    ("invalid_id", "Invalid legacy Codex turn identity"),
])
def test_unsafe_legacy_turn_repeats_refuse_preview(tmp_path, revision, reason):
    f = tmp_path / f"rollout-{CHILD}.jsonl"
    start = {"type": "thread.started", "thread_id": CHILD, "timestamp": START}
    turn = {"type": "turn.completed", "turn_id": "turn-fixture", "timestamp": FIRST,
            "usage": {"input_tokens": 21, "output_tokens": 5}}
    repeat = dict(turn)
    if revision == "conflict":
        repeat["usage"] = {"input_tokens": 22, "output_tokens": 5}
    elif revision == "new_turn":
        repeat.update(turn_id="turn-second", timestamp=SECOND, usage={"input_tokens": 42, "output_tokens": 10})
    elif revision == "missing_id":
        repeat.pop("turn_id")
        turn.pop("turn_id")
    else:
        repeat["turn_id"] = ["not", "an", "identifier"]
    _write_jsonl(f, [start, turn, start, repeat])
    with pytest.raises(bf.BackfillError, match=reason):
        bf.run_backfill(product="codex", custom_path=f, dry_run=True)


@pytest.mark.parametrize("duplicate_key", ["input_tokens", "usage", "timestamp"])
def test_duplicate_codex_json_keys_refuse_before_window_filtering(tmp_path, duplicate_key):
    f = tmp_path / f"rollout-{CHILD}.jsonl"
    record = {"type": "turn.completed", "turn_id": "turn-fixture", "timestamp": SECOND,
              "usage": {"input_tokens": 20, "output_tokens": 2}}
    raw = json.dumps(record)
    if duplicate_key == "input_tokens":
        raw = raw.replace('"input_tokens": 20', '"input_tokens": 20, "input_tokens": 30')
    elif duplicate_key == "usage":
        raw = raw[:-1] + ', "usage": {"input_tokens": 30}}'
    else:
        raw = raw[:-1] + ', "timestamp": "' + FIRST + '"}'
    _write_jsonl(f, [_meta(CHILD), raw])
    with pytest.raises(bf.BackfillError, match="duplicate JSON fields"):
        bf.run_backfill(product="codex", custom_path=f, dry_run=True, until=FIRST)


def test_unsafe_integer_fields_and_totals_stop_before_network(tmp_path):
    f = tmp_path / f"rollout-{CHILD}.jsonl"
    max_wire = 2**53 - 1
    allowed = _snap(FIRST, _counts(max_wire, max_wire, 0, 0))
    _write_jsonl(f, [_meta(CHILD), allowed])
    assert bf.run_backfill(product="codex", custom_path=f, dry_run=True)["tokens"]["input"] == max_wire
    for usage in (_counts(max_wire + 2, 0, 0, 0), _counts(max_wire, 0, 1, 0)):
        _write_jsonl(f, [_meta(CHILD), _snap(FIRST, usage)])
        with pytest.raises(bf.BackfillError, match="exact wire range"):
            bf.run_backfill(product="codex", custom_path=f, dry_run=True)
    _write_jsonl(tmp_path / f"rollout-{PARENT}.jsonl", [_meta(PARENT), _snap(FIRST, _counts(1, 0, 0, 0))])
    _write_jsonl(f, [_meta(CHILD), allowed])
    with pytest.raises(bf.BackfillError, match="measured totals exceed") as stopped:
        bf.run_backfill(product="codex", custom_path=tmp_path, dry_run=True)
    assert stopped.value.summary["eventsPrepared"] == 1
    assert stopped.value.summary["tokens"]["input"] == max_wire


@pytest.mark.parametrize("offset", ["+00:99", "+00:60", "+24:00", "-29:01"])
def test_invalid_rfc3339_offset_rejected_in_bounds_and_measurements(tmp_path, offset):
    bad = "2026-01-01T00:00:01" + offset
    with pytest.raises(bf.BackfillError, match="RFC3339"):
        bf.parse_bound(bad)
    f = tmp_path / f"rollout-{CHILD}.jsonl"
    _write_jsonl(f, [_meta(CHILD), _snap(bad, _counts(1, 0, 0, 0))])
    with pytest.raises(bf.BackfillError, match="no valid time"):
        bf.parse_codex_file(f)
    assert bf.parse_bound("2026-01-01T05:30:01+05:30") == bf.parse_bound(FIRST)
    assert bf.parse_bound("2025-12-31T18:30:01-05:30") == bf.parse_bound(FIRST)


@pytest.mark.parametrize("when", ["before", "after"])
@pytest.mark.parametrize("change", ["version", "hash", "registry"])
def test_descriptor_drift_stops_without_clearing_ambiguous_state(tmp_path, when, change):
    f, wm = _history(tmp_path), tmp_path / "state.json"
    target = _Destination()
    original_verify, original_post = target.verify, target.post

    def move():
        if change == "version":
            target.descriptor_version = 2
        elif change == "hash":
            target.content_hash = "2" * 64
        else:
            target.registry = CHILD

    if when == "before":
        def verify(products):
            if len(products) == 1 and code[0]:
                move()
            code[0] = True
            return original_verify(products)

        code = [False]
        target.verify = verify
    else:
        def post(payload):
            receipt = original_post(payload)
            move()
            return receipt

        target.post = post
    opts = dict(product="codex", custom_path=f, watermark_path=wm, destination=target)
    with pytest.raises(bf.BackfillError, match="published Connector descriptor changed") as stopped:
        bf.run_backfill(**opts)
    assert stopped.value.summary["accepted"] == 0
    if when == "before":
        assert not target.posts and not wm.exists()
    else:
        assert stopped.value.summary["eventsUnresolved"] == 2 and len(target.posts) == 1
        with pytest.raises(bf.BackfillError, match="previous backfill batch is unresolved"):
            bf.run_backfill(**opts)
