"""The connector's loopback OTLP/HTTP relay and the Claude Code telemetry switch
(telemetry design S-B, sections 3.1 and 4; the v3 design section 3.1, E961;
the recordings amendment E903 Finding 1, owner answer Q-A = A).

  relay            runs inside the long-running `relayhall connector run`
                   whenever `relay.enabled` is true in connector.json (beside
                   the ring when the ring is enabled, alone when it is not).
                   It listens on 127.0.0.1 only, on the one port chosen when
                   telemetry was turned on, and answers OTLP/HTTP logs posted
                   under `/<path secret>/v1/logs`; anything else is a 404 with
                   no body. It forwards the bytes it took to the board's
                   `POST /api/telemetry/otlp/v1/logs` under the connector's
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
BOARD_LOGS_PATH = "/api/telemetry/otlp/v1/logs"
TRACES_PATH = "v1/traces"
METRICS_PATH = "v1/metrics"
# Per OTLP/HTTP signal: the JSON root, scope and item keys (items None: never joined), the board route, and the
# partial-success counter the board answers with.
SIGNALS = {
    SIGNAL_PATH: {"root": "resourceLogs", "scope": "scopeLogs", "items": "logRecords",
                  "board": BOARD_LOGS_PATH, "rejected": "rejectedLogRecords"},
    TRACES_PATH: {"root": "resourceSpans", "scope": "scopeSpans", "items": "spans",
                  "board": "/api/telemetry/otlp/v1/traces", "rejected": "rejectedSpans"},
    METRICS_PATH: {"root": "resourceMetrics", "scope": "scopeMetrics", "items": None,
                   "board": "/api/telemetry/otlp/v1/metrics", "rejected": "rejectedDataPoints"},
}
DEFAULT_SIGNALS = (SIGNAL_PATH,)
PROTOBUF = "application/x-protobuf"
JSON_TYPE = "application/json"
MAX_REQUEST_BYTES = 4 * 1024 * 1024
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

# The VS Code installer: GitHub Copilot (extension and agent host) exports OTLP/HTTP traces, metrics and logs to
# COPILOT_OTEL_ENDPOINT, appending /v1/<signal> to it, when COPILOT_OTEL_ENABLED is true. Both are read from the
# environment VS Code starts with, so they are per-user environment variables. Content capture is never enabled.
VSCODE_HARNESS = "vscode"
VSCODE_SWITCH = "COPILOT_OTEL_ENABLED"
VSCODE_ENDPOINT_KEY = "COPILOT_OTEL_ENDPOINT"
VSCODE_FIXED = {VSCODE_SWITCH: "true"}
VSCODE_KEYS = sorted([VSCODE_SWITCH, VSCODE_ENDPOINT_KEY])
VSCODE_SIGNALS = [SIGNAL_PATH, TRACES_PATH, METRICS_PATH]
VSCODE_STORE = "windows-user-environment"
VSCODE_RESTART_NOTE = ("Quit every VS Code window and start VS Code again (a window reload is not enough): Copilot "
                       "reads its export setting when VS Code starts.")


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


def shown_endpoint(port):
    """The endpoint as any output shows it: the path secret is never printed."""
    return f"http://{RELAY_HOST}:{port}/<path secret>/{SIGNAL_PATH}"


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
    if "signals" not in relay:
        return {"port": relay["port"], "digest": relay["pathSecretSha256"]}
    signals = relay["signals"]
    if not isinstance(signals, list) or not signals or any(signal not in SIGNALS for signal in signals):
        raise RelayError("RELAY_CONFIG_INVALID")
    return {"port": relay["port"], "digest": relay["pathSecretSha256"], "signals": tuple(signals)}


def secret_matches(candidate, digest):
    return bool(digest) and SECRET_SHAPE.fullmatch(candidate or "") is not None \
        and hmac.compare_digest(digest_of(candidate), digest)


def signal_of_json(body):
    """The OTLP signal an OTLP/JSON export carries, from its one root key; None when it is not one."""
    try:
        document = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(document, dict) or len(document) != 1:
        return None
    root = next(iter(document))
    return next((signal for signal, shape in SIGNALS.items() if shape["root"] == root), None)


def count_records(document, signal=SIGNAL_PATH):
    """The records in one OTLP/JSON export, or None when it is not the plain shape the relay may join (metrics are
    never joined: the board counts their data points, not their metrics)."""
    shape = SIGNALS[signal]
    root, scope_key, items_key = shape["root"], shape["scope"], shape["items"]
    if items_key is None or not isinstance(document, dict) or set(document) != {root} \
            or not isinstance(document[root], list):
        return None
    total = 0
    for resource in document[root]:
        scopes = resource.get(scope_key) if isinstance(resource, dict) else None
        if scopes is None:
            continue
        if not isinstance(scopes, list):
            return None
        for scope in scopes:
            records = scope.get(items_key) if isinstance(scope, dict) else None
            if records is None:
                continue
            if not isinstance(records, list):
                return None
            total += len(records)
    return total


# ── the relay ─────────────────────────────────────────────────────────────

class _Export:
    __slots__ = ("encoding", "body", "document", "records", "signal")

    def __init__(self, encoding, body, signal=SIGNAL_PATH):
        self.encoding, self.body, self.document, self.records, self.signal = encoding, body, None, None, signal
        if encoding == JSON_TYPE:
            try:
                document = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                document = None
            records = count_records(document, signal)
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
                 interval=FORWARD_INTERVAL_SECONDS, clock=time.monotonic, wall=time.time, signals=DEFAULT_SIGNALS):
        self.port, self.digest_source, self.board = port, digest_source, board
        self.signals = tuple(signals)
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
    def accept(self, encoding, body, signal=SIGNAL_PATH):
        """Queue one export. False when the bounded queue is full (the harness is told to retry)."""
        with self.lock:
            if self.queued_bytes + len(body) > QUEUE_MAX_BYTES:
                self._refused("QUEUE_FULL")
                return False
            self.queue.append(_Export(encoding, body, signal))
            self.queued_bytes += len(body)
            self.counts["received"] += 1
            return True

    def _refused(self, reason):
        self.counts["refused"][reason] = self.counts["refused"].get(reason, 0) + 1

    # ── forwarding ────────────────────────────────────────────────────
    def _take(self):
        """The next batch: one protobuf export, one export that is not plain OTLP/JSON, or consecutive plain JSON
        exports of the same signal joined while the batch stays within 1 MiB and 1000 records. Returns
        (encoding, body, exports, records, signal)."""
        with self.lock:
            if not self.queue:
                return None
            first = self.queue.pop(0)
            batch = [first]
            if first.document is not None:
                size, records = len(first.body), first.records
                while self.queue and self.queue[0].document is not None and self.queue[0].signal == first.signal \
                        and size + len(self.queue[0].body) <= MAX_FORWARD_BYTES \
                        and records + self.queue[0].records <= MAX_FORWARD_RECORDS:
                    item = self.queue.pop(0)
                    batch.append(item)
                    size, records = size + len(item.body), records + item.records
            self.queued_bytes -= sum(len(item.body) for item in batch)
        if len(batch) == 1:
            return first.encoding, first.body, 1, first.records, first.signal
        root = SIGNALS[first.signal]["root"]
        joined = {root: [resource for item in batch for resource in item.document[root]]}
        return (JSON_TYPE, json.dumps(joined, separators=(",", ":")).encode("utf-8"), len(batch),
                sum(item.records for item in batch), first.signal)

    def _post(self, encoding, body, signal=SIGNAL_PATH):
        """(status, answer, Retry-After seconds) for one board call; status None when the board was not reached."""
        request = urllib.request.Request(self.board + SIGNALS[signal]["board"], data=body, method="POST")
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
            # A protobuf success is an ExportLogsServiceResponse: its partial_success is read into the JSON shape,
            # so a protobuf export's refusals are counted exactly as a JSON export's are (card 8da753a7).
            answer = protobuf_partial_success(data, SIGNALS[signal]["rejected"]) or _UNPARSEABLE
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
        encoding, body, exports, records, signal = batch
        tries = waits = 0
        while True:
            status, answer, retry_after = self._post(encoding, body, signal)
            if status is not None and 200 <= status < 300:
                self.counts["forwarded"] += exports
                self.counts["joined"] += exports - 1
                self.counts["batches"] += 1
                self._count_rejections(answer, exports if records is None else records, signal)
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

    def _count_rejections(self, answer, records, signal=SIGNAL_PATH):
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
        rejected = partial.get(SIGNALS[signal]["rejected"])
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

    def _read_body(self):
        """The request body, at most MAX_REQUEST_BYTES (Content-Length or chunked); None when it is over the limit
        or malformed."""
        if (self.headers.get("Transfer-Encoding") or "").strip().lower() == "chunked":
            body = bytearray()
            while True:
                line = self.rfile.readline(64)
                try:
                    size = int(line.split(b";", 1)[0].strip(), 16)
                except ValueError:
                    return None
                if size == 0:
                    self.rfile.readline(64)
                    return bytes(body)
                if len(body) + size > MAX_REQUEST_BYTES:
                    return None
                body += self.rfile.read(size)
                self.rfile.readline(64)
        length = self.headers.get("Content-Length")
        if length is None or not length.strip().isdigit():
            return None
        length = int(length)
        if length > MAX_REQUEST_BYTES:
            return None
        return self.rfile.read(length)

    def do_POST(self):
        relay = self.owner
        parts = self.path.split("/")
        digest = relay.digest_source()
        signal = "/".join(parts[2:])
        # GitHub Copilot's agent runtime posts to COPILOT_OTEL_ENDPOINT itself (`/<secret>`), not `/<secret>/v1/<signal>`;
        # only a relay that serves several signals accepts that, and reads the signal from the OTLP/JSON body.
        bare = len(parts) in (2, 3) and parts[2:] in ([], [""]) and len(relay.signals) > 1
        if parts[0] != "" or len(parts) < 2 or not (bare or (len(parts) == 4 and signal in relay.signals)) \
                or not secret_matches(parts[1], digest):
            relay._refused("NOT_FOUND")
            return self._not_found()
        encoding = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if encoding not in (PROTOBUF, JSON_TYPE) or (bare and encoding != JSON_TYPE):
            relay._refused("UNSUPPORTED_MEDIA_TYPE")
            self.close_connection = True
            return self._empty(415)
        if (self.headers.get("Content-Encoding") or "identity").strip().lower() != "identity":
            relay._refused("UNSUPPORTED_ENCODING")
            self.close_connection = True
            return self._empty(415)
        body = self._read_body()
        if body is None:
            relay._refused("REQUEST_TOO_LARGE")
            self.close_connection = True
            return self._empty(413)
        if bare:
            signal = signal_of_json(body)
            if signal not in relay.signals:
                relay._refused("UNKNOWN_SIGNAL")
                self.close_connection = True
                return self._empty(400)
        if not relay.accept(encoding, body, signal):
            return self._empty(503, {"Retry-After": QUEUE_FULL_RETRY_AFTER})
        # The empty OTLP success: `{}` in JSON, the empty message in protobuf.
        data = b"{}" if encoding == JSON_TYPE else b""
        self.send_response(200)
        self.send_header("Content-Type", encoding)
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


def protobuf_partial_success(data, rejected_key="rejectedLogRecords"):
    """An OTLP Export*ServiceResponse in the OTLP/JSON shape: {"partialSuccess": {<rejected_key>, "errorMessage"}}
    (field 1 partial_success; inside it field 1 the rejected count, field 2 error_message: the same numbers for logs,
    spans and data points). None when it is not one."""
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
    return {"partialSuccess": {rejected_key: str(rejected), "errorMessage": message}}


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
    if key == record.get("endpointKey", ENDPOINT_KEY):
        return isinstance(value, str) and hmac.compare_digest(digest_of(value), str(record.get("endpointSha256")))
    return value == (record.get("values") or {}).get(key)


def telemetry_on(manifest, environ, home, save_manifest, port=None, pick_port=free_port, make_secret=new_path_secret,
                 now=None, statusline_command=None, user_env=None):
    """Turn the harness's export to the relay on (or rotate the path secret when it is on). Returns the lines to
    print. `user_env` (VS Code only) returns the per-user environment store; it is never called for Claude Code."""
    if telemetry_harness(manifest) == VSCODE_HARNESS:
        return _vscode_on(manifest, save_manifest, port, pick_port, make_secret, now, user_env)
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    path = Path(record["settingsPath"]) if record and record.get("settingsPath") else settings_path(environ, home)
    data, bom, existed = _load_settings(path)
    env = data.get("env") or {}
    theirs = sorted(key for key in env if is_export_key(key) and not (record and key in record.get("keys", [])))
    if theirs:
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
    endpoint = endpoint_for(chosen, path_secret)
    rotated = bool(record)
    new_env = dict(env, **FIXED_VALUES, **{ENDPOINT_KEY: endpoint})
    new_data = dict(data, env=new_env)
    recorded_statusline = None
    statusline_note = None
    if statusline_command:
        existing_sl = data.get("statusLine")
        prev_sl = record.get("statusLine") if record else None
        if "statusLine" not in data or (prev_sl is not None and existing_sl == prev_sl):
            recorded_statusline = {"type": "command", "command": statusline_command}
            new_data["statusLine"] = recorded_statusline
            statusline_note = f"  statusLine {path}: installed RelayHall quota reader (rate_limits only)"
        else:
            statusline_note = f"  statusLine {path}: left existing statusLine untouched"
    stamp = now() if now else _iso(time.time())
    new_record = {"harness": CLAUDE_HARNESS, "settingsPath": str(path), "keys": MANAGED_KEYS,
                  "values": dict(FIXED_VALUES), "endpointSha256": digest_of(endpoint),
                  "createdFile": record.get("createdFile", not existed) if record else not existed,
                  "createdEnv": record.get("createdEnv", "env" not in data) if record else "env" not in data,
                  "enabledAt": record.get("enabledAt", stamp) if record else stamp, "updatedAt": stamp}
    if recorded_statusline is not None:
        new_record["statusLine"] = recorded_statusline
    before = {key: manifest.get(key) for key in ("telemetry", "relay")}
    manifest["telemetry"] = new_record
    manifest["relay"] = {"enabled": True, "port": chosen, "pathSecretSha256": digest_of(path_secret)}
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


def telemetry_off(manifest, environ, home, save_manifest, user_env=None):
    """Remove exactly what `telemetry on` wrote and disable the relay. Returns the lines to print."""
    harness = telemetry_harness(manifest)
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    relay = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else None
    if record is None and not (relay and relay.get("enabled")):
        return ["Telemetry export is already off. Nothing was changed."]
    lines, kept = remove_settings(record, user_env) if record else ([], [])
    manifest.pop("telemetry", None)
    if relay is not None:
        manifest["relay"] = {"enabled": False, **({"port": relay["port"]} if valid_port(relay.get("port")) else {})}
    save_manifest(manifest)
    label = "VS Code" if harness == VSCODE_HARNESS else "Claude Code"
    return [f"Telemetry export off for {label}."] + lines + (
        ["  relay      disabled (it stops answering at once)",
         "  daemon     a daemon already running stops on its own and the task starts it again in the new shape, "
         "within five minutes"])


def remove_settings(record, user_env=None):
    """(lines, keys left in place) after removing the managed keys from the settings file `record` names (or, for
    VS Code, from the per-user environment)."""
    if record.get("harness") == VSCODE_HARNESS:
        return _vscode_remove(record, _user_env_store(user_env))
    path = Path(record.get("settingsPath") or "")
    data, bom, existed = _load_settings(path)
    if not existed:
        return [f"  settings   {path} is gone; nothing to remove"], []
    env = dict(data.get("env") or {})
    removed, kept = [], []
    for key in record.get("keys") or []:
        if key not in env:
            continue
        if _ours(record, key, env[key]):
            removed.append(key)
            del env[key]
        else:
            kept.append(key)
    new_data = dict(data, env=env)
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


def telemetry_status(manifest, environ, home, folder, user_env=None):
    """Local state only. Returns the lines to print."""
    harness = manifest.get("harness")
    try:
        telemetry_harness(manifest)
    except TelemetryUnsupported as refusal:
        return [f"telemetry  not available: {refusal}".replace(" Nothing was changed.", "")]
    if harness == VSCODE_HARNESS:
        return _vscode_status(manifest, folder, user_env)
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    relay = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else {}
    lines = [f"telemetry  {'on' if record else 'off'} ({harness})"]
    path = Path(record["settingsPath"]) if record and record.get("settingsPath") else settings_path(environ, home)
    try:
        data, _bom, existed = _load_settings(path)
        env = data.get("env") or {}
        if record:
            states = [f"{key} {'present' if key in env and _ours(record, key, env[key]) else 'changed' if key in env else 'missing'}"
                      for key in record.get("keys") or []]
            lines.append(f"  settings   {path}: " + ", ".join(states))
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
        lines.append(f"  statusLine {sl_state}")
    except TelemetryRefusal as refusal:
        lines.append(f"  settings   unreadable: {refusal}".replace(" Nothing was changed.", ""))
    if relay.get("enabled"):
        lines.append(f"  relay      enabled, {shown_endpoint(relay.get('port'))}; {state_line(folder)}")
    else:
        lines.append(f"  relay      disabled{'; last ' + state_line(folder) if read_state(folder) else ''}")
    lines.append("  ring runs  telemetry export off (E903: each run reports its own usage once)")
    return lines


# ── the VS Code (GitHub Copilot) telemetry switch ─────────────────────────

def vscode_endpoint_for(port, path_secret):
    """The base endpoint Copilot is given; it appends /v1/traces, /v1/metrics and /v1/logs itself."""
    return f"http://{RELAY_HOST}:{port}/{path_secret}"


def shown_vscode_endpoint(port):
    return f"http://{RELAY_HOST}:{port}/<path secret>"


class WindowsUserEnvironment:
    """HKCU\\Environment: the per-user variables every process this person starts afterwards inherits."""

    label = "Windows user environment (HKCU\\Environment)"

    @staticmethod
    def _key(write=False):
        import winreg  # Windows only
        access = winreg.KEY_READ | (winreg.KEY_WRITE if write else 0)
        return winreg, winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment", 0, access)

    def get(self, name):
        winreg, key = self._key()
        with key:
            try:
                value, _kind = winreg.QueryValueEx(key, name)
            except FileNotFoundError:
                return None
        return str(value)

    def set(self, name, value):
        winreg, key = self._key(write=True)
        with key:
            winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
        self._broadcast()

    def delete(self, name):
        winreg, key = self._key(write=True)
        with key:
            try:
                winreg.DeleteValue(key, name)
            except FileNotFoundError:
                return
        self._broadcast()

    @staticmethod
    def _broadcast():
        """Tell Explorer the environment changed, so programs started from now on see it."""
        try:
            import ctypes
            from ctypes import wintypes
            result = wintypes.DWORD()
            ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001A, 0, "Environment", 0x0002, 5000,
                                                     ctypes.byref(result))
        except (AttributeError, OSError):
            pass


class MemoryUserEnvironmentForTests:
    label = "test user environment"

    def __init__(self, values=None):
        self.values = dict(values or {})

    def get(self, name):
        return self.values.get(name)

    def set(self, name, value):
        self.values[name] = value

    def delete(self, name):
        self.values.pop(name, None)


def user_environment_for(platform):
    if str(platform).lower().startswith("win"):
        return WindowsUserEnvironment()
    raise TelemetryUnsupported("telemetry export for vscode is set through Windows user environment variables and "
                               "supports Windows only in this version. Nothing was changed.")


def _user_env_store(user_env):
    store = user_env() if callable(user_env) else user_env
    return store if store is not None else user_environment_for(os.sys.platform)


def _vscode_on(manifest, save_manifest, port, pick_port, make_secret, now, user_env):
    store = _user_env_store(user_env)
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    if record is not None and record.get("harness") != VSCODE_HARNESS:
        record = None
    try:
        current = {key: store.get(key) for key in VSCODE_KEYS}
    except OSError as error:
        raise TelemetryRefusal(f"could not read the {store.label} ({type(error).__name__}). "
                               "Nothing was changed.") from None
    theirs = sorted(key for key, value in current.items()
                    if value is not None and not (record and _ours(record, key, value)))
    if theirs:
        # Names only: a value can point at another collector the person runs.
        raise TelemetryRefusal(
            f"the {store.label} already sets {', '.join(theirs)}, which the connector did not write; it will not "
            "change another exporter's setting. Remove those variables and run `telemetry on` again, or set them by "
            f"hand:\n  {VSCODE_SWITCH}=true\n  {VSCODE_ENDPOINT_KEY}=<the relay endpoint>\nNothing was changed.")
    previous = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else {}
    if port is not None and not valid_port(port):
        raise TelemetryRefusal(f"--port must be a whole number from {PORT_MIN} to {PORT_MAX}. Nothing was changed.")
    chosen = port if port is not None else previous.get("port") if valid_port(previous.get("port")) else pick_port()
    path_secret = make_secret()
    endpoint = vscode_endpoint_for(chosen, path_secret)
    stamp = now() if now else _iso(time.time())
    new_record = {"harness": VSCODE_HARNESS, "store": VSCODE_STORE, "keys": VSCODE_KEYS,
                  "values": dict(VSCODE_FIXED), "endpointKey": VSCODE_ENDPOINT_KEY,
                  "endpointSha256": digest_of(endpoint),
                  "enabledAt": record.get("enabledAt", stamp) if record else stamp, "updatedAt": stamp}
    before = {key: manifest.get(key) for key in ("telemetry", "relay")}
    manifest["telemetry"] = new_record
    manifest["relay"] = {"enabled": True, "port": chosen, "pathSecretSha256": digest_of(path_secret),
                         "signals": list(VSCODE_SIGNALS)}
    save_manifest(manifest)
    try:
        store.set(VSCODE_SWITCH, VSCODE_FIXED[VSCODE_SWITCH])
        store.set(VSCODE_ENDPOINT_KEY, endpoint)
    except OSError as error:
        for key, value in current.items():
            try:
                store.delete(key) if value is None else store.set(key, value)
            except OSError:
                pass
        for key, value in before.items():
            if value is None:
                manifest.pop(key, None)
            else:
                manifest[key] = value
        save_manifest(manifest)
        raise TelemetryRefusal(f"could not write the {store.label} ({type(error).__name__}). "
                               "Nothing was changed.") from None
    return [f"Telemetry export {'rotated' if record else 'on'} for VS Code (GitHub Copilot).",
            f"  settings   {store.label}: {', '.join(VSCODE_KEYS)} (never content capture)",
            f"  relay      {shown_vscode_endpoint(chosen)} (traces, metrics, logs)"
            + (" (a new path secret; the old one no longer works)" if record else ""),
            VSCODE_RESTART_NOTE + " " + RESTART_NOTE]


def _vscode_remove(record, store):
    removed, kept = [], []
    for key in record.get("keys") or []:
        value = store.get(key)
        if value is None:
            continue
        if _ours(record, key, value):
            store.delete(key)
            removed.append(key)
        else:
            kept.append(key)
    lines = [f"  settings   {store.label}: removed {', '.join(removed) if removed else 'nothing (no managed key was left)'}"]
    if kept:
        lines.append(f"  settings   left {', '.join(kept)} in place: changed since `telemetry on` wrote them")
    return lines, kept


def _vscode_status(manifest, folder, user_env):
    record = manifest.get("telemetry") if isinstance(manifest.get("telemetry"), dict) else None
    relay = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else {}
    lines = [f"telemetry  {'on' if record else 'off'} ({VSCODE_HARNESS})"]
    try:
        store = _user_env_store(user_env)
        current = {key: store.get(key) for key in VSCODE_KEYS}
        if record:
            states = [f"{key} {'present' if value is not None and _ours(record, key, value) else 'changed' if value is not None else 'missing'}"
                      for key, value in current.items()]
            lines.append(f"  settings   {store.label}: " + ", ".join(states))
        else:
            theirs = sorted(key for key, value in current.items() if value is not None)
            lines.append(f"  settings   {store.label}" + (f": sets {', '.join(theirs)} (not the connector's)"
                                                           if theirs else ": no export variable"))
    except (TelemetryRefusal, OSError) as refusal:
        lines.append(f"  settings   unreadable: {refusal}".replace(" Nothing was changed.", ""))
    if relay.get("enabled"):
        lines.append(f"  relay      enabled, {shown_vscode_endpoint(relay.get('port'))}; {state_line(folder)}")
    else:
        lines.append(f"  relay      disabled{'; last ' + state_line(folder) if read_state(folder) else ''}")
    return lines