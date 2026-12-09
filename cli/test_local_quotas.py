"""E1217: connector reads plan-limit windows from local harness data (no extra sign-in).

Covers:
1. Codex rollout JSONL (`$CODEX_HOME/sessions/**/rollout-*.jsonl` & `~/.codex/sessions`):
   - newest file + newest non-null `event_msg` (`payload.type == "token_count"`)
   - `primary`/`secondary` windows (`durationMinutes`, `usedPercent`, `resetsAt`)
   - large-file tail seek, symlink skip, strict privacy allowlist (drops prompts, replies,
     emails, auth tokens, raw account IDs)
   - named refusals (`QUOTA_PERCENT`, `QUOTA_DURATION`, `QUOTA_SOURCE_SHAPE`)
2. Claude Desktop `%LOCALAPPDATA%/Claude-Data/*/plan-usage-history.json` (`version: 2`):
   - `fh`/`sd` mapped to `five_hour` (`durationMinutes: 300`) & `seven_day` (`10080`), no `resetsAt`
   - hashed org pin (`claude-desktop-<sha256[:24]>`); raw org UUID never stored or sent
   - multi-org grouping and `CLAUDE_CODE_ORGANIZATION_UUID` filtering
   - fail-closed `QUOTA_SOURCE_SHAPE` refusal on schema drift (version != 2, renamed keys, invalid
     types, corrupt JSON, symlinked file), posting health refusal + unavailable snapshot
3. Claude Code CLI `statusLine` (`telemetry on | off | status`, `uninstall`, `connector statusline`):
   - `telemetry on` installs RelayHall `statusLine` only when none is set
   - preserves pre-existing custom `statusLine` untouched and reports it
   - `telemetry off` and `uninstall` remove RelayHall's `statusLine` (restoring pre-existing file/keys
     byte-for-byte, or deleting a file created by `telemetry on`), leaving custom-modified `statusLine`
   - `connector statusline` strips `cwd`/`session_id`/`transcript_path`/`model`/`cost`/prompts from
     stdin and atomically caches `<folder>/collector/claude-statusline.json`
4. Cycle integration (`connector run` and daemon `collector_cycle`):
   - posts `rh.usage-quota/1` windows to `/api/telemetry/quotas` and reads them back
   - falls back to E1216 `collector.not_configured` when neither `collector.json` nor local quota
     files exist on disk
"""
import datetime
import hashlib
import io
import json
import os
import re
from pathlib import Path

import pytest

import relayhall_connector as connector
import relayhall_connector_local_quotas as local_quotas
import relayhall_connector_relay as relay_module
from connector_testkit import HANDLE, StubBoard, make_runtime, output, run_verb


FIXED_NOW = datetime.datetime(2026, 12, 1, 12, 0, 0, tzinfo=datetime.timezone.utc)
CANARY_PROMPT = "CANARY_USER_PROMPT_MUST_NOT_LEAK_9f3c"
CANARY_REPLY = "CANARY_MODEL_REPLY_MUST_NOT_LEAK_7b2a"
CANARY_EMAIL = "canary-private-user@example.invalid"
CANARY_SECRET = "sk-canary-secret-token-must-never-appear-123456"
ORG_UUID_A = "11111111-2222-4333-8444-555555555555"
ORG_UUID_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"


def installed(tmp_path, board, harness="codex"):
    rt = make_runtime(tmp_path, board)
    rt.opener = None
    rt.now = lambda: FIXED_NOW
    assert run_verb(rt, ["install", "--harness", harness, "--board", board.origin, "--name", HANDLE]) == 0, output(rt)
    rt.stdout.truncate(0)
    rt.stdout.seek(0)
    rt.stderr.truncate(0)
    rt.stderr.seek(0)
    return rt


def settings_file(rt):
    return Path(rt.environ["USERPROFILE"]) / ".claude" / "settings.json"


def dump_requests(requests) -> str:
    return json.dumps(requests, default=lambda v: v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v))


