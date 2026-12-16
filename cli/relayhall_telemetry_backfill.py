"""Historical telemetry backfill importers for Claude Code (1fa0fd4b) and Codex (4b5f4bcb).

Reads local session JSONL transcripts under a strict Tier-0 allowlist (never
prompts, thinking, responses, tool arguments, file paths, or error messages),
attributes each event to its original RFC3339 timestamp (`occurred_at`), and
uploads deterministic-ID batches to `POST /telemetry/events/batch?mode=backfill`
so repeat runs are idempotently deduplicated server-side (`ON CONFLICT
(idempotency_key) DO NOTHING`) and never double-count rollups.
"""

import calendar
from contextlib import contextmanager
from dataclasses import dataclass
import datetime
import hashlib
import http.client
import json
import os
import re
import ssl
import stat
import tempfile
import time
from urllib.parse import urlsplit, urlunsplit
from pathlib import Path

BATCH_MAX_RECORDS = 500
BATCH_MAX_BYTES = 950_000
BATCH_SPACING_S = 10.5

WATERMARK_SCHEMA = 2
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh", "max"})
IDENTIFIER_RE = re.compile(r"^[A-Za-z0-9._:@+\-]{1,200}$")
CORRELATION_ID_RE = re.compile(r"^[A-Za-z0-9._:@+\-]{1,128}$")
MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9._:+\-/]{1,80}$")
VERSION_RE = re.compile(r"^v?\d{1,6}(\.\d{1,6}){0,3}([.\-+][A-Za-z0-9.\-]{1,24})?$")
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
ISO_RE = re.compile(
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?"
    r"(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$"
)
MAX_WIRE_INTEGER = (1 << 53) - 1
NANOSECONDS = 1_000_000_000
MAX_CODEX_LINE = 16 * 1024 * 1024
CODEX_FIELDS = ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens")
CODEX_CACHE_WRITE = "cache_write_input_tokens"
CODEX_TAIL_TIMESTAMP = re.compile(r'^\s*\{\s*"timestamp"\s*:\s*"([^"]+)"')
DATE_ONLY_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")

CLAUDE_ADAPTER = "claude-code-transcript"
CODEX_ADAPTER = "codex-transcript"
ADAPTER_VERSION = "1.0.0"
MIN_TS_EPOCH = datetime.datetime(2020, 1, 1, tzinfo=datetime.timezone.utc).timestamp()


class BackfillError(Exception):
    """Named CLI/transport failure without echoing untrusted text."""


def _local_type(path, checker):
    try:
        info = path.lstat()
        return checker(info.st_mode) and not (
            getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        )
    except OSError:
        return False


def _plain_file(path):
    return _local_type(path, stat.S_ISREG)


def _plain_dir(path):
    return _local_type(path, stat.S_ISDIR)


