"""Historical telemetry backfill importers for Claude Code (1fa0fd4b) and Codex (4b5f4bcb).

Reads local session JSONL transcripts under a strict Tier-0 allowlist (never
prompts, thinking, responses, tool arguments, file paths, or error messages),
attributes each event to its original RFC3339 timestamp (`occurred_at`), and
uploads deterministic-ID batches to `POST /telemetry/events/batch?mode=backfill`
so repeat runs are idempotently deduplicated server-side (`ON CONFLICT
(idempotency_key) DO NOTHING`) and never double-count rollups.
"""

import datetime
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

try:
    from relayhall_http import safe_urlopen
except ModuleNotFoundError as _http_missing:
    if _http_missing.name != "relayhall_http":
        raise
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from relayhall_http import safe_urlopen

BATCH_MAX_RECORDS = 500
BATCH_MAX_BYTES = 950_000
BATCH_SPACING_S = 10.5
RETRY_MAX = 3
RETRY_CAP_S = 30.0

WATERMARK_SCHEMA = 1
EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh", "max"})
IDENTIFIER_RE = re.compile(r"^[A-Za-z0-9._:@+\-]{1,200}$")
CORRELATION_ID_RE = re.compile(r"^[A-Za-z0-9._:@+\-]{1,128}$")
MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9._:+\-/]{1,80}$")
VERSION_RE = re.compile(r"^v?\d{1,6}(\.\d{1,6}){0,3}([.\-+][A-Za-z0-9.\-]{1,24})?$")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$")
DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

CLAUDE_ADAPTER = "claude-code-transcript"
CODEX_ADAPTER = "codex-transcript"
ADAPTER_VERSION = "1.0.0"
MIN_TS_EPOCH = datetime.datetime(2020, 1, 1, tzinfo=datetime.timezone.utc).timestamp()


class BackfillError(Exception):
    """Named CLI/transport failure without echoing untrusted text."""


def _plain_file(path):
    try:
        return path.is_file() and not path.is_symlink()
    except OSError:
        return False


def _plain_dir(path):
    try:
        return path.is_dir() and not path.is_symlink()
    except OSError:
        return False


def _non_neg_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _iso_normal(raw):
    if not isinstance(raw, str) or len(raw) > 64:
        return None
    text = raw.strip()
    if not ISO_RE.fullmatch(text):
        return None
    try:
        dt = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    dt_utc = dt.astimezone(datetime.timezone.utc)
    if dt_utc.timestamp() < MIN_TS_EPOCH:
        return None
    if dt_utc.microsecond:
        return dt_utc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt_utc.microsecond:06d}Z"
    return dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")


def _epoch(iso):
    if not iso:
        return None
    try:
        return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def parse_bound(raw, end_of_day=False):
    if raw is None:
        return None
    text = str(raw).strip()
    if DATE_ONLY_RE.fullmatch(text):
        dt = datetime.datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
        if end_of_day:
            dt = dt + datetime.timedelta(days=1) - datetime.timedelta(microseconds=1)
        return dt.timestamp()
    norm = _iso_normal(text)
    if norm is None:
        raise BackfillError(f"Timestamp must be YYYY-MM-DD or RFC3339: {text!r}")
    return _epoch(norm)


def _safe_correlation_id(raw):
    if isinstance(raw, str) and CORRELATION_ID_RE.fullmatch(raw):
        return raw
    if isinstance(raw, str) and raw:
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]
    return None


def _safe_event_id(prefix, *parts):
    joined = ":".join([prefix, *(str(p) for p in parts)])
    if IDENTIFIER_RE.fullmatch(joined):
        return joined
    digest = hashlib.sha256(joined.encode("utf-8")).hexdigest()[:32]
    return f"{prefix}:{digest}"


def _safe_model(raw):
    if isinstance(raw, str):
        candidate = raw.strip()
        if MODEL_NAME_RE.fullmatch(candidate):
            return candidate
    return None


def _safe_version(raw):
    if isinstance(raw, str):
        candidate = raw.strip()
        if VERSION_RE.fullmatch(candidate):
            return candidate
    return None


def _safe_effort(raw):
    if isinstance(raw, str):
        val = raw.strip().lower()
        if val in EFFORTS:
            return val
    return None