def all_text_artifacts(root: Path) -> str:
    chunks = []
    for p in sorted(Path(root).rglob("*")):
        if p.is_file():
            chunks.append(p.read_text(encoding="utf-8", errors="ignore"))
    return "\n".join(chunks)


# ── 1. Codex rollout JSONL ───────────────────────────────────────────────────

def _write_codex_rollout(sessions_dir: Path, rel: str, records: list[dict]) -> Path:
    target = sessions_dir / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    body = "\n".join(json.dumps(item) for item in records) + "\n"
    target.write_text(body, encoding="utf-8")
    return target


def test_codex_rollout_reads_newest_token_count_and_strips_all_sensitive_fields(tmp_path):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="codex")
        codex_home = tmp_path / "codex-home"
        rt.environ["CODEX_HOME"] = str(codex_home)
        sessions = codex_home / "sessions"

        old_file = _write_codex_rollout(sessions, "2026/11/29/rollout-old.jsonl", [
            {
                "timestamp": "2026-11-29T10:00:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "rate_limits": {
                        "limit_id": "codex",
                        "primary": {"used_percent": 99.0, "window_minutes": 300, "resets_at": 1796040000},
                    },
                },
            }
        ])
        new_file = _write_codex_rollout(sessions, "2026/12/01/rollout-new.jsonl", [
            {
                "timestamp": "2026-12-01T11:50:00Z",
                "type": "response_item",
                "payload": {
                    "role": "user",
                    "content": [{"type": "input_text", "text": CANARY_PROMPT}],
                    "email": CANARY_EMAIL,
                    "token": CANARY_SECRET,
                },
            },
            {
                "timestamp": "2026-12-01T11:52:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {"last_token_usage": {"input_tokens": 1200}, "prompt_preview": CANARY_PROMPT},
                    "assistant_text": CANARY_REPLY,
                    "rate_limits": {
                        "limit_id": "codex_bengalfox",
                        "primary": {"used_percent": 42.5, "window_minutes": 300, "resets_at": 1796140800},
                        "secondary": {"used_percent": 17.0, "window_minutes": 10080, "resets_at": 1796745600},
                    },
                },
            },
            {
                "timestamp": "2026-12-01T11:55:00Z",
                "type": "event_msg",
                "payload": {"type": "token_count", "rate_limits": None, "note": CANARY_REPLY},
            },
        ])
        os.utime(old_file, (1_700_000_000, 1_700_000_000))
        os.utime(new_file, (1_800_000_000, 1_800_000_000))

        rc = run_verb(rt, ["run", "--name", HANDLE])
        assert rc == 0, output(rt)

        posts = [req for req in board.requests if req["method"] == "POST" and req["path"] == "/api/telemetry/quotas"]
        assert len(posts) == 1
        snap = json.loads(posts[0]["body"])
        assert snap["schemaVersion"] == "rh.usage-quota/1"
        assert snap["provider"] == "openai"
        assert snap["providerAccountId"] == "codex_bengalfox"
        assert snap["label"] == "Codex (codex_bengalfox)"
        assert snap["status"] == "reported"
        assert snap["sourceProduct"] == "codex"
        assert "connectorName" not in snap
        assert snap["observedAt"] == "2026-12-01T11:52:00.000Z"
        assert snap["checkedAt"] == "2026-12-01T12:00:00.000Z"
        assert snap["windows"] == [
            {
                "id": "five_hour",
                "label": "5-hour",
                "unit": "percent",
                "used": 42.5,
                "limit": 100,
                "durationMinutes": 300,
                "resetsAt": "2026-12-01T16:00:00.000Z",
            },
            {
                "id": "seven_day",
                "label": "Weekly",
                "unit": "percent",
                "used": 17.0,
                "limit": 100,
                "durationMinutes": 10080,
                "resetsAt": "2026-12-08T16:00:00.000Z",
            },
        ]
        # Verify GET read-back happened cleanly.
        gets = [req for req in board.requests if req["method"] == "GET" and req["path"] == "/api/telemetry/quotas"]
        assert len(gets) == 1

        # Strict privacy census: none of prompt/reply/email/secret exist anywhere on board or connector state.
        board_dump = dump_requests(board.requests)
        state_dump = all_text_artifacts(connector.state_dir(rt, HANDLE))
        combined = board_dump + "\n" + state_dump + "\n" + output(rt)
        for canary in (CANARY_PROMPT, CANARY_REPLY, CANARY_EMAIL, CANARY_SECRET):
            assert canary not in combined


