"""Antigravity sessions for the connector (telemetry design v3 sections 2.1 to 2.4 and 2.5 (1-2); owner ruling
E961, TQ2 = A). Quotas read through the Antigravity language server (TQ1) are held and NOT built here: every
Antigravity account posts the honest `unsupported` quota row, so it still appears on Usage Limits beside its
session rollups.

What it reads, on this machine only, for each Antigravity account named in `collector.json`:

- `<antigravityHome>/brain/<conversation>/.system_generated/logs/transcript.jsonl`, one complete
  newline-terminated line at a time, from a byte watermark. From each line it keeps ONLY an allowlist
  (`parse_record`): the step index, the record type and status from closed lists, the creation time, a model
  name of a fixed alphabet, three token counts, and from `tool_calls[]` only the canonical UUIDs of RelayHall
  Tasks named by allowlisted arguments of allowlisted RelayHall Task tools, plus whether a `/swarm` tool was
  called. Prompts, responses, thinking, media, error text, file paths, commands, `swarm` briefs and every
  other argument are never kept, copied, logged or sent.
- `<antigravityHome>/presence/<conversation>.lock`: its modification time only, never its contents.
- `<antigravityHome>/conversation_summaries.db`, read-only (`?mode=ro`): the two id columns
  `conversation_id` and `parent_conversation_id` (a `/swarm` worker's coordinator), never a summary.
- `<antigravityHome>/conversations/<conversation>.db`, read-only (`?mode=ro`), only when a settled
  `PLANNER_RESPONSE` in `transcript.jsonl` lacks `model`: `idx` and the integer model enum field of
  `steps.metadata` (`step_type = 15`), never prompts, payloads, or text.

What it sends: `rh.ai.telemetry/1.x` envelopes to `POST /telemetry/events/batch` (JSONL, at most 500 records and
1 MiB a batch, one batch per board interval), under `source.product = "antigravity"` and
`source.adapter = "antigravity-transcript"`, with deterministic event ids:

- `agy:<conversation>:start` (session started); `agy:<conversation>:step:<n>` (one settled model call; a step
  still RUNNING is never sent); `agy:<conversation>:hb:<5-minute bucket>` (session running) while the
  transcript or the presence lock moved in the last 9 minutes; `agy:<conversation>:end` (session completed)
  once both are idle for 15 minutes.
- `correlation.session_id` is the conversation id. `correlation.parent_session_id` (the coordinator) and
  `correlation.task_ids` are 1.2 fields: they are sent only to a board whose GET /telemetry/discovery says
  `acceptedMinor` >= 2; any other board gets the same events labelled 1.0 without them.
- No `attributes`, no `identity`, no content. The board pseudonymizes the ids and keeps a Task id only when the
  connector may read that Task.

The watermark (`collector/antigravity-watermarks.json`) holds ids, byte offsets, counters, model names and
timestamps only. A conversation's watermark advances only after the board took every event of it, so a failed
post sends the same event ids again next cycle and the board deduplicates them. A transcript that shrinks is
read again from its start, with the same ids.
"""
import datetime
import hashlib
import http.client
import json
import math
import os
import re
import shutil
import sqlite3
import stat
import time
import urllib.error
import urllib.request
from pathlib import Path

import relayhall_connector_collector as C
from relayhall_connector_mcp import TRANSPORT_ERRORS

PRODUCT = "antigravity"
PROVIDER = "antigravity"
ADAPTER = "antigravity-transcript"
import relayhall_connector_identity as _identity_module

ADAPTER_VERSION = _identity_module.client_identity()["collectorVersion"]
WATERMARK_FILE = "antigravity-watermarks.json"
WATERMARK_SCHEMA = 1
SCHEMA_1_0 = "rh.ai.telemetry/1.0"
SCHEMA_1_2 = "rh.ai.telemetry/1.2"
QUOTA_MODES = ("unsupported",)
# TQ1 is held: `local-daemon-rpc` is a known mode that is not built. An account asking for it posts the honest
# `unsupported` row and its sessions, and is refused by name (QUOTA_MODE_UNAVAILABLE).
HELD_QUOTA_MODES = ("local-daemon-rpc",)

UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
# A strict subset of the board's MODEL_NAME_RE: no space, no slash, a letter or digit first.
MODEL_NAME_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:+-]{0,79}")
RECORD_TYPES = frozenset({"PLANNER_RESPONSE", "USER_INPUT", "ERROR_MESSAGE", "SYSTEM_MESSAGE"})
STATUSES = frozenset({"DONE", "ERROR", "INVALID", "RUNNING"})
SETTLED = {"DONE": ("completed", "ok"), "ERROR": ("failed", "error"), "INVALID": ("failed", "error")}
TASK_ARGUMENT_KEYS = ("task", "taskId", "task_id", "id", "dependsOnTaskId")
SWARM_TOOLS = frozenset({"swarm", "invoke_subagent", "manage_subagents"})
# The RelayHall MCP tools that act on or read ONE Task: exactly the board's own Task targets
# (backend McpActionLog.ts MCP_ACTION_TARGET_ARGUMENTS, kind 'task'); a test holds the two equal.
RELAYHALL_TASK_MCP_TOOLS = frozenset("""
relayhall_task_get relayhall_task_update relayhall_task_archive relayhall_task_restore relayhall_task_move
relayhall_task_account_owner_get relayhall_task_account_owner_change relayhall_task_dependency_add
relayhall_task_dependency_remove relayhall_subtask_set relayhall_subtask_create relayhall_subtask_reorder
relayhall_subtask_update_text relayhall_task_stream_list relayhall_task_stream_append relayhall_task_timeline_get
relayhall_task_report_list relayhall_task_report_get relayhall_task_report_reconcile relayhall_task_report_save
relayhall_task_finish relayhall_task_reference_list relayhall_task_reference_create relayhall_task_report_link
relayhall_task_report_unlink relayhall_task_report_links_list relayhall_task_success_criteria_set
relayhall_task_arm relayhall_task_park relayhall_task_claim relayhall_task_release relayhall_task_recover
relayhall_task_native_generation relayhall_task_native_execution relayhall_task_native_review relayhall_review_run
relayhall_review_reject relayhall_review_escalate relayhall_subtask_escalate relayhall_task_guide
relayhall_task_rearm relayhall_task_roles_set relayhall_lease_claim relayhall_lease_renew
relayhall_lease_release relayhall_brief_compile
""".split())
# Antigravity cuts an oversized `Arguments` string mid-JSON (`<truncated N bytes>`). The Task ids of such a
# string are read ONLY as an allowlisted key followed by a UUID, never by parsing the rest.
TRUNCATED_TASK_ARGUMENT_RE = re.compile(
    r'"(?:task|taskId|task_id|id|dependsOnTaskId)"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-'
    r'[0-9a-fA-F]{4}-[0-9a-fA-F]{12})"')

