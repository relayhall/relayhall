"""The connector's loopback OTLP/HTTP relay and the Claude Code / VS Code switches
(telemetry design S-B, sections 3.1 and 4; the v3 design section 3.1, E961;
the recordings amendment E903 Finding 1, owner answer Q-A = A).

  relay            runs inside the long-running `relayhall connector run`
                   whenever `relay.enabled` is true in connector.json (beside
                   the ring when the ring is enabled, alone when it is not).
                   It listens on 127.0.0.1 only, on the one port chosen when
                   telemetry was turned on, and accepts one signal per harness:
                   Claude Code v1/logs or VS Code v1/metrics under a secret
                   path prefix. Other signals and unknown paths are a 404 with
                   no body. It forwards the bytes it took to the board's
                   corresponding OTLP/HTTP route under the connector's
                   token (held in the daemon's memory only), at most one
                   forward per five seconds; JSON exports that arrive meanwhile
                   are joined into one request (at most 1 MiB and 1000 log
                   records); protobuf exports go one by one. Nothing is written
                   to disk but counts and codes; a full queue (8 MiB) answers
                   503 with Retry-After so the harness keeps the data. The
                   board's partial success is read for BOTH encodings (card
                   8da753a7): the records it did not keep are counted
                   (`rejectedRecords`) and named by the board's refusal codes
                   (`rejectedBy`), so a relay that forwards everything while
                   the board keeps nothing says so.
  telemetry on     writes the four managed keys into Claude Code's user
                   settings file `env` (in $CLAUDE_CONFIG_DIR, else ~/.claude)
                   so every Claude Code session of this user exports to the
                   relay, and enables the relay with a new path secret (a
                   second `on` rotates it). It never sets OTEL_LOG_USER_PROMPTS.
                   For VS Code it writes Copilot OTLP/HTTP settings at the
                   top level, never exporter headers or a board credential.
                   A settings file that already holds an export key the
                   connector did not write is not touched ("Nothing was
                   changed"). Codex waits for its recorded `service.name`
                   (S-C2): refused as not yet supported, nothing changed.
  telemetry off    removes exactly the keys `on` wrote (a key changed since is
                   left in place and named) and disables the relay.
  telemetry status local state only: no network, nothing written.

The path secret lives only in the person's own settings file (deferred by
design: a process that can read that file can post numbers as this
connector); connector.json keeps its SHA-256 alone, and no output prints it.
"""
import errno
import hashlib
import hmac
import http.server
import json
import os
import re
import secrets
import socket
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import relayhall_connector_collector as collector_module
from relayhall_connector_mcp import TRANSPORT_ERRORS, board_opener

RELAY_HOST = "127.0.0.1"
SIGNAL_PATH = "v1/logs"
METRICS_PATH = "v1/metrics"
BOARD_LOGS_PATH = "/api/telemetry/otlp/" + SIGNAL_PATH
BOARD_METRICS_PATH = "/api/telemetry/otlp/" + METRICS_PATH
TRACES_PATH = "v1/traces"
BOARD_TRACES_PATH = "/api/telemetry/otlp/" + TRACES_PATH
SIGNALS = {
    SIGNAL_PATH: (BOARD_LOGS_PATH, "rejectedLogRecords"),
    METRICS_PATH: (BOARD_METRICS_PATH, "rejectedDataPoints"),
    TRACES_PATH: (BOARD_TRACES_PATH, "rejectedSpans"),
}
PROTOBUF = "application/x-protobuf"
JSON_TYPE = "application/json"
MAX_REQUEST_BYTES = 4 * 1024 * 1024
MAX_FRAMING_LINE_BYTES = 1024
MAX_TRAILER_BYTES = 8192
_HEX_BYTES = frozenset(b"0123456789abcdefABCDEF")
_TRAILER_NAME_BYTES = frozenset(b"!#$%&'*+.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-")
_FRAMING_VALUE_BYTES = frozenset([0x09, *range(0x20, 0x7F)])
BODY_LENGTH = re.compile(r"[0-9]{1,20}")


def _is_valid_chunk_line(line):
    if not isinstance(line, bytes) or not line or len(line) > MAX_FRAMING_LINE_BYTES:
        return False
    size_part, sep, ext = line.partition(b";")
    if not (1 <= len(size_part) <= 16 and all(b in _HEX_BYTES for b in size_part)):
        return False
    if sep:
        return bool(ext) and all(b in _FRAMING_VALUE_BYTES for b in ext)
    return True


def _is_valid_trailer_line(line):
    if not isinstance(line, bytes) or not line or len(line) > MAX_FRAMING_LINE_BYTES:
        return False
    name, sep, value = line.partition(b":")
    return bool(sep and name) and all(b in _TRAILER_NAME_BYTES for b in name) and all(
        b in _FRAMING_VALUE_BYTES for b in value
    )
MAX_FORWARD_BYTES = 1024 * 1024
MAX_FORWARD_RECORDS = 1000
QUEUE_MAX_BYTES = 8 * 1024 * 1024
FORWARD_INTERVAL_SECONDS = 5.0
FORWARD_TRIES = 3
FORWARD_BACKOFF = (1.0, 3.0)
RETRY_AFTER_MAX = 60
QUEUE_FULL_RETRY_AFTER = "5"
REQUEST_TIMEOUT_SECONDS = 10
STATE_FILE = "relay-state.json"
SECRET_SHAPE = re.compile(r"[A-Za-z0-9_-]{43}")       # 32 random bytes, URL-safe base64, no padding
DIGEST_SHAPE = re.compile(r"[0-9a-f]{64}")
BOARD_CODE = re.compile(r"[A-Z][A-Z0-9_]{2,63}")
# The board's partial-success message: "<count> <CODE>" pairs joined by "; " (otlpRejectionSummary).
REJECTION_PAIR = re.compile(r"(\d{1,9}) ([A-Z][A-Z0-9_]{2,63})")
REJECTED_BY_MAX_CODES = 32  # the state file stays bounded whatever a board answers
REJECTED_UNNAMED = "UNNAMED"
# A non-empty 2xx reply that is not an OTLP export response (an HTML page from a proxy, a truncated body): the
# board's keeping of that batch is NOT confirmed, so its records are counted as rejected under this code. An EMPTY
# 2xx body stays a full success (OTLP's own encoding of "nothing rejected").
UNPARSEABLE_SUCCESS_BODY = "UNPARSEABLE_SUCCESS_BODY"
_UNPARSEABLE = object()
PORT_MIN, PORT_MAX = 1024, 65535