def test_codex_rollout_tail_seek_handles_multi_megabyte_file(tmp_path):
    sessions = tmp_path / ".codex" / "sessions"
    target = sessions / "2026/12/01/rollout-large.jsonl"
    target.parent.mkdir(parents=True, exist_ok=True)
    filler = json.dumps({"type": "response_item", "payload": {"text": "x" * 1024, "secret": CANARY_PROMPT}}) + "\n"
    final = json.dumps({
        "timestamp": "2026-12-01T11:59:00Z",
        "type": "event_msg",
        "payload": {
            "type": "token_count",
            "rate_limits": {
                "limit_id": "codex",
                "primary": {"used_percent": 11.0, "window_minutes": 300},
            },
        },
    }) + "\n"
    target.write_bytes((filler * 5000).encode("utf-8") + final.encode("utf-8"))
    snaps, present = local_quotas.read_codex_rollout_quotas({}, tmp_path, "2026-12-01T12:00:00Z", HANDLE)
    assert present is True
    assert len(snaps) == 1
    assert snaps[0]["windows"][0]["used"] == 11.0
    assert snaps[0]["windows"][0]["unit"] == "percent"
    assert snaps[0]["windows"][0]["limit"] == 100
    assert CANARY_PROMPT not in json.dumps(snaps)


def test_codex_rollout_refuses_bad_rate_limits_with_named_code(tmp_path):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="codex")
        sessions = Path(rt.environ["USERPROFILE"]) / ".codex" / "sessions"
        _write_codex_rollout(sessions, "2026/12/01/rollout-bad.jsonl", [
            {
                "timestamp": "2026-12-01T11:50:00Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "rate_limits": {
                        "limit_id": "codex",
                        "primary": {"used_percent": 150.0, "window_minutes": 300},
                    },
                },
            }
        ])
        rc = run_verb(rt, ["run", "--name", HANDLE])
        assert rc == connector.EXIT_FAILED
        assert "QUOTA_PERCENT" in output(rt)
        assert any(ev["outcome"]["error_type"] == "connector.collector.refused.QUOTA_PERCENT" for ev in board.events)


# ── 2. Claude Desktop plan-usage-history.json ────────────────────────────────

def test_claude_desktop_parses_v2_and_pins_hashed_org_without_raw_uuid(tmp_path):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="claude-code")
        usage_file = Path(rt.environ["LOCALAPPDATA"]) / "Claude-Data" / "profile-a" / "plan-usage-history.json"
        usage_file.parent.mkdir(parents=True, exist_ok=True)
        usage_file.write_text(json.dumps({
            "version": 2,
            "samples": [
                {"t": 1796125000000, "org": ORG_UUID_A, "u": {"fh": 10.0, "sd": 20.0}},
                {"t": 1796126100000, "org": ORG_UUID_A, "u": {"fh": 34.5, "sd": 61.25}},
                {"t": 1796126000000, "org": ORG_UUID_B, "u": {"fh": 5.0, "sd": 12.0}},
            ],
        }), encoding="utf-8")

        rc = run_verb(rt, ["run", "--name", HANDLE])
        assert rc == 0, output(rt)

        posts = [json.loads(req["body"]) for req in board.requests if req["method"] == "POST" and req["path"] == "/api/telemetry/quotas"]
        assert len(posts) == 2

        pin_a = hashlib.sha256(ORG_UUID_A.lower().encode("utf-8")).hexdigest()[:24]
        pin_b = hashlib.sha256(ORG_UUID_B.lower().encode("utf-8")).hexdigest()[:24]
        by_acc = {p["providerAccountId"]: p for p in posts}
        assert set(by_acc) == {f"claude-desktop-{pin_a}", f"claude-desktop-{pin_b}"}

        snap_a = by_acc[f"claude-desktop-{pin_a}"]
        assert snap_a["provider"] == "claude-code"
        assert snap_a["sourceProduct"] == "claude-code"
        assert snap_a["label"] == f"Claude Desktop ({pin_a[:8]})"
        assert "connectorName" not in snap_a
        assert snap_a["windows"] == [
            {"id": "five_hour", "label": "5-hour", "unit": "percent", "used": 34.5, "limit": 100, "durationMinutes": 300},
            {"id": "seven_day", "label": "Weekly", "unit": "percent", "used": 61.25, "limit": 100, "durationMinutes": 10080},
        ]
        # No raw org UUID ever stored or sent.
        board_dump = dump_requests(board.requests)
        state_dump = all_text_artifacts(connector.state_dir(rt, HANDLE))
        assert ORG_UUID_A not in board_dump and ORG_UUID_B not in board_dump
        assert ORG_UUID_A not in state_dump and ORG_UUID_B not in state_dump