def _non_neg_int(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _wire_uint(value):
    return _non_neg_int(value) and value <= MAX_WIRE_INTEGER


def _iso_normal(raw):
    if not isinstance(raw, str) or len(raw) > 64:
        return None
    text = raw.strip()
    match = ISO_RE.fullmatch(text)
    if not match:
        return None
    try:
        dt = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
        dt_utc = dt.astimezone(datetime.timezone.utc)
    except (ValueError, OverflowError):
        return None
    if dt_utc.timestamp() < MIN_TS_EPOCH:
        return None
    tail = (match[1] or "")[1:].ljust(9, "0")[6:]
    base = dt_utc.strftime("%Y-%m-%dT%H:%M:%S")
    if tail != "000":
        return f"{base}.{dt_utc.microsecond:06d}{tail}Z"
    return f"{base}.{dt_utc.microsecond:06d}Z" if dt_utc.microsecond else f"{base}Z"


def _epoch(iso):
    if not iso:
        return None
    try:
        match = ISO_RE.fullmatch(iso)
        if not match:
            return None
        stamp = datetime.datetime.fromisoformat(iso.replace("Z", "+00:00"))
        fraction = int((match[1] or "")[1:].ljust(9, "0"))
        return calendar.timegm(stamp.utctimetuple()) * NANOSECONDS + fraction
    except (ValueError, OverflowError):
        return None


def parse_bound(raw, end_of_day=False):
    if raw is None:
        return None
    text = str(raw).strip()
    if DATE_ONLY_RE.fullmatch(text):
        try:
            dt = datetime.datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc)
        except ValueError:
            raise BackfillError("Invalid date bound") from None
        start = calendar.timegm(dt.utctimetuple()) * NANOSECONDS
        return start + 86_400 * NANOSECONDS - 1 if end_of_day else start
    norm = _iso_normal(text)
    if norm is None:
        raise BackfillError("Timestamp must be YYYY-MM-DD or RFC3339")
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


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _json_object(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("duplicate JSON field")
    return value


def load_watermarks(path):
    empty = {"schemaVersion": WATERMARK_SCHEMA, "destinations": {}}
    if not path.exists() and not path.is_symlink():
        return empty
    if not _plain_file(path):
        raise BackfillError("Backfill receipt state is unavailable")
    try:
        data = json.loads(path.read_bytes(), object_pairs_hook=_json_object)
        if data == {"schemaVersion": 1, "files": {}}:
            return empty
        if isinstance(data, dict) and data.get("schemaVersion") == 1:
            raise BackfillError("Legacy backfill markers lack destination and receipt proof; reconcile before uploading")
        if type(data["schemaVersion"]) is not int or data["schemaVersion"] != WATERMARK_SCHEMA:
            raise ValueError
        for scope, destination in data["destinations"].items():
            if not HASH_RE.fullmatch(scope) or not HASH_RE.fullmatch(destination["owner"]):
                raise ValueError
            for product, source in destination["sources"].items():
                if product not in ("claude-code", "codex"):
                    raise ValueError
                if source["pending"] is not None and not HASH_RE.fullmatch(source["pending"]):
                    raise ValueError
                if not all(HASH_RE.fullmatch(key) and HASH_RE.fullmatch(digest) for key, digest in source["verified"].items()):
                    raise ValueError
        return data
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        raise BackfillError("Backfill receipt state is unreadable or unsupported; preserve it for reconciliation") from None


@contextmanager
def _receipt_lock(path):
    """Hold one OS lock across reading, sending and persisting receipt state."""
    lock = path.with_name(path.name + ".lock")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        if lock.is_symlink():
            raise OSError
        handle = os.fdopen(os.open(lock, flags, 0o600), "r+b")
    except OSError:
        raise BackfillError("Backfill receipt lock is unavailable") from None
    with handle:
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise BackfillError("Another backfill holds the receipt state") from None
        yield


def save_watermarks(path, data):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=path.parent, delete=False) as out:
            temporary = Path(out.name)
            json.dump(data, out, sort_keys=True, separators=(",", ":"))
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, path)
        if os.name != "nt":
            fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    except OSError:
        raise BackfillError("Could not durably save backfill receipt state") from None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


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

    def walk_error(_error):
        raise BackfillError("Backfill could not read every selected history directory")

    found = []
    for dirpath, dirnames, filenames in os.walk(root, onerror=walk_error, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if _plain_dir(Path(dirpath) / d))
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


def _codex_identity(value):
    if isinstance(value, str) and CORRELATION_ID_RE.fullmatch(value):
        return value.lower() if UUID_RE.fullmatch(value) else value
    return None


def _codex_counters(raw, *, summary=False):
    if not isinstance(raw, dict) or not set(raw) <= {*CODEX_FIELDS, CODEX_CACHE_WRITE, "total_tokens"}:
        raise BackfillError("Unsupported Codex usage fields")
    if not summary and not raw.keys() >= set(CODEX_FIELDS):
        raise BackfillError("Incomplete Codex cumulative counters")
    if not raw or not all(_wire_uint(n) for n in raw.values()):
        raise BackfillError("Invalid Codex usage counters outside the exact wire range")
    counts = tuple(raw.get(field, 0) for field in CODEX_FIELDS)
    inputs, cached, outputs, reasoning = counts
    if cached > inputs or reasoning > outputs:
        raise BackfillError("Invalid Codex usage subsets")
    if not _wire_uint(inputs + outputs):
        raise BackfillError("Codex token total exceeds the exact wire range")
    if "total_tokens" in raw and raw["total_tokens"] != inputs + outputs:
        raise BackfillError("Inconsistent Codex token total")
    if raw.get(CODEX_CACHE_WRITE, 0) and not summary:
        raise BackfillError("Nonzero Codex cumulative cache writes need a supported accounting format")
    if summary and not any(field in raw for field in (*CODEX_FIELDS, CODEX_CACHE_WRITE)):
        raise BackfillError("Codex completed turn has no measured usage")
    return counts