# The Claude Code installer (S-B2; P-3106 & design v3 3.1(2)): Claude Code exports OTLP/HTTP protobuf
# (verified in TEL-0 B2/B3); the board's decoder reads both, and the relay still accepts and joins JSON exports.
VSCODE_HARNESS = "vscode"
VSCODE_PREFIX = "github.copilot.chat.otel."
VSCODE_ENDPOINT = VSCODE_PREFIX + "otlpEndpoint"
VSCODE_SYNC = "settingsSync.ignoredSettings"
VSCODE_FIXED = {
    VSCODE_PREFIX + "enabled": True,
    VSCODE_PREFIX + "exporterType": "otlp-http",
    VSCODE_PREFIX + "captureContent": False,
    VSCODE_PREFIX + "captureIdentity": False,
}
CLAUDE_HARNESS = "claude-code"
SWITCH = "CLAUDE_CODE_ENABLE_TELEMETRY"
ENDPOINT_KEY = "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"
PROTOCOL = "http/protobuf"
FIXED_VALUES = {SWITCH: "1", "OTEL_LOGS_EXPORTER": "otlp", "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL": PROTOCOL}
MANAGED_KEYS = sorted(list(FIXED_VALUES) + [ENDPOINT_KEY])
# Review B1: what really happens next (relayhall_connector.SettingsWatch and the five-minute per-user task).
RESTART_NOTE = ("The relay runs inside `relayhall connector run`: the connector's task starts it within five minutes; "
                "a daemon already running stops on its own and the task starts it again in the new shape.")
NOT_YET = {"codex": "Codex's export block waits for a recorded interactive Codex session's exact service.name "
                    "(slice S-C2, after the R-C2 recordings)"}


class RelayError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


class TelemetryRefusal(Exception):
    """`telemetry on|off|status` refused; its text names what to do and never carries the path secret."""


class TelemetryUnsupported(TelemetryRefusal):
    """The harness has no telemetry switch in this version (exit 3)."""


# ── small helpers ─────────────────────────────────────────────────────────

def new_path_secret():
    return secrets.token_urlsafe(32)


def digest_of(value):
    return hashlib.sha256(str(value).encode("utf-8")).hexdigest()


def endpoint_for(port, path_secret):
    return f"http://{RELAY_HOST}:{port}/{path_secret}/{SIGNAL_PATH}"


def shown_endpoint(port, signal_path=SIGNAL_PATH):
    """The endpoint as any output shows it: the path secret is never printed."""
    return f"http://{RELAY_HOST}:{port}/<path secret>/{signal_path}"


def valid_port(value):
    return isinstance(value, int) and not isinstance(value, bool) and PORT_MIN <= value <= PORT_MAX