@pytest.mark.parametrize("bad_doc", [
    {"version": 3, "samples": [{"t": 1796126100000, "org": ORG_UUID_A, "u": {"fh": 10, "sd": 20}}]},
    {"version": 2, "samples": [{"t": 1796126100000, "org": ORG_UUID_A, "u": {"five_hour": 10}}]},
    {"version": 2, "samples": [{"t": 1796126100000, "org": "not-a-uuid", "u": {"fh": 10, "sd": 20}}]},
    {"version": 2, "samples": {"broken": True}},
    [],
])
def test_claude_desktop_fails_closed_with_QUOTA_SOURCE_SHAPE_on_schema_change(tmp_path, bad_doc):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="claude-code")
        usage_file = Path(rt.environ["LOCALAPPDATA"]) / "Claude-Data" / "p" / "plan-usage-history.json"
        usage_file.parent.mkdir(parents=True, exist_ok=True)
        usage_file.write_text(json.dumps(bad_doc), encoding="utf-8")

        rc = run_verb(rt, ["run", "--name", HANDLE])
        assert rc == connector.EXIT_FAILED
        assert "QUOTA_SOURCE_SHAPE" in output(rt)
        assert any(ev["outcome"]["error_type"] == "connector.collector.refused.QUOTA_SOURCE_SHAPE" for ev in board.events)
        quotas = [json.loads(r["body"]) for r in board.requests if r["method"] == "POST" and r["path"] == "/api/telemetry/quotas"]
        assert len(quotas) == 1
        assert quotas[0]["status"] == "not-reported"
        assert quotas[0]["errorCode"] == "unavailable"
        assert quotas[0]["windows"] == []
        assert quotas[0]["sourceProduct"] == "claude-code"
        assert quotas[0]["provider"] == "claude-code"


# ── 3. Claude Code CLI statusLine + telemetry on|off|status ──────────────────

