"""Tests for Q3b historical telemetry backfill importers (Claude Code 1fa0fd4b & Codex 4b5f4bcb)."""

import importlib.util
import json
import sys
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
    assert [e["kind"] for e in events] == ["session", "model_call", "model_call", "session"]
    assert events[1]["event_id"] == f"codex-hist:{sid}:step:1"
    assert events[1]["occurred_at"] == "2026-10-11T09:00:10.100000Z"
    assert events[1]["usage"] == {
        "requests": 1,
        "input_tokens": 4000,
        "cached_read_tokens": 3000,
        "output_tokens": 50,
        "reasoning_tokens": 10,
    }
    assert events[2]["event_id"] == f"codex-hist:{sid}:step:2"
    assert events[2]["occurred_at"] == "2026-10-11T09:00:25Z"
    assert events[2]["usage"] == {
        "requests": 1,
        "input_tokens": 500,
        "cached_read_tokens": 200,
        "output_tokens": 70,
        "reasoning_tokens": 5,
    }
    assert events[2]["model"] == {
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
    assert dry["eventsPrepared"] == 6
    assert dry["batchesSent"] == 0
    assert not wm.exists()

    seen_ids = set()
    posts = []

    def fake_post(body_bytes):
        lines = [json.loads(line) for line in body_bytes.decode("utf-8").splitlines() if line.strip()]
        posts.append(lines)
        accepted = 0
        duplicates = 0
        for row in lines:
            if row["event_id"] in seen_ids:
                duplicates += 1
            else:
                seen_ids.add(row["event_id"])
                accepted += 1
        return 200, json.dumps({"success": True, "accepted": accepted, "duplicates": duplicates, "refused": 0}), {}

    first = bf.run_backfill(product="all", watermark_path=wm, post_fn=fake_post, sleep_fn=lambda _: None, environ=env)
    assert first["batchesSent"] == 1
    assert first["accepted"] == 6
    assert first["duplicates"] == 0
    assert wm.exists()
    assert str(claude_dir) not in wm.read_text(encoding="utf-8")

    # Second run skips unchanged files via watermark
    second = bf.run_backfill(product="all", watermark_path=wm, post_fn=fake_post, sleep_fn=lambda _: None, environ=env)
    assert second["filesSkippedWatermark"] == 2
    assert second["eventsPrepared"] == 0
    assert second["batchesSent"] == 0

    # Resetting watermarks sends identical deterministic event_ids -> server counts duplicates once
    third = bf.run_backfill(
        product="all", reset_watermarks=True, watermark_path=wm,
        post_fn=fake_post, sleep_fn=lambda _: None, environ=env,
    )
    assert third["eventsPrepared"] == 6
    assert third["accepted"] == 0
    assert third["duplicates"] == 6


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