def free_port():
    """A port nothing listens on right now, on this machine's loopback."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind((RELAY_HOST, 0))
        return probe.getsockname()[1]


def relay_settings(manifest):
    """The relay to run, from connector.json: None when it is off; RELAY_CONFIG_INVALID when it is on but damaged."""
    relay = manifest.get("relay") if isinstance(manifest, dict) else None
    if relay is None or (isinstance(relay, dict) and relay.get("enabled") is False):
        return None
    if not isinstance(relay, dict) or relay.get("enabled") is not True or not valid_port(relay.get("port")) \
            or not DIGEST_SHAPE.fullmatch(str(relay.get("pathSecretSha256") or "")):
        raise RelayError("RELAY_CONFIG_INVALID")
    all_signals = relay.get("allSignals", False)
    if type(all_signals) is not bool or (all_signals and manifest.get("harness") != VSCODE_HARNESS):
        raise RelayError("RELAY_CONFIG_INVALID")
    return {"port": relay["port"], "digest": relay["pathSecretSha256"], **({"allSignals": True} if all_signals else {})}


def secret_matches(candidate, digest):
    return bool(digest) and SECRET_SHAPE.fullmatch(candidate or "") is not None \
        and hmac.compare_digest(digest_of(candidate), digest)


def count_records(document):
    """The log records in one OTLP/JSON export, or None when it is not the plain shape the relay may join."""
    if not isinstance(document, dict) or set(document) != {"resourceLogs"} \
            or not isinstance(document["resourceLogs"], list):
        return None
    total = 0
    for resource in document["resourceLogs"]:
        scopes = resource.get("scopeLogs") if isinstance(resource, dict) else None
        if scopes is None:
            continue
        if not isinstance(scopes, list):
            return None
        for scope in scopes:
            records = scope.get("logRecords") if isinstance(scope, dict) else None
            if records is None:
                continue
            if not isinstance(records, list):
                return None
            total += len(records)
    return total


# ── the relay ─────────────────────────────────────────────────────────────

_COPILOT_PRODUCTS = {"vscode", "github-copilot", "copilot-chat"}
_TRACE_OPERATIONS = {"chat", "generate_content", "text_completion", "embeddings", "execute_tool", "invoke_agent", "create_agent"}
_TRACE_KEYS = {
    "gen_ai.provider.name", "gen_ai.request.model", "gen_ai.response.model", "gen_ai.request.reasoning.level",
    "gen_ai.conversation.id", "gen_ai.operation.name", "gen_ai.usage.cache_read.input_tokens",
    "gen_ai.usage.cache_creation.input_tokens", "gen_ai.usage.cache_write.input_tokens",
    "gen_ai.usage.reasoning.output_tokens",
}
_SAFE_METADATA = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,79}")
_TRACE_ID = re.compile(r"[a-fA-F0-9]{32}")
_SPAN_ID = re.compile(r"[a-fA-F0-9]{16}")
_NANOSECONDS = re.compile(r"[0-9]{1,20}")


def _signal_array(data, field):
    values = data.get(field, [])
    if not isinstance(values, list) or not all(isinstance(value, dict) for value in values):
        raise ValueError("Invalid OTLP array")
    return values


def _signal_attributes(data, allowed):
    for item in _signal_array(data, "attributes"):
        key, value = item.get("key"), item.get("value")
        if not isinstance(key, str) or key not in allowed or not isinstance(value, dict):
            continue
        if key.startswith("gen_ai.usage."):
            count = value.get("intValue")
            if type(count) in (str, int) and re.fullmatch(r"[0-9]{1,16}", str(count)):
                yield {"key": key, "value": {"intValue": str(count)}}
        else:
            text = value.get("stringValue")
            if not isinstance(text, str) or not _SAFE_METADATA.fullmatch(text):
                continue
            if key == "service.name" and text not in _COPILOT_PRODUCTS:
                continue
            if key == "gen_ai.operation.name" and text not in _TRACE_OPERATIONS:
                continue
            yield {"key": key, "value": {"stringValue": text}}


def safe_vscode_export(body, signal):
    """Project optional Copilot JSON exports onto bounded, non-content OTLP fields before forwarding."""
    document = json.loads(body.decode("utf-8"), object_pairs_hook=_strict_pairs)
    traces = signal == TRACES_PATH
    root, scope, entries = ("resourceSpans", "scopeSpans", "spans") if traces else (
        "resourceLogs", "scopeLogs", "logRecords")
    if not isinstance(document, dict) or root not in document:
        raise ValueError("Invalid OTLP export")
    ids = {"traceId": _TRACE_ID, "spanId": _SPAN_ID}
    times = {key: _NANOSECONDS for key in (
        ("startTimeUnixNano", "endTimeUnixNano") if traces else ("timeUnixNano", "observedTimeUnixNano"))}
    patterns = {**ids, **times, **({"parentSpanId": _SPAN_ID} if traces else {})}
    resources = []
    for resource in _signal_array(document, root):
        stamps = resource.get("resource")
        if not isinstance(stamps, dict):
            continue
        attributes = list(_signal_attributes(stamps, {"service.name"}))
        if not attributes:
            continue
        groups = []
        for group in _signal_array(resource, scope):
            records = []
            for record in _signal_array(group, entries):
                cleaned = {key: str(record[key]) for key, pattern in patterns.items() if key in record
                           and type(record[key]) in (str, int) and pattern.fullmatch(str(record[key]))}
                if traces:
                    if not all(key in cleaned for key in ("traceId", "spanId", "startTimeUnixNano", "endTimeUnixNano")):
                        continue
                    cleaned["name"] = "Copilot operation"
                    cleaned["attributes"] = list(_signal_attributes(record, _TRACE_KEYS))
                    status = record.get("status")
                    if isinstance(status, dict) and status.get("code") in (1, 2):
                        cleaned["status"] = {"code": status["code"]}
                else:
                    severity = record.get("severityNumber")
                    if type(severity) is int and 1 <= severity <= 24:
                        cleaned["severityNumber"] = severity
                records.append(cleaned)
            groups.append({"scope": {"name": "github.copilot"}, entries: records})
        resources.append({"resource": {"attributes": attributes}, scope: groups})
    return json.dumps({root: resources}, separators=(",", ":")).encode("utf-8")


class _Export:
    __slots__ = ("encoding", "body", "document", "records", "signal", "consent_digest")

    def __init__(self, encoding, body, signal, consent_digest):
        self.encoding, self.body, self.document, self.records = encoding, body, None, None
        self.signal = signal
        self.consent_digest = consent_digest
        if signal == SIGNAL_PATH and encoding == JSON_TYPE:
            try:
                document = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                document = None
            records = count_records(document)
            if records is not None:
                self.document, self.records = document, records


class _Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False  # never share the port: another listener there means RELAY_PORT_IN_USE

    def server_bind(self):
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)  # Windows: no other socket may bind this port
        if exclusive is not None:
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        super().server_bind()


class Relay:
    """One loopback relay. `digest_source()` returns the path secret's current SHA-256 (re-read from connector.json,
    so `telemetry on` again or `off` takes effect without a restart), or None: then every request is a 404."""

    def __init__(self, port, digest_source, board, token_source, state_path=None, opener=None,
                 interval=FORWARD_INTERVAL_SECONDS, clock=time.monotonic, wall=time.time, metrics=False, all_signals=False):
        # The installed harness fixes both destinations. No request-supplied URL, header
        # or signal can select another board endpoint or inherit the connector credential.
        self.signal_path = METRICS_PATH if metrics else SIGNAL_PATH
        self.signals = frozenset(SIGNALS) if metrics and all_signals else frozenset((self.signal_path,))
        self.vscode = metrics
        self.redact = metrics and all_signals
        self.port, self.digest_source, self.board = port, digest_source, board
        self.token_source, self.state_path = token_source, state_path
        self.opener = opener if opener is not None else board_opener(board)
        self.interval, self.clock, self.wall = interval, clock, wall
        self.lock = threading.Lock()
        self.queue, self.queued_bytes = [], 0
        self.stopping = threading.Event()
        self.server = None
        self.threads = []
        self._bearer = None
        self.counts = {"received": 0, "forwarded": 0, "joined": 0, "batches": 0, "rejectedRecords": 0,
                       "rejectedBy": {}, "refused": {}, "dropped": {}}
        self.last_code = None
        self.last_forward_at = None
        self.status = "stopped"

    # ── life cycle ────────────────────────────────────────────────────
    def start(self):
        """Bind 127.0.0.1:<port> and start serving and forwarding. RELAY_PORT_IN_USE when the port is taken: the
        relay never moves, because the harness setting names the port."""
        self._bearer = self.token_source()
        relay = self

        class Handler(_Handler):
            owner = relay
        try:
            self.server = _Server((RELAY_HOST, self.port), Handler)
        except OSError as error:
            in_use = error.errno in (errno.EADDRINUSE, getattr(errno, "WSAEADDRINUSE", -1), 10048, 10013)
            self.status = "RELAY_PORT_IN_USE" if in_use else "RELAY_START_FAILED"
            self._write_state()
            raise RelayError(self.status) from None
        self.status = "listening"
        self.threads = [threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.2},
                                         daemon=True),
                        threading.Thread(target=self._forward_loop, daemon=True)]
        for thread in self.threads:
            thread.start()
        self._write_state()
        return self

    def stop(self):
        self.stopping.set()
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
        for thread in self.threads:
            thread.join(timeout=30)
        self.status = "stopped"
        self._write_state()

    # ── taking an export ──────────────────────────────────────────────
    def accept(self, encoding, body, signal=None, consent_digest=None):
        """Queue one export. False when the bounded queue is full (the harness is told to retry)."""
        with self.lock:
            if self.queued_bytes + len(body) > QUEUE_MAX_BYTES:
                self._refused("QUEUE_FULL")
                return False
            self.queue.append(_Export(encoding, body, signal or self.signal_path, consent_digest if self.vscode else None))
            self.queued_bytes += len(body)
            self.counts["received"] += 1
            return True

    def _refused(self, reason):
        self.counts["refused"][reason] = self.counts["refused"].get(reason, 0) + 1

    # ── forwarding ────────────────────────────────────────────────────
    def _take(self):
        """The next batch: one protobuf export, one export that is not plain OTLP/JSON, or consecutive plain JSON
        exports joined while the batch stays within 1 MiB and 1000 log records."""
        with self.lock:
            if not self.queue:
                return None
            first = self.queue.pop(0)
            batch = [first]
            if first.document is not None:
                size, records = len(first.body), first.records
                while self.queue and self.queue[0].document is not None and self.queue[0].signal == first.signal \
                        and self.queue[0].consent_digest == first.consent_digest \
                        and size + len(self.queue[0].body) <= MAX_FORWARD_BYTES \
                        and records + self.queue[0].records <= MAX_FORWARD_RECORDS:
                    item = self.queue.pop(0)
                    batch.append(item)
                    size, records = size + len(item.body), records + item.records
            self.queued_bytes -= sum(len(item.body) for item in batch)
        if len(batch) == 1:
            return first.encoding, first.body, 1, first.records, first.signal, first.consent_digest
        joined = {"resourceLogs": [resource for item in batch for resource in item.document["resourceLogs"]]}
        return (JSON_TYPE, json.dumps(joined, separators=(",", ":")).encode("utf-8"), len(batch),
                sum(item.records for item in batch), first.signal, first.consent_digest)

    def _post(self, encoding, body, signal):
        """(status, answer, Retry-After seconds) for one board call; status None when the board was not reached."""
        board_path, rejected_field = SIGNALS[signal]
        request = urllib.request.Request(self.board + board_path, data=body, method="POST")
        request.add_header("Content-Type", encoding)
        request.add_header("Accept", encoding)
        request.add_header("Authorization", f"Bearer {self._bearer}")
        try:
            with self.opener.open(request, timeout=30) as response:
                status, data, headers = response.status, response.read(), response.headers
        except urllib.error.HTTPError as error:
            status, headers = error.code, error.headers
            try:
                data = error.read()
            except OSError:
                data = b""
        except TRANSPORT_ERRORS:
            return None, None, None
        except Exception:  # noqa: BLE001 - a malformed reply is a failed try, never a traceback
            return None, None, None
        value = (headers.get("Retry-After") if headers is not None else None) or ""
        retry_after = int(value) if value.isascii() and value.isdigit() and len(value) <= 6 else None
        answer = None
        success_body = bool(data) and 200 <= status < 300
        if encoding == JSON_TYPE or (headers is not None and JSON_TYPE in (headers.get("Content-Type") or "")):
            try:
                answer = json.loads(data.decode("utf-8")) if data else None
            except (UnicodeDecodeError, ValueError):
                answer = None
            if success_body and not isinstance(answer, dict):
                answer = _UNPARSEABLE
        elif success_body:
            # Both OTLP responses use the same protobuf field numbers: its partial_success is read into the JSON shape,
            # so a protobuf export's refusals are counted exactly as a JSON export's are (card 8da753a7).
            answer = protobuf_partial_success(data, rejected_field) or _UNPARSEABLE
        return status, answer, retry_after

    def _wait(self, seconds):
        self.stopping.wait(max(0.0, float(seconds)))

    def forward_once(self):
        """Forward one batch, if any. 2xx: done. 429: wait its Retry-After and resend the same batch (three times at
        most). No answer or a 5xx: three tries with back-off, then dropped and counted. Anything else (400, 401,
        403, 413, 415): dropped and counted under the board's code, never retried. Nothing is spooled."""
        batch = self._take()
        if batch is None:
            return False
        encoding, body, exports, records, signal, consent_digest = batch
        tries = waits = 0
        while True:
            if self.vscode:
                current_digest = self.digest_source()
                if not current_digest or not consent_digest or not hmac.compare_digest(current_digest, consent_digest):
                    self._drop("RELAY_DISABLED" if not current_digest else "CONSENT_CHANGED", exports)
                    break
            status, answer, retry_after = self._post(encoding, body, signal)
            if status is not None and 200 <= status < 300:
                self.counts["forwarded"] += exports
                self.counts["joined"] += exports - 1
                self.counts["batches"] += 1
                self._count_rejections(answer, exports if records is None else records, SIGNALS[signal][1])
                self.last_forward_at = self.wall()
                self.last_code = None
                break
            if status == 429 and waits < FORWARD_TRIES:
                waits += 1
                self._wait(min(RETRY_AFTER_MAX, 1 if retry_after is None else retry_after))
                continue
            if status is None or status >= 500:
                tries += 1
                if tries < FORWARD_TRIES and not self.stopping.is_set():
                    self._wait(FORWARD_BACKOFF[min(tries - 1, len(FORWARD_BACKOFF) - 1)])
                    continue
                self._drop("BOARD_UNAVAILABLE" if status is None else f"HTTP_{status}", exports)
                break
            named = answer.get("rhCode") if isinstance(answer, dict) else None
            self._drop(named if isinstance(named, str) and BOARD_CODE.fullmatch(named) else f"HTTP_{status}", exports)
            break
        self._write_state()
        return True

    def _count_rejections(self, answer, records, rejected_field):
        """The board took the request but may have kept only part of it: count the records it refused, by its codes.
        A refusal message that names no code is counted as UNNAMED, so the per-code counts always add up. A success
        body that cannot be read confirms nothing: all `records` of the batch (one per export when the relay never
        parsed it, as for protobuf) count as rejected under UNPARSEABLE_SUCCESS_BODY."""
        if answer is _UNPARSEABLE:
            self.counts["rejectedRecords"] += records
            by_code = self.counts["rejectedBy"]
            by_code[UNPARSEABLE_SUCCESS_BODY] = by_code.get(UNPARSEABLE_SUCCESS_BODY, 0) + records
            return
        partial = answer.get("partialSuccess") if isinstance(answer, dict) else None
        if not isinstance(partial, dict):
            return
        rejected = partial.get(rejected_field)
        if not (isinstance(rejected, (int, str)) and str(rejected).isdigit() and int(rejected) > 0):
            return
        rejected = int(rejected)
        self.counts["rejectedRecords"] += rejected
        message = partial.get("errorMessage") if isinstance(partial.get("errorMessage"), str) else ""
        named = 0
        by_code = self.counts["rejectedBy"]
        for count, code in REJECTION_PAIR.findall(message[:1024]):
            count = min(int(count), rejected - named)
            if count <= 0:
                break
            key = code if code in by_code or len(by_code) < REJECTED_BY_MAX_CODES else REJECTED_UNNAMED
            by_code[key] = by_code.get(key, 0) + count
            named += count
        if named < rejected:
            by_code[REJECTED_UNNAMED] = by_code.get(REJECTED_UNNAMED, 0) + rejected - named

    def _drop(self, code, exports):
        self.counts["dropped"][code] = self.counts["dropped"].get(code, 0) + exports
        self.last_code = code

    def _forward_loop(self):
        while not self.stopping.wait(self.interval):  # one forward per interval at most; at once on stop()
            try:
                self.forward_once()
            except Exception:  # noqa: BLE001 - the relay keeps serving; the code alone is recorded
                self._drop("RELAY_INTERNAL", 1)

    def _write_state(self):
        if self.state_path is None:
            return
        with self.lock:
            queued = len(self.queue)
        state = {"schemaVersion": 1, "status": self.status, "port": self.port, "queued": queued,
                 "lastCode": self.last_code, "updatedAt": _iso(self.wall()),
                 "lastForwardAt": _iso(self.last_forward_at) if self.last_forward_at else None,
                 **{key: value for key, value in self.counts.items()}}
        try:
            collector_module._write_json(self.state_path, state)
        except OSError:
            pass