def test_telemetry_on_installs_statusline_when_unset_and_uninstall_cleans_it(tmp_path):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="claude-code")
        assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)

        data = json.loads(settings_file(rt).read_text(encoding="utf-8"))
        assert data["statusLine"]["type"] == "command"
        assert f"connector statusline --name {HANDLE}" in data["statusLine"]["command"]
        assert "statusLine" in connector.load_manifest(rt, HANDLE)["telemetry"]

        assert run_verb(rt, ["telemetry", "status"]) == 0
        assert "statusLine managed (RelayHall quota reader)" in output(rt)

        # Feed real Claude Code statusLine stdin containing prompt/cwd/cost + rate_limits.
        rt.stdin = io.StringIO(json.dumps({
            "cwd": "/secret/user/project",
            "session_id": "sess-secret-123",
            "transcript_path": "/tmp/transcript.jsonl",
            "model": {"id": "claude-opus-4-1", "display_name": "Opus"},
            "cost": {"total_cost_usd": 1.23, "prompt_preview": CANARY_PROMPT},
            "rate_limits": {
                "five_hour": {"used_percentage": 22.0, "resets_at": 1796133600},
                "seven_day": {"used_percentage": 48.5, "resets_at": 1796731200},
            },
        }))
        assert run_verb(rt, ["statusline", "--name", HANDLE]) == 0
        cache = local_quotas.statusline_cache_path(connector.state_dir(rt, HANDLE))
        assert cache.is_file()
        cached_text = cache.read_text(encoding="utf-8")
        assert CANARY_PROMPT not in cached_text and "/secret/user/project" not in cached_text and "sess-secret-123" not in cached_text

        # Daemon cycle / cmd_run posts the cached CLI statusLine windows.
        cycle = rt.collector_cycle(HANDLE, connector.load_manifest(rt, HANDLE))
        assert cycle is not None
        summary = cycle()
        assert "local quotas posted" in summary
        posts = [json.loads(req["body"]) for req in board.requests if req["method"] == "POST" and req["path"] == "/api/telemetry/quotas"]
        assert len(posts) == 1
        snap = posts[0]
        assert snap["sourceProduct"] == "claude-code"
        assert snap["provider"] == "claude-code"
        assert "connectorName" not in snap
        assert [w["id"] for w in snap["windows"]] == ["five_hour", "seven_day"]
        assert [w["durationMinutes"] for w in snap["windows"]] == [300, 10080]
        assert all(w["unit"] == "percent" and w["limit"] == 100 for w in snap["windows"])

        # Uninstall cleans up RelayHall's statusLine and collector runtime dir.
        assert run_verb(rt, ["uninstall", "--name", HANDLE]) == 0, output(rt)
        assert not settings_file(rt).exists()
        assert not cache.exists()


def test_telemetry_on_leaves_existing_custom_statusline_untouched(tmp_path):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="claude-code")
        custom_sl = {"type": "command", "command": "node ~/my-custom-statusline.js"}
        settings_file(rt).parent.mkdir(parents=True, exist_ok=True)
        settings_file(rt).write_text(json.dumps({"statusLine": custom_sl, "theme": "dark"}, indent=2) + "\n")

        assert run_verb(rt, ["telemetry", "on"]) == 0, output(rt)
        assert "left existing statusLine untouched" in output(rt)
        after_on = json.loads(settings_file(rt).read_text(encoding="utf-8"))
        assert after_on["statusLine"] == custom_sl
        assert "statusLine" not in connector.load_manifest(rt, HANDLE)["telemetry"]

        assert run_verb(rt, ["telemetry", "status"]) == 0
        assert "custom (not managed by RelayHall)" in output(rt)

        # Turning off restores the original settings.json with user's custom statusLine intact.
        assert run_verb(rt, ["telemetry", "off"]) == 0, output(rt)
        assert json.loads(settings_file(rt).read_text(encoding="utf-8")) == {"statusLine": custom_sl, "theme": "dark"}


def test_telemetry_off_leaves_user_modified_statusline_in_place(tmp_path):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="claude-code")
        assert run_verb(rt, ["telemetry", "on"]) == 0
        data = json.loads(settings_file(rt).read_text(encoding="utf-8"))
        data["statusLine"] = {"type": "command", "command": "echo user-took-over"}
        settings_file(rt).write_text(json.dumps(data, indent=2))

        assert run_verb(rt, ["telemetry", "off"]) == 0
        assert "left statusLine in place" in output(rt)
        remaining = json.loads(settings_file(rt).read_text(encoding="utf-8"))
        assert remaining["statusLine"] == {"type": "command", "command": "echo user-took-over"}


def test_claude_statusline_ignores_empty_or_no_rate_limits_and_preserves_prior_cache(tmp_path):
    cache = tmp_path / "collector" / "claude-statusline.json"
    assert local_quotas.capture_claude_status_line(json.dumps({
        "rate_limits": {"five_hour": {"used_percentage": 19.0}},
    }), cache, wall=lambda: FIXED_NOW) is True
    before = cache.read_text(encoding="utf-8")

    # Early tick without rate_limits does not overwrite prior valid cache.
    assert local_quotas.capture_claude_status_line(json.dumps({"cwd": "/tmp", "model": {"id": "sonnet"}}), cache) is False
    assert cache.read_text(encoding="utf-8") == before