MAX_TASK_IDS = 16  # the board's TELEMETRY_CORRELATION_MAX_TASK_IDS
MAX_TOOL_CALLS = 256
MAX_ARGUMENTS_SCAN = 1048576
MAX_SCALAR = 256
MAX_TOKENS = 10 ** 12
MAX_STEP_INDEX = 10 ** 9
HEARTBEAT_SECONDS = 300
ACTIVE_SECONDS = 540  # the board's TELEMETRY_STALE_MS
IDLE_END_SECONDS = 900
MAX_LINE_BYTES = 16 * 1048576
READ_BLOCK = 1048576
CYCLE_READ_BYTES = 64 * 1048576
MAX_CONVERSATIONS = 5000
MAX_SUMMARY_ROWS = 100000
MAX_METADATA_BYTES = 1048576
STEP_TYPE_PLANNER_RESPONSE = 15
# Verified Antigravity Model proto enum IDs (cross-checked against post-2026-11-18 transcript.jsonl `model` strings
# and Antigravity's language server model dispatch table). Unlisted placeholder enums >= 1000 resolve to their
# canonical proto identifier `MODEL_PLACEHOLDER_M<n-1000>`.
MODEL_ENUM_NAMES = {
    1318: "gemini-3.8-flash-high",
    1319: "gemini-3.8-flash-medium",
    1320: "gemini-3.8-flash-low",
    1417: "gemini-4-argon-high",
    1418: "gemini-4-argon-medium",
    1419: "gemini-4-argon-low",
    1427: "gemini-4-carbon-high",
    1437: "gemini-4-carbon-medium",
    1438: "gemini-4-carbon-low",
    1461: "gemini-4-hydrogen-high",
    1462: "gemini-4-hydrogen-medium",
    1463: "gemini-4-hydrogen-low",
    1464: "gemini-4-hydrogen-xhigh",
    1465: "gemini-4-neon-low",
    1466: "gemini-4-neon-medium",
    1467: "gemini-4-neon-high",
    1468: "gemini-4-neon-xhigh",
    1525: "gemini-4-hydrogen-high",
    1526: "gemini-4-hydrogen-medium",
    1528: "gemini-4-hydrogen-xhigh",
    1530: "gemini-4-hydrogen-tiered-high",
    1532: "gemini-4-neon-high",
    1533: "gemini-4-neon-medium",
    1535: "gemini-4-neon-xhigh",
    1667: "gemini-pro-orchestrator",
    1669: "gemini-flash-worker-agy",
}
BATCH_MAX_RECORDS = 500  # the board's TELEMETRY_BATCH_MAX_RECORDS
BATCH_MAX_BYTES = 1000000  # under the board's TELEMETRY_BATCH_MAX_BYTES (1 MiB)
BATCH_SPACING_S = 10.5  # the board takes one batch per principal per 10 s
MAX_EVENTS_PER_CYCLE = 5000
BATCH_RESERVE_S = 20

# This module's own refusals, beside the collector's closed alphabet. Nothing else is recorded or reported.
SESSION_CODES = frozenset({"SESSIONS_PRODUCT_NOT_DECLARED", "SESSIONS_SCHEMA_MAJOR", "SESSIONS_BATCH_RESPONSE",
                           "QUOTA_MODE_UNAVAILABLE"})
CODES = C.CODES | SESSION_CODES
# Notes a cycle records (never refusals): a summaries database that could not be read only loses the parents.
NOTE_CODES = frozenset({"SUMMARIES_UNREADABLE", "SUMMARIES_SCHEMA", "TRANSCRIPT_UNREADABLE"})

ROUTES = C.ROUTES | {("GET", "/telemetry/discovery"), ("POST", "/telemetry/events/batch")}


def code_of(error):
    code = getattr(error, "code", None)
    if isinstance(error, C.Refusal) and isinstance(code, str) and code in CODES:
        return code
    return C.code_of(error)


# ── the allowlist (design 2.2) ────────────────────────────────────────────────

def json_unquote_scalar(value):
    """Antigravity stores `args.ServerName` and `args.ToolName` as JSON string literals ('"relayhall"'). The
    string inside one literal, or a bare string as it is; anything else (not a string, too long, a literal that
    does not decode to a string) is None."""
    if not isinstance(value, str) or len(value) > MAX_SCALAR:
        return None
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        try:
            inner = json.loads(value)
        except ValueError:
            return None
        return inner if isinstance(inner, str) else None
    return value


def canonical_uuid(value):
    return value.lower() if isinstance(value, str) and UUID_RE.fullmatch(value) else None


def task_ids_from_arguments(raw):
    """The Task ids one allowlisted call names: its top-level allowlisted keys whose value is a UUID. A string
    that does not parse (Antigravity truncated it) is scanned for key-prefixed UUIDs only."""
    value = raw
    if isinstance(raw, str):
        raw = raw[:MAX_ARGUMENTS_SCAN]
        try:
            value = json.loads(raw)
        except (ValueError, RecursionError):
            return [match.group(1).lower() for match in TRUNCATED_TASK_ARGUMENT_RE.finditer(raw)]
    if not isinstance(value, dict):
        return []
    return [ident for ident in (canonical_uuid(value.get(key)) for key in TASK_ARGUMENT_KEYS) if ident]


def call_refs(tool_calls, server="relayhall"):
    """(Task ids, swarm) of one record's `tool_calls[]`. Only `call_mcp_tool` to the RelayHall server for an
    allowlisted Task tool contributes ids; a `/swarm` tool only says that it was called."""
    ids, swarm = [], False
    if not isinstance(tool_calls, list):
        return ids, swarm
    for call in tool_calls[:MAX_TOOL_CALLS]:
        if not isinstance(call, dict):
            continue
        name = call.get("name")
        if name in SWARM_TOOLS:
            swarm = True
            continue
        if name != "call_mcp_tool":
            continue
        args = call.get("args")
        if not isinstance(args, dict) or json_unquote_scalar(args.get("ServerName")) != server:
            continue
        if json_unquote_scalar(args.get("ToolName")) not in RELAYHALL_TASK_MCP_TOOLS:
            continue
        ids.extend(task_ids_from_arguments(args.get("Arguments")))
    return bounded(ids), swarm


def bounded(ids, keep=()):
    """Distinct ids in order of last mention, the newest MAX_TASK_IDS kept."""
    merged = []
    for ident in list(keep) + list(ids):
        if ident in merged:
            merged.remove(ident)
        merged.append(ident)
    return merged[-MAX_TASK_IDS:]


def _count(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_TOKENS else None


def _extract_model(value):
    """Allowlisted model string from `model`, `model_name`, or `metadata.model`/`metadata.model_name`."""
    candidates = [value.get("model"), value.get("model_name")]
    meta = value.get("metadata")
    if isinstance(meta, dict):
        candidates.extend((meta.get("model"), meta.get("model_name")))
    for candidate in candidates:
        if isinstance(candidate, str) and MODEL_NAME_RE.fullmatch(candidate):
            return candidate
    return None


def parse_record(raw, server="relayhall"):
    """One transcript line reduced to the allowlist, or None for anything that is not a usable record."""
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    if not isinstance(value, dict):
        return None
    step = value.get("step_index")
    if not isinstance(step, int) or isinstance(step, bool) or not 0 <= step <= MAX_STEP_INDEX:
        return None
    kind = value.get("type")
    if kind not in RECORD_TYPES:
        return None
    status = value.get("status")
    created = value.get("created_at")
    created = C._iso_normal(created) if isinstance(created, str) and len(created) <= 64 else None
    record = {"step": step, "type": kind, "status": status if status in STATUSES else None, "createdAt": created}
    if kind == "PLANNER_RESPONSE":
        record["model"] = _extract_model(value)
        usage = (("input_tokens", value.get("input_tokens")), ("cached_read_tokens", value.get("cache_read_tokens")),
                 ("output_tokens", value.get("output_tokens")))
        record["usage"] = {key: _count(n) for key, n in usage if _count(n) is not None}
        record["taskIds"], record["swarm"] = call_refs(value.get("tool_calls"), server)
    return record


def agy_provider_of(model):
    """Design 2.3: the provider behind an Antigravity model name."""
    name = (model or "").lower()
    if name.startswith("claude-"):
        return "anthropic"
    if name.startswith(("gpt-", "o1", "o3", "o4")):
        return "openai"
    return "google"


# ── reading the source ────────────────────────────────────────────────────────

def complete_lines(path, offset, budget_bytes, max_line=None, max_items=None):
    """The complete newline-terminated lines of `path` from byte `offset`: (lines, new offset, oversized, at end).
    A line longer than `max_line` is skipped whole (counted, never parsed). A trailing line without its newline
    waits for a later cycle. Reading stops at a line boundary once `budget_bytes` are read or `max_items` lines are
    kept; `at end` says the file was read to its end (only an unterminated tail, if any, is left)."""
    max_line = MAX_LINE_BYTES if max_line is None else max_line
    items, oversized = [], 0
    consumed = offset  # the end of the last whole line handled
    pending = bytearray()
    skipping = False
    read = 0
    at_end = False
    with open(path, "rb") as handle:
        handle.seek(offset)
        position = offset  # where the next block starts
        while (read < budget_bytes or skipping) and (max_items is None or len(items) < max_items):
            block = handle.read(READ_BLOCK)
            if not block:
                at_end = True
                break
            read += len(block)
            start = 0
            while max_items is None or len(items) < max_items:
                cut = block.find(b"\n", start)
                if cut < 0:
                    if not skipping:
                        pending += block[start:]
                        if len(pending) > max_line:
                            pending.clear()
                            skipping = True
                    break
                if skipping or len(pending) + cut - start > max_line:
                    oversized += 1
                else:
                    pending += block[start:cut]
                    items.append(bytes(pending))
                skipping = False
                pending.clear()
                consumed = position + cut + 1
                start = cut + 1
            position += len(block)
    return items, consumed, oversized, at_end


def _plain(path):
    """True when `path` is a regular file and not a symbolic link."""
    try:
        return path.is_file() and not path.is_symlink()
    except OSError:
        return False


def read_parents(home):
    """{conversation: parent} from `conversation_summaries.db`, opened read-only and read by its two id columns
    only (conversation_parents where the summaries say nothing): (parents, note code or None)."""
    path = Path(home) / "conversation_summaries.db"
    if not path.exists():
        return {}, None
    if not _plain(path):
        return {}, "SUMMARIES_UNREADABLE"
    pair = {"conversation_id", "parent_conversation_id"}
    try:
        connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)
    except sqlite3.Error:
        return {}, "SUMMARIES_UNREADABLE"
    try:
        def columns(table):
            return {row[1] for row in connection.execute(f"PRAGMA table_info({table})")}
        if not pair <= columns("conversation_summaries"):
            return {}, "SUMMARIES_SCHEMA"
        sources = [connection.execute("SELECT conversation_id, parent_conversation_id FROM conversation_summaries "
                                      "LIMIT ?", (MAX_SUMMARY_ROWS,)).fetchall()]
        if pair <= columns("conversation_parents"):
            sources.append(connection.execute("SELECT conversation_id, parent_conversation_id FROM "
                                              "conversation_parents LIMIT ?", (MAX_SUMMARY_ROWS,)).fetchall())
    except sqlite3.Error:
        return {}, "SUMMARIES_UNREADABLE"
    finally:
        connection.close()
    parents = {}
    for rows in sources:
        for child, parent in rows:
            child, parent = canonical_uuid(child), canonical_uuid(parent)
            if child and parent and child != parent and child not in parents:
                parents[child] = parent
    return parents, None