def _settings_noop(last, cumulative, previous, preceded_by_settings, context_window):
    fields = {*CODEX_FIELDS, CODEX_CACHE_WRITE, "total_tokens"}
    if not isinstance(last, dict) or last.keys() != fields:
        return False
    size = last["total_tokens"]
    if not (_wire_uint(size) and size > 0 and
            all(type(last[key]) is int and last[key] == 0 for key in fields - {"total_tokens"})):
        return False
    if (not preceded_by_settings or previous is None or previous.keys() != fields or
            cumulative != previous or not _wire_uint(context_window) or
            size > min(context_window, cumulative["total_tokens"])):
        raise BackfillError("Invalid Codex settings usage marker")
    return True


def _codex_records(path, until_epoch):
    try:
        if not _plain_file(path):
            raise BackfillError("Unreadable Codex history")
        with path.open("r", encoding="utf-8") as handle:
            before = os.fstat(handle.fileno())
            after_cutoff = False
            while line := handle.readline(MAX_CODEX_LINE + 1):
                if len(line) > MAX_CODEX_LINE:
                    raise BackfillError("Codex history record exceeds the supported size")
                if not line.strip():
                    continue
                try:
                    record = json.loads(line, object_pairs_hook=_json_object)
                except json.JSONDecodeError:
                    tail = CODEX_TAIL_TIMESTAMP.match(line)
                    tail_epoch = _epoch(_iso_normal(tail[1])) if tail else None
                    if (not line.endswith("\n") and until_epoch is not None and
                            tail_epoch is not None and tail_epoch > until_epoch):
                        break
                    raise BackfillError("Malformed or incomplete Codex history record") from None
                except ValueError:
                    raise BackfillError("Codex history record contains duplicate JSON fields") from None
                stamp = _iso_normal(record.get("timestamp")) if isinstance(record, dict) else None
                if stamp is None:
                    raise BackfillError("Codex history record has no valid time")
                epoch = _epoch(stamp)
                if until_epoch is not None and epoch > until_epoch:
                    after_cutoff = True
                    continue
                if after_cutoff:
                    raise BackfillError("Codex history returned to the selected interval")
                yield record, stamp, epoch
            after = os.fstat(handle.fileno())
            if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino):
                raise BackfillError("Codex history changed while reading; preview a stable file")
    except (OSError, UnicodeError):
        raise BackfillError("Unreadable Codex history") from None