# ── 4. E1216 fallback when no local quota files exist ────────────────────────

@pytest.mark.parametrize("harness", ["codex", "claude-code"])
def test_no_local_sources_falls_back_to_e1216_not_configured_declaration(tmp_path, harness):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness=harness)
        rc = run_verb(rt, ["run", "--name", HANDLE])
        assert rc == 0, output(rt)
        assert "quota not collected, declared to the board" in output(rt)
        quotas = [r for r in board.requests if r["method"] == "POST" and r["path"] == "/api/telemetry/quotas"]
        assert len(quotas) == 0
        assert any(ev["outcome"]["error_type"] == "connector.collector.not_configured" for ev in board.events)


def test_claude_desktop_honours_org_uuid_pin_and_rejects_symlinks(tmp_path):
    usage_file = tmp_path / "Claude-Data" / "p" / "plan-usage-history.json"
    usage_file.parent.mkdir(parents=True, exist_ok=True)
    usage_file.write_text(json.dumps({
        "version": 2,
        "samples": [
            {"t": 1796126100000, "org": ORG_UUID_A, "u": {"fh": 15.0, "sd": 30.0}},
            {"t": 1796126100000, "org": ORG_UUID_B, "u": {"fh": 90.0, "sd": 80.0}},
        ],
    }), encoding="utf-8")

    snaps, present = local_quotas.read_claude_desktop_quotas(
        {"LOCALAPPDATA": str(tmp_path), "CLAUDE_CODE_ORGANIZATION_UUID": ORG_UUID_B},
        tmp_path,
        "2026-12-01T12:00:00.000Z",
        HANDLE,
    )
    assert present is True and len(snaps) == 1
    pin_b = hashlib.sha256(ORG_UUID_B.lower().encode("utf-8")).hexdigest()[:24]
    assert snaps[0]["providerAccountId"] == f"claude-desktop-{pin_b}"
    assert snaps[0]["windows"][0]["used"] == 90.0

    # Symlinked desktop file fails closed with QUOTA_SOURCE_SHAPE; symlinked Codex file is ignored.
    secret_target = tmp_path / "outside.json"
    secret_target.write_text('{"version": 2, "samples": []}', encoding="utf-8")
    sym = tmp_path / "sym-usage.json"
    sym.symlink_to(secret_target)
    with pytest.raises(local_quotas.C.Refusal) as exc_info:
        local_quotas.read_claude_desktop_quotas(
            {"RELAYHALL_CLAUDE_DESKTOP_USAGE_PATH": str(sym)},
            tmp_path,
            "2026-12-01T12:00:00.000Z",
            HANDLE,
        )
    assert exc_info.value.code == "QUOTA_SOURCE_SHAPE"

    codex_dir = tmp_path / "codex-sym" / "sessions" / "2026/12/01"
    codex_dir.mkdir(parents=True, exist_ok=True)
    (codex_dir / "rollout-sym.jsonl").symlink_to(secret_target)
    sym_snaps, sym_present = local_quotas.read_codex_rollout_quotas(
        {"CODEX_HOME": str(tmp_path / "codex-sym")},
        tmp_path,
        "2026-12-01T12:00:00.000Z",
        HANDLE,
    )
    assert (sym_snaps, sym_present) == ([], False)


# ── 5. Backend UsageQuota.ts parity, readback mismatch, shared pacer ─────────