class _Handler(http.server.BaseHTTPRequestHandler):
    owner = None
    timeout = REQUEST_TIMEOUT_SECONDS
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass  # nothing about a request is logged: its path carries the secret

    def send_error(self, code, message=None, explain=None):
        self._empty(404 if code in (405, 501) else code)

    def _empty(self, status, extra=None):
        self.send_response(status)
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _not_found(self):
        self.close_connection = True
        self._empty(404)

    def do_GET(self):
        self._not_found()

    do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = do_GET

    def _read_framing_line(self):
        line = self.rfile.readline(MAX_FRAMING_LINE_BYTES + 1)
        if len(line) > MAX_FRAMING_LINE_BYTES or not line.endswith(b"\r\n"):
            raise RelayError("MALFORMED_REQUEST_BODY")
        return line[:-2]

    def _read_exact(self, size):
        data = self.rfile.read(size)
        if len(data) != size:
            raise RelayError("MALFORMED_REQUEST_BODY")
        return data

    def _read_trailers(self):
        remaining = MAX_TRAILER_BYTES
        while True:
            line = self._read_framing_line()
            remaining -= len(line) + 2
            if remaining < 0:
                raise RelayError("REQUEST_TOO_LARGE")
            if not line:
                return
            if not _is_valid_trailer_line(line):
                raise RelayError("MALFORMED_REQUEST_BODY")

    def _read_chunked_body(self):
        body = bytearray()
        while True:
            line = self._read_framing_line()
            if not _is_valid_chunk_line(line):
                raise RelayError("MALFORMED_REQUEST_BODY")
            size = int(line.split(b";", 1)[0], 16)
            if not size:
                self._read_trailers()
                return bytes(body)
            if size > MAX_REQUEST_BYTES - len(body):
                raise RelayError("REQUEST_TOO_LARGE")
            body.extend(self._read_exact(size))
            if self._read_exact(2) != b"\r\n":
                raise RelayError("MALFORMED_REQUEST_BODY")

    def _read_body(self):
        """Read a single, unambiguous body bounded before every payload read."""
        encodings = self.headers.get_all("Transfer-Encoding") or []
        lengths = self.headers.get_all("Content-Length") or []
        if encodings:
            if lengths or len(encodings) != 1 or encodings[0].strip().lower() != "chunked":
                raise RelayError("MALFORMED_REQUEST_BODY")
            return self._read_chunked_body()
        if len(lengths) != 1 or not BODY_LENGTH.fullmatch(lengths[0].strip()):
            raise RelayError("MALFORMED_REQUEST_BODY")
        size = int(lengths[0].strip())
        if size > MAX_REQUEST_BYTES:
            raise RelayError("REQUEST_TOO_LARGE")
        return self._read_exact(size)

    def _refuse_body(self, code):
        self.owner._refused(code)
        self.close_connection = True
        return self._empty(413 if code == "REQUEST_TOO_LARGE" else 400)

    def do_POST(self):
        relay = self.owner
        parts = self.path.split("/")
        digest = relay.digest_source()
        signal = "/".join(parts[2:])
        if len(parts) != 4 or parts[0] != "" or signal not in relay.signals \
                or not secret_matches(parts[1], digest):
            relay._refused("NOT_FOUND")
            return self._not_found()
        encoding = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if encoding not in (PROTOBUF, JSON_TYPE):
            relay._refused("UNSUPPORTED_MEDIA_TYPE")
            self.close_connection = True
            return self._empty(415)
        if (self.headers.get("Content-Encoding") or "identity").strip().lower() != "identity":
            relay._refused("UNSUPPORTED_ENCODING")
            self.close_connection = True
            return self._empty(415)
        try:
            body = self._read_body()
        except RelayError as error:
            return self._refuse_body(error.code)
        if relay.redact and signal != METRICS_PATH:
            if encoding != JSON_TYPE:
                relay._refused("UNSUPPORTED_MEDIA_TYPE")
                return self._empty(415)
            try:
                body = safe_vscode_export(body, signal)
            except (UnicodeError, ValueError, TypeError, RecursionError):
                relay._refused("MALFORMED_OTLP_EXPORT")
                return self._empty(400)
        if len(body) > MAX_REQUEST_BYTES:
            return self._refuse_body("REQUEST_TOO_LARGE")
        if not relay.accept(encoding, body, signal, consent_digest=digest):
            return self._empty(503, {"Retry-After": QUEUE_FULL_RETRY_AFTER})
        # The empty OTLP success: `{}` in JSON, the empty message in protobuf.
        # Emit only the untainted module constant so request header values never reach response headers.
        if encoding == JSON_TYPE:
            response_content_type = JSON_TYPE
            data = b"{}"
        else:
            response_content_type = PROTOBUF
            data = b""
        self.send_response(200)
        self.send_header("Content-Type", response_content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def _iso(moment):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(moment))