def parse_codex_file(path, minor=2, until_epoch=None):
    """Return only measured Codex calls, named by the rollout's own identity."""
    path = Path(path)
    filename_id = _codex_identity(path.stem[-36:]) if UUID_RE.fullmatch(path.stem[-36:]) else None
    session_id = parent_id = session_start = adapter_version = None
    provider = "openai"
    current_model = current_effort = None
    previous, previous_last, previous_usage = (0, 0, 0, 0), (0, 0, 0, 0), None
    last_measured_at = dialect = legacy_turn = None
    events = []
    settings = inherited = False

    for record, stamp, epoch in _codex_records(path, until_epoch):
        rtype = record.get("type")
        payload = record.get("payload")
        payload = payload if isinstance(payload, dict) else {}
        preceded_by_settings = settings
        settings = rtype == "event_msg" and payload.get("type") == "thread_settings_applied"

        if rtype in ("session_meta", "thread.started"):
            meta = payload if rtype == "session_meta" else record
            sid = _codex_identity(meta.get("id" if rtype == "session_meta" else "thread_id"))
            if session_id is not None:
                if sid is None or sid not in (session_id, parent_id):
                    raise BackfillError("Conflicting Codex rollout identity")
                # Embedded ancestor metadata must never rename the rollout or change its model.
                if sid == parent_id:
                    inherited_at = _epoch(_iso_normal(meta.get("timestamp")))
                    if inherited or last_measured_at is not None or inherited_at is None or inherited_at > session_start:
                        raise BackfillError("Conflicting Codex ancestor metadata")
                    inherited = True
                elif "forked_from_id" in meta and _codex_identity(meta["forked_from_id"]) != parent_id:
                    raise BackfillError("Conflicting Codex parent identity")
                continue
            if sid is None or (filename_id is not None and sid != filename_id):
                raise BackfillError("Codex rollout identity does not match its metadata")
            if meta.get("forked_from_id") is not None:
                parent_id = _codex_identity(meta["forked_from_id"])
                if parent_id is None or parent_id == sid:
                    raise BackfillError("Invalid Codex parent identity")
            session_id = sid
            session_start = _epoch(_iso_normal(meta["timestamp"])) if "timestamp" in meta else epoch
            if session_start is None:
                raise BackfillError("Invalid Codex rollout start time")
            adapter_version = _safe_version(meta.get("cli_version"))
            if "model_provider" in meta:
                declared = _safe_model(meta["model_provider"])
                if declared is None:
                    raise BackfillError("Invalid Codex model provider")
                provider = declared.lower()
            continue

        if rtype == "turn_context":
            if session_start is not None and epoch >= session_start:
                current_model = _safe_model(payload.get("model"))
                current_effort = _safe_effort(payload.get("effort", payload.get("reasoning_effort")))
            continue

        is_snapshot = rtype == "event_msg" and payload.get("type") == "token_count"
        is_turn = rtype == "turn.completed" and "usage" in record
        if not (is_snapshot or is_turn):
            continue
        if is_snapshot and "info" in payload and payload["info"] is None:
            continue
        if session_id is None or epoch < session_start:
            raise BackfillError("Codex usage has no unambiguous rollout time or identity")
        current_dialect = "snapshot" if is_snapshot else "turn"
        if dialect is not None and current_dialect != dialect:
            raise BackfillError("Codex history mixes cumulative and per-turn usage")
        dialect = current_dialect

        if is_snapshot:
            if last_measured_at is not None and epoch < last_measured_at:
                raise BackfillError("Codex usage has no unambiguous rollout time or identity")
            last_measured_at = epoch
            info = payload.get("info")
            if not isinstance(info, dict) or not {"total_token_usage", "last_token_usage"} & info.keys():
                raise BackfillError("Codex token count has no supported usage object")
            cumulative = info.get("total_token_usage")
            last = info.get("last_token_usage")
            if cumulative is None:
                raise BackfillError("Codex token count is missing cumulative usage")
            total = _codex_counters(cumulative)
            if _settings_noop(last, cumulative, previous_usage, preceded_by_settings, info.get("model_context_window")):
                continue
            recorded_last = _codex_counters(last) if last is not None else None
            if (recorded_last is not None and (CODEX_CACHE_WRITE in cumulative) != (CODEX_CACHE_WRITE in last)):
                raise BackfillError("Codex cumulative and last usage have different cache-write formats")
            delta = tuple(value - prior for value, prior in zip(total, previous))
            if any(value < 0 for value in delta):
                raise BackfillError("Codex cumulative usage reset or decreased")
            if total == previous:
                if recorded_last not in (None, (0, 0, 0, 0), previous_last):
                    raise BackfillError("Codex repeated cumulative usage changed its last measurement")
                previous_usage = cumulative
                continue
            if recorded_last is not None and recorded_last != delta:
                raise BackfillError("Codex cumulative delta disagrees with last usage")
            _codex_counters(dict(zip(CODEX_FIELDS, delta)))
            previous, previous_last, previous_usage = total, delta, cumulative
            usage = dict(zip(("input_tokens", "cached_read_tokens", "output_tokens", "reasoning_tokens"), delta))
        else:
            raw_usage = record["usage"]
            _codex_counters(raw_usage, summary=True)
            usage = {
                dst: raw_usage[src] for src, dst in zip(
                    (*CODEX_FIELDS, CODEX_CACHE_WRITE),
                    ("input_tokens", "cached_read_tokens", "output_tokens", "reasoning_tokens", "cached_write_tokens"),
                ) if src in raw_usage
            }

        usage["requests"] = 1
        model = {"operation": "chat", "provider": _infer_provider(current_model, provider)}
        if current_model:
            model["resolved"] = current_model
        if current_effort:
            model["reasoning_effort"] = current_effort
        if is_turn:
            turn = _codex_identity(record.get("turn_id"))
            if "turn_id" in record and turn is None:
                raise BackfillError("Invalid legacy Codex turn identity")
            measurement = (turn, stamp, usage, model)
            if legacy_turn is not None:
                if turn is None or legacy_turn[0] is None:
                    raise BackfillError("Multiple legacy Codex completions lack enough turn identity to verify repeats")
                if turn != legacy_turn[0]:
                    raise BackfillError("Multiple legacy Codex turns lack a proven per-turn usage format")
                if measurement != legacy_turn:
                    raise BackfillError("Legacy Codex turn ID has conflicting measurements")
                continue
            legacy_turn = measurement
            last_measured_at = epoch

        events.append(_make_envelope(
            "codex", CODEX_ADAPTER, _safe_event_id("codex-hist", session_id, "step", len(events) + 1),
            "model_call", "completed", stamp, session_id, adapter_version=adapter_version,
            parent_session_id=parent_id, model=model, usage=usage, minor=minor,
        ))
    return events, 0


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