def _infer_provider(model, fallback=None):
    low = (model or "").lower()
    if low.startswith("claude-"):
        return "anthropic"
    if low.startswith(("gpt-", "o1", "o3", "o4", "codex")):
        return "openai"
    if low.startswith("gemini-"):
        return "google"
    if isinstance(fallback, str) and MODEL_NAME_RE.fullmatch(fallback):
        return fallback.lower()
    return None


def _path_key(path):
    return hashlib.sha256(str(Path(path).resolve()).encode("utf-8")).hexdigest()


def default_watermark_path(environ=None):
    env = os.environ if environ is None else environ
    local = env.get("LOCALAPPDATA")
    if local:
        return Path(local) / "RelayHall" / "telemetry-backfill-watermarks.json"
    home = env.get("HOME") or env.get("USERPROFILE") or str(Path.home())
    return Path(home) / ".relayhall" / "telemetry-backfill-watermarks.json"


def load_watermarks(path):
    p = Path(path)
    if not _plain_file(p):
        return {"schemaVersion": WATERMARK_SCHEMA, "files": {}}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"schemaVersion": WATERMARK_SCHEMA, "files": {}}
    if not isinstance(data, dict) or data.get("schemaVersion") != WATERMARK_SCHEMA:
        return {"schemaVersion": WATERMARK_SCHEMA, "files": {}}
    files = data.get("files")
    if not isinstance(files, dict):
        return {"schemaVersion": WATERMARK_SCHEMA, "files": {}}
    cleaned = {}
    for k, v in files.items():
        if isinstance(k, str) and re.fullmatch(r"[0-9a-f]{64}", k) and isinstance(v, dict):
            if _non_neg_int(v.get("size")) and _non_neg_int(v.get("mtimeNs")):
                cleaned[k] = {"size": v["size"], "mtimeNs": v["mtimeNs"], "events": int(v.get("events") or 0)}
    return {"schemaVersion": WATERMARK_SCHEMA, "files": cleaned}


def save_watermarks(path, state):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2, sort_keys=True, ensure_ascii=True), encoding="utf-8")
    os.replace(tmp, p)


def discover_claude_code_files(custom_path=None, environ=None):
    env = os.environ if environ is None else environ
    if custom_path is not None:
        root = Path(custom_path)
    else:
        cfg = env.get("CLAUDE_CONFIG_DIR")
        if cfg:
            root = Path(cfg) / "projects"
        else:
            home = env.get("HOME") or env.get("USERPROFILE") or str(Path.home())
            root = Path(home) / ".claude" / "projects"
    return _discover_jsonl(root)


def discover_codex_files(custom_path=None, environ=None):
    env = os.environ if environ is None else environ
    if custom_path is not None:
        root = Path(custom_path)
    else:
        codex_home = env.get("CODEX_HOME")
        if codex_home:
            root = Path(codex_home) / "sessions"
        else:
            home = env.get("HOME") or env.get("USERPROFILE") or str(Path.home())
            root = Path(home) / ".codex" / "sessions"
    return _discover_jsonl(root)


def _discover_jsonl(root):
    if _plain_file(root):
        return [root] if root.suffix == ".jsonl" else []
    if not _plain_dir(root):
        return []
    found = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if not (Path(dirpath) / d).is_symlink())
        for name in sorted(filenames):
            if not name.endswith(".jsonl"):
                continue
            candidate = Path(dirpath) / name
            if _plain_file(candidate):
                found.append(candidate)
    return found


def _make_envelope(product, adapter, event_id, kind, phase, occurred_at, session_id,
                   adapter_version=None, parent_session_id=None, request_id=None,
                   model=None, usage=None, outcome_status=None, minor=2):
    has_effort = isinstance(model, dict) and "reasoning_effort" in model
    has_12 = minor >= 2 and bool(parent_session_id)
    schema = "rh.ai.telemetry/1.2" if has_12 else ("rh.ai.telemetry/1.1" if has_effort else "rh.ai.telemetry/1.0")
    source = {
        "product": product,
        "adapter": adapter,
        "adapter_version": _safe_version(adapter_version) or ADAPTER_VERSION,
        "mechanism": "pull",
    }
    correlation = {"session_id": session_id}
    if request_id:
        req = _safe_correlation_id(request_id)
        if req:
            correlation["request_id"] = req
    if has_12:
        correlation["parent_session_id"] = parent_session_id
    record = {
        "schema_version": schema,
        "event_id": event_id,
        "occurred_at": occurred_at,
        "source": source,
        "kind": kind,
        "phase": phase,
        "correlation": correlation,
    }
    if model:
        record["model"] = model
    if usage:
        record["usage"] = usage
    if outcome_status:
        record["outcome"] = {"status": outcome_status}
    return record