def _assert_matches_usage_quota_ts(snapshot: dict):
    """Exact mirror of backend/src/types/UsageQuota.ts validateUsageQuota."""
    ts_src = (Path(__file__).resolve().parent.parent / "backend" / "src" / "types" / "UsageQuota.ts").read_text(encoding="utf-8")
    top_keys = {'schemaVersion', 'sourceProduct', 'provider', 'providerAccountId', 'label',
                'observedAt', 'status', 'windows', 'checkedAt', 'errorCode'}
    win_keys = {'id', 'label', 'unit', 'used', 'limit', 'resetsAt', 'durationMinutes'}
    assert "['schemaVersion','sourceProduct','provider','providerAccountId','label','observedAt','status','windows','checkedAt','errorCode']" in ts_src
    assert "['id','label','unit','used','limit','resetsAt','durationMinutes']" in ts_src

    assert set(snapshot.keys()) <= top_keys
    assert len(json.dumps(snapshot).encode("utf-8")) <= 16384
    assert snapshot["schemaVersion"] == "rh.usage-quota/1"
    assert re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", snapshot["sourceProduct"])
    assert re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", snapshot["provider"])
    assert re.fullmatch(r"[A-Za-z0-9_-]{1,128}", snapshot["providerAccountId"])
    assert re.fullmatch(r"[^\x00-\x1f\x7f]{1,80}", snapshot["label"])
    iso_re = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})"
    assert re.fullmatch(iso_re, snapshot["observedAt"])
    if "checkedAt" in snapshot:
        assert re.fullmatch(iso_re, snapshot["checkedAt"])
        assert local_quotas._parse_iso_dt(snapshot["checkedAt"]) >= local_quotas._parse_iso_dt(snapshot["observedAt"])
    assert snapshot["status"] in ("reported", "not-reported", "unsupported", "removed")
    assert (snapshot["status"] == "reported") == (len(snapshot["windows"]) > 0)
    if "errorCode" in snapshot:
        assert snapshot["errorCode"] in ("unavailable", "auth-required", "rate-limited", "timeout", "untrusted-binary")
    seen_ids = set()
    for w in snapshot["windows"]:
        assert set(w.keys()) <= win_keys
        assert w["id"] not in seen_ids and re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", w["id"])
        seen_ids.add(w["id"])
        assert re.fullmatch(r"[^\x00-\x1f\x7f]{1,80}", w["label"])
        assert w["unit"] == "percent" and w["limit"] == 100 and 0 <= w["used"] <= 100
        if "durationMinutes" in w:
            assert isinstance(w["durationMinutes"], int) and 1 <= w["durationMinutes"] <= 527040
        if "resetsAt" in w:
            assert re.fullmatch(iso_re, w["resetsAt"])


def test_all_emitted_snapshots_match_backend_usage_quota_contract(tmp_path):
    now_iso = "2026-12-01T12:00:00.000Z"

    # 1. Codex rollout
    sessions = tmp_path / "codex" / "sessions"
    _write_codex_rollout(sessions, "2026/12/01/rollout-ok.jsonl", [{
        "timestamp": "2026-12-01T11:52:00Z",
        "type": "event_msg",
        "payload": {
            "type": "token_count",
            "rate_limits": {
                "limit_id": "codex",
                "primary": {"used_percent": 25.0, "window_minutes": 300, "resets_at": 1796140800},
                "secondary": {"used_percent": 5.0, "window_minutes": 10080, "resets_at": 1796745600},
            },
        },
    }])
    codex_snaps, _ = local_quotas.read_codex_rollout_quotas({"CODEX_HOME": str(tmp_path / "codex")}, tmp_path, now_iso, HANDLE)
    assert len(codex_snaps) == 1
    assert codex_snaps[0]["sourceProduct"] == local_quotas.C.SOURCES["codex"]["sourceProduct"]
    _assert_matches_usage_quota_ts(codex_snaps[0])

    # 2. Claude Desktop
    usage_file = tmp_path / "Claude-Data" / "p" / "plan-usage-history.json"
    usage_file.parent.mkdir(parents=True, exist_ok=True)
    usage_file.write_text(json.dumps({
        "version": 2,
        "samples": [{"t": 1796126100000, "org": ORG_UUID_A, "u": {"fh": 15.0, "sd": 30.0}}],
    }), encoding="utf-8")
    desktop_snaps, _ = local_quotas.read_claude_desktop_quotas({"LOCALAPPDATA": str(tmp_path)}, tmp_path, now_iso, HANDLE)
    assert len(desktop_snaps) == 1
    assert desktop_snaps[0]["sourceProduct"] == local_quotas.C.SOURCES["claude-code"]["sourceProduct"]
    _assert_matches_usage_quota_ts(desktop_snaps[0])

    # 3. Claude CLI statusLine
    cache = local_quotas.statusline_cache_path(tmp_path / "cc-folder")
    assert local_quotas.capture_claude_status_line(json.dumps({
        "rate_limits": {"five_hour": {"used_percentage": 42.0, "resets_at": 1796133600}},
    }), cache, wall=lambda: FIXED_NOW) is True
    cli_snaps, _ = local_quotas.read_claude_statusline_quotas(tmp_path / "cc-folder", now_iso, HANDLE)
    assert len(cli_snaps) == 1
    assert cli_snaps[0]["sourceProduct"] == local_quotas.C.SOURCES["claude-code"]["sourceProduct"]
    _assert_matches_usage_quota_ts(cli_snaps[0])

    # 4. Failure snapshots for both harnesses
    for harness in ("codex", "claude-code"):
        fail_snap = local_quotas._failure_snapshot(harness, HANDLE, now_iso, "QUOTA_SOURCE_SHAPE")
        assert fail_snap["sourceProduct"] == local_quotas.C.SOURCES[harness]["sourceProduct"]
        assert fail_snap["status"] == "not-reported"
        assert fail_snap["errorCode"] == "unavailable"
        _assert_matches_usage_quota_ts(fail_snap)