def _encoded(row):
    return (json.dumps(row, ensure_ascii=True, sort_keys=True, separators=(",", ":")) + "\n").encode("ascii")


def chunk_ndjson_batches(items, max_records=BATCH_MAX_RECORDS, max_bytes=BATCH_MAX_BYTES):
    """Group (key, event) pairs with an exact request byte and line limit."""
    batches = []
    cur_lines = []
    cur_keys = set()
    cur_bytes = 0
    for file_key, event in items:
        encoded = _encoded(event)
        if len(encoded) > max_bytes:
            raise BackfillError("A backfill record exceeds the request size limit")
        if cur_lines and (len(cur_lines) >= max_records or cur_bytes + len(encoded) > max_bytes):
            batches.append((b"".join(cur_lines), sorted(cur_keys), len(cur_lines)))
            cur_lines, cur_keys, cur_bytes = [], set(), 0
        cur_lines.append(encoded)
        cur_keys.add(file_key)
        cur_bytes += len(encoded)
    if cur_lines:
        batches.append((b"".join(cur_lines), sorted(cur_keys), len(cur_lines)))
    return batches


def _server_uuid(value):
    return isinstance(value, str) and value == value.lower() and UUID_RE.fullmatch(value) is not None


def _decode(data, error):
    try:
        decoded = json.loads(data, object_pairs_hook=_json_object)
    except (ValueError, UnicodeError):
        raise BackfillError(error) from None
    if not isinstance(decoded, dict):
        raise BackfillError(error)
    return decoded


@dataclass(frozen=True)
class BackfillExchange:
    request_digest: str
    status: int
    body: bytes
    response_digest: str


@dataclass(frozen=True)
class BackfillBinding:
    connector: str
    account: str
    registry_id: str
    descriptor_version: int
    descriptor_hash: str