def parse_claude_code_file(path, minor=2):
    """Parse one Claude Code session JSONL file into deduplicated Tier-0 envelopes."""
    p = Path(path)
    stem_sid = _safe_correlation_id(p.stem)
    parent_sid = None
    if p.parent.name == "subagents" and p.parent.parent.name:
        parent_sid = _safe_correlation_id(p.parent.parent.name)

    session_id = stem_sid
    adapter_version = None
    timestamps = []
    # Coalesce streaming assistant lines per (session_id, message.id / requestId / uuid).
    # Claude Code writes one assistant JSONL line per content block (thinking, text, tool_use)
    # with the same cumulative message.usage; keeping the last entry prevents 2x-3x overcounting.
    messages = {}
    message_order = []
    cost_state = None
    ignored_lines = 0

    try:
        with p.open("r", encoding="utf-8", errors="replace") as handle:
            for line_no, raw_line in enumerate(handle, start=1):
                text = raw_line.strip()
                if not text:
                    continue
                try:
                    rec = json.loads(text)
                except ValueError:
                    ignored_lines += 1
                    continue
                if not isinstance(rec, dict):
                    ignored_lines += 1
                    continue

                if rec.get("sessionId") and not session_id:
                    session_id = _safe_correlation_id(rec.get("sessionId"))
                elif isinstance(rec.get("sessionId"), str) and stem_sid == _safe_correlation_id(p.stem):
                    cand = _safe_correlation_id(rec.get("sessionId"))
                    if cand:
                        session_id = cand

                if adapter_version is None and rec.get("version"):
                    adapter_version = _safe_version(rec.get("version"))

                ts = _iso_normal(rec.get("timestamp"))
                if ts:
                    timestamps.append((_epoch(ts), ts))

                rtype = rec.get("type")
                if rtype == "assistant" and ts is not None:
                    msg = rec.get("message")
                    if not isinstance(msg, dict):
                        continue
                    usage_raw = msg.get("usage")
                    if not isinstance(usage_raw, dict):
                        continue
                    dedup_key = (
                        (msg.get("id") if isinstance(msg.get("id"), str) and msg.get("id") else None)
                        or (rec.get("requestId") if isinstance(rec.get("requestId"), str) and rec.get("requestId") else None)
                        or (rec.get("uuid") if isinstance(rec.get("uuid"), str) and rec.get("uuid") else None)
                        or f"line-{line_no}"
                    )
                    if dedup_key not in messages:
                        message_order.append(dedup_key)
                    messages[dedup_key] = {
                        "key": dedup_key,
                        "ts": ts,
                        "request_id": rec.get("requestId"),
                        "resolved_model": _safe_model(msg.get("model")),
                        "requested_model": _safe_model(rec.get("requestedModel")),
                        "effort": _safe_effort(rec.get("perTurnEffort") or rec.get("effort")),
                        "stop_reason": msg.get("stop_reason"),
                        "is_error": bool(rec.get("isApiErrorMessage")) or msg.get("stop_reason") == "error",
                        "usage": usage_raw,
                    }
                elif rtype == "cost-state":
                    cost_state = rec
    except OSError:
        return [], ignored_lines

    if not session_id or not timestamps:
        return [], ignored_lines

    if parent_sid == session_id:
        parent_sid = None

    timestamps.sort(key=lambda item: item[0])
    min_ts = timestamps[0][1]
    max_ts = timestamps[-1][1]

    events = [
        _make_envelope(
            "claude-code", CLAUDE_ADAPTER,
            _safe_event_id("cc-hist", session_id, "start"),
            "session", "started", min_ts, session_id,
            adapter_version=adapter_version, parent_session_id=parent_sid, minor=minor,
        )
    ]

    for key in message_order:
        entry = messages[key]
        u = entry["usage"]
        usage = {"requests": 1}
        for src_k, dst_k in (
            ("input_tokens", "input_tokens"),
            ("output_tokens", "output_tokens"),
            ("cache_read_input_tokens", "cached_read_tokens"),
            ("cache_creation_input_tokens", "cached_write_tokens"),
        ):
            if _non_neg_int(u.get(src_k)):
                usage[dst_k] = u[src_k]
        details = u.get("output_tokens_details")
        if isinstance(details, dict) and _non_neg_int(details.get("thinking_tokens")):
            usage["reasoning_tokens"] = details["thinking_tokens"]

        resolved = entry["resolved_model"]
        requested = entry["requested_model"]
        model = None
        if resolved or requested or entry["effort"]:
            model = {"operation": "chat"}
            provider = _infer_provider(resolved or requested, "anthropic")
            if provider:
                model["provider"] = provider
            if resolved:
                model["resolved"] = resolved
            if requested:
                model["requested"] = requested
            if entry["effort"]:
                model["reasoning_effort"] = entry["effort"]

        events.append(
            _make_envelope(
                "claude-code", CLAUDE_ADAPTER,
                _safe_event_id("cc-hist", session_id, "msg", key),
                "model_call", "completed", entry["ts"], session_id,
                adapter_version=adapter_version, parent_session_id=parent_sid,
                request_id=entry["request_id"], model=model, usage=usage,
                outcome_status="error" if entry["is_error"] else "ok", minor=minor,
            )
        )

    if isinstance(cost_state, dict):
        model_usage = cost_state.get("modelUsage")
        emitted_model_cost = False
        if isinstance(model_usage, dict):
            for model_name in sorted(model_usage):
                info = model_usage[model_name]
                if not isinstance(info, dict):
                    continue
                cost_usd = info.get("costUSD")
                if isinstance(cost_usd, (int, float)) and not isinstance(cost_usd, bool) and cost_usd > 0:
                    emitted_model_cost = True
                    safe_m = _safe_model(model_name)
                    model_blk = {"provider": _infer_provider(safe_m, "anthropic"), "resolved": safe_m, "operation": "chat"} if safe_m else None
                    events.append(
                        _make_envelope(
                            "claude-code", CLAUDE_ADAPTER,
                            _safe_event_id("cc-hist", session_id, "cost", model_name),
                            "usage", "completed", max_ts, session_id,
                            adapter_version=adapter_version, parent_session_id=parent_sid,
                            model=model_blk,
                            usage={"cost": {"amount": f"{float(cost_usd):.8f}".rstrip("0").rstrip("."), "currency": "USD", "basis": "estimated"}},
                            minor=minor,
                        )
                    )
        if not emitted_model_cost:
            total_cost = cost_state.get("totalCostUSD")
            if isinstance(total_cost, (int, float)) and not isinstance(total_cost, bool) and total_cost > 0:
                events.append(
                    _make_envelope(
                        "claude-code", CLAUDE_ADAPTER,
                        _safe_event_id("cc-hist", session_id, "cost", "total"),
                        "usage", "completed", max_ts, session_id,
                        adapter_version=adapter_version, parent_session_id=parent_sid,
                        usage={"cost": {"amount": f"{float(total_cost):.8f}".rstrip("0").rstrip("."), "currency": "USD", "basis": "estimated"}},
                        minor=minor,
                    )
                )

    events.append(
        _make_envelope(
            "claude-code", CLAUDE_ADAPTER,
            _safe_event_id("cc-hist", session_id, "end"),
            "session", "completed", max_ts, session_id,
            adapter_version=adapter_version, parent_session_id=parent_sid, minor=minor,
        )
    )
    return events, ignored_lines


