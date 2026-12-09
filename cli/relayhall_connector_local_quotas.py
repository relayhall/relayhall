"""Read plan-limit windows from local harness data (E1217, card 9a2fa8e5).

This module implements the three local-only quota readers that stay inside
RelayHall's E1217 privacy & zero-extra-sign-in boundary:

1. Codex (`harness == "codex"`): reads the newest `rollout-*.jsonl` under
   `$CODEX_HOME/sessions` or `~/.codex/sessions`, strictly allowlisting ONLY
   `event_msg` records with `payload.type == "token_count"` and keeping ONLY
   `payload.rate_limits` (`limit_id`, `primary`/`secondary` `used_percent`,
   `window_minutes`, `resets_at`) plus `timestamp`.
2. Claude Desktop (`harness == "claude-code"`): reads
   `%LOCALAPPDATA%\\Claude-Data\\*\\plan-usage-history.json` (undocumented
   Electron schema `{version: 2, samples: [{t, org, u: {fh, sd}}]}`), pinning
   `org` via `sha256(org.lower())[:24]` (never transmitting the raw UUID) and
   failing closed with `Refusal("QUOTA_SOURCE_SHAPE")` on any schema change.
3. Claude Code CLI (`harness == "claude-code"`): reads `<folder>/collector/
   claude-statusline.json` written by `relayhall connector statusline`, whose
   stdin parser strips everything except `rate_limits` numbers and reset
   timestamps.

Nothing in this module touches browser stores, OAuth/session tokens, vendor
HTTP endpoints, prompt/response text, emails, or account/org UUIDs.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
from pathlib import Path

import relayhall_connector_collector as C


STATUSLINE_CACHE_FILE = "claude-statusline.json"
STATUSLINE_SCHEMA = "rh.claude-statusline-cache/1"
USAGE_QUOTA_SCHEMA = "rh.usage-quota/1"
LOCAL_STATE_FILE = "local-quotas-state.json"

MAX_ROLLOUT_FILES = 8
MAX_ROLLOUT_TAIL_BYTES = 4 * 1024 * 1024
MAX_DESKTOP_BYTES = 16 * 1024 * 1024
MAX_STATUSLINE_BYTES = 256 * 1024
MAX_SAMPLES_CHECKED = 250

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
SAFE_ACCOUNT_ID_RE = re.compile(r"[^A-Za-z0-9_-]+")
SAFE_WINDOW_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")

ROLLOUT_DATE_DIR_RE = re.compile(r"^\d{4}$")
ROLLOUT_NUM_DIR_RE = re.compile(r"^\d{2}$")

CLAUDE_WINDOW_DURATIONS = {
    "five_hour": (300, "5-hour"),
    "seven_day": (10080, "Weekly"),
    "seven_day_opus": (10080, "Weekly (Opus)"),
    "seven_day_sonnet": (10080, "Weekly (Sonnet)"),
    "spend_limit": (43200, "Monthly spend"),
}

STATUSLINE_WINDOWS = ("five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "spend_limit")


def _safe_stat_is_regular(path: Path) -> bool:
    """True when `path` exists as a non-symlink regular file."""
    try:
        if path.is_symlink():
            return False
        return path.is_file()
    except OSError:
        return False


def _has_symlink_component(path: Path, stop_at: Path | None = None) -> bool:
    """Reject symlinks along `path` up to `stop_at` (or filesystem root)."""
    cur = path
    while True:
        try:
            if cur.is_symlink():
                return True
        except OSError:
            return True
        if stop_at is not None and cur == stop_at:
            return False
        parent = cur.parent
        if parent == cur:
            return False
        cur = parent


def _epoch_to_iso(value) -> str:
    """Convert epoch seconds or milliseconds or ISO string to normalized UTC ISO-8601."""
    if isinstance(value, bool):
        raise C.Refusal("QUOTA_RESET")
    if isinstance(value, (int, float)):
        if not C._finite(value) or value <= 0:
            raise C.Refusal("QUOTA_RESET")
        secs = value / 1000.0 if value > 1e11 else float(value)
        return C._iso_from_epoch(secs)
    if isinstance(value, str):
        return C._iso_normal(value)
    raise C.Refusal("QUOTA_RESET")


def _parse_iso_dt(value: str) -> datetime.datetime:
    normalized = value.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    parsed = datetime.datetime.fromisoformat(normalized)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=datetime.timezone.utc)
    return parsed


def _clamp_checked_at(observed_iso: str, now_iso: str) -> str:
    """Ensure UsageQuota invariant `observedAt <= checkedAt` without drifting past +60s."""
    obs_dt = _parse_iso_dt(observed_iso)
    now_dt = _parse_iso_dt(now_iso)
    if obs_dt > now_dt + datetime.timedelta(seconds=60):
        raise C.Refusal("QUOTA_RESET")
    return observed_iso if obs_dt > now_dt else now_iso


def _sanitize_account_id(prefix: str, raw_suffix: str) -> str:
    cleaned = SAFE_ACCOUNT_ID_RE.sub("-", raw_suffix).strip("-")
    if not cleaned:
        cleaned = "default"
    if not cleaned.lower().startswith(prefix.lower()):
        combined = f"{prefix}-{cleaned}"
    else:
        combined = cleaned
    return combined[:128]


def _clean_label(raw: str, fallback: str = "Local quota") -> str:
    cleaned = re.sub(r"[\x00-\x1f\x7f]", "", str(raw or "")).strip()[:80]
    return cleaned or fallback


def _make_percent_window(win_id: str, label: str, used_percent: float, duration_minutes: int,
                         resets_at: str | None = None) -> dict:
    entry = {
        "id": win_id,
        "label": _clean_label(label, win_id),
        "unit": "percent",
        "used": used_percent,
        "limit": 100,
        "durationMinutes": duration_minutes,
    }
    if resets_at:
        entry["resetsAt"] = resets_at
    return entry


def _validate_percent(value, error_code: str = "QUOTA_PERCENT") -> float:
    if isinstance(value, bool) or not C._finite(value):
        raise C.Refusal(error_code)
    num = float(value)
    if num < 0.0 or num > 100.0:
        raise C.Refusal("QUOTA_PERCENT")
    return round(num, 4)


def _validate_duration_minutes(value) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not C._finite(value):
        raise C.Refusal("QUOTA_DURATION")
    if float(value) != int(value):
        raise C.Refusal("QUOTA_DURATION")
    minutes = int(value)
    if minutes < 1 or minutes > 527040:
        raise C.Refusal("QUOTA_DURATION")
    return minutes


def _window_meta_for_minutes(duration_minutes: int, slot: str) -> tuple[str, str]:
    if duration_minutes == 300:
        return "five_hour", "5-hour"
    if duration_minutes == 10080:
        return "seven_day", "Weekly"
    if duration_minutes == 43200:
        return "spend_limit", "Monthly"
    candidate = slot.lower()
    if SAFE_WINDOW_ID_RE.match(candidate):
        label = f"{duration_minutes // 60}h" if duration_minutes >= 60 and duration_minutes % 60 == 0 else f"{duration_minutes}m"
        return candidate, label
    return f"window_{duration_minutes}m", f"{duration_minutes}m"


# ── 1. Codex rollout JSONL reader ───────────────────────────────────────────

def _codex_sessions_dir(environ: dict, home: Path) -> Path:
    codex_home = environ.get("CODEX_HOME")
    base = Path(codex_home).expanduser() if codex_home else (home / ".codex")
    return base / "sessions"


def _find_codex_rollout_files(sessions_dir: Path) -> list[Path]:
    """Locate `rollout-*.jsonl` under `sessions_dir` newest-first, symlink-safe."""
    if not sessions_dir.exists() or sessions_dir.is_symlink() or not sessions_dir.is_dir():
        return []
    found: list[tuple[float, str, Path]] = []
    # Walk cleanly without following symlinks (do not use os.walk(followlinks=True)).
    stack = [sessions_dir]
    visited = 0
    while stack and visited < 5000:
        current = stack.pop()
        try:
            entries = list(os.scandir(current))
        except OSError:
            continue
        for entry in entries:
            visited += 1
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    stack.append(Path(entry.path))
                elif entry.is_file(follow_symlinks=False) and entry.name.startswith("rollout-") and entry.name.endswith(".jsonl"):
                    st = entry.stat(follow_symlinks=False)
                    found.append((st.st_mtime, entry.path, Path(entry.path)))
            except OSError:
                continue
    found.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [item[2] for item in found[:MAX_ROLLOUT_FILES]]


def _read_tail_chunks(path: Path) -> list[bytes]:
    size = path.stat().st_size
    start = max(0, size - MAX_ROLLOUT_TAIL_BYTES)
    with path.open("rb") as handle:
        if start > 0:
            handle.seek(start)
        raw_bytes = handle.read(MAX_ROLLOUT_TAIL_BYTES)
    chunks = raw_bytes.splitlines()
    if start > 0 and chunks:
        # First slice may begin mid-record when seeking into a large file.
        chunks = chunks[1:]
    return chunks


def _parse_codex_rate_limits(rate_limits, observed_raw, now_iso: str, connector_name: str) -> dict | None:
    if not isinstance(rate_limits, dict):
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    observed_at = _epoch_to_iso(observed_raw) if observed_raw is not None else now_iso
    checked_at = _clamp_checked_at(observed_at, now_iso)

    windows = []
    seen_ids: set[str] = set()
    for slot in ("primary", "secondary"):
        bucket = rate_limits.get(slot)
        if bucket is None:
            continue
        if not isinstance(bucket, dict):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        if "used_percent" not in bucket or "window_minutes" not in bucket:
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        used_percent = _validate_percent(bucket.get("used_percent"))
        duration_minutes = _validate_duration_minutes(bucket.get("window_minutes"))
        win_id, label = _window_meta_for_minutes(duration_minutes, slot)
        if win_id in seen_ids:
            win_id = slot if SAFE_WINDOW_ID_RE.match(slot) and slot not in seen_ids else f"slot_{slot}"
        seen_ids.add(win_id)
        resets_raw = bucket.get("resets_at")
        resets_at = _epoch_to_iso(resets_raw) if resets_raw is not None else None
        windows.append(_make_percent_window(win_id, label, used_percent, duration_minutes, resets_at=resets_at))

    if not windows:
        return None

    raw_limit_id = rate_limits.get("limit_id")
    if raw_limit_id is None:
        raw_suffix = "default"
    elif isinstance(raw_limit_id, str) and raw_limit_id.strip():
        # Never accept PII/email/UUID strings into providerAccountId.
        candidate = raw_limit_id.strip()
        if "@" in candidate or UUID_RE.match(candidate):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        raw_suffix = candidate
    else:
        raise C.Refusal("QUOTA_SOURCE_SHAPE")

    source_info = C.SOURCES["codex"]
    return {
        "schemaVersion": USAGE_QUOTA_SCHEMA,
        "sourceProduct": source_info["sourceProduct"],
        "provider": source_info["provider"],
        "providerAccountId": _sanitize_account_id("codex", raw_suffix),
        "label": _clean_label(f"Codex ({raw_suffix})", "Codex"),
        "observedAt": observed_at,
        "checkedAt": checked_at,
        "status": "reported",
        "windows": windows,
    }


def read_codex_rollout_quotas(environ: dict, home: Path, now_iso: str, connector_name: str) -> tuple[list[dict], bool]:
    """Return `(snapshots, source_present)` from local Codex `rollout-*.jsonl` files."""
    sessions_dir = _codex_sessions_dir(environ, home)
    files = _find_codex_rollout_files(sessions_dir)
    if not files:
        return [], False

    for path in files:
        if _has_symlink_component(path, sessions_dir) or not _safe_stat_is_regular(path):
            continue
        try:
            chunks = _read_tail_chunks(path)
        except OSError:
            continue
        for raw_chunk in reversed(chunks):
            stripped = raw_chunk.strip()
            if not stripped:
                continue
            try:
                parsed = json.loads(stripped.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                # A trailing partial record being appended live is ignored; earlier records remain valid.
                continue
            if not isinstance(parsed, dict):
                continue
            if parsed.get("type") != "event_msg":
                continue
            event_payload = parsed.get("payload")
            if not isinstance(event_payload, dict) or event_payload.get("type") != "token_count":
                continue
            if "rate_limits" not in event_payload or event_payload.get("rate_limits") is None:
                continue
            # Immediately project ONLY rate_limits + timestamp; drop info/prompts/messages.
            snapshot = _parse_codex_rate_limits(
                event_payload.get("rate_limits"),
                parsed.get("timestamp"),
                now_iso,
                connector_name,
            )
            if snapshot is not None:
                return [snapshot], True
    return [], True


# ── 2. Claude Desktop plan-usage-history.json reader ────────────────────────

def _claude_desktop_usage_files(environ: dict, home: Path) -> list[Path]:
    override = environ.get("RELAYHALL_CLAUDE_DESKTOP_USAGE_PATH")
    if override:
        p = Path(override).expanduser()
        return [p] if (p.exists() or p.is_symlink()) else []

    roots: list[Path] = []
    local_app_data = environ.get("LOCALAPPDATA")
    if local_app_data:
        roots.append(Path(local_app_data).expanduser() / "Claude-Data")
    roots.append(home / "AppData" / "Local" / "Claude-Data")
    roots.append(home / ".config" / "Claude")
    roots.append(home / "Library" / "Application Support" / "Claude")

    seen: set[Path] = set()
    files: list[Path] = []
    for root in roots:
        if root in seen:
            continue
        seen.add(root)
        if not root.exists() or root.is_symlink() or not root.is_dir():
            continue
        direct = root / "plan-usage-history.json"
        if direct.exists() or direct.is_symlink():
            files.append(direct)
        try:
            for entry in sorted(os.scandir(root), key=lambda e: e.name):
                if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                    continue
                candidate = Path(entry.path) / "plan-usage-history.json"
                if candidate.exists() or candidate.is_symlink():
                    files.append(candidate)
        except OSError:
            continue
    return files


def _org_pin(org_uuid: str) -> str:
    return hashlib.sha256(org_uuid.strip().lower().encode("utf-8")).hexdigest()[:24]


def _parse_claude_desktop_doc(doc, now_iso: str, connector_name: str, org_filter: str | None) -> list[dict]:
    if not isinstance(doc, dict):
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    version = doc.get("version")
    if isinstance(version, bool) or version != 2:
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    samples = doc.get("samples")
    if not isinstance(samples, list):
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    if not samples:
        return []

    latest_by_pin: dict[str, tuple[float, dict]] = {}
    tail = samples[-MAX_SAMPLES_CHECKED:]
    for sample in tail:
        if not isinstance(sample, dict):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        ts_raw = sample.get("t")
        if isinstance(ts_raw, bool) or not isinstance(ts_raw, (int, float)) or not C._finite(ts_raw) or ts_raw <= 0:
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        org_raw = sample.get("org")
        if not isinstance(org_raw, str) or not UUID_RE.match(org_raw.strip()):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        usage = sample.get("u")
        if not isinstance(usage, dict) or ("fh" not in usage and "sd" not in usage):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")

        if org_filter and org_raw.strip().lower() != org_filter.strip().lower():
            continue

        windows = []
        if "fh" in usage and usage["fh"] is not None:
            windows.append(_make_percent_window(
                "five_hour", "5-hour", _validate_percent(usage["fh"], error_code="QUOTA_SOURCE_SHAPE"), 300
            ))
        if "sd" in usage and usage["sd"] is not None:
            windows.append(_make_percent_window(
                "seven_day", "Weekly", _validate_percent(usage["sd"], error_code="QUOTA_SOURCE_SHAPE"), 10080
            ))
        if not windows:
            raise C.Refusal("QUOTA_SOURCE_SHAPE")

        pin = _org_pin(org_raw)
        observed_at = _epoch_to_iso(ts_raw)
        checked_at = _clamp_checked_at(observed_at, now_iso)
        source_info = C.SOURCES["claude-code"]
        snap = {
            "schemaVersion": USAGE_QUOTA_SCHEMA,
            "sourceProduct": source_info["sourceProduct"],
            "provider": source_info["provider"],
            "providerAccountId": f"claude-desktop-{pin}",
            "label": _clean_label(f"Claude Desktop ({pin[:8]})", "Claude Desktop"),
            "observedAt": observed_at,
            "checkedAt": checked_at,
            "status": "reported",
            "windows": windows,
        }
        prev = latest_by_pin.get(pin)
        if prev is None or ts_raw >= prev[0]:
            latest_by_pin[pin] = (float(ts_raw), snap)

    return [latest_by_pin[pin][1] for pin in sorted(latest_by_pin)]


def read_claude_desktop_quotas(environ: dict, home: Path, now_iso: str, connector_name: str) -> tuple[list[dict], bool]:
    """Return `(snapshots, source_present)` from local Claude Desktop usage files."""
    files = _claude_desktop_usage_files(environ, home)
    if not files:
        return [], False

    org_filter = environ.get("CLAUDE_CODE_ORGANIZATION_UUID") or None
    if org_filter and not UUID_RE.match(org_filter.strip()):
        org_filter = None

    snapshots: list[dict] = []
    for path in files:
        if path.is_symlink() or not _safe_stat_is_regular(path):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        try:
            if path.stat().st_size > MAX_DESKTOP_BYTES:
                raise C.Refusal("QUOTA_SOURCE_SHAPE")
            doc = json.loads(path.read_text(encoding="utf-8"))
        except C.Refusal:
            raise
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        snapshots.extend(_parse_claude_desktop_doc(doc, now_iso, connector_name, org_filter))
    return snapshots, True


# ── 3. Claude Code CLI statusLine capture & reader ──────────────────────────

def statusline_cache_path(folder: Path) -> Path:
    return Path(folder) / C.RUNTIME_DIR / STATUSLINE_CACHE_FILE


def capture_claude_status_line(stdin_text: str, output_path: Path, wall=None) -> bool:
    """Strictly allowlist `rate_limits` from Claude Code `statusLine` stdin and cache atomically."""
    if not isinstance(stdin_text, str):
        return False
    stripped = stdin_text.strip()
    if not stripped:
        return False
    if len(stripped.encode("utf-8")) > MAX_STATUSLINE_BYTES:
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    try:
        parsed = json.loads(stripped)
    except json.JSONDecodeError:
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    if not isinstance(parsed, dict):
        raise C.Refusal("QUOTA_SOURCE_SHAPE")

    # Strictly strip cwd, session_id, transcript_path, model, workspace, cost, context_window, etc.
    rate_limits = parsed.get("rate_limits")
    if rate_limits is None:
        return False
    if not isinstance(rate_limits, dict):
        raise C.Refusal("QUOTA_SOURCE_SHAPE")

    windows = []
    for win_id in STATUSLINE_WINDOWS:
        bucket = rate_limits.get(win_id)
        if bucket is None:
            continue
        if not isinstance(bucket, dict):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        if "used_percentage" in bucket and bucket["used_percentage"] is not None:
            raw_pct = bucket["used_percentage"]
        elif "utilization" in bucket and bucket["utilization"] is not None:
            raw_pct = bucket["utilization"]
        else:
            continue
        used_percent = _validate_percent(raw_pct)
        duration_minutes, label = CLAUDE_WINDOW_DURATIONS[win_id]
        entry = {
            "id": win_id,
            "label": label,
            "usedPercent": used_percent,
            "durationMinutes": duration_minutes,
        }
        if bucket.get("resets_at") is not None:
            entry["resetsAt"] = _epoch_to_iso(bucket["resets_at"])
        windows.append(entry)

    if not windows:
        return False

    now_iso = C.iso_now(wall)
    record = {
        "schemaVersion": STATUSLINE_SCHEMA,
        "observedAt": now_iso,
        "windows": windows,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    C._write_json(output_path, record)
    return True


def read_claude_statusline_quotas(folder: Path, now_iso: str, connector_name: str) -> tuple[list[dict], bool]:
    """Return `(snapshots, source_present)` from `<folder>/collector/claude-statusline.json`."""
    path = statusline_cache_path(folder)
    if not path.exists() and not path.is_symlink():
        return [], False
    if path.is_symlink() or not _safe_stat_is_regular(path):
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    if not isinstance(doc, dict) or doc.get("schemaVersion") != STATUSLINE_SCHEMA:
        raise C.Refusal("QUOTA_SOURCE_SHAPE")
    observed_raw = doc.get("observedAt")
    observed_at = _epoch_to_iso(observed_raw)
    checked_at = _clamp_checked_at(observed_at, now_iso)
    raw_windows = doc.get("windows")
    if not isinstance(raw_windows, list) or not raw_windows:
        raise C.Refusal("QUOTA_SOURCE_SHAPE")

    windows = []
    for item in raw_windows:
        if not isinstance(item, dict):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        win_id = item.get("id")
        if not isinstance(win_id, str) or not SAFE_WINDOW_ID_RE.match(win_id):
            raise C.Refusal("QUOTA_SOURCE_SHAPE")
        label = item.get("label") if isinstance(item.get("label"), str) and item.get("label").strip() else win_id
        raw_used = item["used"] if "used" in item else item.get("usedPercent")
        used_percent = _validate_percent(raw_used)
        duration_minutes = _validate_duration_minutes(item.get("durationMinutes"))
        resets_at = _epoch_to_iso(item["resetsAt"]) if item.get("resetsAt") is not None else None
        windows.append(_make_percent_window(win_id, label, used_percent, duration_minutes, resets_at=resets_at))

    source_info = C.SOURCES["claude-code"]
    return [{
        "schemaVersion": USAGE_QUOTA_SCHEMA,
        "sourceProduct": source_info["sourceProduct"],
        "provider": source_info["provider"],
        "providerAccountId": _sanitize_account_id("claude-cli", connector_name),
        "label": _clean_label(f"Claude Code ({connector_name})", "Claude Code"),
        "observedAt": observed_at,
        "checkedAt": checked_at,
        "status": "reported",
        "windows": windows,
    }], True


# ── Cycle orchestrator (shared by cmd_run and daemon cycle) ─────────────────

def _read_local_sources(harness: str, folder: Path, environ: dict, home: Path, now_iso: str, connector_name: str):
    """Return `(snapshots, source_present, product_tags)` for `harness`."""
    if harness == "codex":
        snaps, present = read_codex_rollout_quotas(environ, home, now_iso, connector_name)
        return snaps, present, ["codex"] if snaps else []
    if harness == "claude-code":
        desktop_snaps, desktop_present = read_claude_desktop_quotas(environ, home, now_iso, connector_name)
        cli_snaps, cli_present = read_claude_statusline_quotas(folder, now_iso, connector_name)
        snaps = desktop_snaps + cli_snaps
        tags = []
        if desktop_snaps:
            tags.append("claude-desktop")
        if cli_snaps:
            tags.append("claude-code")
        return snaps, (desktop_present or cli_present), tags
    return [], False, []


def _record_local_state(folder: Path, status: str, now_iso: str, posted: int = 0, error_code: str | None = None,
                        sources: list[str] | None = None) -> None:
    runtime = folder / C.RUNTIME_DIR
    runtime.mkdir(parents=True, exist_ok=True)
    record = {
        "schemaVersion": "rh.local-quota-state/1",
        "checkedAt": now_iso,
        "status": status,
        "posted": int(posted),
        "sources": list(sources or []),
    }
    if error_code:
        record["errorCode"] = error_code
    C._write_json(runtime / LOCAL_STATE_FILE, record)


def _failure_snapshot(harness: str, connector_name: str, now_iso: str, failure_code: str) -> dict:
    source_info = C.SOURCES.get(harness) or {"provider": harness, "sourceProduct": harness}
    return {
        "schemaVersion": USAGE_QUOTA_SCHEMA,
        "sourceProduct": source_info["sourceProduct"],
        "provider": source_info["provider"],
        "providerAccountId": _sanitize_account_id(harness, connector_name),
        "label": _clean_label(f"{source_info['sourceProduct']} ({connector_name})", source_info["sourceProduct"]),
        "observedAt": now_iso,
        "checkedAt": now_iso,
        "status": "not-reported",
        "errorCode": C.error_code_for(failure_code),
        "windows": [],
    }


def _post_and_verify(api: C.BoardApi, pacer_inst: C.PostPacer, budget: C.Budget, manifest: dict, snapshot: dict) -> str:
    answer, _retries = pacer_inst.post(lambda: api("POST", "/telemetry/quotas", snapshot), budget)
    C.need(
        isinstance(answer, dict)
        and answer.get("schemaVersion") == USAGE_QUOTA_SCHEMA
        and answer.get("outcome") in ("accepted", "duplicate", "older"),
        "REPORT_RESPONSE",
    )
    rows = api("GET", "/telemetry/quotas")
    C.need(isinstance(rows, dict) and rows.get("truncated") is False and isinstance(rows.get("accounts"), list),
           "READBACK_TRUNCATED")
    connector_id = (manifest.get("principal") or {}).get("id")
    found = [
        row for row in rows["accounts"]
        if isinstance(row, dict)
        and (connector_id is None or row.get("connectorId") == connector_id)
        and row.get("provider") == snapshot["provider"]
        and row.get("providerAccountId") == snapshot["providerAccountId"]
    ]
    C.need(len(found) == 1, "READBACK_MISSING")
    if answer["outcome"] != "older":
        C.need(all(found[0].get(k) == v for k, v in snapshot.items()), "READBACK_MISMATCH")
    return answer["outcome"]


def _emit_refusal_health(api: C.BoardApi, pacer_inst: C.PostPacer, harness: str, failure_code: str,
                         now_iso: str, budget: C.Budget) -> None:
    product = C.source_product(harness)
    hour = now_iso[:13]
    event = {
        "schema_version": "rh.ai.telemetry/1.0",
        "event_id": f"connector.collector.refused.{failure_code}:{product}:{hour}"[:128],
        "occurred_at": now_iso,
        "source": {
            "product": product,
            "adapter": "relayhall-connector",
            "adapter_version": C.COLLECTOR_VERSION,
            "mechanism": "push",
        },
        "kind": "health",
        "phase": "failed",
        "outcome": {"status": "failed", "error_type": f"connector.collector.refused.{failure_code}"[:80]},
    }
    try:
        pacer_inst.post(lambda: api("POST", "/telemetry/events", event), budget)
    except Exception:
        pass


def collect_local_quotas(
    manifest: dict,
    folder: Path,
    credential_loader,
    *,
    environ: dict | None = None,
    home: Path | None = None,
    opener=None,
    wall=None,
    pacer: C.PostPacer | None = None,
) -> dict:
    """Read local harness quota files and post `rh.usage-quota/1` windows to the board.

    Returns `{status, outcome, posted, errorCode, sources}` where `status == "no-source"`
    signals the caller to fall back cleanly to E1216 `declare_not_configured`.
    """
    harness = (manifest.get("harness") or "").strip().lower()
    if harness not in ("codex", "claude-code"):
        return {"status": "no-source", "outcome": "no-source", "posted": 0, "errorCode": None, "sources": []}

    env = dict(os.environ if environ is None else environ)
    resolved_home = Path.home() if home is None else Path(home)
    connector_name = str(manifest.get("name") or harness)
    now_iso = C.iso_now(wall)
    pacer_inst = pacer or C.PostPacer()

    try:
        snapshots, present, sources = _read_local_sources(harness, folder, env, resolved_home, now_iso, connector_name)
    except C.Refusal as refusal:
        code = refusal.code if refusal.code in C.CODES else "QUOTA_SOURCE_SHAPE"
        _record_local_state(folder, "refused", now_iso, posted=0, error_code=code)
        try:
            token = credential_loader()
        except Exception:
            token = None
        if token and manifest.get("board"):
            budget = C.Budget(30)
            api = C.BoardApi(manifest["board"], token, opener, budget)
            _emit_refusal_health(api, pacer_inst, harness, code, now_iso, budget)
            try:
                _post_and_verify(
                    api, pacer_inst, budget, manifest,
                    _failure_snapshot(harness, connector_name, now_iso, code),
                )
            except Exception:
                pass
        return {"status": "refused", "outcome": f"refused ({code})", "posted": 0, "errorCode": code, "sources": []}

    if not present:
        return {"status": "no-source", "outcome": "no-source", "posted": 0, "errorCode": None, "sources": []}

    if not snapshots:
        _record_local_state(folder, "waiting", now_iso, posted=0)
        return {"status": "waiting", "outcome": "local quota source present, awaiting first window", "posted": 0,
                "errorCode": None, "sources": []}

    try:
        token = credential_loader()
    except Exception:
        _record_local_state(folder, "failed", now_iso, posted=0, error_code="CUSTODY_READ_FAILED", sources=sources)
        return {"status": "failed", "outcome": "custody unavailable", "posted": 0,
                "errorCode": "CUSTODY_READ_FAILED", "sources": sources}

    budget = C.Budget(30)
    api = C.BoardApi(manifest["board"], token, opener, budget)
    posted = 0
    for snap in snapshots:
        try:
            _post_and_verify(api, pacer_inst, budget, manifest, snap)
        except C.Refusal as failure:
            err_code = C.code_of(failure)
            _record_local_state(folder, "failed", now_iso, posted=posted, error_code=err_code, sources=sources)
            return {"status": "failed", "outcome": f"quota post failed ({err_code})", "posted": posted,
                    "errorCode": err_code, "sources": sources}
        posted += 1

    _record_local_state(folder, "ok", now_iso, posted=posted, sources=sources)
    return {"status": "ok", "outcome": f"local quotas posted ({posted}, {', '.join(sources)})", "posted": posted,
            "errorCode": None, "sources": sources}