class BackfillDestination:
    """Direct same-origin transport from identity verification through receipt."""
    def __init__(self, api_url, token):
        try:
            endpoint = urlsplit(api_url)
            port = endpoint.port
        except ValueError:
            raise BackfillError("Invalid backfill destination") from None
        scheme, host = endpoint.scheme, endpoint.hostname
        if (not host or endpoint.username is not None or endpoint.query or endpoint.fragment or
                scheme not in ("http", "https") or (scheme == "http" and host not in ("localhost", "127.0.0.1", "::1"))):
            raise BackfillError("Backfill requires an HTTPS destination or local loopback")
        if scheme == "http" and host == "localhost":
            host = "127.0.0.1"
        self.scheme, self.host = scheme, host
        self.port = port if port is not None else (443 if scheme == "https" else 80)
        self.path = endpoint.path.rstrip("/")
        origin = f"[{host}]" if ":" in host else host
        self.url = urlunsplit((scheme, f"{origin}:{self.port}", self.path, "", ""))
        self.token = token

    def _request(self, method, path, payload=None):
        if self.scheme == "https":
            if "SSLKEYLOGFILE" in os.environ:
                raise BackfillError("TLS key logging prevents backfill")
            context = ssl.create_default_context()
            if context.keylog_filename is not None or not context.check_hostname or context.verify_mode != ssl.CERT_REQUIRED:
                raise BackfillError("Backfill TLS verification is unavailable")
            connection = http.client.HTTPSConnection(self.host, self.port, timeout=30, context=context)
        else:
            connection = http.client.HTTPConnection(self.host, self.port, timeout=30)
        try:
            headers = {"Accept": "application/json", "Authorization": f"Bearer {self.token}"}
            if payload is not None:
                headers["Content-Type"] = "application/x-ndjson"
            connection.request(method, self.path + path, body=payload, headers=headers)
            response = connection.getresponse()
            if response.status != 200:
                raise BackfillError(f"Backfill {method} refused (HTTP {response.status})")
            if (response.getheader("Content-Type") or "").split(";", 1)[0].strip().lower() != "application/json":
                raise BackfillError("Backfill received an unexpected response type")
            data = response.read(BATCH_MAX_BYTES + 1)
            if not 0 < len(data) <= BATCH_MAX_BYTES or response.length not in (0, None):
                raise BackfillError("Backfill response is incomplete or too large")
            return response.status, data
        except (OSError, http.client.HTTPException, ValueError):
            raise BackfillError("Backfill transport did not return a complete response") from None
        finally:
            connection.close()

    def _get(self, path):
        _, payload = self._request("GET", path)
        result = _decode(payload, "Invalid backfill preflight response")
        if result.get("success") is not True:
            raise BackfillError("Backfill destination refused the identity or capability check")
        return result

    def principal(self):
        identity = self._get("/principals/me")
        principal, scopes, authority = identity.get("principal"), identity.get("scopes"), identity.get("authority")
        if not isinstance(principal, dict) or not isinstance(scopes, list) or "telemetry:write" not in scopes:
            raise BackfillError("Backfill needs a Connector credential with telemetry write access")
        actor = principal.get("id")
        account = authority.get("accountPrincipalId") if isinstance(authority, dict) else None
        if not _server_uuid(account):
            raise BackfillError("Backfill could not verify the server-derived owning Account")
        if (not _server_uuid(actor) or actor == account or
                principal.get("kind") != "service" or principal.get("status") != "active"):
            raise BackfillError("Backfill could not verify an active owned Connector")
        return actor, account

    def verify(self, products):
        actor, account = self.principal()
        services = self._get("/services?kind=connector&status=published").get("services")
        if not isinstance(services, list):
            raise BackfillError("Backfill could not verify the Connector registry")
        matched = [service for service in services if isinstance(service, dict) and service.get("principalId") == actor]
        if len(matched) != 1:
            raise BackfillError("Backfill could not verify the requesting Connector in the registry")
        service = matched[0]
        if (not _server_uuid(service.get("id")) or service.get("kind") != "connector" or
                service.get("status") != "published" or service.get("ownerPrincipalId") not in (None, account) or
                not _wire_uint(service.get("currentDescriptorVersion")) or not service["currentDescriptorVersion"]):
            raise BackfillError("Backfill registry identity or descriptor is inconsistent")
        version = self._get(f"/services/{service['id']}/descriptor?connectorOnly=true").get("descriptorVersion")
        if (not isinstance(version, dict) or type(version.get("version")) is not int or
                version["version"] != service["currentDescriptorVersion"] or version.get("retiredAt") is not None):
            raise BackfillError("Backfill could not verify the published descriptor version")
        hash_value = version.get("contentHash")
        if not isinstance(hash_value, str) or not HASH_RE.fullmatch(hash_value):
            raise BackfillError("Backfill could not verify the published descriptor content hash")
        desc = version.get("descriptor")
        policy = desc.get("telemetry") if isinstance(desc, dict) else None
        if (not isinstance(policy, dict) or policy.get("tier") not in ("presence", "full") or
                not isinstance(policy.get("products"), list) or any(p not in policy["products"] for p in products)):
            raise BackfillError("Connector descriptor does not admit every selected backfill product")
        return BackfillBinding(actor, account, service["id"], version["version"], hash_value)

    def post(self, payload):
        digest = _digest(payload)
        status, response = self._request("POST", "/telemetry/events/batch?mode=backfill", payload)
        return BackfillExchange(digest, status, response, _digest(response))