def _protobuf_varint_field(blob, target_field=11):
    """Return the integer value of varint `target_field` from a bounded protobuf message, skipping all other
    wire fields without decoding strings or payloads."""
    if not isinstance(blob, (bytes, bytearray)) or len(blob) > MAX_METADATA_BYTES:
        return None
    pos, end = 0, len(blob)
    while pos < end:
        tag = 0
        shift = 0
        while pos < end:
            byte = blob[pos]
            pos += 1
            tag |= (byte & 0x7F) << shift
            if not (byte & 0x80):
                break
            shift += 7
            if shift > 63:
                return None
        field_num, wire_type = tag >> 3, tag & 7
        if field_num == 0:
            return None
        if wire_type == 0:
            val = 0
            shift = 0
            while pos < end:
                byte = blob[pos]
                pos += 1
                val |= (byte & 0x7F) << shift
                if not (byte & 0x80):
                    break
                shift += 7
                if shift > 63:
                    return None
            if field_num == target_field:
                return val
        elif wire_type == 1:
            pos += 8
        elif wire_type == 2:
            length = 0
            shift = 0
            while pos < end:
                byte = blob[pos]
                pos += 1
                length |= (byte & 0x7F) << shift
                if not (byte & 0x80):
                    break
                shift += 7
                if shift > 63:
                    return None
            pos += length
        elif wire_type == 5:
            pos += 4
        else:
            return None
        if pos > end:
            return None
    return None


def model_name_from_enum(enum_id):
    """Map an Antigravity Model proto enum id to an allowlisted model name string."""
    if not isinstance(enum_id, int) or isinstance(enum_id, bool) or enum_id <= 0:
        return None
    name = MODEL_ENUM_NAMES.get(enum_id)
    if name is None:
        name = f"MODEL_PLACEHOLDER_M{enum_id - 1000}" if 1000 <= enum_id <= 9999 else f"antigravity-model-{enum_id}"
    return name if MODEL_NAME_RE.fullmatch(name) else None


def read_step_models(home, conv):
    """{step_index: model_name} from `conversations/<conv>.db`, opened read-only and reading only `idx` and the
    integer model enum field of `steps.metadata` for `PLANNER_RESPONSE` steps (`step_type = 15`)."""
    if canonical_uuid(conv) != conv:
        return {}
    path = Path(home) / "conversations" / f"{conv}.db"
    if not _plain(path):
        return {}
    try:
        connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)
    except sqlite3.Error:
        return {}
    try:
        cols = {row[1] for row in connection.execute("PRAGMA table_info(steps)")}
        if not {"idx", "step_type", "metadata"} <= cols:
            return {}
        rows = connection.execute(
            "SELECT idx, metadata FROM steps WHERE step_type = ? LIMIT ?",
            (STEP_TYPE_PLANNER_RESPONSE, MAX_SUMMARY_ROWS),
        ).fetchall()
    except sqlite3.Error:
        return {}
    finally:
        connection.close()
    models = {}
    for idx, meta in rows:
        if isinstance(idx, int) and not isinstance(idx, bool) and 0 <= idx <= MAX_STEP_INDEX:
            name = model_name_from_enum(_protobuf_varint_field(meta, 11))
            if name:
                models[idx] = name
    return models


# ── configuration ─────────────────────────────────────────────────────────────

REQUIRED_KEYS = {"registrationId", "provider", "sourceProduct", "providerAccountId", "label", "discoveredAt",
                 "accountPin"}
OPTIONAL_KEYS = {"antigravityHome", "quotaMode", "configDir"}


def default_home(environ):
    base = environ.get("USERPROFILE") or environ.get("HOME") or ""
    return str(Path(base) / ".gemini" / "antigravity")


def home_of(reg, environ):
    return Path(reg.get("antigravityHome") or default_home(environ))


def load_config(folder, environ):
    """`collector.json` for the Antigravity harness: up to eight accounts, each with its own Antigravity folder
    (`antigravityHome`, default `~/.gemini/antigravity`) and `quotaMode` (only `unsupported` while TQ1 is held).
    Labels, opaque ids and sha256 pins only, never an e-mail address or a credential."""
    path = Path(folder) / C.COLLECTOR_FILE
    if not path.is_file():
        raise C.Refusal("COLLECTOR_NOT_CONFIGURED")
    try:
        value = json.loads(path.read_bytes())
    except (OSError, ValueError):
        raise C.Refusal("COLLECTOR_CONFIG_SHAPE") from None
    C.need(isinstance(value, dict) and value.get("schemaVersion") == C.COLLECTOR_SCHEMA
           and set(value) <= {"schemaVersion", "harness", "registrations"} and value.get("harness") == PRODUCT,
           "COLLECTOR_CONFIG_SHAPE")
    regs = value.get("registrations")
    C.need(isinstance(regs, list) and 1 <= len(regs) <= 8, "COLLECTOR_CONFIG_SHAPE")
    for reg in regs:
        C.need(isinstance(reg, dict) and REQUIRED_KEYS <= set(reg) <= REQUIRED_KEYS | OPTIONAL_KEYS,
               "REGISTRATION_SHAPE")
        C.need(isinstance(reg["registrationId"], str) and C.REGISTRATION_ID.fullmatch(reg["registrationId"])
               and reg["provider"] == PROVIDER and reg["sourceProduct"] == PRODUCT
               and isinstance(reg["providerAccountId"], str) and C.OPAQUE.fullmatch(reg["providerAccountId"])
               and isinstance(reg["label"], str) and C.LABEL.fullmatch(reg["label"])
               and isinstance(reg["discoveredAt"], str) and C.ISO.fullmatch(reg["discoveredAt"])
               and isinstance(reg["accountPin"], str) and C.PIN.fullmatch(reg["accountPin"])
               and reg.get("configDir") is None
               and (reg.get("antigravityHome") is None or C._absolute(reg["antigravityHome"])),
               "REGISTRATION_SHAPE")
        C.need(reg.get("quotaMode", "unsupported") in QUOTA_MODES + HELD_QUOTA_MODES, "REGISTRATION_SHAPE")
    for key in ("registrationId", "providerAccountId", "accountPin"):
        C.need(len({r[key] for r in regs}) == len(regs), "REGISTRATION_DUPLICATE")
    homes = {os.path.normcase(os.path.abspath(home_of(r, environ))) for r in regs}
    C.need(len(homes) == len(regs), "REGISTRATION_DUPLICATE")  # one folder, counted once
    return value