class RelayDaemon:
    """`connector run` with the relay on and the ring off: the relay, plus one collector cycle every five minutes
    (in its own process, as the ring runs it), until stopped."""

    def __init__(self, relay, collector_cycle=None, interval=300.0):
        self.relay, self.collector_cycle, self.interval = relay, collector_cycle, interval
        self.stopping = threading.Event()

    def serve(self):
        while not self.stopping.is_set():
            if self.collector_cycle is not None:
                try:
                    self.collector_cycle()
                except Exception:  # noqa: BLE001 - a failed cycle is the collector's to report, never the relay's
                    pass
            self.stopping.wait(self.interval)
        return 0

    def stop(self):
        self.stopping.set()


def _varint(data, at):
    """(value, next offset) of a protobuf varint at `at`; ValueError when it runs off the end or past 64 bits."""
    value = shift = 0
    while True:
        if at >= len(data) or shift > 63:
            raise ValueError("varint")
        byte = data[at]
        at += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, at
        shift += 7


def _fields(data):
    """The (field number, wire type, value) triples of one protobuf message: varints as ints, LEN as bytes."""
    at, out = 0, []
    while at < len(data):
        key, at = _varint(data, at)
        number, wire = key >> 3, key & 7
        if wire == 0:
            value, at = _varint(data, at)
        elif wire == 2:
            size, at = _varint(data, at)
            if at + size > len(data):
                raise ValueError("length")
            value, at = data[at:at + size], at + size
        elif wire == 1:
            value, at = data[at:at + 8], at + 8
        elif wire == 5:
            value, at = data[at:at + 4], at + 4
        else:
            raise ValueError("wire type")
        if at > len(data):
            raise ValueError("truncated")
        out.append((number, wire, value))
    return out