def _verify_receipt(exchange, sent, count, actor, previously_stored):
    if (not isinstance(exchange, BackfillExchange) or type(exchange.status) is not int or exchange.status != 200 or
            type(exchange.body) is not bytes or not 0 < len(exchange.body) <= BATCH_MAX_BYTES or
            exchange.request_digest != _digest(sent) or exchange.response_digest != _digest(exchange.body)):
        raise BackfillError("Backfill receipt does not match the submitted exchange")
    body = _decode(exchange.body, "Backfill response is not a valid receipt")
    fields = ("received", "accepted", "duplicates", "refused")
    if body.get("success") is not True or not all(_wire_uint(body.get(key)) for key in fields):
        raise BackfillError("Backfill receipt has invalid counts")
    results = body.get("results")
    if (body["received"] != count or sum(body[key] for key in fields[1:]) != count or
            not isinstance(results, list) or len(results) != count):
        raise BackfillError("Backfill receipt does not cover the entire batch")
    if body["refused"] or body["duplicates"]:
        reason = ("Backfill receipt refused records" if body["refused"] else
                  "Backfill receipt reported overlap without local payload proof")
        error = BackfillError(reason)
        error.reported_counts = {key: body[key] for key in ("duplicates", "refused")}
        raise error
    event_ids, raw_refs = previously_stored
    for index, row in enumerate(results):
        if (not isinstance(row, dict) or type(row.get("index")) is not int or row["index"] != index or
                row.get("accepted") is not True or row.get("duplicate") is not False):
            raise BackfillError("Backfill receipt is missing an ordered acceptance")
        eid, ref = row.get("eventId"), row.get("rawRef")
        if (not _server_uuid(eid) or eid in event_ids or not isinstance(ref, str) or ref in raw_refs or
                not ref.startswith(f"rhraw/1:{actor}:") or not HASH_RE.fullmatch(ref.rsplit(":", 1)[-1]) or
                ref != f"rhraw/1:{actor}:{ref.rsplit(':', 1)[-1]}"):
            raise BackfillError("Backfill receipt does not prove custody of every record")
        event_ids.add(eid)
        raw_refs.add(ref)


def _check_binding(destination, product, expected):
    actual = destination.verify((product,))
    if (actual.connector, actual.account) != (expected.connector, expected.account):
        raise BackfillError("Backfill Connector identity or owning Account changed")
    if actual != expected:
        raise BackfillError("Backfill published Connector descriptor changed")


def _send_backfill(destination, plan, watermark, summary, sleep_fn, spacing_s):
    binding = destination.verify(plan)
    identity = _digest(_encoded([destination.url, binding.connector]))
    owner = _digest(binding.account.encode("ascii"))
    posted_ids = (set(), set())
    with _receipt_lock(watermark):
        state = load_watermarks(watermark)
        dest = state["destinations"].setdefault(identity, {"owner": owner, "sources": {}})
        if dest["owner"] != owner:
            raise BackfillError("Backfill Connector ownership changed; reconcile the existing state")
        sources = dest["sources"]
        awaiting = []
        known_files, sending_files = set(), set()
        for product, records in plan.items():
            source = sources.setdefault(product, {"pending": None, "verified": {}})
            if source["pending"] is not None:
                raise BackfillError("A previous backfill batch is unresolved; reconcile its receipt before any retry")
            queued = []
            for key, (file_key, event, digest) in records.items():
                prior = source["verified"].get(key)
                if prior is not None:
                    if prior != digest:
                        raise BackfillError("A previously accepted event ID has a different payload")
                    summary["alreadyVerified"] += 1
                    known_files.add(file_key)
                    continue
                queued.append((key, event))
                sending_files.add(file_key)
            awaiting.extend((product, source, records, batch) for batch in chunk_ndjson_batches(queued))
        summary["filesSkippedWatermark"] = len(known_files - sending_files)

        for product, source, records, (body, keys, count) in awaiting:
            if summary["batchesSent"] and spacing_s > 0:
                sleep_fn(spacing_s)
            _check_binding(destination, product, binding)
            source["pending"] = _digest(body)
            save_watermarks(watermark, state)
            summary["batchesSent"] += 1
            summary["eventsAttempted"] += count
            try:
                exchange = destination.post(body)
                _verify_receipt(exchange, body, count, binding.connector, posted_ids)
                _check_binding(destination, product, binding)
            except BackfillError as exc:
                summary.update(getattr(exc, "reported_counts", {"duplicates": None, "refused": None}))
                raise
            source["verified"].update({key: records[key][2] for key in keys})
            source["pending"] = None
            save_watermarks(watermark, state)
            summary["accepted"] += count