def digest_pin(installation_or_account):
    """Design 2.4: an account's pin derives from sha256("antigravity:" + its installation id or account UUID);
    the value itself is never stored."""
    return hashlib.sha256(("antigravity:" + installation_or_account).encode("utf-8")).hexdigest()


# ── watermarks ────────────────────────────────────────────────────────────────

def _whole(value, ceiling=2 ** 62):
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= ceiling


def new_state():
    return {"fileSize": 0, "byteOffset": 0, "lastStepIndex": None, "startedEmitted": False, "endedEmitted": False,
            "lastModel": None, "lastTaskIds": [], "lastParentSessionId": None, "lastActiveAt": None,
            "lastHeartbeatBucket": None, "swarm": False}


def clean_state(value):
    """One conversation's stored watermark, or None when any field is not of its kind (it is then read again)."""
    if not isinstance(value, dict) or set(value) != set(new_state()):
        return None
    ok = (_whole(value["fileSize"]) and _whole(value["byteOffset"])
          and (value["lastStepIndex"] is None or _whole(value["lastStepIndex"], MAX_STEP_INDEX))
          and isinstance(value["startedEmitted"], bool) and isinstance(value["endedEmitted"], bool)
          and isinstance(value["swarm"], bool)
          and (value["lastModel"] is None or (isinstance(value["lastModel"], str)
                                              and MODEL_NAME_RE.fullmatch(value["lastModel"]) is not None))
          and isinstance(value["lastTaskIds"], list) and len(value["lastTaskIds"]) <= MAX_TASK_IDS
          and all(canonical_uuid(i) == i for i in value["lastTaskIds"])
          and (value["lastParentSessionId"] is None
               or canonical_uuid(value["lastParentSessionId"]) == value["lastParentSessionId"])
          and (value["lastActiveAt"] is None or (isinstance(value["lastActiveAt"], str)
                                                 and C.ISO.fullmatch(value["lastActiveAt"]) is not None))
          and (value["lastHeartbeatBucket"] is None or _whole(value["lastHeartbeatBucket"])))
    return dict(value, lastTaskIds=list(value["lastTaskIds"])) if ok else None


def load_watermarks(path):
    value = C._read_json(path) or {}
    regs = value.get("registrations") if value.get("schemaVersion") == WATERMARK_SCHEMA else None
    result = {}
    for reg_id, body in (regs.items() if isinstance(regs, dict) else ()):
        if not (isinstance(reg_id, str) and C.REGISTRATION_ID.fullmatch(reg_id) and isinstance(body, dict)):
            continue
        conversations = body.get("conversations")
        kept = {}
        for conv, state in (conversations.items() if isinstance(conversations, dict) else ()):
            state = clean_state(state)
            if canonical_uuid(conv) == conv and state is not None:
                kept[conv] = state
        result[reg_id] = kept
    return result


def save_watermarks(path, marks):
    C._write_json(path, {"schemaVersion": WATERMARK_SCHEMA,
                         "registrations": {r: {"conversations": c} for r, c in sorted(marks.items())}})


# ── envelopes ─────────────────────────────────────────────────────────────────

def _epoch(iso):
    try:
        return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return None


def envelope(reg, conv, event_id, kind, phase, minor, occurred=None, parent=None, task_ids=(), model=None,
             usage=None, outcome=None):
    """One envelope, built only from allowlisted values; the 1.2 fields only for a board at minor >= 2."""
    value = {
        "schema_version": SCHEMA_1_2 if minor >= 2 else SCHEMA_1_0,
        "event_id": event_id,
        "source": {"product": PRODUCT, "adapter": ADAPTER, "adapter_version": ADAPTER_VERSION, "mechanism": "pull",
                   "instance_id": reg["providerAccountId"]},
        "kind": kind,
        "phase": phase,
        "correlation": {"session_id": conv},
    }
    if occurred:
        value["occurred_at"] = occurred
    if minor >= 2:
        if parent:
            value["correlation"]["parent_session_id"] = parent
        if task_ids:
            value["correlation"]["task_ids"] = list(task_ids)[:MAX_TASK_IDS]
    if model:
        value["model"] = {"provider": agy_provider_of(model), "resolved": model, "operation": "chat"}
    if usage is not None:
        value["usage"] = dict(usage, requests=1)
    if outcome:
        value["outcome"] = {"status": outcome}
    return value