def protobuf_partial_success(data, rejected_field="rejectedLogRecords"):
    """Read the OTLP partial_success (field 1). Inside, field 1 counts rejected log records or data points
    and field 2 holds the message. Return None for an unreadable response."""
    try:
        partial = next((value for number, wire, value in _fields(bytes(data)) if number == 1 and wire == 2), None)
        if partial is None:
            return None
        rejected, message = 0, ""
        for number, wire, value in _fields(partial):
            if number == 1 and wire == 0:
                rejected = value
            elif number == 2 and wire == 2:
                message = value[:1024].decode("utf-8", "replace")
    except ValueError:
        return None
    return {"partialSuccess": {rejected_field: str(rejected), "errorMessage": message}}


def read_state(folder):
    return collector_module._read_json(Path(folder) / STATE_FILE)


def state_line(folder):
    state = read_state(folder)
    if not state:
        return "not started yet"
    dropped = state.get("dropped") if isinstance(state.get("dropped"), dict) else {}
    refused = state.get("refused") if isinstance(state.get("refused"), dict) else {}
    text = (f"{state.get('status')} on port {state.get('port')}; {state.get('forwarded', 0)} export(s) forwarded "
            f"in {state.get('batches', 0)} request(s), {state.get('queued', 0)} queued")
    if dropped:
        text += "; dropped " + ", ".join(f"{code} {count}" for code, count in sorted(dropped.items()))
    if refused:
        text += "; refused " + ", ".join(f"{code} {count}" for code, count in sorted(refused.items()))
    if state.get("rejectedRecords"):
        text += f"; {state['rejectedRecords']} record(s) the board did not keep"
        by_code = state.get("rejectedBy") if isinstance(state.get("rejectedBy"), dict) else {}
        if by_code:
            text += " (" + ", ".join(f"{code} {count}" for code, count in
                                     sorted(by_code.items(), key=lambda item: (-item[1], item[0]))) + ")"
    return text + f" (as of {state.get('updatedAt')})"


# ── the Claude Code telemetry switch (S-B2) ───────────────────────────────

def telemetry_harness(manifest):
    """The harness `telemetry on|off` may change, or a refusal. Fail closed: only a harness with a recorded,
    reviewed export route is changed; Codex waits for its recordings; anything else is not a telemetry harness."""
    harness = manifest.get("harness")
    if harness in (CLAUDE_HARNESS, VSCODE_HARNESS):
        return harness
    if harness in NOT_YET:
        raise TelemetryUnsupported(f"telemetry export is not yet supported for {harness}: {NOT_YET[harness]}. "
                                   "Ring runs still report their usage. Nothing was changed.")
    if harness == "antigravity":
        raise TelemetryUnsupported(f"telemetry export has no switch for {harness} in this version (a harness the "
                                   "connector has no recorded export route for). Nothing was changed.")
    raise TelemetryRefusal(f"the connector's local record names an unknown harness ({str(harness)[:32]!r}); "
                           "telemetry was not changed. Nothing was changed.")


def settings_path(environ, home):
    base = environ.get("CLAUDE_CONFIG_DIR")
    return (Path(base) if base else Path(home) / ".claude") / "settings.json"


def is_export_key(key):
    name = str(key).upper()
    return name == SWITCH or name.startswith("OTEL_")


def _load_settings(path):
    """(data, had_bom, existed) of Claude Code's user settings file; a refusal when it cannot be changed safely."""
    path = Path(path)
    if path.is_symlink():
        raise TelemetryRefusal(f"{path} is a symbolic link; the connector will not write through it. "
                               "Nothing was changed.")
    if not path.exists():
        return {}, False, False
    if not path.is_file():
        raise TelemetryRefusal(f"{path} is not a file. Nothing was changed.")
    text = path.read_text(encoding="utf-8")
    bom = text.startswith("﻿")
    source = text[1:] if bom else text
    if not source.strip():
        return {}, bom, True
    try:
        data = json.loads(source, object_pairs_hook=_strict_pairs)
    except _DuplicateKey:
        raise TelemetryRefusal(f"{path} names the same key twice, so what it means is ambiguous; the connector will "
                               "not rewrite it. Nothing was changed.") from None
    except ValueError:
        raise TelemetryRefusal(f"{path} is not plain JSON (comments or trailing commas?), so the connector will not "
                               "rewrite it. Nothing was changed.") from None
    if not isinstance(data, dict) or not isinstance(data.get("env", {}), dict):
        raise TelemetryRefusal(f"{path} does not have the shape the connector expects (an object whose `env` is an "
                               "object). Nothing was changed.")
    return data, bom, True


class _DuplicateKey(ValueError):
    pass


def _strict_pairs(pairs):
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise _DuplicateKey(key)
        seen[key] = value
    return seen


def _write_settings(path, data, bom):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    text = ("﻿" if bom else "") + json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    temporary = path.with_name(f".{path.name}.{os.getpid()}.relayhall.tmp")
    with open(temporary, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)
    if path.exists():
        try:
            os.chmod(temporary, os.stat(path).st_mode & 0o7777)
        except OSError:
            pass
    os.replace(temporary, path)


def _ours(record, key, value):
    """Does `value` under `key` still hold exactly what `telemetry on` wrote?"""
    if key in (ENDPOINT_KEY, VSCODE_ENDPOINT):
        return isinstance(value, str) and hmac.compare_digest(digest_of(value), str(record.get("endpointSha256")))
    expected = (record.get("values") or {}).get(key)
    return type(value) is type(expected) and value == expected


def _export_path(manifest, record, environ, home):
    if record and record.get("settingsPath"):
        return Path(record["settingsPath"])
    if manifest.get("harness") == VSCODE_HARNESS:
        # Use the installed VS Code user profile. Do not write workspace settings.
        config = (manifest.get("config") or {}).get("path")
        if not config or Path(config).name != "mcp.json":
            raise TelemetryRefusal("VS Code user profile not found. Run connector install first. Nothing was changed.")
        return Path(config).with_name("settings.json")
    return settings_path(environ, home)