def run_backfill(
    product="all",
    custom_path=None,
    since=None,
    until=None,
    dry_run=False,
    reset_watermarks=False,
    watermark_path=None,
    destination=None,
    sleep_fn=time.sleep,
    environ=None,
    spacing_s=BATCH_SPACING_S,
):
    if product not in ("claude-code", "codex", "all"):
        raise BackfillError("Unsupported backfill product")
    if custom_path is not None and product == "all":
        raise BackfillError("--path requires --product claude-code or --product codex")

    since_epoch = parse_bound(since, end_of_day=False)
    until_epoch = parse_bound(until, end_of_day=True)
    if since_epoch is not None and until_epoch is not None and since_epoch > until_epoch:
        raise BackfillError("--since must not be after --until")

    wm_path = Path(watermark_path) if watermark_path else default_watermark_path(environ)
    # Every run now reads the chosen window. The legacy reset flag remains a rescan
    # alias for scripts and cannot erase a verified receipt or unresolved attempt.
    discovered = []
    if product in ("claude-code", "all"):
        for path in discover_claude_code_files(custom_path if product == "claude-code" else None, environ):
            discovered.append(("claude-code", path))
    if product in ("codex", "all"):
        for path in discover_codex_files(custom_path if product == "codex" else None, environ):
            discovered.append(("codex", path))

    summary = {
        "product": product,
        "dryRun": bool(dry_run),
        "filesDiscovered": len(discovered),
        "filesSkippedWatermark": 0,
        "filesProcessed": 0,
        "ignoredLines": 0,
        "eventsPrepared": 0,
        "eventsAttempted": 0,
        "alreadyVerified": 0,
        "localRepeats": 0,
        "batchesSent": 0,
        "accepted": 0,
        "duplicates": 0,
        "refused": 0,
        "tokens": dict.fromkeys(("input", "output", "cachedRead", "cachedWrite", "reasoning"), 0),
    }

    plan = {}
    metered = {"input": "input_tokens", "output": "output_tokens", "cachedRead": "cached_read_tokens",
               "cachedWrite": "cached_write_tokens", "reasoning": "reasoning_tokens"}
    total_tokens = 0
    try:
        for prod, path in discovered:
            events, ignored = (parse_claude_code_file(path) if prod == "claude-code" else
                               parse_codex_file(path, until_epoch=until_epoch))
            filtered = filter_events_by_window(events, since_epoch=since_epoch, until_epoch=until_epoch)
            summary["filesProcessed"] += 1
            summary["ignoredLines"] += ignored
            file_key = _path_key(path)
            for event in filtered:
                records = plan.setdefault(prod, {})
                key = _digest(event["event_id"].encode("ascii"))
                digest = _digest(_encoded(event))
                if key in records:
                    if records[key][2] != digest:
                        raise BackfillError("Selected histories reuse an event ID with different measurements")
                    summary["localRepeats"] += 1
                    continue
                usage = event.get("usage") or {}
                if not all(_wire_uint(usage[field]) for field in (*metered.values(), "requests") if field in usage):
                    raise BackfillError("A backfill usage counter exceeds the exact wire range")
                base = usage.get("input_tokens", 0) + usage.get("output_tokens", 0)
                if prod == "claude-code":
                    base += usage.get("cached_read_tokens", 0) + usage.get("cached_write_tokens", 0)
                next_total = total_tokens + base
                next_tokens = {label: summary["tokens"][label] + usage.get(field, 0) for label, field in metered.items()}
                if not _wire_uint(next_total) or not all(_wire_uint(n) for n in next_tokens.values()):
                    raise BackfillError("Backfill measured totals exceed the exact wire range")
                records[key] = (file_key, event, digest)
                summary["eventsPrepared"] += 1
                summary["tokens"] = next_tokens
                total_tokens = next_total

        if not dry_run and plan:
            if destination is None:
                raise BackfillError("Backfill requires a verified Connector destination")
            _send_backfill(destination, plan, wm_path, summary, sleep_fn, spacing_s)
    except BackfillError as exc:
        summary["eventsUnresolved"] = summary["eventsAttempted"] - summary["accepted"]
        exc.summary = summary
        raise
    return summary