def conversation_events(reg, conv, state, records, parent, minor, now, moments, caught_up=True, step_models=None):
    """The events one conversation's new records and its activity call for, and its next watermark.
    `moments` are the modification times of its transcript and presence lock (None when absent)."""
    state = dict(state, lastTaskIds=list(state["lastTaskIds"]))
    events = []
    if parent:
        state["lastParentSessionId"] = parent
    parent = state["lastParentSessionId"]
    if records and not state["startedEmitted"]:
        first = next((r["createdAt"] for r in records if r["createdAt"]), None)
        events.append(envelope(reg, conv, f"agy:{conv}:start", "session", "started", minor, first, parent))
        state["startedEmitted"] = True
    step_models = step_models or {}
    batch_fallback = next((r["model"] for r in records if r["type"] == "PLANNER_RESPONSE" and r["model"]), None)
    for record in records:
        if state["lastStepIndex"] is None or record["step"] > state["lastStepIndex"]:
            state["lastStepIndex"] = record["step"]
        if record["type"] != "PLANNER_RESPONSE" or record["status"] not in SETTLED:
            continue  # RUNNING (or no status): the settled record comes later
        phase, outcome = SETTLED[record["status"]]
        model = record["model"] or step_models.get(record["step"]) or state["lastModel"] or batch_fallback
        if model:
            state["lastModel"] = model
        state["swarm"] = state["swarm"] or record["swarm"]
        state["lastTaskIds"] = bounded(record["taskIds"], state["lastTaskIds"])
        events.append(envelope(reg, conv, f"agy:{conv}:step:{record['step']}", "model_call", phase, minor,
                               record["createdAt"], parent, record["taskIds"], model, record["usage"],
                               outcome))
    seen = [m for m in moments if m is not None]
    previous = _epoch(state["lastActiveAt"]) if state["lastActiveAt"] else None
    if seen and (previous is None or max(seen) > previous):
        state["lastActiveAt"] = C._iso_from_epoch(max(seen))
    last_active = _epoch(state["lastActiveAt"]) if state["lastActiveAt"] else None
    if state["startedEmitted"] and last_active is not None:
        idle = now - last_active
        if idle < ACTIVE_SECONDS:
            bucket = int(now // HEARTBEAT_SECONDS)
            if bucket != state["lastHeartbeatBucket"]:
                events.append(envelope(reg, conv, f"agy:{conv}:hb:{bucket}", "session", "running", minor,
                                       C._iso_from_epoch(now), parent, state["lastTaskIds"]))
                state["lastHeartbeatBucket"] = bucket
        elif idle >= IDLE_END_SECONDS and caught_up and not state["endedEmitted"]:
            events.append(envelope(reg, conv, f"agy:{conv}:end", "session", "completed", minor,
                                   state["lastActiveAt"], parent, state["lastTaskIds"]))
            state["endedEmitted"] = True
    return events, state


def encode(value):
    return json.dumps(value, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


# ── the board ─────────────────────────────────────────────────────────────────

class SessionBoard(C.BoardApi):
    """The collector's board calls, plus the two this module adds: GET /telemetry/discovery and the JSONL
    POST /telemetry/events/batch. No other route, no redirect."""

    def __call__(self, method, path, payload=None):
        if (method, path) in C.ROUTES:
            return super().__call__(method, path, payload)
        C.need((method, path) in ROUTES, "HTTP_ROUTE")
        if method == "GET":
            C.need(payload is None, "HTTP_ROUTE")
            return self._send(method, path, None, None)
        C.need(isinstance(payload, bytes) and 0 < len(payload) <= BATCH_MAX_BYTES, "HTTP_BODY_SIZE")
        return self._send(method, path, payload, "application/x-ndjson")

    def _send(self, method, path, body, content_type):
        if self.budget:
            self.budget.check()
        request = urllib.request.Request(self.base + path, data=body, method=method)
        request.add_header("Accept", "application/json")
        request.add_header("Authorization", "Bearer " + self._credential)
        if content_type:
            request.add_header("Content-Type", content_type)
        timeout = max(1.0, min(30.0, self.budget.remaining() if self.budget else 30.0))
        try:
            with self.opener.open(request, timeout=timeout) as response:
                C.need(response.status == 200, "HTTP_RESPONSE")
                C.need(response.headers.get_content_type() == "application/json", "HTTP_CONTENT_TYPE")
                data = response.read(4194305)
        except urllib.error.HTTPError as error:
            status, headers = error.code, error.headers
            try:
                answer = error.read(4096)
            except (OSError, http.client.HTTPException):
                answer = b""
            error.close()
            failure = C.Refusal("HTTP_STATUS")
            failure.httpStatus = status
            try:
                board_code = json.loads(answer).get("code")
            except (ValueError, AttributeError):
                board_code = None
            if isinstance(board_code, str) and C.BOARD_CODE.fullmatch(board_code):
                failure.boardCode = board_code
            failure.retryAfter = C.retry_after_seconds((headers.get("Retry-After") or "").strip() if headers else "")
            raise failure from None
        except http.client.HTTPException:
            raise C.Refusal("HTTP_MALFORMED") from None
        except TRANSPORT_ERRORS:
            raise C.Refusal("HTTP_TRANSPORT") from None
        C.need(len(data) <= 4194304, "HTTP_RESPONSE_SIZE")
        try:
            value = json.loads(data)
        except ValueError:
            raise C.Refusal("HTTP_JSON") from None
        C.need(isinstance(value, dict), "HTTP_JSON")
        return value


class BatchPacer(C.PostPacer):
    """The board's batch interval between batches; a 429, and only a 429, retried with the same body."""

    def post(self, send, budget=None):
        retries = 0
        while True:
            if self.last is not None:
                self.wait(self.last + BATCH_SPACING_S - self.clock(), budget)
            try:
                answer = send()
                self.last = self.clock()
                return answer, retries
            except C.Refusal as refusal:
                self.last = self.clock()
                if getattr(refusal, "httpStatus", None) != 429 or retries >= C.POST_RETRIES:
                    refusal.retries = retries
                    raise
                retries += 1
                self.wait(getattr(refusal, "retryAfter", BATCH_SPACING_S), budget)


class Spool:
    """Events waiting for the board, and the watermark each conversation reaches once the board took ALL of its
    events. `send(body)` posts one JSONL batch and returns the board's answer; None sends nothing (a check)."""

    def __init__(self, send, commit, stats):
        self.send, self.commit, self.stats = send, commit, stats
        self.pending = []  # (conversation, encoded envelope)
        self.size = 0
        self.waiting = {}  # conversation -> [state, events not yet taken]
        self.queued = 0

    def add(self, conv, events, state):
        if not events:
            self.commit(conv, state)
            return
        self.waiting[conv] = [state, len(events)]
        self.queued += len(events)
        for event in events:
            data = encode(event)
            if len(self.pending) >= BATCH_MAX_RECORDS or self.size + len(data) + 1 > BATCH_MAX_BYTES:
                self.flush()
            self.pending.append((conv, data))
            self.size += len(data) + 1

    def flush(self):
        if not self.pending:
            return
        batch, self.pending, self.size = self.pending, [], 0
        if self.send is not None:
            answer = self.send(b"".join(data + b"\n" for _, data in batch))
            results = answer.get("results")
            C.need(answer.get("success") is True and isinstance(results, list) and len(results) == len(batch)
                   and all(isinstance(r, dict) for r in results), "SESSIONS_BATCH_RESPONSE")
            for result in results:
                if result.get("accepted") is True:
                    self.stats["duplicates" if result.get("duplicate") else "accepted"] += 1
                    continue
                code = result.get("code")
                code = code if isinstance(code, str) and C.BOARD_CODE.fullmatch(code) else "UNNAMED"
                # The product is not declared, or the board speaks another major: the board took nothing, so
                # nothing is marked read and the same ids go again once it can take them.
                C.need(code != "TELEMETRY_PRODUCT_NOT_DECLARED", "SESSIONS_PRODUCT_NOT_DECLARED")
                C.need(code != "UNSUPPORTED_SCHEMA_MAJOR", "SESSIONS_SCHEMA_MAJOR")
                self.stats["refused"] += 1  # refused on its own merits: sending it again would not change that
                self.stats["refusedBy"][code] = self.stats["refusedBy"].get(code, 0) + 1
        for conv, _ in batch:
            entry = self.waiting[conv]
            entry[1] -= 1
            if entry[1] == 0:
                del self.waiting[conv]
                self.commit(conv, entry[0])


# ── the collector ─────────────────────────────────────────────────────────────

class AntigravityCollector(C.Collector):
    """The collector of an Antigravity connector: the honest `unsupported` quota row for every account (TQ1 is
    held) and the account's sessions from its transcripts. The lock, watchdog, local record, exit codes and quota
    read-back are the collector's own."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        alias = self.manifest.get("alias") if isinstance(self.manifest, dict) else None
        # The MCP server name Antigravity calls the board by: the alias install wrote (default `relayhall`).
        self.server = alias if isinstance(alias, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", alias) else "relayhall"
        self.batch_pacer = BatchPacer(clock=self.clock, sleep=self.sleep)

    def epoch(self):
        return self.wall().timestamp() if self.wall else time.time()

    def _api(self, budget):
        try:
            credential = self.credential_loader()
        except Exception:  # noqa: BLE001 - the custody error text is the connector's to print, not ours
            raise C.Refusal("CREDENTIAL_UNAVAILABLE") from None
        return SessionBoard(self.manifest["board"], credential, self.opener, budget)

    def _accepted_minor(self, api):
        """The board's `acceptedMinor`; a board that does not say, or cannot be read, is a 1.0 board."""
        try:
            answer = api("GET", "/telemetry/discovery")
        except C.Refusal:
            return 0
        value = answer.get("acceptedMinor")
        return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 9999 else 0

    def _cycle(self, mode, record):
        budget = C.Budget(self.budget_seconds, self.clock)
        self._cleanup_clear()
        config = load_config(self.folder, self.environ)
        api = self._api(budget)
        self._preflight(api)
        minor = self._accepted_minor(api)
        record["telemetryMinor"] = minor
        marks_path = self.runtime / WATERMARK_FILE
        marks = load_watermarks(marks_path)
        for reg in config["registrations"]:
            entry = {"registrationId": reg["registrationId"], "phase": "unsupported",
                     "quotaMode": reg.get("quotaMode", "unsupported")}
            record["registrations"].append(entry)
            try:
                if mode == "once":
                    entry["outcome"] = self._post(api, C.waiting_snapshot(reg, self.now(), "unsupported", None),
                                                  budget, entry)
                self._sessions(api, mode, reg, marks, marks_path, minor, budget, entry)
                C.need(entry["quotaMode"] in QUOTA_MODES, "QUOTA_MODE_UNAVAILABLE")
                entry["result"] = "ok"
            except C.Refusal as error:
                self._refused_entry(api, mode, reg, entry, record, error)
        refused = [e for e in record["registrations"] if e.get("result") != "ok"]
        record["status"] = ("checked" if mode == "check" else "ok") if not refused else "partial"

    def _refused_entry(self, api, mode, reg, entry, record, error):
        code = code_of(error)
        entry.update(result="refused", failureCode=code)
        for key in ("httpStatus", "boardCode", "retries"):
            if getattr(error, key, None):
                entry[key] = getattr(error, key)
        if code.startswith(("HTTP_", "READBACK_", "REPORT_")) or code in ("CYCLE_TIMEOUT", "CREDENTIAL_UNAVAILABLE"):
            return  # the board could not be reached or refused this connector: the local record names it
        self._event(api, mode, record, "connector.collector.refused", code, "error",
                    f"{reg['registrationId']}:{code}:{record['attemptId'][:12]}")

    def _sessions(self, api, mode, reg, marks, marks_path, minor, budget, entry):
        stats = {"conversations": 0, "read": 0, "records": 0, "ignored": 0, "running": 0, "oversized": 0,
                 "resets": 0, "events": 0, "accepted": 0, "duplicates": 0, "refused": 0, "refusedBy": {},
                 "deferred": 0, "notes": []}
        entry["sessions"] = stats
        home = home_of(reg, self.environ)
        brain = home / "brain"
        if not brain.is_dir() or brain.is_symlink():
            stats["source"] = "absent"
            return
        parents, note = read_parents(home)
        if note:
            stats["notes"].append(note)
        known = marks.setdefault(reg["registrationId"], {})
        dirty = []

        def commit(conv, state):
            if known.get(conv) != state:
                known[conv] = state
                dirty.append(conv)

        def send(body):
            answer, retries = self.batch_pacer.post(lambda: api("POST", "/telemetry/events/batch", body), budget)
            if retries:
                stats["postRetries"] = stats.get("postRetries", 0) + retries
            if dirty and mode == "once":
                save_watermarks(marks_path, marks)  # what the board took so far survives a later failure
            return answer

        spool = Spool(send if mode == "once" else None, commit, stats)
        now = self.epoch()
        read_budget = CYCLE_READ_BYTES
        try:
            conversations = sorted(p.name for p in brain.iterdir() if canonical_uuid(p.name) == p.name)
        except OSError:
            conversations = []
            stats["notes"].append("TRANSCRIPT_UNREADABLE")
        for conv in conversations[:MAX_CONVERSATIONS]:
            capacity = MAX_EVENTS_PER_CYCLE - spool.queued
            if read_budget <= 0 or capacity < 4 or budget.remaining() < BATCH_SPACING_S + BATCH_RESERVE_S:
                stats["deferred"] += 1
                continue
            folder = brain / conv
            transcript = folder / ".system_generated" / "logs" / "transcript.jsonl"
            if any(p.is_symlink() for p in (folder, folder / ".system_generated", transcript.parent)) \
                    or not _plain(transcript):
                continue
            stats["conversations"] += 1
            state = known.get(conv) or new_state()
            try:
                facts = transcript.stat()
                start = state["byteOffset"]
                if facts.st_size < start:  # shrunk or replaced: read again from the start, with the same ids
                    start = 0
                    stats["resets"] += 1
                if facts.st_size == start:
                    lines, offset, oversized, caught_up = [], start, 0, True
                else:
                    lines, offset, oversized, caught_up = complete_lines(transcript, start, read_budget,
                                                                         max_items=capacity - 3)
                lock = home / "presence" / (conv + ".lock")
                lock_moment = lock.stat().st_mtime if _plain(lock) else None
            except OSError:
                if "TRANSCRIPT_UNREADABLE" not in stats["notes"]:
                    stats["notes"].append("TRANSCRIPT_UNREADABLE")
                continue
            read_budget -= offset - start
            stats["read"] += offset - start
            stats["oversized"] += oversized
            records = []
            for raw in lines:
                parsed = parse_record(raw, self.server)
                if parsed is None:
                    stats["ignored"] += 1
                    continue
                records.append(parsed)
                if parsed["type"] == "PLANNER_RESPONSE" and parsed["status"] not in SETTLED:
                    stats["running"] += 1
            stats["records"] += len(records)
            needs_step_models = any(
                r["type"] == "PLANNER_RESPONSE" and r["status"] in SETTLED and not r["model"] for r in records
            )
            step_models = read_step_models(home, conv) if needs_step_models else None
            events, state = conversation_events(reg, conv, state, records, parents.get(conv), minor, now,
                                                (facts.st_mtime, lock_moment), caught_up, step_models=step_models)
            state["fileSize"], state["byteOffset"] = facts.st_size, offset
            stats["events"] += len(events)
            spool.add(conv, events, state)
        spool.flush()
        if dirty and mode == "once":
            save_watermarks(marks_path, marks)

    def _event(self, api, mode, record, name, code, status, key):
        """The collector's after-the-fact health event, under this harness's own product."""
        kind = name + ("." + code if code else "")
        event = {"name": name, "code": code}
        record["events"].append(event)
        if mode != "once":
            event["sent"] = False
            return
        value = {
            "schema_version": SCHEMA_1_0,
            "event_id": (name + ":" + key)[:128],
            "occurred_at": self.now(),
            "source": {"product": PRODUCT, "adapter": "relayhall-connector", "adapter_version": C.COLLECTOR_VERSION,
                       "mechanism": "push"},
            "kind": "health",
            "phase": "completed" if status == "ok" else "failed",
            "outcome": {"status": status, "error_type": kind[:80]},
        }
        try:
            self.pacer.post(lambda: api("POST", "/telemetry/events", value))
            event["sent"] = True
        except C.Refusal as failure:
            event.update(sent=False, failureCode=code_of(failure))
            if getattr(failure, "boardCode", None):
                event["boardCode"] = failure.boardCode


# ── unattended Antigravity CLI (`agy`) runner & isolation ─────────────────────

AGY_BINARY_NAME = "agy"
RUN_AGY_HOME_DIR = "agy-home"
AGY_AUTH_FILENAME = "auth.json"
AGY_MODES = ("accept-edits", "auto", "plan")
AGY_EFFORTS = ("low", "medium", "high", "xhigh", "max")
AGY_EFFORT_SUFFIX_RE = re.compile(r"-(?:none|minimal|low|medium|high|xhigh|max)$", re.IGNORECASE)
AGY_MCP_TOOL_PREFIX_RE = re.compile(r"^mcp__([A-Za-z0-9._-]{1,64})__")


class AntigravityTrustError(Exception):
    """Fail-closed binary or configuration integrity refusal for Antigravity runs."""

    def __init__(self, code="UNTRUSTED_BINARY"):
        super().__init__(code)
        self.code = code


def resolve_agy_binary(binary_override=None, environ=None):
    """Resolve the documented `agy` CLI executable from policy override, PATH, or default install location."""
    env = os.environ if environ is None else environ
    if binary_override:
        cand = Path(str(binary_override))
        if not cand.is_absolute():
            raise AntigravityTrustError("UNTRUSTED_BINARY")
        return cand
    found = shutil.which(AGY_BINARY_NAME, path=env.get("PATH"))
    if found:
        return Path(found)
    local_app = str(env.get("LOCALAPPDATA") or "").strip()
    if not local_app and os.name == "nt":
        win_profile = str(env.get("USERPROFILE") or "").strip()
        if win_profile:
            local_app = str(Path(win_profile) / "AppData" / "Local")
    if local_app:
        local_root = Path(local_app)
        win_candidates = [
            local_root / "agy" / "bin" / "agy.exe",
            local_root / "agy" / "bin" / "agy.cmd",
            local_root / "Programs" / "Antigravity" / "bin" / "agy.cmd",
            local_root / "Programs" / "Antigravity" / "bin" / "agy.exe",
            local_root / "Microsoft" / "WinGet" / "Links" / "agy.exe",
            local_root / "Microsoft" / "WinGet" / "Links" / "agy.cmd",
        ]
        winget_pkgs = local_root / "Microsoft" / "WinGet" / "Packages"
        if winget_pkgs.is_dir():
            for pkg_dir in sorted(winget_pkgs.glob("Google.AntigravityCLI_*"), reverse=True):
                if pkg_dir.is_dir():
                    win_candidates.extend((
                        pkg_dir / "agy.exe",
                        pkg_dir / "agy.cmd",
                        pkg_dir / "bin" / "agy.exe",
                        pkg_dir / "bin" / "agy.cmd",
                    ))
        for win_cand in win_candidates:
            if win_cand.is_file():
                return win_cand
    appdata = str(env.get("APPDATA") or "").strip()
    if appdata:
        npm_cand = Path(appdata) / "npm" / "agy.cmd"
        if npm_cand.is_file():
            return npm_cand
    home_raw = str(env.get("HOME") or env.get("USERPROFILE") or "").strip()
    if home_raw:
        for posix_cand in (
            Path(home_raw) / ".local" / "bin" / AGY_BINARY_NAME,
            Path(home_raw) / ".antigravity" / "bin" / AGY_BINARY_NAME,
        ):
            if posix_cand.is_file():
                return posix_cand
    raise AntigravityTrustError("UNTRUSTED_BINARY")


def _hash_regular_executable(path):
    try:
        resolved = Path(path).resolve(strict=True)
        st = resolved.stat()
    except OSError:
        raise AntigravityTrustError("UNTRUSTED_BINARY") from None
    if not stat.S_ISREG(st.st_mode):
        raise AntigravityTrustError("UNTRUSTED_BINARY")
    if os.name != "nt" and (st.st_mode & stat.S_IWOTH):
        raise AntigravityTrustError("UNTRUSTED_BINARY")
    if not os.access(str(resolved), os.X_OK):
        raise AntigravityTrustError("UNTRUSTED_BINARY")
    digest = hashlib.sha256()
    try:
        with resolved.open("rb") as handle:
            for chunk in iter(lambda: handle.read(65536), b""):
                digest.update(chunk)
    except OSError:
        raise AntigravityTrustError("UNTRUSTED_BINARY") from None
    return resolved, digest.hexdigest(), st.st_size


def verify_agy_binary(binary_path):
    """Verify binary custody & SHA-256 digest before starting an Antigravity run."""
    resolved, sha256_hex, size_bytes = _hash_regular_executable(binary_path)
    return {
        "product": PRODUCT,
        "publisher": "google",
        "version": "agy-cli",
        "runBinary": str(resolved),
        "sha256": sha256_hex,
        "size": size_bytes,
    }


def recheck_agy_binary(verified):
    """Re-verify the exact file `(sha256, size)` matches what `verify_agy_binary` recorded."""
    if not isinstance(verified, dict) or not verified.get("runBinary"):
        raise AntigravityTrustError("UNTRUSTED_BINARY")
    _resolved, sha256_hex, size_bytes = _hash_regular_executable(verified["runBinary"])
    if sha256_hex != verified.get("sha256") or size_bytes != verified.get("size"):
        raise AntigravityTrustError("UNTRUSTED_BINARY")
    return True


def workspace_mcp_isolated(workdir):
    """True when `<workdir>/.agents/mcp_config.json` introduces no ambient MCP servers."""
    if workdir is None:
        return True
    ws_mcp = Path(workdir) / ".agents" / "mcp_config.json"
    if ws_mcp.is_symlink():
        return False
    if not ws_mcp.exists():
        return True
    if not ws_mcp.is_file():
        return False
    try:
        parsed = json.loads(ws_mcp.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return False
    if not isinstance(parsed, dict):
        return False
    servers = parsed.get("mcpServers")
    if servers is None:
        return True
    return isinstance(servers, dict) and len(servers) == 0


def agy_isolates(binary, env, runner, workdir=None):
    """Verify `agy --help` supports headless `-p/--print`, `--output-format`, and `--settings`,
    and that `<workdir>/.agents/mcp_config.json` does not inject ambient MCP servers."""
    if not workspace_mcp_isolated(workdir):
        return False
    try:
        try:
            code, data = runner([str(binary), "--help"], env, 30, "AGY_HELP", merge_stderr=True)
        except TypeError:
            code, data = runner([str(binary), "--help"], env, 30, "AGY_HELP")
    except Exception:
        return False
    if code != 0:
        return False
    has_print = (b"-p" in data) or (b"--print" in data) or (b"--prompt" in data)
    has_format = b"--output-format" in data
    has_settings = b"--settings" in data
    return has_print and has_format and has_settings


def agy_run_env(base_env, run_folder):
    """Build per-run isolated environment pointing HOME/USERPROFILE to `<run_folder>/agy-home`."""
    env = dict(base_env)
    agy_home = str(Path(run_folder) / RUN_AGY_HOME_DIR)
    env["HOME"] = agy_home
    env["USERPROFILE"] = agy_home
    env["NO_COLOR"] = "1"
    return env


def stage_agy_auth_copy(run_folder, auth_file):
    """Copy `auth_file` into `<run_folder>/agy-home/.gemini/auth.json` with 0700/0600 modes before spawn."""
    src = Path(str(auth_file))
    if not src.is_file() or src.is_symlink():
        raise AntigravityTrustError("ANTIGRAVITY_CONFIG_UNREADABLE")
    raw = src.read_bytes()
    gemini_dir = Path(run_folder) / RUN_AGY_HOME_DIR / ".gemini"
    gemini_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(gemini_dir, 0o700)
    dst = gemini_dir / AGY_AUTH_FILENAME
    descriptor = os.open(str(dst), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(raw)
    return dst


def _agy_model_supports_effort(model):
    """True when `agy --model <model>` accepts `--effort` (false for orchestrator and tier-suffixed models)."""
    clean = str(model or "").strip().lower()
    if not clean:
        return True
    if clean.startswith("gemini-pro-orchestrator"):
        return False
    if AGY_EFFORT_SUFFIX_RE.search(clean):
        return False
    return True


def build_agy_run_invocation(
    binary,
    folder,
    workdir,
    task_id,
    kind,
    prompt,
    proxy_command,
    *,
    model=None,
    effort=None,
    agy_policy=None,
):
    """Assemble `(argv, files)` for one isolated bounded `agy -p` subprocess."""
    cfg = agy_policy if isinstance(agy_policy, dict) else {}
    auth_file = cfg.get("authFile")
    if auth_file and not Path(str(auth_file)).is_file():
        raise AntigravityTrustError("ANTIGRAVITY_CONFIG_UNREADABLE")

    agy_home = Path(folder) / RUN_AGY_HOME_DIR
    mcp_cfg_path = agy_home / ".gemini" / "config" / "mcp_config.json"
    home_settings_path = agy_home / ".gemini" / "antigravity-cli" / "settings.json"
    run_settings_path = Path(folder) / "settings.json"

    mcp_payload = {
        "mcpServers": {
            "relayhall": {
                "command": str(proxy_command[0]),
                "args": [str(a) for a in proxy_command[1:]],
                "env": {},
            }
        }
    }
    is_implement = kind == "implement"
    skip_perms = bool(cfg.get("skipPermissions", True)) if is_implement else False
    effective_mode = str(cfg.get("mode") or "accept-edits") if is_implement else "plan"
    if effective_mode not in AGY_MODES:
        effective_mode = "accept-edits" if is_implement else "plan"

    if is_implement:
        allow_rules = ["mcp(relayhall/*)"]
        tool_perm = "always-proceed" if skip_perms else "request-review"
    elif kind == "verify":
        allow_rules = ["mcp(relayhall/*)", "read_file(*)"]
        tool_perm = "request-review"
    else:
        allow_rules = ["mcp(relayhall/*)"]
        tool_perm = "request-review"

    settings_payload = {
        "agentMode": effective_mode,
        "toolPermission": tool_perm,
        "disableSlashCommands": True,
        "notifications": False,
        "historySize": 0,
        "showTips": False,
        "showFeedbackSurvey": False,
        "permissions": {"allow": allow_rules},
    }
    if cfg.get("modelProvider") == "gemini":
        settings_payload["modelProvider"] = "gemini"

    mcp_text = json.dumps(mcp_payload, indent=1)
    settings_text = json.dumps(settings_payload, indent=1)

    argv = [
        str(binary),
        "-p", prompt,
        "--output-format", "stream-json",
        "--settings", str(run_settings_path),
        "--disable-slash-commands",
        "--mode", effective_mode,
    ]
    if is_implement and skip_perms:
        argv.append("--dangerously-skip-permissions")
    clean_model = model if isinstance(model, str) and MODEL_NAME_RE.fullmatch(model) else None
    if clean_model:
        argv += ["--model", clean_model]
    clean_effort = effort if isinstance(effort, str) and effort in AGY_EFFORTS else None
    if clean_effort and _agy_model_supports_effort(clean_model):
        argv += ["--effort", clean_effort]

    return argv, {
        mcp_cfg_path: mcp_text,
        home_settings_path: settings_text,
        run_settings_path: settings_text,
    }


def _record_mcp_server(summary, name):
    clean = str(name or "").strip()[:64]
    if clean:
        summary["mcpServers"] = sorted(set(summary.get("mcpServers") or []) | {clean})


def summarise_agy_stream(line, summary):
    """Fold one NDJSON stdout line from `agy --output-format stream-json` into Ring's summary."""
    try:
        event = json.loads(line)
    except ValueError:
        summary["unparsed"] = summary.get("unparsed", 0) + 1
        return
    if not isinstance(event, dict):
        return

    ev_kind = str(event.get("event") or event.get("type") or "")[:40]
    counts = summary.setdefault("events", {})
    counts[ev_kind] = counts.get(ev_kind, 0) + 1

    if ev_kind == "init":
        init_obj = event.get("init") if isinstance(event.get("init"), dict) else event
        if summary.get("model") is None:
            cand_model = init_obj.get("model")
            if isinstance(cand_model, str) and MODEL_NAME_RE.fullmatch(cand_model):
                summary["model"] = cand_model
        servers = init_obj.get("mcp_servers")
        if servers is None:
            servers = init_obj.get("mcpServers")
        if isinstance(servers, list):
            for item in servers:
                if isinstance(item, dict) and item.get("name"):
                    _record_mcp_server(summary, item["name"])
                elif isinstance(item, str) and item:
                    _record_mcp_server(summary, item)
        tools = init_obj.get("tools")
        if isinstance(tools, list):
            for tool in tools:
                if isinstance(tool, str):
                    m = AGY_MCP_TOOL_PREFIX_RE.match(tool)
                    if m:
                        _record_mcp_server(summary, m.group(1))
    elif ev_kind == "step_update":
        step = event.get("step_update") if isinstance(event.get("step_update"), dict) else event
        tinfo = step.get("tool_info") if isinstance(step.get("tool_info"), dict) else {}
        tname = step.get("tool_name") or tinfo.get("name")
        if tname == "call_mcp_tool":
            params = tinfo.get("parameters")
            if isinstance(params, dict):
                srv = json_unquote_scalar(params.get("ServerName"))
                if srv:
                    _record_mcp_server(summary, srv)
        elif isinstance(tname, str):
            m = AGY_MCP_TOOL_PREFIX_RE.match(tname)
            if m:
                _record_mcp_server(summary, m.group(1))
    elif ev_kind == "result" or ("status" in event and "usage" in event):
        res = event.get("result") if isinstance(event.get("result"), dict) else event
        status = str(res.get("status") or "").upper()
        if status:
            summary["isError"] = status != "SUCCESS"
        text = res.get("response") if res.get("response") is not None else res.get("error")
        if isinstance(text, str):
            summary["resultText"] = text[:2000]
        if summary.get("model") is None and isinstance(res.get("model"), str) and MODEL_NAME_RE.fullmatch(res["model"]):
            summary["model"] = res["model"]
        raw_usage = res.get("usage")
        if isinstance(raw_usage, dict):
            summary["usage"] = {
                "input": _count(raw_usage.get("input_tokens")),
                "output": _count(raw_usage.get("output_tokens")),
                "cachedRead": next(
                    (c for k in ("cache_read_tokens", "cached_read_tokens", "cache_read_input_tokens")
                     if (c := _count(raw_usage.get(k))) is not None),
                    None,
                ),
                "reasoning": next(
                    (c for k in ("thinking_tokens", "reasoning_tokens")
                     if (c := _count(raw_usage.get(k))) is not None),
                    None,
                ),
            }


def _parse_models_output(raw_bytes):
    text = raw_bytes.decode("utf-8", errors="replace").strip() if isinstance(raw_bytes, (bytes, bytearray)) else str(raw_bytes or "").strip()
    if not text:
        return []
    found = []
    seen = set()

    def add_model(candidate):
        if not isinstance(candidate, str):
            return
        name = candidate.strip()
        if not name or not MODEL_NAME_RE.fullmatch(name) or name in seen:
            return
        seen.add(name)
        found.append(name)

    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = None
    if isinstance(parsed, list):
        for entry in parsed:
            if isinstance(entry, str):
                add_model(entry)
            elif isinstance(entry, dict):
                add_model(entry.get("id") or entry.get("name") or entry.get("model"))
        return found
    if isinstance(parsed, dict):
        items = parsed.get("models") if isinstance(parsed.get("models"), list) else parsed.get("data")
        if isinstance(items, list):
            for entry in items:
                if isinstance(entry, str):
                    add_model(entry)
                elif isinstance(entry, dict):
                    add_model(entry.get("id") or entry.get("name") or entry.get("model"))
            return found

    for line in text.splitlines():
        clean = line.strip()
        if not clean or clean.startswith("#"):
            continue
        token = clean.lstrip("-* ").split()[0].strip(",:")
        if token.lower() in ("model", "models", "id", "name", "available", "usage:"):
            continue
        add_model(token)
    return found


def discover_agy_models(environ=None, *, binary_override=None, runner=None, include_enum_fallback=False):
    """Query live models from `agy models --json` (or `agy models`), validated against MODEL_NAME_RE."""
    env = os.environ if environ is None else environ
    active_runner = runner
    if active_runner is None:
        from relayhall_connector_proc import run_bounded
        active_runner = run_bounded
    try:
        cand = resolve_agy_binary(binary_override, env)
        verified = verify_agy_binary(cand)
    except AntigravityTrustError:
        return []
    for argv in ([str(verified["runBinary"]), "models", "--json"], [str(verified["runBinary"]), "models"]):
        try:
            code, data = active_runner(argv, env, 15, "AGY_MODELS")
        except Exception:
            continue
        if code == 0:
            models = _parse_models_output(data)
            if models:
                return models
    if include_enum_fallback:
        return sorted(set(MODEL_ENUM_NAMES.values()))
    return []


def probe_agy_health(environ, home, *, binary_override=None, runner=None, auth_file=None):
    """Read-only diagnostic probe of Antigravity CLI (`agy`) readiness for `connector doctor`."""
    env = os.environ if environ is None else environ
    active_runner = runner
    if active_runner is None:
        from relayhall_connector_proc import run_bounded
        active_runner = run_bounded
    ag_home = Path(home) / ".gemini" / "antigravity"
    mcp_cfg = Path(home) / ".gemini" / "config" / "mcp_config.json"
    summaries_db = ag_home / "conversation_summaries.db"
    auth_cand = Path(str(auth_file)) if auth_file else (Path(home) / ".gemini" / AGY_AUTH_FILENAME)
    auth_exists = bool(auth_cand.is_file() and not auth_cand.is_symlink())
    mcp_valid = False
    if mcp_cfg.is_file() and not mcp_cfg.is_symlink():
        try:
            parsed_cfg = json.loads(mcp_cfg.read_text(encoding="utf-8-sig"))
            mcp_valid = isinstance(parsed_cfg, dict) and isinstance(parsed_cfg.get("mcpServers"), dict)
        except (OSError, ValueError):
            mcp_valid = False
    local_app = str(env.get("LOCALAPPDATA") or "").strip()
    desktop_installed = bool(
        local_app and (Path(local_app) / "Programs" / "Antigravity" / "Antigravity.exe").is_file()
    )
    bin_path = None
    trusted = False
    sha256_hex = None
    isolates = False
    try:
        cand = resolve_agy_binary(binary_override, env)
        verified = verify_agy_binary(cand)
        bin_path = verified["runBinary"]
        sha256_hex = verified["sha256"]
        trusted = True
        isolates = bool(agy_isolates(cand, env, active_runner))
    except AntigravityTrustError:
        pass
    return {
        "binaryPath": bin_path,
        "binaryTrusted": trusted,
        "binarySha256": sha256_hex,
        "isolatesCliFlags": isolates,
        "antigravityHome": str(ag_home),
        "authFile": str(auth_cand),
        "authExists": auth_exists,
        "mcpConfigExists": mcp_cfg.is_file(),
        "mcpConfigValid": mcp_valid,
        "summariesDbExists": summaries_db.is_file(),
        "desktopInstalled": desktop_installed,
    }