def _vscode_settings(data, environ, record, endpoint):
    """Install just the Copilot exporter. External configuration may redirect it or attach credentials."""
    for key, value in environ.items():
        name = key.upper()
        if value and (name.startswith("COPILOT_OTEL_") or
                      name.startswith("OTEL_INSTRUMENTATION_GENAI_CAPTURE_") or
                      (name.startswith("OTEL_EXPORTER_OTLP_") and name.endswith(("_HEADERS", "_ENDPOINT")))):
            raise TelemetryRefusal("The launch environment already configures an OTel exporter or capture. "
                                   "Resolve the conflict before enabling the relay. Nothing was changed.")
    for key, value in data.items():
        if key.startswith(VSCODE_PREFIX) and not (record and key in record.get("keys", [])
                                                  and _ours(record, key, value)):
            raise TelemetryRefusal("VS Code already has Copilot OTel settings the connector does not own. "
                                   "Resolve the conflict before enabling the relay. Nothing was changed.")
    # The random endpoint and its switches belong only to this computer.
    ignored = data.get(VSCODE_SYNC, [])
    keys = [*VSCODE_FIXED, VSCODE_ENDPOINT]
    if not isinstance(ignored, list) or not all(isinstance(key, str) for key in ignored) or any(
            "-" + key in ignored for key in keys):
        raise TelemetryRefusal("Cannot keep Copilot OTel settings local with this Settings Sync configuration. "
                               "Nothing was changed.")
    additions = [key for key in keys if key not in ignored]
    prior = (record or {}).get("syncAdded", [])
    sync = {"syncAdded": sorted(set(prior + additions)),
            "createdSync": record.get("createdSync") if record else VSCODE_SYNC not in data}
    return {**data, **VSCODE_FIXED, VSCODE_ENDPOINT: endpoint, VSCODE_SYNC: ignored + additions}, sync


def telemetry_on(manifest, environ, home, save_manifest, port=None, pick_port=free_port, make_secret=new_path_secret,
                 now=None, statusline_command=None, vscode_allowed=False, all_signals=False):
    """Turn on the harness export to the relay, rotating the path secret if already on."""
    harness = telemetry_harness(manifest)
    vscode = harness == VSCODE_HARNESS
    if all_signals and not vscode:
        raise TelemetryRefusal("The all-signals option requires a VS Code connector. Nothing was changed.")
    if vscode and vscode_allowed is not True:
        raise TelemetryRefusal("Reporting is disabled by board policy. Nothing was changed.")
    if vscode and manifest.get("telemetryCleanup"):
        raise TelemetryRefusal("VS Code settings cleanup pending. Retry `telemetry off` first. Nothing was changed.")
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    path = _export_path(manifest, record, environ, home)
    data, bom, existed = _load_settings(path)
    env = data.get("env") or {}
    theirs = sorted(key for key in env if is_export_key(key) and not (record and key in record.get("keys", [])))
    if not vscode and theirs:
        # Names only: a value (an exporter header, say) can be a credential.
        raise TelemetryRefusal(
            f"{path} already sets {', '.join(theirs)} in `env`, which the connector did not write; it will not "
            "change another exporter's setting. Remove those keys and run `telemetry on` again, or point them at "
            "the relay by hand:\n" + "\n".join(f'  "{key}": "{value}"' for key, value in
                                              sorted(dict(FIXED_VALUES, **{ENDPOINT_KEY: shown_endpoint('<port>')}).items()))
            + "\nNothing was changed.")
    previous = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else {}
    if port is not None and not valid_port(port):
        raise TelemetryRefusal(f"--port must be a whole number from {PORT_MIN} to {PORT_MAX}. Nothing was changed.")
    chosen = port if port is not None else previous.get("port") if valid_port(previous.get("port")) else pick_port()
    path_secret = make_secret()
    rotated = bool(record)
    if vscode:
        # Copilot appends /v1/metrics itself. Never give it the board bearer.
        endpoint = f"http://{RELAY_HOST}:{chosen}/{path_secret}"
        new_data, extra = _vscode_settings(data, environ, record, endpoint)
        fixed, keys = VSCODE_FIXED, sorted([*VSCODE_FIXED, VSCODE_ENDPOINT])
    else:
        endpoint = endpoint_for(chosen, path_secret)
        new_data = dict(data, env=dict(env, **FIXED_VALUES, **{ENDPOINT_KEY: endpoint}))
        fixed, keys = FIXED_VALUES, MANAGED_KEYS
        extra = {"createdEnv": record.get("createdEnv", "env" not in data) if record else "env" not in data}
    recorded_statusline = None
    statusline_note = None
    if statusline_command and not vscode:
        existing_sl = data.get("statusLine")
        prev_sl = record.get("statusLine") if record else None
        if "statusLine" not in data or (prev_sl is not None and existing_sl == prev_sl):
            recorded_statusline = {"type": "command", "command": statusline_command}
            new_data["statusLine"] = recorded_statusline
            statusline_note = f"  statusLine {path}: installed RelayHall quota reader (rate_limits only)"
        else:
            statusline_note = f"  statusLine {path}: left existing statusLine untouched"
    stamp = now() if now else _iso(time.time())
    new_record = {"harness": harness, "settingsPath": str(path), "keys": keys,
                  "values": dict(fixed), "endpointSha256": digest_of(endpoint), **extra,
                  "createdFile": record.get("createdFile", not existed) if record else not existed,
                  "enabledAt": record.get("enabledAt", stamp) if record else stamp, "updatedAt": stamp}
    if recorded_statusline is not None:
        new_record["statusLine"] = recorded_statusline
    before = {key: manifest.get(key) for key in ("telemetry", "relay", "reporting")}
    if vscode:
        manifest["reporting"] = {"mode": "user", "choice": "on", "allowed": True, "reason": None,
                                 "collectorGenerated": False}
    manifest["telemetry"] = new_record
    manifest["relay"] = {"enabled": True, "port": chosen, "pathSecretSha256": digest_of(path_secret)}
    if all_signals:
        manifest["relay"]["allSignals"] = True
    save_manifest(manifest)
    try:
        _write_settings(path, new_data, bom)
    except OSError as error:
        for key, value in before.items():
            if value is None:
                manifest.pop(key, None)
            else:
                manifest[key] = value
        save_manifest(manifest)
        raise TelemetryRefusal(f"could not write {path} ({type(error).__name__}). Nothing was changed.") from None
    if vscode:
        return [f"Telemetry export {'rotated' if rotated else 'on'} for VS Code Copilot.",
                f"  settings   {path}: local OTLP/HTTP export, content and identity capture off",
                f"  relay      {shown_endpoint(chosen, METRICS_PATH)}"
                + (" (also JSON traces and logs)" if all_signals else " (metrics only)"),
                "Restart VS Code with OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta. "
                "Check `telemetry status` for rejected data points. " + RESTART_NOTE]
    out = [f"Telemetry export {'rotated' if rotated else 'on'} for Claude Code.",
           f"  settings   {path}: env {', '.join(MANAGED_KEYS)} (never OTEL_LOG_USER_PROMPTS)"]
    if statusline_note:
        out.append(statusline_note)
    out.extend([
        f"  relay      {shown_endpoint(chosen)}" + (" (a new path secret; the old one no longer works)"
                                                      if rotated else ""),
        "  ring runs  telemetry export off (each run reports its own usage once)",
        "New Claude Code sessions export to the relay; sessions already open keep their old setting. " + RESTART_NOTE,
    ])
    return out