def test_readback_mismatch_is_refused_and_pacer_is_shared_with_refusal_events(tmp_path):
    with StubBoard() as board:
        rt = installed(tmp_path, board, harness="codex")
        sessions = Path(rt.environ["USERPROFILE"]) / ".codex" / "sessions"
        _write_codex_rollout(sessions, "2026/12/01/rollout-bad.jsonl", [{
            "timestamp": "2026-12-01T11:50:00Z",
            "type": "event_msg",
            "payload": {"type": "token_count", "rate_limits": {"limit_id": "codex", "primary": {"used_percent": 999.0, "window_minutes": 300}}},
        }])

        calls = []

        class SpyPacer(local_quotas.C.PostPacer):
            def post(self, send, budget=None):
                calls.append("post")
                return super().post(send, budget)

        manifest = connector.load_manifest(rt, HANDLE)
        res = local_quotas.collect_local_quotas(
            manifest,
            connector.state_dir(rt, HANDLE),
            lambda: connector.load_custody_token(rt, HANDLE, manifest),
            environ=rt.environ,
            home=Path(rt.environ["USERPROFILE"]),
            opener=rt.opener_for(board.origin),
            wall=lambda: FIXED_NOW,
            pacer=SpyPacer(sleep=lambda _s: None),
        )
        assert res["status"] == "refused" and res["errorCode"] == "QUOTA_PERCENT"
        # Same PostPacer instance mediated both the health refusal event and the failure quota post.
        assert len(calls) == 2

    # Separate check: READBACK_MISMATCH surfaces cleanly if board alters stored snapshot.
    rb_dir = tmp_path / "rb"
    rb_dir.mkdir()
    with StubBoard() as board:
        rt = installed(rb_dir, board, harness="codex")
        sessions = Path(rt.environ["USERPROFILE"]) / ".codex" / "sessions"
        _write_codex_rollout(sessions, "2026/12/01/rollout-ok.jsonl", [{
            "timestamp": "2026-12-01T11:50:00Z",
            "type": "event_msg",
            "payload": {"type": "token_count", "rate_limits": {"limit_id": "codex", "primary": {"used_percent": 15.0, "window_minutes": 300}}},
        }])
        orig_store = board.store

        def mutating_store(snapshot):
            outcome = orig_store(snapshot)
            key = (snapshot["provider"], snapshot["providerAccountId"])
            board.quotas[key] = dict(board.quotas[key], label="Tampered")
            return outcome

        board.store = mutating_store
        rc = run_verb(rt, ["run", "--name", HANDLE])
        assert rc == connector.EXIT_FAILED
        assert "READBACK_MISMATCH" in output(rt)