def _stem_session_id(path):
    stem = Path(path).stem
    match = re.search(r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$", stem)
    if match:
        return match.group(1).lower()
    return _safe_correlation_id(stem)


def parse_codex_file(path, minor=2):
    """Parse one Codex session JSONL file into deduplicated Tier-0 envelopes."""
    p = Path(path)
    session_id = _stem_session_id(p)
    adapter_version = None
    default_provider = "openai"
    current_model = None
    current_effort = None
    timestamps = []
    model_events = []
    prev_totals = None
    step_idx = 0
    ignored_lines = 0

    try:
        with p.open("r", encoding="utf-8", errors="replace") as handle:
            for raw_line in handle:
                text = raw_line.strip()
                if not text:
                    continue
                try:
                    rec = json.loads(text)
                except ValueError:
                    ignored_lines += 1
                    continue
                if not isinstance(rec, dict):
                    ignored_lines += 1
                    continue

                ts = _iso_normal(rec.get("timestamp"))
                if ts:
                    timestamps.append((_epoch(ts), ts))

                rtype = rec.get("type")
                payload = rec.get("payload") if isinstance(rec.get("payload"), dict) else {}

                if rtype == "session_meta":
                    sid = _safe_correlation_id(payload.get("id"))
                    if sid:
                        session_id = sid
                    if payload.get("cli_version"):
                        adapter_version = _safe_version(payload.get("cli_version"))
                    if isinstance(payload.get("model_provider"), str) and MODEL_NAME_RE.fullmatch(payload["model_provider"]):
                        default_provider = payload["model_provider"].lower()
                    meta_ts = _iso_normal(payload.get("timestamp"))
                    if meta_ts:
                        timestamps.append((_epoch(meta_ts), meta_ts))
                elif rtype == "turn_context":
                    m = _safe_model(payload.get("model"))
                    if m:
                        current_model = m
                    eff = _safe_effort(payload.get("effort") or payload.get("reasoning_effort"))
                    if eff:
                        current_effort = eff
                elif rtype == "event_msg" and payload.get("type") == "token_count":
                    info = payload.get("info")
                    if not isinstance(info, dict) or ts is None:
                        continue
                    total_u = info.get("total_token_usage")
                    last_u = info.get("last_token_usage")
                    delta = None
                    if isinstance(total_u, dict):
                        cur = (
                            total_u.get("input_tokens") if _non_neg_int(total_u.get("input_tokens")) else 0,
                            total_u.get("cached_input_tokens") if _non_neg_int(total_u.get("cached_input_tokens")) else 0,
                            total_u.get("output_tokens") if _non_neg_int(total_u.get("output_tokens")) else 0,
                            total_u.get("reasoning_output_tokens") if _non_neg_int(total_u.get("reasoning_output_tokens")) else 0,
                        )
                        if prev_totals is None:
                            delta = cur
                            prev_totals = cur
                        elif cur == prev_totals:
                            # Codex emits duplicate token_count lines ~200ms apart with unchanged totals.
                            continue
                        elif all(cur[i] >= prev_totals[i] for i in range(4)):
                            delta = tuple(cur[i] - prev_totals[i] for i in range(4))
                            prev_totals = cur
                        else:
                            prev_totals = cur
                    if delta is None and isinstance(last_u, dict):
                        delta = (
                            last_u.get("input_tokens") if _non_neg_int(last_u.get("input_tokens")) else 0,
                            last_u.get("cached_input_tokens") if _non_neg_int(last_u.get("cached_input_tokens")) else 0,
                            last_u.get("output_tokens") if _non_neg_int(last_u.get("output_tokens")) else 0,
                            last_u.get("reasoning_output_tokens") if _non_neg_int(last_u.get("reasoning_output_tokens")) else 0,
                        )
                    if not delta or sum(delta) == 0:
                        continue
                    step_idx += 1
                    usage = {
                        "requests": 1,
                        "input_tokens": delta[0],
                        "cached_read_tokens": delta[1],
                        "output_tokens": delta[2],
                        "reasoning_tokens": delta[3],
                    }
                    model = None
                    if current_model or current_effort:
                        model = {"operation": "chat"}
                        prov = _infer_provider(current_model, default_provider)
                        if prov:
                            model["provider"] = prov
                        if current_model:
                            model["resolved"] = current_model
                        if current_effort:
                            model["reasoning_effort"] = current_effort
                    model_events.append((step_idx, ts, model, usage))
                elif rtype == "thread.started":
                    tid = _safe_correlation_id(rec.get("thread_id"))
                    if tid:
                        session_id = tid
                elif rtype == "turn.completed" and ts is not None and isinstance(rec.get("usage"), dict):
                    u = rec["usage"]
                    step_idx += 1
                    usage = {"requests": 1}
                    for src_k, dst_k in (
                        ("input_tokens", "input_tokens"),
                        ("cached_input_tokens", "cached_read_tokens"),
                        ("cache_write_input_tokens", "cached_write_tokens"),
                        ("output_tokens", "output_tokens"),
                        ("reasoning_output_tokens", "reasoning_tokens"),
                    ):
                        if _non_neg_int(u.get(src_k)):
                            usage[dst_k] = u[src_k]
                    model_events.append((step_idx, ts, {"provider": default_provider, "operation": "chat"}, usage))
    except OSError:
        return [], ignored_lines

    if not session_id or not timestamps:
        return [], ignored_lines

    timestamps.sort(key=lambda item: item[0])
    min_ts = timestamps[0][1]
    max_ts = timestamps[-1][1]

    events = [
        _make_envelope(
            "codex", CODEX_ADAPTER,
            _safe_event_id("codex-hist", session_id, "start"),
            "session", "started", min_ts, session_id,
            adapter_version=adapter_version, minor=minor,
        )
    ]
    for idx, ts, model, usage in model_events:
        events.append(
            _make_envelope(
                "codex", CODEX_ADAPTER,
                _safe_event_id("codex-hist", session_id, "step", idx),
                "model_call", "completed", ts, session_id,
                adapter_version=adapter_version, model=model, usage=usage,
                outcome_status="ok", minor=minor,
            )
        )
    events.append(
        _make_envelope(
            "codex", CODEX_ADAPTER,
            _safe_event_id("codex-hist", session_id, "end"),
            "session", "completed", max_ts, session_id,
            adapter_version=adapter_version, minor=minor,
        )
    )
    return events, ignored_lines


def filter_events_by_window(events, since_epoch=None, until_epoch=None):
    if since_epoch is None and until_epoch is None:
        return list(events)
    out = []
    for ev in events:
        ts = _epoch(ev.get("occurred_at"))
        if ts is None:
            continue
        if since_epoch is not None and ts < since_epoch:
            continue
        if until_epoch is not None and ts > until_epoch:
            continue
        out.append(ev)
    return out


def chunk_ndjson_batches(items, max_records=BATCH_MAX_RECORDS, max_bytes=BATCH_MAX_BYTES):
    """Group (file_key, event) pairs into bounded NDJSON payloads."""
    batches = []
    cur_lines = []
    cur_keys = set()
    cur_bytes = 0
    for file_key, event in items:
        encoded = (json.dumps(event, ensure_ascii=True, separators=(",", ":")) + "\n").encode("utf-8")
        if cur_lines and (len(cur_lines) >= max_records or cur_bytes + len(encoded) > max_bytes):
            batches.append((b"".join(cur_lines), sorted(cur_keys), len(cur_lines)))
            cur_lines = []
            cur_keys = set()
            cur_bytes = 0
        cur_lines.append(encoded)
        cur_keys.add(file_key)
        cur_bytes += len(encoded)
    if cur_lines:
        batches.append((b"".join(cur_lines), sorted(cur_keys), len(cur_lines)))
    return batches


def post_backfill_batch(api_url, token, body_bytes):
    url = f"{api_url.rstrip('/')}/telemetry/events/batch?mode=backfill"
    req = urllib.request.Request(url, data=body_bytes, method="POST")
    req.add_header("Content-Type", "application/x-ndjson")
    req.add_header("Accept", "application/json")
    req.add_header("Authorization", f"Bearer {token}")
    try:
        with safe_urlopen(req, timeout=30) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace"), dict(resp.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read().decode("utf-8", errors="replace"), dict(err.headers)
    except (urllib.error.URLError, OSError) as err:
        raise BackfillError(f"Transport error posting backfill batch: {err}") from None


def run_backfill(
    product="all",
    custom_path=None,
    since=None,
    until=None,
    dry_run=False,
    reset_watermarks=False,
    watermark_path=None,
    post_fn=None,
    sleep_fn=time.sleep,
    environ=None,
    spacing_s=BATCH_SPACING_S,
):
    if product not in ("claude-code", "codex", "all"):
        raise BackfillError(f"Unsupported product: {product}")
    if custom_path is not None and product == "all":
        raise BackfillError("--path requires --product claude-code or --product codex")

    since_epoch = parse_bound(since, end_of_day=False)
    until_epoch = parse_bound(until, end_of_day=True)
    if since_epoch is not None and until_epoch is not None and since_epoch > until_epoch:
        raise BackfillError("--since must not be after --until")

    wm_path = Path(watermark_path) if watermark_path else default_watermark_path(environ)
    watermarks = {"schemaVersion": WATERMARK_SCHEMA, "files": {}} if reset_watermarks else load_watermarks(wm_path)

    discovered = []
    if product in ("claude-code", "all"):
        for f in discover_claude_code_files(custom_path if product == "claude-code" else None, environ):
            discovered.append(("claude-code", f))
    if product in ("codex", "all"):
        for f in discover_codex_files(custom_path if product == "codex" else None, environ):
            discovered.append(("codex", f))

    summary = {
        "product": product,
        "dryRun": bool(dry_run),
        "filesDiscovered": len(discovered),
        "filesSkippedWatermark": 0,
        "filesProcessed": 0,
        "ignoredLines": 0,
        "eventsPrepared": 0,
        "batchesSent": 0,
        "accepted": 0,
        "duplicates": 0,
        "refused": 0,
        "tokens": {
            "input": 0,
            "output": 0,
            "cachedRead": 0,
            "cachedWrite": 0,
            "reasoning": 0,
        },
        "watermarkPath": str(wm_path),
    }

    queued = []
    pending_marks = {}
    file_batch_remaining = {}

    for prod, fpath in discovered:
        try:
            st = fpath.stat()
        except OSError:
            continue
        fkey = _path_key(fpath)
        prev = watermarks["files"].get(fkey)
        if not reset_watermarks and prev and prev["size"] == st.st_size and prev["mtimeNs"] == st.st_mtime_ns:
            summary["filesSkippedWatermark"] += 1
            continue

        events, ignored = (
            parse_claude_code_file(fpath) if prod == "claude-code" else parse_codex_file(fpath)
        )
        summary["ignoredLines"] += ignored
        filtered = filter_events_by_window(events, since_epoch=since_epoch, until_epoch=until_epoch)
        summary["filesProcessed"] += 1
        pending_marks[fkey] = {"size": st.st_size, "mtimeNs": st.st_mtime_ns, "events": len(filtered)}
        for ev in filtered:
            u = ev.get("usage") or {}
            summary["tokens"]["input"] += int(u.get("input_tokens") or 0)
            summary["tokens"]["output"] += int(u.get("output_tokens") or 0)
            summary["tokens"]["cachedRead"] += int(u.get("cached_read_tokens") or 0)
            summary["tokens"]["cachedWrite"] += int(u.get("cached_write_tokens") or 0)
            summary["tokens"]["reasoning"] += int(u.get("reasoning_tokens") or 0)
            queued.append((fkey, ev))

    summary["eventsPrepared"] = len(queued)
    batches = chunk_ndjson_batches(queued)
    if dry_run or not batches:
        return summary

    if post_fn is None:
        raise BackfillError("post_fn is required when dry_run is False")

    for _, fkeys, _ in batches:
        for fk in fkeys:
            file_batch_remaining[fk] = file_batch_remaining.get(fk, 0) + 1

    for idx, (body_bytes, fkeys, _) in enumerate(batches):
        if idx > 0 and spacing_s > 0:
            sleep_fn(spacing_s)
        status, text, headers = _post_with_retry(post_fn, body_bytes, sleep_fn)
        if status >= 400:
            code = "HTTP_ERROR"
            try:
                parsed = json.loads(text)
                if isinstance(parsed, dict) and isinstance(parsed.get("code"), str):
                    code = parsed["code"]
            except ValueError:
                pass
            raise BackfillError(f"Backfill batch rejected (HTTP {status}, {code})")
        try:
            body = json.loads(text)
        except ValueError:
            raise BackfillError("Board returned non-JSON response for backfill batch") from None
        if not isinstance(body, dict) or body.get("success") is not True:
            raise BackfillError("Board returned unsuccessful response for backfill batch")

        summary["batchesSent"] += 1
        summary["accepted"] += int(body.get("accepted") or 0)
        summary["duplicates"] += int(body.get("duplicates") or 0)
        refused_here = int(body.get("refused") or 0)
        summary["refused"] += refused_here

        # Only advance watermarks for files whose batches completed with zero refused events.
        for fk in fkeys:
            if refused_here == 0:
                file_batch_remaining[fk] -= 1
                if file_batch_remaining[fk] == 0:
                    watermarks["files"][fk] = pending_marks[fk]
            else:
                file_batch_remaining[fk] = -1
        if refused_here == 0:
            save_watermarks(wm_path, watermarks)

    return summary


def _post_with_retry(post_fn, body_bytes, sleep_fn):
    for attempt in range(RETRY_MAX + 1):
        status, text, headers = post_fn(body_bytes)
        if status != 429 or attempt == RETRY_MAX:
            return status, text, headers
        retry_after = headers.get("Retry-After") or headers.get("retry-after")
        try:
            wait_s = min(RETRY_CAP_S, max(0.5, float(retry_after)))
        except (TypeError, ValueError):
            wait_s = BATCH_SPACING_S
        sleep_fn(wait_s)
    return status, text, headers