def telemetry_off(manifest, environ, home, save_manifest):
    """Remove exactly what `telemetry on` wrote and disable the relay. Returns the lines to print."""
    vscode = telemetry_harness(manifest) == VSCODE_HARNESS
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    relay = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else None
    if vscode and record is None:
        record = manifest.get("telemetryCleanup")
    if record is None and not (relay and relay.get("enabled")):
        return ["Telemetry export is already off. Nothing was changed."]
    if vscode:
        # Revoke first. A settings file that gained comments, became a symlink or can
        # no longer be written must never keep a live metrics path after opt-out.
        manifest["relay"] = {"enabled": False}
        if relay and valid_port(relay.get("port")):
            manifest["relay"]["port"] = relay["port"]
        if (manifest.get("reporting") or {}).get("allowed") is not False:
            manifest["reporting"] = {"mode": "user", "choice": "off", "reason": "off by your choice",
                                     "allowed": True, "collectorGenerated": False}
        if record:
            manifest["telemetryCleanup"] = record
        manifest.pop("telemetry", None)
        save_manifest(manifest)
    try:
        lines, kept = remove_settings(record) if record else ([], [])
    except (TelemetryRefusal, OSError, UnicodeError, RecursionError):
        if not vscode:
            raise
        return ["Telemetry export off for VS Code Copilot. The relay path has been revoked.",
                "Warning: VS Code settings cleanup pending. Check that settings.json is a writable, "
                "regular, plain JSON file and retry `telemetry off`. Your edits have been preserved."]
    if vscode:
        manifest.pop("telemetryCleanup", None)
    else:
        manifest.pop("telemetry", None)
        if relay is not None:
            manifest["relay"] = {"enabled": False, **({"port": relay["port"]} if valid_port(relay.get("port")) else {})}
    save_manifest(manifest)
    label = "VS Code Copilot" if vscode else "Claude Code"
    return [f"Telemetry export off for {label}."] + lines + (
        ["  relay      disabled (it stops answering at once)",
         "  daemon     a daemon already running stops on its own and the task starts it again in the new shape, "
         "within five minutes"])


def remove_settings(record):
    """(lines, keys left in place) after removing the managed keys from the settings file `record` names."""
    path = Path(record.get("settingsPath") or "")
    data, bom, existed = _load_settings(path)
    if not existed:
        return [f"  settings   {path} is gone; nothing to remove"], []
    vscode = record.get("harness") == VSCODE_HARNESS
    env = dict(data) if vscode else dict(data.get("env") or {})
    removed, kept = [], []
    for key in record.get("keys") or []:
        if key not in env:
            continue
        if _ours(record, key, env[key]):
            removed.append(key)
            del env[key]
        else:
            kept.append(key)
    new_data = env if vscode else dict(data, env=env)
    if vscode and isinstance(new_data.get(VSCODE_SYNC), list):
        ignored = new_data[VSCODE_SYNC]
        remaining = [key for key in ignored if key not in record.get("syncAdded", []) or key in kept]
        if remaining != ignored:
            removed.append("managed sync exclusions")
            if not remaining and record.get("createdSync"):
                del new_data[VSCODE_SYNC]
            else:
                new_data[VSCODE_SYNC] = remaining
    if not env and record.get("createdEnv"):
        new_data.pop("env")
    recorded_sl = record.get("statusLine")
    if recorded_sl is not None and "statusLine" in new_data:
        if new_data["statusLine"] == recorded_sl:
            removed.append("statusLine")
            new_data.pop("statusLine")
        else:
            kept.append("statusLine")
    if removed:
        if not new_data and record.get("createdFile"):
            path.unlink()
        else:
            _write_settings(path, new_data, bom)
    lines = [f"  settings   {path}: removed {', '.join(removed) if removed else 'nothing (no managed key was left)'}"]
    if kept:
        lines.append(f"  settings   left {', '.join(kept)} in place: changed since `telemetry on` wrote them")
    return lines, kept


def telemetry_status(manifest, environ, home, folder):
    """Local state only. Returns the lines to print."""
    harness = manifest.get("harness")
    try:
        telemetry_harness(manifest)
    except TelemetryUnsupported as refusal:
        return [f"telemetry  not available: {refusal}".replace(" Nothing was changed.", "")]
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    relay = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else {}
    lines = [f"telemetry  {'on' if record else 'off'} ({harness})"]
    vscode = harness == VSCODE_HARNESS
    if vscode and manifest.get("telemetryCleanup"):
        lines.append("  settings   cleanup pending. Repair the file and retry `telemetry off`.")
    try:
        path = _export_path(manifest, record, environ, home)
        data, _bom, existed = _load_settings(path)
        env = data if vscode else data.get("env") or {}
        if record:
            states = [f"{key} {'present' if key in env and _ours(record, key, env[key]) else 'changed' if key in env else 'missing'}"
                      for key in record.get("keys") or []]
            lines.append(f"  settings   {path}: " + ", ".join(states))
        else:
            if vscode:
                theirs = ["Copilot OTel settings"] if any(key.startswith(VSCODE_PREFIX) for key in env) else []
            else:
                theirs = sorted(key for key in env if is_export_key(key))
            lines.append(f"  settings   {path}" + (f": sets {', '.join(theirs)} (not the connector's)" if theirs else
                                                   (": no export key" if existed else ": no such file")))
        rec_sl = record.get("statusLine") if record else None
        if rec_sl is not None:
            if "statusLine" not in data:
                sl_state = "missing"
            elif data["statusLine"] == rec_sl:
                sl_state = "managed (RelayHall quota reader)"
            else:
                sl_state = "changed (custom statusLine left in place)"
        else:
            sl_state = "custom (not managed by RelayHall)" if "statusLine" in data else "not set"
        if not vscode:
            lines.append(f"  statusLine {sl_state}")
    except TelemetryRefusal as refusal:
        lines.append(f"  settings   unreadable: {refusal}".replace(" Nothing was changed.", ""))
    except (OSError, UnicodeError, RecursionError):
        lines.append("  settings   unreadable")
    if relay.get("enabled"):
        signal = METRICS_PATH if vscode else SIGNAL_PATH
        signals = " (also JSON traces and logs)" if vscode and relay.get("allSignals") else ""
        lines.append(f"  relay      enabled, {shown_endpoint(relay.get('port'), signal)}{signals}; {state_line(folder)}")
    else:
        lines.append(f"  relay      disabled{'; last ' + state_line(folder) if read_state(folder) else ''}")
    if not vscode:
        lines.append("  ring runs  telemetry export off (E903: each run reports its own usage once)")
    return lines
