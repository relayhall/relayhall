"""`relayhall connector install | check | status | uninstall | mcp | run | collect | telemetry`
(universal harness connector design v1.5 sections 2, 3 and 8; owner ruling
E462, slice S2).

The RelayHall connector is the one local component a person installs once per
harness per machine. It runs on that person's machine and only ever dials OUT
to the board over HTTPS: no inbound port, no SSH. This module is its skeleton:

  install    takes the connector's ONE token once, at a hidden prompt (or one
             line on stdin with --token-stdin), never from argv or the
             environment; stores it in OS custody (Windows: DPAPI CurrentUser,
             see relayhall_connector_custody); writes the harness's MCP entry
             so the harness starts the local stdio proxy instead of holding the
             token; installs the connection skill where the harness has one;
             registers a per-user scheduled task (no administrator rights) that
             runs the connector at sign-in, restarted on failure.
  check      custody, board reachability (HTTPS), whoami, the harness scope
             set, and an MCP round trip through the real proxy process.
  status     names, ids and states only, from local state. No network.
  uninstall  removes exactly what install recorded it created, and nothing
             else: the custody entry, the task, the MCP entry (a server entry
             install replaced is put back from install's backup), the
             connection skill block, and the connector's own state folder.
  mcp        the stdio MCP proxy a harness launches (relayhall_connector_mcp).
             With `--run <folder>` (slice S5) it is a harness RUN's proxy: it
             reads that run's Agent credential from the run folder's custody
             entry, never the connector's token.
  collect    the usage-quota collector (relayhall_connector_collector, slice
             S3): `--once` reads every configured account and posts, `--check`
             reads and posts nothing. The harness binary passes publisher
             trust (relayhall_connector_trust) before any read.
  run        what the scheduled task runs, at sign-in and every five minutes:
             it confirms custody and, when the collector is configured, runs
             one collector cycle. With an enabled `ring.json` (slice S5) it is
             the long-running daemon instead: the wake receiver, catch-up,
             local policy, harness runs and notifications
             (relayhall_connector_ring), with a collector cycle every five
             minutes in its own process. With the relay enabled
             (`telemetry on`, relayhall_connector_relay) it is long-running
             too: the loopback OTLP relay, beside the ring or alone.
  telemetry  `on | off | status`: Claude Code or VS Code usage export, pointed
             at the connector's loopback relay (telemetry design S-B2;
             Codex is refused as not yet supported until S-C2).

Everything machine-specific lives in the connector's local state folder,
`%LOCALAPPDATA%\\RelayHall\\connector\\<name>\\connector.json`, which install
writes and which never holds the token.

macOS (login Keychain + launchd LaunchAgents) and Linux (Secret Service or
fail-closed 0600 headless file + systemd --user) are supported beside Windows.
"""
import datetime
import http.client
import json
import os
import plistlib
import re
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

import relayhall_connector_adapters as adapters_module
import relayhall_connector_antigravity as antigravity_module
import relayhall_connector_collector as collector_module
import relayhall_connector_custody as custody_module
import relayhall_connector_hermes as hermes_module
import relayhall_connector_identity as identity_module
import relayhall_connector_layout as layout_module
import relayhall_connector_local_quotas as local_quotas_module
import relayhall_connector_relay as relay_module
import relayhall_connector_ring as ring_module
import relayhall_connector_setup as setup_module
import relayhall_connector_signing as signing_module
import relayhall_connector_update as update_module
from relayhall_connector_custody import CustodyError, UnsupportedPlatform, validate_name, validate_token
from relayhall_connector_layout import LayoutError
from relayhall_connector_signing import SigningError
from relayhall_connector_update import UpdateVerificationError
from relayhall_inert import inert_error, strip_terminal_controls
from relayhall_connector_mcp import (
    LOOPBACK_HOSTS, TRANSPORT_ERRORS, McpProxy, board_opener, mcp_url_for, scrub,
)

EXIT_FAILED = 1
EXIT_UNSUPPORTED = 3
MANIFEST = "connector.json"
BACKUPS = "backups"
DEFAULT_ALIAS = "relayhall"
ALIAS_SHAPE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
TASK_PREFIX = "RelayHall Connector "

# The harness scope set (design section 3.1, plus owner rulings E475 (1) and
# E480): the Agent working set, the three the connector's other jobs need,
# knowledge-contents:read, personalities:read and blueprints:use, and
# projects:write and phases:write so a Blueprint can be instantiated. The
# dashboard's HARNESS_CONNECTOR_SCOPES is the one definition;
# cli/test_connector_install.py reads it back out of
# frontend/src/types/connections.ts so the two cannot drift apart.
AGENT_WORKING_SCOPES = [
    "tasks:read", "tasks:write", "reports:read", "reports:write",
    "projects:read", "phases:read", "skills:read", "skills:use",
]
HARNESS_SCOPES = AGENT_WORKING_SCOPES + [
    "telemetry:write", "services:read", "principals:read",
    "knowledge-contents:read", "personalities:read", "blueprints:use",
    "projects:write", "phases:write",
]

HARNESSES = {
    "claude-code": {"label": "Claude Code", "config": "claude-json", "skill": "claude-code"},
    "codex": {"label": "Codex", "config": "codex-toml", "skill": "codex"},
    "vscode": {"label": "VS Code", "config": "vscode-json", "skill": None},
    # Owner ruling E475 (2): Antigravity's own MCP config file and its global
    # skills folder (see config_path and relayhall_connection_skill).
    "antigravity": {"label": "Antigravity", "config": "antigravity-json", "skill": "antigravity"},
    "hermes": {"label": "Hermes", "config": "hermes-yaml", "skill": "hermes"},
}

# Antigravity's MCP config is plain JSON, so the installer's managed "block" is
# one server entry it recognises by this marker in the entry's `env` map (the
# documented environment of a stdio server): `env.RELAYHALL_CONNECTOR` holds the
# connector's NAME, never a secret. An entry without it, even one that starts the
# same proxy, is the person's and is kept for uninstall to put back.
ANTIGRAVITY_MARKER = "RELAYHALL_CONNECTOR"
BACKUP_INFIX = ".relayhall-backup-"


class ConnectorError(Exception):
    """A refusal or failure. Its text never carries the token."""


# ── the runtime: everything that touches the machine, injectable ──────────

def _default_cli_script():
    resolved = Path(__file__).resolve()
    for parent in resolved.parents:
        if parent.name.lower().endswith(".pyz") and parent.is_file():
            return parent
    return resolved.parent / "relayhall"


class Runtime:
    """What the verbs touch. Tests replace members; nothing else selects them."""

    def __init__(self, environ=None, platform=None, stdin=None, stdout=None, stderr=None):
        self.environ = dict(os.environ if environ is None else environ)
        self.platform = sys.platform if platform is None else platform
        self.stdin = sys.stdin if stdin is None else stdin
        self.stdout = sys.stdout if stdout is None else stdout
        self.stderr = sys.stderr if stderr is None else stderr
        # None: each board call builds board_opener(board) (no redirects; no
        # environment proxy for a loopback board). A test may set one.
        self.opener = None
        self.script = _default_cli_script()
        self.python = sys.executable
        self._custody = None
        self.state_root = None
        self.client_dir = None
        self.bundle_dir = None
        # How often a running daemon re-reads the settings that decide its shape (review B1). Tests shorten it.
        self.settings_poll_seconds = SETTINGS_POLL_SECONDS
        # Pairing approval polling stays within the 5/min/IP exchange throttle unless shortened by tests.
        self.pairing_poll_seconds = 13.0
        self.pairing_max_polls = None

    def client_root(self):
        if self.client_dir is not None:
            return Path(self.client_dir)
        return layout_module.default_client_root(self.environ, self.platform)

    def link_dir(self, target_dir, link_path):
        return layout_module.switch_dir_link(target_dir, link_path, self.platform)

    def update_user_path(self, bin_dir, add=True):
        return layout_module.update_windows_user_path(bin_dir, add=add)

    def installed_identity(self):
        return identity_module.client_identity(self.script, platform_name=self.platform)

    def opener_for(self, url):
        return self.opener if self.opener is not None else board_opener(url)

    def getpass(self, prompt):
        import getpass
        return getpass.getpass(prompt)

    def stdin_binary(self):
        return getattr(self.stdin, "buffer", self.stdin)

    def stdout_binary(self):
        return getattr(self.stdout, "buffer", self.stdout)

    def custody(self):
        if self._custody is None:
            self._custody = custody_module.custody_for_platform(self.platform, self.environ)
        return self._custody

    def root(self):
        if self.state_root is not None:
            return Path(self.state_root)
        return custody_module.default_root(self.environ, self.platform)

    def posix_uid(self):
        uid = self.environ.get("UID")
        if uid and str(uid).isdigit():
            return int(uid)
        getuid = getattr(os, "getuid", None)
        return getuid() if callable(getuid) else 1000

    def posix_user(self):
        user = (self.environ.get("USER") or self.environ.get("LOGNAME") or "").strip()
        if user:
            return user
        try:
            import pwd
            return pwd.getpwuid(self.posix_uid()).pw_name
        except Exception:
            return str(self.posix_uid())

    def child_env(self):
        """The environment a child process gets: this one, minus any board token."""
        env = dict(self.environ)
        env.pop("RELAYHALL_TOKEN", None)
        return env

    def run(self, argv):
        """Run a helper (schtasks). The argv and env never carry the token."""
        return subprocess.run(argv, capture_output=True, text=True, errors="replace",
                              timeout=60, env=self.child_env())

    def spawn_mcp(self, name):
        """The real proxy, as the harness starts it: (stdin, stdout, close)."""
        process = subprocess.Popen(
            [self.python, str(self.script), "connector", "mcp", "--name", name],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=self.child_env())

        def close():
            try:
                process.stdin.close()
            except OSError:
                pass
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
        return process.stdin, process.stdout, close

    def now(self):
        return datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)

    def windows_user(self):
        """DOMAIN\\user of the signed-in account, for the task's trigger and principal."""
        try:
            import ctypes
            size = ctypes.c_ulong(0)
            secur32 = ctypes.WinDLL("secur32")
            secur32.GetUserNameExW(2, None, ctypes.byref(size))  # NameSamCompatible
            buffer = ctypes.create_unicode_buffer(size.value or 256)
            if secur32.GetUserNameExW(2, buffer, ctypes.byref(size)):
                return buffer.value
        except (AttributeError, OSError, ValueError):
            pass
        domain, user = self.environ.get("USERDOMAIN"), self.environ.get("USERNAME")
        if not user:
            raise ConnectorError("could not tell which Windows user is signed in (USERNAME is not set).")
        return f"{domain}\\{user}" if domain else user

    def pythonw(self):
        candidate = Path(self.python).with_name("pythonw.exe")
        return str(candidate) if candidate.is_file() else self.python

    def console_python(self):
        """The interpreter a harness starts the per-run proxy with: python.exe, even when the daemon runs under
        pythonw.exe (the proxy speaks on stdin and stdout)."""
        current = Path(self.python)
        if current.name.lower() == "pythonw.exe" and current.with_name("python.exe").is_file():
            return str(current.with_name("python.exe"))
        return self.python

    hard_exit = staticmethod(os._exit)

    def ws_connect(self, url, headers, timeout):
        return ring_module.WebSocket.connect(url, headers, timeout)

    def local_quota_cycle(self, name, manifest):
        """Read local harness quota files (E1217) when present, falling back to E1216 declaration."""
        def run_once():
            folder = state_dir(self, name)
            board = manifest["board"]
            outcome = local_quotas_module.collect_local_quotas(
                manifest,
                folder,
                lambda: load_custody_token(self, name, manifest),
                environ=self.environ,
                home=_home(self),
                opener=self.opener_for(board),
                wall=self.now,
            )
            if outcome.get("status") == "no-source":
                return self.declare_not_configured(name, manifest)
            return outcome.get("outcome")
        return run_once

    def collector_cycle(self, name, manifest):
        """What the daemon runs every five minutes: one collector cycle in its own process when `collector.json` is
        present; otherwise local harness quota files (E1217), falling back to hourly "quota not collected"
        declaration (card 802d42a3, E1216), in process."""
        folder = state_dir(self, name)
        if (folder / collector_module.COLLECTOR_FILE).is_file():
            return ring_module.collector_subprocess(self, name)
        if manifest.get("harness") not in collector_module.SOURCES:
            return None
        return self.local_quota_cycle(name, manifest)

    def declare_not_configured(self, name, manifest):
        """Card 802d42a3: tell the board this connector collects no plan quota. Tests replace it."""
        return collector_module.declare_not_configured(manifest, state_dir(self, name),
                                                       lambda: load_custody_token(self, name, manifest),
                                                       opener=self.opener_for(manifest["board"]))

    def ring(self, name, manifest, policy):
        """The wake ring for one installed connector (slice S5). Tests replace it."""
        folder = state_dir(self, name)
        cycle = self.collector_cycle(name, manifest)
        return ring_module.Ring(
            name, manifest, folder, policy, lambda: load_custody_token(self, name, manifest), environ=self.child_env(),
            python=self.console_python(), script=self.script, opener=self.opener_for(manifest["board"]),
            trust_gate=ring_module.default_trust_gate(self, name, manifest, policy), collector_cycle=cycle)

    def relay(self, name, manifest, settings):
        """The loopback OTLP relay for one installed connector (telemetry design S-B). Tests replace it."""
        def current_digest():
            try:
                current = relay_module.relay_settings(load_manifest(self, name))
                if not current or current["port"] != settings["port"] or current.get("allSignals", False) != settings.get("allSignals", False):
                    return None
                return current["digest"]
            except (relay_module.RelayError, ConnectorError, OSError):
                return None
        return relay_module.Relay(settings["port"], current_digest, manifest["board"],
                                  lambda: load_custody_token(self, name, manifest),
                                  state_path=state_dir(self, name) / relay_module.STATE_FILE,
                                  metrics=manifest.get("harness") == "vscode",
                                  all_signals=settings.get("allSignals", False),
                                  opener=self.opener_for(manifest["board"]))

    def relay_daemon(self, name, manifest, relay):
        """`connector run` with the relay on and the ring off. Tests replace it."""
        return relay_module.RelayDaemon(relay, self.collector_cycle(name, manifest))

    def collector(self, name, manifest):
        """The usage-quota collector for one installed connector (slice S3). Tests replace it."""
        # The collector's lock, child processes and trust reads follow the REAL operating system, never the
        # platform a test runtime claims. An Antigravity connector also reports its sessions (telemetry design v3
        # section 2): relayhall_connector_antigravity, the same lock, record and quota contract.
        harness = manifest.get("harness")
        if harness == "antigravity":
            build = antigravity_module.AntigravityCollector
        elif harness == "hermes":
            build = hermes_module.HermesCollector
        else:
            build = collector_module.Collector
        return build(
            name, manifest, state_dir(self, name), lambda: load_custody_token(self, name, manifest), self.child_env(),
            opener=self.opener_for(manifest["board"]))


# ── small helpers ─────────────────────────────────────────────────────────

def say(rt, text=""):
    safe = custody_module.TOKEN_SHAPE.sub("[redacted]", str(text))
    print(safe, file=rt.stdout)


def validate_board(board):
    """The board's ORIGIN: https, or http on this machine's loopback only."""
    parsed = urllib.parse.urlsplit((board or "").strip())
    if parsed.scheme not in ("https", "http") or not parsed.hostname:
        raise ConnectorError("--board must be the board's address, e.g. https://board.example. Nothing was changed.")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ConnectorError("--board must not carry user information, a query or a fragment. Nothing was changed.")
    if parsed.path not in ("", "/"):
        raise ConnectorError("--board is the board's origin only, e.g. https://board.example (no /api, no path). "
                             "Nothing was changed.")
    if parsed.scheme == "http" and parsed.hostname not in LOOPBACK_HOSTS:
        raise ConnectorError("the connector talks to a board over HTTPS only; plain http is accepted for a board on "
                             "this machine (localhost) and nowhere else. Nothing was changed.")
    return f"{parsed.scheme}://{parsed.netloc.lower()}"


def validate_alias(alias):
    if not ALIAS_SHAPE.fullmatch(alias or ""):
        raise ConnectorError(f"--alias must be 1-64 letters, digits, '-' or '_', got {alias!r}. Nothing was changed.")
    return alias


def board_json_with_headers(rt, board, method, path, token=None, timeout=30, payload=None, headers=None):
    """(status, lowercased headers dict, parsed body) for one board call."""
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(board + "/api" + path, data=data, method=method)
    request.add_header("Accept", "application/json")
    if data is not None:
        request.add_header("Content-Type", "application/json")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    for key, value in (headers or {}).items():
        if value is not None:
            request.add_header(str(key), str(value))
    resp_headers = {}
    try:
        with rt.opener_for(board).open(request, timeout=timeout) as response:
            status, body = response.status, response.read()
            resp_headers = {k.lower(): v for k, v in getattr(response, "headers", {}).items()}
    except urllib.error.HTTPError as error:
        status = error.code
        resp_headers = {k.lower(): v for k, v in (getattr(error, "headers", None) or {}).items()}
        try:
            body = error.read()
        except OSError:
            body = b""
    except http.client.HTTPException as error:
        raise ConnectorError(f"the board at {board} sent an answer that was cut off or malformed "
                             f"({type(error).__name__}).") from None
    except TRANSPORT_ERRORS as error:
        reason = inert_error(getattr(error, "reason", error), redact=lambda text: scrub(text, token))
        raise ConnectorError(f"could not reach the board at {board} ({reason}).") from None
    try:
        parsed = json.loads(body.decode("utf-8")) if body else None
    except (UnicodeDecodeError, ValueError):
        parsed = None
    return status, resp_headers, parsed


def board_json(rt, board, method, path, token=None, timeout=30, payload=None, headers=None):
    """(status, parsed body) for one board call. Unreachable is a ConnectorError."""
    status, _headers, parsed = board_json_with_headers(
        rt, board, method, path, token=token, timeout=timeout, payload=payload, headers=headers,
    )
    return status, parsed


def _refusal(parsed, redact=None):
    """The board's refusal text, made inert where it enters a message (strip, `redact`, one line), cut to 200."""
    if isinstance(parsed, dict):
        return inert_error(parsed.get("message") or parsed.get("error") or "", redact=redact)[:200]
    return ""


def whoami(rt, board, token):
    status, parsed = board_json(rt, board, "GET", "/principals/me", token)
    if status in (401, 403):
        raise ConnectorError(
            f"the board refused this token on its REST routes (HTTP {status}: {_refusal(parsed, redact=lambda text: scrub(text, token))}). "
            "A harness connector's token is pinned to the `any` transport; one pinned to `mcp` must be widened "
            "on the Credentials page first.")
    if status != 200 or not isinstance(parsed, dict) or not isinstance(parsed.get("principal"), dict):
        raise ConnectorError(f"the board did not say who this token is (GET /principals/me answered HTTP {status}).")
    principal = parsed["principal"]
    scopes = parsed.get("scopes") if isinstance(parsed.get("scopes"), list) else []
    return principal, scopes


def missing_harness_scopes(scopes):
    return [scope for scope in HARNESS_SCOPES if scope not in scopes]


def role_readiness_for_scopes(scopes):
    """Per-role credential scope readiness for Worker (implement), Shepherd, and Verifier dispatches."""
    held = set(scopes or [])
    impl_missing = [scope for scope in ring_module.IMPLEMENT_SCOPES if scope not in held]
    shepherd_missing = [scope for scope in ring_module.SHEPHERD_SCOPES if scope not in held]
    verify_missing = [scope for scope in ring_module.VERIFY_SCOPES if scope not in held]
    verify_legacy = verify_missing == ["tasks:verify"] and "tasks:write" in held
    return {
        "implement": {"ready": len(impl_missing) == 0, "missingScopes": impl_missing},
        "shepherd": {"ready": len(shepherd_missing) == 0, "missingScopes": shepherd_missing},
        "verify": {
            "ready": len(verify_missing) == 0 or verify_legacy,
            "missingScopes": verify_missing,
            "legacyTasksWriteFallback": verify_legacy,
        },
    }


def mcp_probe(rt, board, token):
    """One `initialize` straight to the MCP endpoint: does the pin admit MCP?"""
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {},
        "clientInfo": {"name": "relayhall-connector-install", "version": rt.installed_identity()["version"]}}}).encode()
    request = urllib.request.Request(mcp_url_for(board), data=body, method="POST")
    request.add_header("Content-Type", "application/json")
    request.add_header("Accept", "application/json, text/event-stream")
    request.add_header("Authorization", f"Bearer {token}")
    try:
        with rt.opener_for(board).open(request, timeout=30) as response:
            status = response.status
    except urllib.error.HTTPError as error:
        status = error.code
    except http.client.HTTPException as error:
        raise ConnectorError(f"the board's MCP endpoint sent an answer that was cut off or malformed "
                             f"({type(error).__name__}).") from None
    except TRANSPORT_ERRORS as error:
        raise ConnectorError(f"could not reach the board's MCP endpoint "
                             f"({inert_error(getattr(error, 'reason', error), redact=lambda text: scrub(text, token))}).") from None
    if status != 200:
        raise ConnectorError(
            f"the board refused this token on the MCP endpoint (HTTP {status}). A harness connector's token is "
            "pinned to the `any` transport; one pinned to `api` cannot serve the harness.")


def read_token(args, rt):
    if getattr(args, "token_stdin", False):
        line = rt.stdin.readline()
    else:
        line = rt.getpass("Paste the connector token (input is hidden): ")
    try:
        return validate_token(line)
    except CustodyError as error:
        raise ConnectorError(str(error)) from None


def read_pairing_code(rt):
    raw_code = rt.stdin.readline()
    if not isinstance(raw_code, str) or not raw_code.strip() or len(raw_code.strip()) > 64:
        raise ConnectorError("A pairing code on stdin is required with --pair-stdin. Nothing was changed.")
    return raw_code.strip()


def _parse_iso_deadline(value, fallback_seconds=600.0):
    if isinstance(value, str) and value:
        try:
            dt = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
            now = datetime.datetime.now(datetime.timezone.utc)
            delta = (dt - now).total_seconds()
            if delta > 0:
                return min(delta, fallback_seconds)
        except ValueError:
            pass
    return fallback_seconds


def resolve_share_os_hostname(args=None):
    if args is not None and getattr(args, "no_device_name", False):
        return False
    env_val = os.environ.get("RELAYHALL_SHARE_OS_HOSTNAME", "").strip().lower()
    if env_val in ("0", "false", "no", "off"):
        return False
    return True


def exchange_pairing_code(rt, board, pairing_code, share_os_hostname=None):
    identity = rt.installed_identity() or {}
    share = resolve_share_os_hostname(None) if share_os_hostname is None else bool(share_os_hostname)
    device_info = {
        "deviceOs": rt.platform,
        "clientVersion": identity.get("version"),
    }
    if share:
        device_info["deviceName"] = socket.gethostname() or "unknown"
    status, headers, parsed = board_json_with_headers(
        rt, board, "POST", "/connectors/pairing/exchange",
        payload={"code": pairing_code, **device_info},
    )
    claim_secret = None
    polls = 0
    deadline = time.monotonic() + 600.0
    while True:
        if status == 200 and isinstance(parsed, dict) and parsed.get("status") == "issued":
            try:
                return validate_token(parsed.get("token"))
            except CustodyError as error:
                raise ConnectorError(str(error)) from None
        if status == 202 and isinstance(parsed, dict) and parsed.get("status") == "confirmation_required":
            if claim_secret is None:
                claim_secret = parsed.get("claimSecret") or ""
                if not claim_secret:
                    raise ConnectorError("The board requested device approval without a claim handle. Nothing was changed.")
                phrase = inert_error(str(parsed.get("phrase") or ""))
                say(rt, f"Confirm on your RelayHall page that the words match: {phrase}")
                say(rt, "Waiting for approval in your browser...")
                deadline = min(deadline, time.monotonic() + _parse_iso_deadline(parsed.get("expiresAt")))
            max_polls = getattr(rt, "pairing_max_polls", None)
            if max_polls is not None and polls >= max_polls:
                raise ConnectorError("Pairing approval timed out before confirmation. Nothing was changed.")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ConnectorError("Pairing approval expired before confirmation. Nothing was changed.")
            wait_s = min(float(getattr(rt, "pairing_poll_seconds", 13.0)), remaining)
            if wait_s > 0:
                time.sleep(wait_s)
            polls += 1
            status, headers, parsed = board_json_with_headers(
                rt, board, "POST", "/connectors/pairing/exchange",
                payload={"code": pairing_code, "claimSecret": claim_secret, **device_info},
            )
            continue
        if status == 429 and claim_secret is not None:
            retry_raw = headers.get("retry-after", "13")
            try:
                retry_s = max(1.0, float(retry_raw))
            except ValueError:
                retry_s = 13.0
            remaining = deadline - time.monotonic()
            if remaining <= retry_s:
                raise ConnectorError("Pairing approval timed out while waiting on rate limit. Nothing was changed.")
            time.sleep(min(retry_s + 0.5, remaining))
            status, headers, parsed = board_json_with_headers(
                rt, board, "POST", "/connectors/pairing/exchange",
                payload={"code": pairing_code, "claimSecret": claim_secret, **device_info},
            )
            continue
        refusal = _refusal(parsed) or f"Pairing exchange failed (HTTP {status})."
        raise ConnectorError(f"{refusal} Nothing was changed.")


def _iso(moment):
    return moment.isoformat().replace("+00:00", "Z")


def _stamp(moment):
    return moment.strftime("%Y%m%dT%H%M%SZ")


def _write_text(path, text):
    path = Path(path)
    if path.is_symlink():
        raise ConnectorError(f"{path} is a symbolic link; refusing to write through it.")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    with open(temporary, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)
    os.replace(temporary, path)


def _read_text(path):
    path = Path(path)
    return path.read_text(encoding="utf-8") if path.is_file() else None


# ── the local state ───────────────────────────────────────────────────────

def state_dir(rt, name):
    return rt.root() / validate_name(name)


def load_manifest(rt, name):
    text = _read_text(state_dir(rt, name) / MANIFEST)
    if text is None:
        return None
    try:
        manifest = json.loads(text)
    except ValueError:
        raise ConnectorError(f"the connector's local record {state_dir(rt, name) / MANIFEST} is damaged.") from None
    return manifest if isinstance(manifest, dict) else None


def save_manifest(rt, manifest):
    text = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    if custody_module.TOKEN_SHAPE.search(text):  # belt and braces: the record never holds a token
        raise ConnectorError("refusing to write a local record that looks like it holds a credential.")
    _write_text(state_dir(rt, manifest["name"]) / MANIFEST, text)


def custody_board_id(manifest):
    return manifest.get("boardId") if isinstance(manifest, dict) else None


def load_custody_token(rt, name, manifest=None):
    info = manifest if manifest is not None else load_manifest(rt, name)
    board_id = custody_board_id(info)
    custody = rt.custody()
    if board_id:
        try:
            return custody.load(name, board_id=board_id)
        except CustodyError:
            if custody.exists(name):
                return custody.load(name)
            raise
    return custody.load(name)


def installed_names(rt):
    try:
        root = rt.root()
    except CustodyError:
        return []
    if not root.is_dir():
        return []
    return sorted(child.name for child in root.iterdir()
                  if child.is_dir() and (child / MANIFEST).is_file() and custody_module.NAME_SHAPE.fullmatch(child.name))


def resolve_name(rt, name):
    if name:
        return validate_name(name)
    names = installed_names(rt)
    if len(names) == 1:
        return names[0]
    if not names:
        raise ConnectorError("no connector is installed for this user.")
    raise ConnectorError(f"more than one connector is installed ({', '.join(names)}); name one with --name.")


# ── the harness MCP entry ─────────────────────────────────────────────────

def proxy_args(rt, name):
    return [str(rt.script), "connector", "mcp", "--name", name]


def managed_by(entry):
    """The connector name an MCP entry was written for, or None if not ours."""
    if not isinstance(entry, dict):
        return None
    args = entry.get("args")
    if not isinstance(args, list):
        return None
    for index in range(len(args) - 3):
        if args[index:index + 3] == ["connector", "mcp", "--name"]:
            candidate = args[index + 3]
            return candidate if isinstance(candidate, str) else None
    return None


def entry_owner(harness, entry):
    """The connector an entry belongs to, or None. Antigravity: the marker field alone."""
    if HARNESSES[harness]["config"] != "antigravity-json":
        return managed_by(entry)
    env = entry.get("env") if isinstance(entry, dict) else None
    owner = env.get(ANTIGRAVITY_MARKER) if isinstance(env, dict) else None
    return owner if isinstance(owner, str) and owner else None


def _home(rt):
    return Path(rt.environ.get("USERPROFILE") or rt.environ.get("HOME") or os.path.expanduser("~"))


def config_path(rt, harness):
    kind = HARNESSES[harness]["config"]
    if kind == "claude-json":
        base = rt.environ.get("CLAUDE_CONFIG_DIR")
        return Path(base) / ".claude.json" if base else _home(rt) / ".claude.json"
    if kind == "codex-toml":
        return Path(rt.environ.get("CODEX_HOME") or _home(rt) / ".codex") / "config.toml"
    if kind == "vscode-json":
        appdata = rt.environ.get("APPDATA")
        if not appdata:
            raise ConnectorError("APPDATA is not set, so VS Code's user folder cannot be found.")
        return Path(appdata) / "Code" / "User" / "mcp.json"
    if kind == "antigravity-json":
        # The path owner ruling E475 (2) names, and the one a working Antigravity
        # install reads: `mcpServers` of ~/.gemini/config/mcp_config.json.
        return _home(rt) / ".gemini" / "config" / "mcp_config.json"
    if kind == "hermes-yaml":
        return hermes_module.hermes_config_path(rt.environ, _home(rt))
    return None


def json_entry(rt, harness, name):
    if HARNESSES[harness]["config"] == "antigravity-json":
        # The shape a working Antigravity stdio entry has (`command`, `args`),
        # plus the marker in its `env`. No `type` key: Antigravity's file has none.
        return {"command": rt.python, "args": proxy_args(rt, name), "env": {ANTIGRAVITY_MARKER: name}}
    entry = {"type": "stdio", "command": rt.python, "args": proxy_args(rt, name)}
    if harness == "claude-code":
        entry["env"] = {}
    return entry


# ── credentials in an entry install would replace (design section 8; S2 review B1) ──
#
# Install keeps what it replaces so that uninstall can put it back. A kept copy
# of a credential would be that credential on disk outside custody, so install
# never replaces an entry that carries one: it refuses and names the file, the
# entry and the field (never the value). "Carries" is read strictly: a value in
# the board's credential shape, an HTTP auth scheme with a value, a well-known
# secret prefix, any literal under a key or flag that names a secret, and any
# long opaque string. A REFERENCE (an environment variable's name, `${VAR}`,
# `${env:VAR}`, `${input:id}`, `%VAR%`) is not a credential.

SECRET_KEY = re.compile(r"authorization|token|secret|passw(or)?d|api[-_]?key|access[-_]?key|private[-_]?key|"
                        r"cookie|credential", re.I)
REFERENCE_KEY = re.compile(r"env_vars?$|env_http_headers$", re.I)  # Codex: these name variables, never values
REFERENCE_VALUE = re.compile(r"\s*(\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%)\s*")
SCHEME_VALUE = re.compile(r"\b(Bearer|Basic|Token)\s+(?!\$\{|\$[A-Za-z_]|%[A-Za-z_])[A-Za-z0-9._~+/=-]{8,}", re.I)
KNOWN_SECRET = re.compile(r"\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|"
                          r"glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|"
                          r"AIza[0-9A-Za-z_-]{30,})")
OPAQUE_VALUE = re.compile(r"(?=[A-Za-z0-9_+=.-]*[0-9])(?=[A-Za-z0-9_+=.-]*[A-Za-z])[A-Za-z0-9_+=.-]{32,}")
SECRET_FLAG = re.compile(r"--?[A-Za-z0-9_-]*(token|secret|passw(or)?d|api[-_]?key|auth)[A-Za-z0-9_-]*", re.I)
TOML_ASSIGNMENT = re.compile(r'(?:^|[{,])\s*"?([A-Za-z0-9_.-]+)"?\s*=\s*"([^"]*)"')


def _secret_shaped(value):
    return bool(custody_module.TOKEN_SHAPE.search(value) or SCHEME_VALUE.search(value)
                or KNOWN_SECRET.search(value) or OPAQUE_VALUE.fullmatch(value.strip()))


def _literal(value):
    """A value, not a reference: `Bearer ${TOKEN}` names a variable; `Bearer abc…` is a credential."""
    bare = re.sub(r"^\s*(Bearer|Basic|Token)\s+", "", value, flags=re.I)
    return len(bare.strip()) >= 8 and not REFERENCE_VALUE.fullmatch(bare)


def credential_fields(value, path=""):
    """The dotted names of the fields of `value` that carry a credential (names only, never values)."""
    found = []
    if isinstance(value, dict):
        for key, child in value.items():
            child_path = f"{path}.{key}" if path else str(key)
            if REFERENCE_KEY.search(str(key)):
                continue
            if isinstance(child, str) and SECRET_KEY.search(str(key)) and _literal(child):
                found.append(child_path)
            else:
                found.extend(credential_fields(child, child_path))
    elif isinstance(value, list):
        for index, child in enumerate(value):
            child_path = f"{path}[{index}]"
            previous = value[index - 1] if index else None
            if (isinstance(child, str) and isinstance(previous, str) and SECRET_FLAG.fullmatch(previous)
                    and _literal(child)):
                found.append(child_path)
            elif (isinstance(child, str) and "=" in child and SECRET_FLAG.fullmatch(child.split("=", 1)[0])
                    and _literal(child.split("=", 1)[1])):
                found.append(child_path)
            else:
                found.extend(credential_fields(child, child_path))
    elif isinstance(value, str) and _secret_shaped(value):
        found.append(path or "(value)")
    return found


def credential_fields_toml(text):
    """credential_fields for a TOML fragment: parsed where Python reads TOML, read line by line otherwise."""
    try:
        parsed = _toml_load(text)
    except ValueError:
        parsed = None
    if parsed is not None:
        return credential_fields(parsed)
    found = []
    for number, line in enumerate(text.split("\n"), start=1):
        if line.lstrip().startswith("#"):
            continue
        hit = _secret_shaped(line)
        for key, value in TOML_ASSIGNMENT.findall(line):
            if not REFERENCE_KEY.search(key) and SECRET_KEY.search(key) and _literal(value):
                hit = True
        if hit:
            found.append(f"line {number}")
    return found


def prose_carries_credential(text):
    """For a file of prose (SKILL.md): a value in a credential shape, never a word such as `token`."""
    return bool(custody_module.TOKEN_SHAPE.search(text) or SCHEME_VALUE.search(text) or KNOWN_SECRET.search(text))


def holds_token(text, token):
    """Does `text` hold `token`, or its secret half?"""
    if not text or not token:
        return False
    secret = token.split(".", 1)[-1]
    return token in text or (len(secret) >= 8 and secret in text)


def printable_fields(fields, token):
    """The field names a message may PRINT: never a name that is itself shaped like a secret or holds the token.

    For display only. Whether an entry or a file carries a credential is decided
    on the UNFILTERED list: a credential whose dotted path happens to look opaque
    (`mcpServers.context7.env.CONTEXT7_API_KEY` is 32+ characters with a digit)
    is unprintable, never absent (E475 round-1 review B1)."""
    return [field for field in fields if not _secret_shaped(field) and not holds_token(field, token)]


def refuse_credential_entry(path, alias, fields, same_token, token):
    # The caller decided on the full list; this only chooses what may be printed.
    fields = printable_fields(fields, token)
    named = f" (in {', '.join(fields[:3])})" if fields else ""
    parts = [f"the MCP server {alias!r} in {path} carries a credential{named}, so the installer will not replace "
             "it: keeping that entry for uninstall would copy the credential to disk outside the connector's "
             "custody."]
    if same_token:
        parts.append("It is the SAME credential you are installing now, so do NOT revoke it: the connector will "
                     f"keep it in custody. Remove the {alias!r} entry from {path} by hand and re-run install, or "
                     "install under another name with --alias <name>.")
    else:
        parts.append(f"It is not the credential you are installing. Remove the {alias!r} entry from {path} by hand "
                     "and re-run install, or install under another name with --alias <name>.")
    parts.append("Nothing was changed.")
    raise ConnectorError(scrub(" ".join(parts), token))


class ConfigPlan:
    """What install will do to one harness configuration file, decided before anything is written.

    `kept` is what uninstall needs to put a replaced entry back: that entry
    alone, never the whole file, so no other credential the file may hold is
    ever copied (and a replaced entry never carries one: plan_* refuses it)."""

    def __init__(self, harness, path, kind, before, after, replaced, kept=None, created_container=False,
                 file_backup=False, file_backup_refusal=None):
        self.harness, self.path, self.kind = harness, path, kind
        self.before, self.after = before, after
        self.replaced = replaced
        self.kept = kept
        self.created_container = created_container
        # Antigravity (E475 (2)): keep a copy of the whole file beside it before
        # changing it, unless the file holds another credential (S2 review B1:
        # a copy of it would be that credential on disk outside custody). Then
        # `file_backup_refusal` names the fields, never a value.
        self.file_backup = file_backup
        self.file_backup_refusal = file_backup_refusal

    @property
    def unchanged(self):
        return self.after is None


def _json_container(harness):
    return "mcpServers" if harness in ("claude-code", "antigravity") else "servers"


BOM = "﻿"


class _DuplicateKey(ValueError):
    pass


def _strict_pairs(pairs):
    """object_pairs_hook: a key given twice makes the file's meaning ambiguous, so it is refused."""
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise _DuplicateKey(key)
        seen[key] = value
    return seen


def _dump_json(data, bom=False):
    return (BOM if bom else "") + json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def plan_json(rt, harness, alias, name, token):
    path = config_path(rt, harness)
    container = _json_container(harness)
    antigravity = HARNESSES[harness]["config"] == "antigravity-json"
    if antigravity and path.is_symlink():
        raise ConnectorError(f"{path} is a symbolic link; the installer will not write through it. Nothing was changed.")
    before = _read_text(path)
    entry = json_entry(rt, harness, name)
    manual = json.dumps({container: {alias: entry}}, indent=2)
    bom = bool(antigravity and before and before.startswith(BOM))
    source = before[1:] if bom else before
    if source is None or not source.strip():
        data = {}
    else:
        try:
            data = json.loads(source, object_pairs_hook=_strict_pairs if antigravity else None)
        except _DuplicateKey as duplicate:
            raise ConnectorError(
                f"{path} names the same key twice ({str(duplicate)[:64]!r}), so what it means is ambiguous and the "
                f"installer will not rewrite it. Repair it, or add this entry by hand:\n{manual}\n"
                "Nothing was changed.") from None
        except ValueError:
            raise ConnectorError(
                f"{path} is not plain JSON (comments or trailing commas?), so the installer will not rewrite it. "
                f"Add this entry by hand and re-run install:\n{manual}\nNothing was changed.") from None
    if not isinstance(data, dict) or not isinstance(data.get(container, {}), dict) or (
            antigravity and alias in data.get(container, {}) and not isinstance(data[container][alias], dict)):
        raise ConnectorError(f"{path} does not have the shape the installer expects; add this entry by hand:\n"
                             f"{manual}\nNothing was changed.")
    servers = dict(data.get(container) or {})
    current = servers.get(alias)
    owner = entry_owner(harness, current)
    if current is not None and owner is not None and owner != name:
        raise ConnectorError(f"the MCP server {alias!r} in {path} belongs to connector {owner!r}. Uninstall that "
                             "one first, or choose another --alias. Nothing was changed.")
    if current == entry:
        return ConfigPlan(harness, path, "json", before, None, False)
    replaced = current is not None and owner is None
    kept = None
    if replaced:
        fields = credential_fields(current)
        same = holds_token(json.dumps(current), token)
        if fields or same:
            refuse_credential_entry(path, alias, fields, same, token)
        kept = json.dumps({container: {alias: current}}, indent=2, ensure_ascii=False) + "\n"
    file_backup, refusal = False, None
    if antigravity and before is not None:
        others = dict(data)
        if owner == name:  # what the installer itself wrote is no reason to withhold the copy (review B3)
            mine = {k: v for k, v in current.items() if k != 'env' and v != entry.get(k)}
            env = current.get('env') if isinstance(current.get('env'), dict) else {}
            extra = {k: v for k, v in env.items() if (entry.get('env') or {}).get(k) != v}
            if extra:
                mine['env'] = extra
            others[container] = {**{k: v for k, v in servers.items() if k != alias}, alias: mine}
        # Decide on every credential field found; filter only what the message prints (review B1).
        found = credential_fields(others)
        if found or holds_token(before, token):
            named = printable_fields(found, token)
            refusal = (", ".join(named[:3]) or
                       ("a field whose name is not printed because it looks like a secret" if found
                        else "the token you are installing"))
        else:
            file_backup = True
    created_container = container not in data
    servers[alias] = entry
    data = dict(data)
    data[container] = servers
    after = _dump_json(data, bom)
    return ConfigPlan(harness, path, "json", before, after, replaced, kept, created_container,
                      file_backup, refusal)


def toml_begin(name):
    return f"# >>> relayhall connector {name} (managed by `relayhall connector install`; edit outside this block)"


def toml_end(name):
    return f"# <<< relayhall connector {name}"


TOML_BEGIN = re.compile(r"^# >>> relayhall connector ([a-z0-9][a-z0-9-]{0,62}) ")
TOML_HEADER = re.compile(r"^\s*\[")


def _toml_string(value):
    # A JSON string is a valid TOML basic string (same escapes); keep non-ASCII as is.
    return json.dumps(value, ensure_ascii=False)


def toml_block(rt, alias, name):
    args = ", ".join(_toml_string(arg) for arg in proxy_args(rt, name))
    return [toml_begin(name), f"[mcp_servers.{alias}]", f"command = {_toml_string(rt.python)}",
            f"args = [{args}]", toml_end(name)]


def _alias_header(alias):
    quoted = re.escape(alias)
    return re.compile(r'^\s*\[\s*mcp_servers\s*\.\s*(?:' + quoted + r'|"' + quoted + r'"|\'' + quoted + r'\')\s*\]\s*(?:#.*)?$')


def _alias_subheader(alias):
    quoted = re.escape(alias)
    return re.compile(r'^\s*\[\s*mcp_servers\s*\.\s*(?:' + quoted + r'|"' + quoted + r'"|\'' + quoted + r'\')\s*\.')


def managed_blocks(lines):
    """{name: (begin, end)} of every managed block, by line index (inclusive)."""
    blocks, index = {}, 0
    while index < len(lines):
        match = TOML_BEGIN.match(lines[index])
        if match:
            name = match.group(1)
            end = next((j for j in range(index + 1, len(lines)) if lines[j].rstrip() == toml_end(name)), None)
            if end is None:
                raise ConnectorError(f"the managed block for connector {name!r} has lost its end marker; "
                                     "repair it by hand.")
            blocks[name] = (index, end)
            index = end + 1
        else:
            index += 1
    return blocks


def unmanaged_section(lines, alias, blocks):
    """(start, end) of a hand-written [mcp_servers.<alias>] table outside every block, or None."""
    inside = set()
    for begin, end in blocks.values():
        inside.update(range(begin, end + 1))
    header, sub = _alias_header(alias), _alias_subheader(alias)
    starts = [i for i, line in enumerate(lines) if i not in inside and header.match(line)]
    if len(starts) > 1:
        raise ConnectorError(f"[mcp_servers.{alias}] appears more than once; repair the file by hand.")
    if not starts:
        return None
    start = starts[0]
    end = len(lines)
    for j in range(start + 1, len(lines)):
        if j in inside or (TOML_HEADER.match(lines[j]) and not sub.match(lines[j])):
            end = j
            break
    while end - 1 > start and (not lines[end - 1].strip() or lines[end - 1].lstrip().startswith("#")):
        end -= 1  # leave trailing blank lines and comments with what follows
    return start, end - 1


def _toml_load(text):
    try:
        import tomllib
    except ModuleNotFoundError:  # Python 3.10: no reader in the standard library
        return None
    return tomllib.loads(text)


def _block_alias(lines, begin, end):
    for line in lines[begin:end + 1]:
        match = re.match(r'^\s*\[\s*mcp_servers\s*\.\s*"?\'?([A-Za-z0-9_-]+)"?\'?\s*\]', line)
        if match:
            return match.group(1)
    return None


def plan_toml(rt, harness, alias, name, token):
    path = config_path(rt, harness)
    before = _read_text(path)
    text = before or ""
    lines = text.split("\n")
    block = toml_block(rt, alias, name)
    manual = "\n".join(block[1:-1])
    try:
        parsed = _toml_load(text) if text.strip() else {}
    except ValueError as error:
        raise ConnectorError(f"{path} is not valid TOML ({error}); the installer will not rewrite it. "
                             f"Add this entry by hand and re-run install:\n{manual}\nNothing was changed.") from None
    blocks = managed_blocks(lines)
    for other, (begin, end) in blocks.items():
        if other != name and _block_alias(lines, begin, end) == alias:
            raise ConnectorError(f"the MCP server {alias!r} in {path} belongs to connector {other!r}. Uninstall "
                                 "that one first, or choose another --alias. Nothing was changed.")
    section = unmanaged_section(lines, alias, blocks)
    ours = blocks.get(name)
    if ours is not None and section is not None:
        raise ConnectorError(f"{path} has both a managed and a hand-written [mcp_servers.{alias}]; remove one by hand.")
    if (parsed is not None and section is None and ours is None
            and isinstance(parsed.get("mcp_servers"), dict) and alias in parsed["mcp_servers"]):
        raise ConnectorError(f"{path} defines the MCP server {alias!r} in a form the installer does not edit "
                             f"(an inline table or dotted keys). Remove it, or add this entry by hand:\n{manual}\n"
                             "Nothing was changed.")
    replaced, kept = False, None
    if ours is not None:
        new_lines = lines[:ours[0]] + block + lines[ours[1] + 1:]
    elif section is not None:
        replaced = True
        kept = "\n".join(lines[section[0]:section[1] + 1]) + "\n"
        fields = credential_fields_toml(kept)
        same = holds_token(kept, token)
        if fields or same:
            refuse_credential_entry(path, alias, fields, same, token)
        new_lines = lines[:section[0]] + block + lines[section[1] + 1:]
    else:
        body = text
        if body and not body.endswith("\n"):
            body += "\n"
        prefix = body + ("\n" if body.strip() else "")
        new_lines = (prefix + "\n".join(block) + "\n").split("\n")
    after = "\n".join(new_lines)
    if not after.endswith("\n"):
        after += "\n"
    if after == before:
        return ConfigPlan(harness, path, "toml", before, None, False)
    check = _toml_load(after)
    if check is not None:
        written = (check.get("mcp_servers") or {}).get(alias)
        if written != {"command": rt.python, "args": proxy_args(rt, name)}:
            raise ConnectorError(f"the edited {path} would not read back as the intended entry; nothing was changed.")
    return ConfigPlan(harness, path, "toml", before, after, replaced, kept)


def plan_yaml(rt, harness, alias, name, token):
    path = config_path(rt, harness)
    before = _read_text(path)
    try:
        plan = hermes_module.plan_hermes_yaml(
            path, alias, name, rt.python, proxy_args(rt, name),
            before_text=before, token=token,
            holds_token_fn=holds_token, refuse_fn=refuse_credential_entry,
        )
    except hermes_module.HermesConfigError as error:
        raise ConnectorError(str(error)) from None
    return ConfigPlan(
        harness, plan["path"], "yaml", plan["before"], plan["after"],
        plan["replaced"], plan["kept"], plan["createdContainer"],
    )


def plan_config(rt, harness, alias, name, token):
    kind = HARNESSES[harness]["config"]
    if kind in ("claude-json", "vscode-json", "antigravity-json"):
        return plan_json(rt, harness, alias, name, token)
    if kind == "codex-toml":
        return plan_toml(rt, harness, alias, name, token)
    if kind == "hermes-yaml":
        return plan_yaml(rt, harness, alias, name, token)
    return None


def manual_entry(rt, harness, alias, name):
    entry = {"type": "stdio", "command": rt.python, "args": proxy_args(rt, name)}
    return json.dumps({alias: entry}, indent=2)


def _write_private_copy(path, data):
    """A new file holding `data`, created 0600 (on Windows the mode is what the platform allows), never
    overwriting one already there: a second backup in the same second gets the next free suffix."""
    path = Path(path)
    for attempt in range(100):
        candidate = path if attempt == 0 else path.with_name(f"{path.name}-{attempt}")
        try:
            descriptor = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
        except FileExistsError:
            continue
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
        try:
            os.chmod(candidate, 0o600)  # the umask cannot widen it; a no-op beyond read-only on Windows
        except OSError:
            pass
        return candidate
    raise ConnectorError(f"could not choose a free name for a backup beside {path}; nothing was changed.")


def apply_config(rt, plan, manifest, moment, backup=True):
    """Keep the entry being replaced, then write. Returns the config record kept in the manifest.

    The backup is the replaced entry alone (plan.kept), never the whole file:
    a harness file can hold other credentials (another server's header, a
    client's own API key), and a copy of the file would put them on disk
    outside custody. Nothing is kept when nothing is replaced.

    A re-install (the entry is already this connector's) keeps the FIRST
    install's record and backup, because that backup is what uninstall must
    restore; it makes no second one of the connector's own entry."""
    record = {"path": str(plan.path), "kind": plan.kind, "created": plan.before is None,
              "replaced": plan.replaced, "createdContainer": plan.created_container, "backup": None}
    if HARNESSES[plan.harness]["config"] == "antigravity-json":
        record["fileBackup"] = None
        if plan.file_backup:
            # The exact bytes about to be replaced, beside the file, BEFORE it is written.
            with open(plan.path, "rb") as handle:
                original = handle.read()
            copy = _write_private_copy(plan.path.with_name(f"{plan.path.name}{BACKUP_INFIX}{_stamp(moment)}"),
                                       original)
            record["fileBackup"] = str(copy)
    if plan.kept is not None and backup:
        backup = state_dir(rt, manifest["name"]) / BACKUPS / f"{plan.path.name}.{_stamp(moment)}.entry.bak"
        _write_text(backup, plan.kept)
        record["backup"] = str(backup)
    _write_text(plan.path, plan.after)
    return record


def remove_config(rt, manifest, record, notes):
    """Undo the MCP entry: remove our entry; put back one install replaced."""
    path = Path(record["path"])
    name = manifest["name"]
    alias = manifest["alias"]
    current = _read_text(path)
    if current is None:
        notes.append(f"MCP entry: {path} is gone already; nothing to remove.")
        return True
    backup_text = _read_text(record["backup"]) if record.get("backup") else None
    if record.get("replaced") and backup_text is None:
        notes.append(f"MCP entry: the backup of the entry install replaced is missing; the entry is removed, "
                     "not restored.")
    if record["kind"] == "json":
        harness = manifest["harness"]
        container = _json_container(harness)
        if record.get("fileBackup"):
            notes.append(f"MCP entry: the copy of {path} install kept before changing it stays at "
                         f"{record['fileBackup']}; delete it when you no longer need it.")
        bom = current.startswith(BOM)
        try:
            data = json.loads(current[1:] if bom else current)
        except ValueError:
            notes.append(f"MCP entry: {path} is no longer plain JSON; remove the {alias!r} entry by hand.")
            return False
        servers = data.get(container) if isinstance(data, dict) else None
        if not isinstance(servers, dict) or entry_owner(harness, servers.get(alias)) != name:
            notes.append(f"MCP entry: {path} no longer holds this connector's {alias!r} entry; left as it is.")
            return True
        servers = dict(servers)
        previous = None
        if record.get("replaced") and backup_text is not None:
            try:
                previous = (json.loads(backup_text).get(container) or {}).get(alias)
            except (ValueError, AttributeError):
                previous = None
        if previous is not None:
            servers[alias] = previous
        else:
            servers.pop(alias, None)
        data = dict(data)
        if not servers and record.get("createdContainer"):
            data.pop(container, None)
        else:
            data[container] = servers
        if record.get("created") and not data:
            path.unlink()
            notes.append(f"MCP entry: removed {path}, which install had created.")
            return True
        _write_text(path, _dump_json(data, bom))
        notes.append(f"MCP entry: {'restored the earlier' if previous is not None else 'removed the'} {alias!r} "
                     f"entry in {path}.")
        return True
    if record["kind"] == "yaml":
        status, after_text, note = hermes_module.remove_hermes_yaml(
            current, manifest, record, backup_text=backup_text
        )
        notes.append(note)
        if status == "delete":
            path.unlink()
            return True
        if status == "write":
            _write_text(path, after_text)
            return True
        return status == "noop"
    lines = current.split("\n")
    try:
        blocks = managed_blocks(lines)
    except ConnectorError as error:
        notes.append(f"MCP entry: {error}")
        return False
    ours = blocks.get(name)
    if ours is None:
        notes.append(f"MCP entry: {path} no longer holds this connector's block; left as it is.")
        return True
    replacement = []
    if record.get("replaced") and backup_text is not None:
        old = backup_text.split("\n")
        try:
            section = unmanaged_section(old, alias, managed_blocks(old))
        except ConnectorError:
            section = None
        if section is not None:
            replacement = old[section[0]:section[1] + 1]
    begin, end = ours
    new_lines = lines[:begin] + replacement + lines[end + 1:]
    if not replacement and begin > 0 and not new_lines[begin - 1].strip():
        del new_lines[begin - 1]  # the blank line install put before the block
    after = "\n".join(new_lines)
    if record.get("created") and not after.strip():
        path.unlink()
        notes.append(f"MCP entry: removed {path}, which install had created.")
        return True
    _write_text(path, after if after.endswith("\n") else after + "\n")
    notes.append(f"MCP entry: {'restored the earlier' if replacement else 'removed the'} {alias!r} entry in {path}.")
    return True


def config_state(rt, manifest):
    record = manifest.get("config")
    if not record:
        return "not written"
    path = Path(record["path"])
    text = _read_text(path)
    if text is None:
        return f"missing ({path} is gone)"
    if record["kind"] == "json":
        try:
            data = json.loads(text[1:] if text.startswith(BOM) else text)
            entry = (data.get(_json_container(manifest["harness"])) or {}).get(manifest["alias"])
        except (ValueError, AttributeError):
            return f"unreadable ({path} is not plain JSON)"
        owned = entry_owner(manifest["harness"], entry) == manifest["name"]
        return f"present in {path}" if owned else f"missing from {path}"
    if record["kind"] == "yaml":
        return (f"present in {path}" if hermes_module.hermes_config_present(text, manifest["name"])
                else f"missing from {path}")
    try:
        present = manifest["name"] in managed_blocks(text.split("\n"))
    except ConnectorError:
        present = False
    return f"present in {path}" if present else f"missing from {path}"


# ── the connection skill (design section 3.3: install also runs it) ───────

def install_skill(rt, manifest, token, moment):
    import relayhall_connection_skill as skill

    harness = HARNESSES[manifest["harness"]]["skill"]
    if not harness:
        return None, None

    def api(method, path, data=None, timeout=30, exit_on_error=False, headers=None):
        status, parsed = board_json(rt, manifest["board"], method, path, token)
        if status != 200 or not isinstance(parsed, dict):
            return {"success": False, "status": status}
        return parsed

    try:
        identity = skill.resolve_registry_skill(api)
        credential_ref = f"the RelayHall connector's OS custody (`relayhall connector status --name {manifest['name']}`)"
        block = skill.render_block(manifest["alias"], mcp_url_for(manifest["board"]), credential_ref, identity)
        skill._refuse_secret("the rendered skill", block, [token])
        _label, variable, default_dir = skill.HARNESSES[harness]
        # The same location `connection-skill install` uses, but with the home
        # folder taken from this runtime rather than from the process.
        skills = Path((rt.environ.get(variable) if variable else None) or _home(rt) / default_dir) / "skills"
        target = skills / skill.LOCAL_SKILL / "SKILL.md"
        if target.is_symlink():
            raise skill.InstallError(f"{target} is a symbolic link")
        existing = _read_text(target)
        if existing is not None and not manifest.get("skill") and (
                prose_carries_credential(existing) or holds_token(existing, token)):
            # Its backup would be a copy of that credential outside custody (S2 review B1).
            same = holds_token(existing, token)
            return None, (f"connection skill not installed: {target} already carries a credential, so the "
                          "installer will not copy or rewrite it. "
                          + ("It is the SAME credential you are installing now: do NOT revoke it; remove it from "
                             "that file and re-run install." if same else
                             "Remove it from that file and re-run install."))
        content = skill.merge(existing, block)
    except (skill.InstallError, ConnectorError) as error:
        return None, f"connection skill not installed: {scrub(error, token)}"
    record = {"path": str(target), "created": existing is None, "backup": None}
    if existing == content:
        return record, None
    if existing is not None and not manifest.get("skill"):
        backup = state_dir(rt, manifest["name"]) / BACKUPS / f"SKILL.md.{_stamp(moment)}.bak"
        _write_text(backup, existing)
        record["backup"] = str(backup)
    _write_text(target, content)
    return record, None


def remove_skill(rt, record, notes):
    import relayhall_connection_skill as skill

    path = Path(record["path"])
    current = _read_text(path)
    if current is None:
        notes.append("connection skill: already gone.")
        return True
    if record.get("created"):
        path.unlink()
        try:
            path.parent.rmdir()
        except OSError:
            pass
        notes.append(f"connection skill: removed {path}, which install had created.")
        return True
    backup = _read_text(record["backup"]) if record.get("backup") else None
    if backup is None:
        notes.append(f"connection skill: {path} was there before install and was not changed; left as it is.")
        return True

    def block_of(text):
        lines = text.split("\n")
        begins = [i for i, line in enumerate(lines) if line.rstrip("\r").startswith(skill.BEGIN_PREFIX)]
        ends = [i for i, line in enumerate(lines) if line.rstrip("\r") == skill.END]
        if len(begins) == 1 and len(ends) == 1 and begins[0] < ends[0]:
            return lines, begins[0], ends[0]
        return lines, None, None

    lines, begin, end = block_of(current)
    old_lines, old_begin, old_end = block_of(backup)
    if begin is None:
        notes.append(f"connection skill: {path} no longer holds the managed block; left as it is.")
        return True
    replacement = old_lines[old_begin:old_end + 1] if old_begin is not None else []
    _write_text(path, "\n".join(lines[:begin] + replacement + lines[end + 1:]))
    notes.append(f"connection skill: restored the block {path} held before install.")
    return True


# ── the scheduled task (design section 3.4) ───────────────────────────────

def task_name(name):
    return TASK_PREFIX + validate_name(name)


def task_arguments(rt, name):
    return subprocess.list2cmdline([str(rt.script), "connector", "run", "--name", name])


# Slice S3: the task also repeats, so the collector reports every five minutes (the board calls a reading
# stale after fifteen). Each run is one bounded cycle (E463).
# Slice S5: with the ring enabled, `connector run` is the long-running daemon, and a harness run lives inside
# it for up to four hours, so Task Scheduler no longer stops the task (PT0S: no limit; it would end every run
# in flight). The one-cycle run keeps its fifteen-minute outer net in-process instead (ONESHOT_LIMIT_SECONDS),
# under the collector's own deadline and watchdog. IgnoreNew still keeps one instance; RestartOnFailure and the
# five-minute trigger start the daemon again after a crash.
TASK_REPEAT_INTERVAL = "PT5M"
TASK_EXECUTION_LIMIT = "PT0S"
ONESHOT_LIMIT_SECONDS = 15 * 60
SETTINGS_POLL_SECONDS = 15.0
EXIT_ONESHOT_WATCHDOG = 70
TASK_START_BOUNDARY = "2026-01-01T00:00:00"


def render_task_xml(name, user_id, command, arguments):
    """A per-user task at logon and every five minutes: least privilege, interactive token, restarted on failure."""
    values = {key: xml_escape(value) for key, value in
              {"name": name, "user": user_id, "command": command, "arguments": arguments}.items()}
    return f"""<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>RelayHall connector {values['name']}: written by `relayhall connector install`, removed by `relayhall connector uninstall`.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{values['user']}</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>{TASK_START_BOUNDARY}</StartBoundary>
      <Repetition>
        <Interval>{TASK_REPEAT_INTERVAL}</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{values['user']}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>{TASK_EXECUTION_LIMIT}</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{values['command']}</Command>
      <Arguments>{values['arguments']}</Arguments>
    </Exec>
  </Actions>
</Task>
"""


def task_create_argv(task, xml_path):
    return ["schtasks", "/Create", "/TN", task, "/XML", str(xml_path), "/F"]


def task_delete_argv(task):
    return ["schtasks", "/Delete", "/TN", task, "/F"]


def task_query_xml_argv(task):
    return ["schtasks", "/Query", "/TN", task, "/XML"]


def task_query_state_argv(task):
    return ["schtasks", "/Query", "/TN", task, "/FO", "CSV", "/NH", "/V"]


def launchd_label(name):
    return f"com.relayhall.connector.{validate_name(name)}"


def launchd_plist_path(rt, name):
    return _home(rt) / "Library" / "LaunchAgents" / f"{launchd_label(name)}.plist"


def render_launchd_plist(name, python_path, script_path, log_dir):
    label = launchd_label(name)
    payload = {
        "Label": label,
        "ProgramArguments": [str(python_path), str(script_path), "connector", "run", "--name", name],
        "RunAtLoad": True,
        "KeepAlive": {"SuccessfulExit": False},
        "ThrottleInterval": 60,
        "StandardOutPath": str(Path(log_dir) / "daemon.out.log"),
        "StandardErrorPath": str(Path(log_dir) / "daemon.err.log"),
    }
    return plistlib.dumps(payload, sort_keys=True).decode("utf-8")


def systemd_unit_name(name):
    return f"relayhall-connector-{validate_name(name)}.service"


def _xdg_config_home(rt):
    xdg = (rt.environ.get("XDG_CONFIG_HOME") or "").strip()
    if xdg:
        return Path(xdg)
    return _home(rt) / ".config"


def systemd_unit_path(rt, name):
    return _xdg_config_home(rt) / "systemd" / "user" / systemd_unit_name(name)


def render_systemd_unit(name, python_path, script_path):
    exec_cmd = " ".join([shlex.quote(str(python_path)), shlex.quote(str(script_path)), "connector", "run", "--name", name])
    return (
        "[Unit]\n"
        f"Description=RelayHall connector {validate_name(name)}\n"
        "After=network-online.target\n"
        "\n"
        "[Service]\n"
        "Type=simple\n"
        f"ExecStart={exec_cmd}\n"
        "Restart=on-failure\n"
        "RestartSec=30\n"
        "\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )


def check_systemd_linger(rt):
    """Return (enabled_or_unknown_bool, status_text) via loginctl or /var/lib/systemd/linger/<user>."""
    user = rt.posix_user()
    try:
        res = rt.run(["loginctl", "show-user", user, "-p", "Linger", "--value"])
        val = (res.stdout or "").strip().lower()
        if res.returncode == 0 and val in ("yes", "no"):
            return val == "yes", val
    except (OSError, subprocess.SubprocessError):
        pass
    linger_file = Path("/var/lib/systemd/linger") / user
    if linger_file.is_file():
        return True, "yes"
    return False, f"no (run: sudo loginctl enable-linger {user})"


def register_task(rt, name):
    plat = (rt.platform or sys.platform).lower()
    if plat == "darwin":
        label = launchd_label(name)
        plist_path = launchd_plist_path(rt, name)
        log_dir = state_dir(rt, name) / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        plist_path.parent.mkdir(parents=True, exist_ok=True)
        plist_path.write_text(
            render_launchd_plist(name, rt.python, rt.script, log_dir),
            encoding="utf-8",
        )
        domain_target = f"gui/{rt.posix_uid()}"
        rt.run(["launchctl", "bootout", f"{domain_target}/{label}"])
        result = rt.run(["launchctl", "bootstrap", domain_target, str(plist_path)])
        if result.returncode != 0:
            fallback = rt.run(["launchctl", "load", "-w", str(plist_path)])
            if fallback.returncode != 0:
                detail = (result.stderr or result.stdout or fallback.stderr or fallback.stdout or "").strip()[:300]
                raise ConnectorError(f"launchd refused the LaunchAgent {label!r}: {detail}")
        return {"kind": "launchd", "name": label, "plistPath": str(plist_path)}

    if plat.startswith("linux"):
        unit = systemd_unit_name(name)
        unit_path = systemd_unit_path(rt, name)
        unit_path.parent.mkdir(parents=True, exist_ok=True)
        unit_path.write_text(
            render_systemd_unit(name, rt.python, rt.script),
            encoding="utf-8",
        )
        reload_res = rt.run(["systemctl", "--user", "daemon-reload"])
        if reload_res.returncode != 0:
            raise ConnectorError(
                f"systemd --user daemon-reload failed for {unit!r}: "
                f"{(reload_res.stderr or reload_res.stdout or '').strip()[:300]}"
            )
        enable_res = rt.run(["systemctl", "--user", "enable", "--now", unit])
        if enable_res.returncode != 0:
            raise ConnectorError(
                f"systemd --user refused to enable {unit!r}: "
                f"{(enable_res.stderr or enable_res.stdout or '').strip()[:300]}"
            )
        linger_ok, linger_note = check_systemd_linger(rt)
        return {"kind": "systemd-user", "name": unit, "unitPath": str(unit_path), "linger": linger_ok, "lingerNote": linger_note}

    task = task_name(name)
    xml = render_task_xml(name, rt.windows_user(), rt.pythonw(), task_arguments(rt, name))
    xml_path = state_dir(rt, name) / "task.xml"
    xml_path.parent.mkdir(parents=True, exist_ok=True)
    with open(xml_path, "w", encoding="utf-16") as handle:
        handle.write(xml)
    try:
        result = rt.run(task_create_argv(task, xml_path))
    finally:
        try:
            xml_path.unlink()
        except FileNotFoundError:
            pass
    if result.returncode != 0:
        raise ConnectorError(f"Task Scheduler refused the per-user task {task!r}: "
                             f"{(result.stderr or result.stdout or '').strip()[:300]}")
    return {"name": task}


def task_is_ours(rt, record, name):
    kind = record.get("kind") or ("launchd" if (rt.platform or sys.platform) == "darwin"
                                  else "systemd-user" if str(rt.platform or sys.platform).startswith("linux")
                                  else "schtasks")
    if kind == "launchd":
        plist_path = Path(record.get("plistPath") or launchd_plist_path(rt, name))
        if not plist_path.is_file():
            return None
        try:
            text = plist_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None
        return f"<string>{name}</string>" in text and "<string>connector</string>" in text and "<string>run</string>" in text
    if kind == "systemd-user":
        unit_path = Path(record.get("unitPath") or systemd_unit_path(rt, name))
        if not unit_path.is_file():
            return None
        try:
            text = unit_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None
        return f"connector run --name {name}" in text
    result = rt.run(task_query_xml_argv(record["name"]))
    if result.returncode != 0:
        return None  # not registered
    return f"connector run --name {name}" in (result.stdout or "")


def task_state(rt, record):
    kind = record.get("kind") or ("launchd" if (rt.platform or sys.platform) == "darwin"
                                  else "systemd-user" if str(rt.platform or sys.platform).startswith("linux")
                                  else "schtasks")
    if kind == "launchd":
        label = record["name"]
        domain_target = f"gui/{rt.posix_uid()}/{label}"
        res = rt.run(["launchctl", "print", domain_target])
        if res.returncode != 0:
            res = rt.run(["launchctl", "list", label])
            if res.returncode != 0:
                plist_path = record.get("plistPath")
                return "plist present (not loaded)" if plist_path and Path(plist_path).is_file() else "not registered"
        out = (res.stdout or "").lower()
        return "loaded (running)" if "state = running" in out or '"pid"' in out else "loaded (launchd)"
    if kind == "systemd-user":
        unit = record["name"]
        active = rt.run(["systemctl", "--user", "is-active", unit])
        if active.returncode != 0 and not (active.stdout or "").strip():
            unit_path = record.get("unitPath")
            return "unit present (not loaded)" if unit_path and Path(unit_path).is_file() else "not registered"
        enabled = rt.run(["systemctl", "--user", "is-enabled", unit])
        act_str = (active.stdout or "").strip() or "inactive"
        en_str = (enabled.stdout or "").strip() or "unknown"
        _ok, linger_note = check_systemd_linger(rt)
        return f"{act_str}, {en_str}, linger={linger_note}"
    result = rt.run(task_query_state_argv(record["name"]))
    if result.returncode != 0:
        return "not registered"
    import csv
    rows = list(csv.reader((result.stdout or "").strip().splitlines()))
    row = rows[0] if rows else []
    status = row[3] if len(row) > 3 else "unknown"
    last = row[6] if len(row) > 6 else "unknown"
    return f"{status}, last result {last}"


def remove_task(rt, record, name, notes):
    kind = record.get("kind") or ("launchd" if (rt.platform or sys.platform) == "darwin"
                                  else "systemd-user" if str(rt.platform or sys.platform).startswith("linux")
                                  else "schtasks")
    ours = task_is_ours(rt, record, name)
    if ours is None:
        notes.append(f"task: {record['name']!r} is not registered; nothing to remove.")
        return True
    if not ours:
        notes.append(f"task: {record['name']!r} no longer runs this connector; left as it is.")
        return False
    if kind == "launchd":
        label = record["name"]
        plist_path = Path(record.get("plistPath") or launchd_plist_path(rt, name))
        boot = rt.run(["launchctl", "bootout", f"gui/{rt.posix_uid()}/{label}"])
        if boot.returncode != 0:
            rt.run(["launchctl", "unload", "-w", str(plist_path)])
        try:
            plist_path.unlink()
        except FileNotFoundError:
            pass
        notes.append(f"task: removed launchd agent {label!r}.")
        return True
    if kind == "systemd-user":
        unit = record["name"]
        unit_path = Path(record.get("unitPath") or systemd_unit_path(rt, name))
        dis = rt.run(["systemctl", "--user", "disable", "--now", unit])
        if dis.returncode != 0:
            notes.append(f"task: systemd --user could not disable {unit!r}: "
                         f"{(dis.stderr or dis.stdout or '').strip()[:300]}")
            return False
        try:
            unit_path.unlink()
        except FileNotFoundError:
            pass
        rt.run(["systemctl", "--user", "daemon-reload"])
        notes.append(f"task: removed systemd user unit {unit!r}.")
        return True
    result = rt.run(task_delete_argv(record["name"]))
    if result.returncode != 0:
        notes.append(f"task: Task Scheduler refused to delete {record['name']!r}: "
                     f"{(result.stderr or result.stdout or '').strip()[:300]}")
        return False
    notes.append(f"task: removed {record['name']!r}.")
    return True


def restart_task(rt, record, name):
    """Restart the connector's installed background service cleanly across OS service managers (RH-23)."""
    if not isinstance(record, dict) or not record.get("name"):
        return False, f"no background service registered for {name!r}; restart any running daemon manually"
    ours = task_is_ours(rt, record, name)
    if ours is None:
        return False, f"background service {record['name']!r} is not registered; restart any running daemon manually"
    if not ours:
        return False, f"background service {record['name']!r} targets another command; left untouched"

    kind = record.get("kind") or ("launchd" if (rt.platform or sys.platform) == "darwin"
                                  else "systemd-user" if str(rt.platform or sys.platform).startswith("linux")
                                  else "schtasks")
    if kind == "launchd":
        label = record["name"]
        domain_target = f"gui/{rt.posix_uid()}"
        kick = rt.run(["launchctl", "kickstart", "-k", f"{domain_target}/{label}"])
        if kick.returncode == 0:
            return True, f"restarted launchd agent {label!r}"
        plist_path = Path(record.get("plistPath") or launchd_plist_path(rt, name))
        rt.run(["launchctl", "bootout", f"{domain_target}/{label}"])
        boot = rt.run(["launchctl", "bootstrap", domain_target, str(plist_path)])
        if boot.returncode == 0:
            return True, f"restarted launchd agent {label!r}"
        fallback = rt.run(["launchctl", "load", "-w", str(plist_path)])
        if fallback.returncode == 0:
            return True, f"restarted launchd agent {label!r}"
        detail = (kick.stderr or kick.stdout or boot.stderr or boot.stdout or fallback.stderr or "").strip()[:300]
        return False, f"launchd failed to restart {label!r}: {detail}"

    if kind == "systemd-user":
        unit = record["name"]
        res = rt.run(["systemctl", "--user", "restart", unit])
        if res.returncode == 0:
            return True, f"restarted systemd user unit {unit!r}"
        detail = (res.stderr or res.stdout or "").strip()[:300]
        return False, f"systemd --user failed to restart {unit!r}: {detail}"

    tname = record["name"]
    rt.run(["schtasks", "/End", "/TN", tname])
    run_res = rt.run(["schtasks", "/Run", "/TN", tname])
    if run_res.returncode == 0:
        return True, f"restarted Task Scheduler task {tname!r}"
    detail = (run_res.stderr or run_res.stdout or "").strip()[:300]
    return False, f"Task Scheduler failed to restart {tname!r}: {detail}"


# ── removal of everything a manifest records ──────────────────────────────

def remove_telemetry(rt, manifest, notes):
    """Uninstall's part of `telemetry off`: the managed settings keys go, exactly as `off` removes them."""
    try:
        if manifest.get("harness") == "vscode":
            lines = relay_module.telemetry_off(manifest, rt.environ, _home(rt), lambda m: save_manifest(rt, m))
        else:
            lines, _kept = relay_module.remove_settings(manifest["telemetry"])
    except (relay_module.TelemetryRefusal, OSError) as error:
        notes.append(f"telemetry: {error if isinstance(error, relay_module.TelemetryRefusal) else type(error).__name__}")
        return False
    notes.extend("telemetry: " + line.strip() for line in lines)
    return not manifest.get("telemetryCleanup")


def remove_recorded(rt, manifest, notes):
    ok = True
    name = manifest["name"]
    if manifest.get("sessionHook"):
        ok = setup_module.remove_session_hook(
            manifest["sessionHook"], relay_module._load_settings, relay_module._write_settings, notes
        ) and ok
    if manifest.get("telemetry") or manifest.get("telemetryCleanup"):
        ok = remove_telemetry(rt, manifest, notes) and ok
    folder = state_dir(rt, name)
    if (manifest.get("reporting") or {}).get("collectorGenerated"):
        cfile = folder / collector_module.COLLECTOR_FILE
        if cfile.is_file():
            try:
                cfile.unlink()
                notes.append(f"collector: removed generated {cfile}.")
            except OSError:
                pass
    if (manifest.get("wake") or {}).get("ringGenerated"):
        rfile = folder / ring_module.RING_FILE
        if rfile.is_file():
            existing_ring = setup_module._read_json_file(rfile)
            if isinstance(existing_ring, dict) and not any(
                v == "run" for v in (existing_ring.get("kinds") or {}).values()
            ):
                try:
                    rfile.unlink()
                    notes.append(f"wake: removed generated {rfile}.")
                except OSError:
                    pass
    if manifest.get("task"):
        ok = remove_task(rt, manifest["task"], name, notes) and ok
    if manifest.get("config"):
        ok = remove_config(rt, manifest, manifest["config"], notes) and ok
    if manifest.get("skill"):
        ok = remove_skill(rt, manifest["skill"], notes) and ok
    if manifest.get("custody"):
        try:
            board_id = custody_board_id(manifest)
            removed = rt.custody().delete(name, board_id=board_id)
            if not removed and board_id is not None:
                removed = rt.custody().delete(name)
            notes.append("custody: removed the stored token." if removed else "custody: no stored token was left.")
        except CustodyError as error:
            notes.append(f"custody: {error}")
            ok = False
    if ok and manifest.get("bundleLayout") and manifest.get("boardId"):
        other_on_board = [
            other for other in installed_names(rt)
            if other != name and (load_manifest(rt, other) or {}).get("boardId") == manifest["boardId"]
        ]
        if not other_on_board:
            layout_module.remove_board_launcher(
                rt.client_root(), manifest["boardId"],
                platform_name=rt.platform, path_fn=rt.update_user_path,
            )
    if ok:
        folder = state_dir(rt, name)
        backups = folder / BACKUPS
        recorded = {p for p in ((manifest.get("config") or {}).get("backup"),
                                (manifest.get("skill") or {}).get("backup"),
                                (manifest.get("sessionHook") or {}).get("backup")) if p}
        for path in recorded:
            try:
                Path(path).unlink()
            except FileNotFoundError:
                pass
        # The collector's own runtime state (its last attempt, last readings, override cache, lock). The
        # person's collector.json and the append-only trust ledger stay: install did not write them.
        shutil.rmtree(folder / collector_module.RUNTIME_DIR, ignore_errors=True)
        for leftover in (folder / MANIFEST, folder / "run-state.json", folder / relay_module.STATE_FILE, folder / setup_module.CLIENT_STATE_RECORD):
            try:
                leftover.unlink()
            except FileNotFoundError:
                pass
        for directory in (backups, folder):
            try:
                directory.rmdir()
            except OSError:
                pass
        if folder.exists():
            notes.append(f"state: {folder} still holds files install did not write; left in place.")
        else:
            notes.append(f"state: removed {folder}.")
    else:
        notes.append("state: kept the local record, because something above was not removed; fix it and re-run "
                     "uninstall.")
    return ok


# ── verbs ─────────────────────────────────────────────────────────────────

def _predicted_bundle_paths(client_root, board_id, platform_name):
    current_dir = Path(client_root) / board_id / "current"
    win = (platform_name or "").lower().startswith("win")
    py = current_dir / "runtime" / ("python.exe" if win else "bin/python3")
    if not win and not py.exists():
        py = current_dir / "runtime" / "python3"
    pyw = current_dir / "runtime" / ("pythonw.exe" if win else py.relative_to(current_dir / "runtime"))
    script = current_dir / "relayhall-connector.pyz"
    return str(py), str(pyw), str(script)


def cmd_install(args, rt):
    harness = (args.harness or "").strip().lower()
    if harness not in HARNESSES:
        raise ConnectorError(f"--harness must be one of {', '.join(HARNESSES)}, got {args.harness!r}. "
                             "Nothing was changed.")
    board = validate_board(args.board)
    alias = validate_alias(args.alias)
    if args.name:
        validate_name(args.name)
    trust_root = getattr(args, "trust_root", None)
    if trust_root is not None and trust_root not in layout_module.TRUST_ROOTS:
        raise ConnectorError(f"--trust-root must be one of {', '.join(layout_module.TRUST_ROOTS)}; "
                             "Nothing was changed.")
    instance_fp = getattr(args, "instance_key", None)
    instance_public_key_arg = getattr(args, "instance_public_key", None)
    parsed_inst_pub = None
    if instance_public_key_arg:
        parsed_inst_pub = signing_module.parse_ed25519_public_key(instance_public_key_arg)
        inst_fp = signing_module.key_fingerprint(parsed_inst_pub)
        if instance_fp and not inst_fp.lower().startswith(instance_fp.lower()):
            raise ConnectorError("--instance-public-key does not match --instance-key fingerprint. Nothing was changed.")
        if not instance_fp:
            instance_fp = inst_fp
    board_alias = getattr(args, "board_alias", None)
    board_id = layout_module.board_id_for(board, instance_fp)
    existing_board_rec = layout_module._read_json(rt.client_root() / board_id / layout_module.BOARD_METADATA) or {}
    existing_trust = existing_board_rec.get("trustRoot")
    if not existing_trust and args.name:
        prev_named = load_manifest(rt, args.name)
        if prev_named and prev_named.get("board") == board:
            existing_trust = prev_named.get("trustRoot")
    if trust_root is not None and existing_trust and trust_root != existing_trust:
        raise ConnectorError(
            f"board {board} is already installed with trust root {existing_trust!r}; "
            "switching trust root requires uninstall / a new pairing. Nothing was changed."
        )
    resolved_trust = trust_root or existing_trust or "publisher"

    explicit_bundle = getattr(args, "bundle_dir", None) or rt.bundle_dir
    bundle_dir = layout_module.detect_bundle_dir(rt.script, explicit_bundle)
    if bundle_dir is not None:
        try:
            layout_module.verify_staged_bundle(bundle_dir)
            bundle_path = Path(bundle_dir)
            sig_path = bundle_path / "manifest.json.sig"
            pub_override = getattr(rt, "publisher_key_path", None)
            pub_key = None
            try:
                pub_key = signing_module.load_bundled_publisher_public_key(
                    bundle_path / "relayhall-connector.pyz",
                    override_path=pub_override,
                )
            except SigningError as error:
                if error.code != "PUBLISHER_KEY_UNCONFIGURED":
                    raise
            if sig_path.is_file() or pub_key is not None or parsed_inst_pub is not None:
                if not sig_path.is_file():
                    raise UpdateVerificationError(
                        "MANIFEST_SIGNATURE_MISSING",
                        f"bundle {bundle_path} is missing manifest.json.sig.",
                    )
                verified_manifest, _sig_env = update_module.verify_bundle_manifest_signature(
                    (bundle_path / "manifest.json").read_bytes(),
                    sig_path.read_bytes(),
                    trust_root=resolved_trust,
                    publisher_public_key=pub_key,
                    instance_public_key=parsed_inst_pub,
                )
                installed_bundle = layout_module.is_installed_app_dir(
                    bundle_path,
                    rt.client_root(),
                    manifest=verified_manifest,
                )
                update_module.verify_staged_files_against_manifest(
                    bundle_path,
                    verified_manifest,
                    allow_installed_runtime_ref=installed_bundle,
                )
        except (LayoutError, SigningError, UpdateVerificationError) as error:
            raise ConnectorError(f"{error} Nothing was changed.") from None

    custody = rt.custody()  # refuses on a platform without custody, before anything is asked
    if rt.environ.get("RELAYHALL_TOKEN"):
        say(rt, "Note: RELAYHALL_TOKEN is set in this shell. The connector never reads it.")

    migrate_mode = bool(getattr(args, "migrate", False))
    pair_stdin = bool(getattr(args, "pair_stdin", False))
    token_stdin = bool(getattr(args, "token_stdin", False))
    if pair_stdin and token_stdin:
        raise ConnectorError("Choose either --pair-stdin or --token-stdin, not both. Nothing was changed.")
    pairing_code = read_pairing_code(rt) if pair_stdin else None
    confirm_pairing_trust = pair_stdin and (bundle_dir is not None or trust_root is not None)
    initial_trust = resolved_trust
    if confirm_pairing_trust:
        confirm_install_trust(rt, board, initial_trust, assume_yes=getattr(args, "yes", False), from_terminal=True)

    migrating_from = None
    token = None
    if migrate_mode and args.name and not token_stdin and not pair_stdin:
        candidate_prev = load_manifest(rt, args.name)
        if candidate_prev and candidate_prev.get("board") == board and candidate_prev.get("harness") == harness:
            migrating_from = candidate_prev
            token = load_custody_token(rt, args.name, candidate_prev)
        else:
            token = read_token(args, rt)
    elif not pair_stdin:
        token = read_token(args, rt)

    status, _parsed = board_json(rt, board, "GET", "/health")
    if status is None or status >= 500:
        raise ConnectorError(f"the board at {board} is not healthy (GET /api/health answered HTTP {status}). "
                             "Nothing was changed.")
    if pair_stdin:
        token = exchange_pairing_code(rt, board, pairing_code, share_os_hostname=resolve_share_os_hostname(args))
    principal, scopes = whoami(rt, board, token)
    if principal.get("kind") != "service":
        raise ConnectorError(f"this token belongs to a {principal.get('kind')!r} principal, not a connector. Make the "
                             "connection with Connect your agent and use the token it shows. Nothing was changed.")
    name = args.name or str(principal.get("handle") or "")
    try:
        name = validate_name(name)
    except CustodyError:
        raise ConnectorError(f"the connector's board handle {name!r} is not a usable local name; give one with "
                             "--name. Nothing was changed.") from None
    mcp_probe(rt, board, token)

    previous = migrating_from or load_manifest(rt, name)
    if previous and (previous.get("board") != board or previous.get("harness") != harness):
        raise ConnectorError(f"connector {name!r} is already installed for {previous.get('harness')} on "
                             f"{previous.get('board')}; uninstall it first. Nothing was changed.")
    if previous and previous.get("alias", DEFAULT_ALIAS) != alias:
        # One connector, one entry: a second alias would be an entry uninstall does not know about.
        raise ConnectorError(f"connector {name!r} is already installed as the MCP server "
                             f"{previous.get('alias', DEFAULT_ALIAS)!r}; uninstall it first to change --alias. "
                             "Nothing was changed.")

    board_id = layout_module.board_id_for(board, instance_fp)
    prev_trust = (previous.get("trustRoot") if previous else None) or existing_trust
    if trust_root is not None and prev_trust and trust_root != prev_trust:
        raise ConnectorError(
            f"board {board} is already installed with trust root {prev_trust!r}; "
            "switching trust root requires uninstall / a new pairing. Nothing was changed."
        )
    resolved_trust = trust_root or prev_trust or "publisher"
    if confirm_pairing_trust and resolved_trust != initial_trust:
        raise ConnectorError("The installed trust root changed during pairing. Start again using the installed root.")
    if not confirm_pairing_trust and (bundle_dir is not None or trust_root is not None):
        confirm_install_trust(rt, board, resolved_trust, assume_yes=getattr(args, "yes", False))

    saved_python, saved_script, saved_pythonw = rt.python, rt.script, rt.pythonw
    layout_info = None
    if bundle_dir is not None:
        pred_py, pred_pyw, pred_script = _predicted_bundle_paths(rt.client_root(), board_id, rt.platform)
        rt.python = pred_py
        rt.script = Path(pred_script)
        rt.pythonw = lambda: pred_pyw
    try:
        plan = plan_config(rt, harness, alias, name, token)

        moment = rt.now()
        manifest = dict(previous or {})
        manifest.update({
            "version": 1, "name": name, "harness": harness, "board": board, "alias": alias,
            "boardId": board_id, "trustRoot": resolved_trust,
            "principal": {"id": principal.get("id"), "handle": principal.get("handle")},
            "installedAt": manifest.get("installedAt") or _iso(moment), "updatedAt": _iso(moment),
        })
        if instance_fp:
            manifest["instanceKeyFingerprint"] = instance_fp
        if bundle_dir is not None:
            layout_info = layout_module.stage_and_install_bundle(
                rt.client_root(), board, bundle_dir,
                instance_key=instance_fp,
                instance_public_key=instance_public_key_arg,
                trust_root=resolved_trust,
                board_alias=board_alias,
                platform_name=rt.platform,
                link_fn=rt.link_dir,
                path_fn=rt.update_user_path,
                now_iso=_iso(moment),
            )
            rt.python = layout_info["pythonPath"]
            rt.script = Path(layout_info["scriptPath"])
            pyw_final = layout_info["pythonwPath"]
            rt.pythonw = lambda: pyw_final
            manifest["bundleLayout"] = {
                "clientRoot": layout_info["clientRoot"],
                "boardDir": layout_info["boardDir"],
                "currentDir": layout_info["currentDir"],
                "runtimeDigest": layout_info["runtimeDigest"],
                "sourceDigest": layout_info["sourceDigest"],
                "alias": layout_info["alias"],
            }
            manifest["clientVersion"] = layout_info["installedVersion"]

        save_manifest(rt, manifest)
        try:
            custody.store(name, token, board_id=board_id)
            if custody.exists(name, board_id=None):
                custody.delete(name, board_id=None)
            manifest["custody"] = {"kind": custody.kind, "boardId": board_id}
            save_manifest(rt, manifest)
            if plan is not None and not plan.unchanged:
                first = (previous or {}).get("config")
                record = apply_config(rt, plan, manifest, moment, backup=not first)
                if first and record.get("fileBackup"):
                    # A re-install that changes the file keeps the first record (uninstall restores from it) and
                    # names the newest copy of the whole file, so no copy install made goes unrecorded.
                    first = dict(first, fileBackup=record["fileBackup"])
                manifest["config"] = first or record
                save_manifest(rt, manifest)
            elif plan is not None and not manifest.get("config"):
                manifest["config"] = {"path": str(plan.path), "kind": plan.kind, "created": False, "replaced": False,
                                      "createdContainer": False, "backup": None}
                save_manifest(rt, manifest)
            skill_record, skill_note = install_skill(rt, manifest, token, moment)
            if skill_record and not manifest.get("skill"):
                manifest["skill"] = skill_record
                save_manifest(rt, manifest)
            manifest["task"] = register_task(rt, name)
            save_manifest(rt, manifest)
            board_setup = setup_module.fetch_board_setup(board_json, rt, board, token)
            full_setup = (
                bundle_dir is not None
                or board_setup is not None
                or getattr(args, "reporting", None) is not None
                or getattr(args, "wake", None) is not None
                or bool(getattr(args, "workdir", None))
                or bool(getattr(args, "install_harness", False))
            )
            setup_notes = []
            if full_setup:
                folder = state_dir(rt, name)
                hook_rec, hook_note = setup_module.install_session_hook(
                    rt, manifest, token, moment,
                    home=_home(rt),
                    settings_path_fn=relay_module.settings_path,
                    load_settings_fn=relay_module._load_settings,
                    write_settings_fn=relay_module._write_settings,
                    backup_path=state_dir(rt, name) / BACKUPS / f"settings.json.{_stamp(moment)}.bak",
                    has_secret_fn=lambda raw, tok: prose_carries_credential(raw) or holds_token(raw, tok),
                )
                if hook_rec:
                    manifest["sessionHook"] = hook_rec
                    save_manifest(rt, manifest)
                elif hook_note:
                    setup_notes.append(hook_note)
                setup_notes.extend(setup_module.apply_reporting_setup(
                    rt, manifest, moment,
                    folder=state_dir(rt, name),
                    board_setup=board_setup,
                    requested_reporting=getattr(args, "reporting", None),
                    home=_home(rt),
                    save_manifest_fn=lambda m: save_manifest(rt, m),
                    relay_module=relay_module,
                    collector_module=collector_module,
                    iso_fn=_iso,
                ))
                ring_policy = None
                try:
                    ring_policy = ring_module.load_policy(folder)
                except ring_module.RingError:
                    ring_policy = None
                cli_probe = (
                    setup_module.install_harness_cli(harness, rt.environ, runner=ring_module.run_bounded, platform=rt.platform)
                    if getattr(args, "install_harness", False)
                    else setup_module.detect_harness_cli(harness, rt.environ, runner=ring_module.run_bounded)
                )
                if cli_probe.get("installed"):
                    setup_notes.append(f"harness cli: {cli_probe['cli']} ready ({cli_probe['binaryPath']}, isolated={cli_probe['isolated']})")
                elif getattr(args, "install_harness", False):
                    setup_notes.append(f"harness cli: {cli_probe.get('cli') or harness} install incomplete ({cli_probe.get('detail')})")
                isolated_probe = setup_module.check_isolated_harness_auth(harness, rt.environ, _home(rt), policy=ring_policy)
                if isolated_probe.get("authPath"):
                    setup_notes.append(
                        "isolated auth: ok (ready)" if isolated_probe.get("ok") else "isolated auth: missing (not ready)"
                    )

                workdirs_arg = getattr(args, "workdir", None) or []
                if workdirs_arg:
                    valid_ring = setup_module.build_valid_ring_policy(
                        harness,
                        ring_module=ring_module,
                        enabled=True,
                        unattended=True,
                        workdirs=workdirs_arg,
                        existing=ring_policy,
                        auth_file=isolated_probe["authPath"] if isolated_probe.get("ok") else None,
                        binary_path=cli_probe.get("binaryPath") if cli_probe.get("trusted") else None,
                        service_id=(board_setup or {}).get("serviceId") if isinstance(board_setup, dict) else None,
                    )
                    setup_module._write_json_atomic(folder / ring_module.RING_FILE, valid_ring)
                    ring_policy = valid_ring
                    manifest["wake"] = {"mode": "run", "ringGenerated": True}
                    save_manifest(rt, manifest)
                    setup_notes.append(f"wake: generated validated {ring_module.RING_FILE} with {len(valid_ring['workdirs'])} workdir(s)")
                else:
                    setup_notes.extend(setup_module.apply_wake_setup(
                        manifest,
                        folder=folder,
                        desired_wake=getattr(args, "wake", None) or "notify",
                        ring_module=ring_module,
                        save_manifest_fn=lambda m: save_manifest(rt, m),
                    ))
                    try:
                        ring_policy = ring_module.load_policy(folder)
                    except ring_module.RingError:
                        ring_policy = None
                live_models = setup_module.discover_live_models(
                    harness, rt.environ,
                    binary_override=(ring_policy.get(harness) or {}).get("binary") if isinstance(ring_policy, dict) and harness in ("antigravity", "hermes") else None,
                    runner=ring_module.run_bounded,
                )
                caps = setup_module.build_discovered_capabilities(live_models, harness=harness)
                cs_res = setup_module.send_client_state_report(
                    rt, name, manifest, token,
                    folder=state_dir(rt, name),
                    home=_home(rt),
                    board_json_fn=board_json,
                    config_state_fn=config_state,
                    settings_path_fn=relay_module.settings_path,
                    load_settings_fn=relay_module._load_settings,
                    identity_module=identity_module,
                    collector_module=collector_module,
                    ring_module=ring_module,
                    board_setup=board_setup,
                    discovered_capabilities=caps,
                    force=True,
                )
                if cs_res.get("ok"):
                    setup_notes.append("client state: reported to board (§7.1)")
                desc_res = setup_module.publish_connector_descriptor(
                    rt, name, manifest, token,
                    board_json_fn=board_json, board_setup=board_setup,
                    policy=ring_policy, runner=ring_module.run_bounded,
                    client_state_res=cs_res,
                )
                if desc_res.get("published"):
                    setup_notes.append(f"descriptor: published v{desc_res.get('version')} ({len(desc_res['models'])} live model(s))")
                elif desc_res.get("unchanged"):
                    setup_notes.append(f"descriptor: live model(s) already current ({len(desc_res['models'])})")
                elif not desc_res.get("skipped"):
                    setup_notes.append(f"descriptor: sync deferred ({desc_res.get('reason')}, HTTP {desc_res.get('status')})")
        except Exception as error:  # roll back what this run recorded, then report without the token
            notes = []
            if not previous:
                remove_recorded(rt, manifest, notes)
            reason = scrub(error, token)
            raise ConnectorError(f"install did not finish ({reason}). " +
                                 ("Everything it had written was removed: " + " ".join(notes) if notes
                                  else "The earlier installation is unchanged except where noted.")) from None

        label = HARNESSES[harness]["label"]
        say(rt, f"Installed RelayHall connector {name!r} for {label} on {board}.")
        say(rt, f"  principal  {principal.get('id')} ({principal.get('handle')})")
        say(rt, f"  custody    {custody.describe(name, board_id=board_id)}")
        if plan is None:
            say(rt, f"  mcp entry  not written: the installer does not edit {label}'s configuration yet. Add this "
                    "stdio server by hand (it holds no token):")
            say(rt, manual_entry(rt, harness, alias, name))
        else:
            say(rt, f"  mcp entry  {'unchanged' if plan.unchanged else 'written'}: {plan.path} ({alias!r} starts "
                    "the local proxy; no token in the file)")
            if plan.replaced:
                say(rt, f"             it replaced an earlier {alias!r} entry (it held no credential), kept in the "
                        "connector's folder; uninstall puts it back.")
            if not plan.unchanged and (manifest.get("config") or {}).get("fileBackup"):
                say(rt, f"  backup     {manifest['config']['fileBackup']}: the file as it was before this install "
                        "(owner-only where the platform allows; uninstall keeps it)")
            elif not plan.unchanged and plan.file_backup_refusal:
                safe_refusal = scrub(plan.file_backup_refusal, token)
                say(rt, f"  backup     no backup of {plan.path}: it holds a credential "
                        f"({safe_refusal}), and a copy would put that credential on disk a "
                        f"second time. Only the {alias!r} entry was changed; uninstall removes it again.")
            if not plan.unchanged and holds_token(plan.before, token):
                say(rt, f"WARNING: {plan.path} still holds the token you just installed, outside the {alias!r} entry. "
                        "It is the SAME credential the connector now keeps, so do NOT revoke it; remove it from that "
                        "file so the token lives only in custody.")
        if manifest.get("skill"):
            say(rt, f"  skill      {manifest['skill']['path']}")
        elif skill_note:
            say(rt, f"  skill      {skill_note}")
        say(rt, f"  task       {manifest['task']['name']!r} runs the connector at sign-in (per user, no administrator)")
        if manifest["task"].get("kind") == "systemd-user" and manifest["task"].get("linger") is False:
            say(rt, f"  warning    systemd user linger is disabled; run `sudo loginctl enable-linger {rt.posix_user()}` so background runs survive logout.")
        if manifest.get("sessionHook"):
            say(rt, f"  hook       {manifest['sessionHook']['settingsPath']} (SessionStart)")
        for s_note in setup_notes:
            say(rt, f"  {s_note}")
        missing = missing_harness_scopes(scopes)
        if missing:
            say(rt, f"WARNING: this token lacks {', '.join(missing)} of the harness set; `relayhall connector check` "
                    "will fail until it is widened on the Credentials page.")
        if layout_info is not None:
            say(rt, f"  client     {layout_info['installedVersion']} ({layout_info['currentDir']})")
            say(rt, f"  trust root {layout_info['trustRoot']}"
                + (f" (instance fingerprint {instance_fp[:16]}; screen label only, §6.6)" if instance_fp else ""))
            if layout_info["trustRoot"] == "instance":
                say(rt, "             this board signs its own client code; the RelayHall publisher has not checked it.")
            say(rt, f"  launcher   {layout_info['launcherPath']} ({'default relayhall' if layout_info['defaultClaimed'] else 'board launcher; plain relayhall unchanged'})")
            say(rt, f"  {layout_module.MULTI_BOARD_BOUNDARY_NOTICE}")
        if rt.environ.get("RELAYHALL_TOKEN"):
            say(rt, "RELAYHALL_TOKEN is set in this shell, and the connector does not need it. Once `connector check` "
                    "passes, remove it from your persistent user environment as well (for example, in PowerShell: "
                    "[Environment]::SetEnvironmentVariable('RELAYHALL_TOKEN', $null, 'User')), so the token is held "
                    "only in custody.")
        say(rt, f"Restart {label} so it starts the proxy, then run `relayhall connector check --name {name}`.")
        return 0
    finally:
        rt.python, rt.script, rt.pythonw = saved_python, saved_script, saved_pythonw


def mcp_round_trip(rt, name, expected_id):
    """initialize + tools/call relayhall_principal_whoami through the real proxy process."""
    import queue

    writer, reader, close = rt.spawn_mcp(name)
    replies = queue.Queue()

    def read():
        try:
            for raw in iter(reader.readline, b""):
                try:
                    message = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(message, dict):
                    replies.put(message)
        except (OSError, ValueError):
            pass

    def wait_for(message_id, seconds):
        deadline = datetime.datetime.now().timestamp() + seconds
        while True:
            remaining = deadline - datetime.datetime.now().timestamp()
            if remaining <= 0:
                return None
            try:
                message = replies.get(timeout=remaining)
            except queue.Empty:
                return None
            if message.get("id") == message_id:
                return message

    def send(message):
        writer.write((json.dumps(message) + "\n").encode())
        writer.flush()

    threading.Thread(target=read, daemon=True).start()
    reply = None
    try:
        send({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "relayhall-connector-check", "version": rt.installed_identity()["version"]}}})
        initialized = wait_for(1, 30)
        if initialized is None or "error" in initialized:
            detail = (initialized or {}).get("error", {}).get("message") if initialized else "no reply to initialize"
            return False, inert_error(detail)[:200]
        send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        send({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
              "params": {"name": "relayhall_principal_whoami", "arguments": {}}})
        reply = wait_for(2, 60)
    except OSError as error:
        return False, f"the proxy could not be started or reached ({type(error).__name__})"
    finally:
        close()
    if not reply:
        return False, "no reply from the proxy"
    if "error" in reply:
        return False, inert_error((reply.get("error") or {}).get("message"))[:200]
    text = json.dumps(reply.get("result"))
    if expected_id and expected_id not in text:
        return False, "the proxy answered as a different principal"
    return True, "relayhall_principal_whoami answered through the proxy"


def cmd_check(args, rt):
    name = resolve_name(rt, args.name)
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    results = []

    def record(label, ok, detail):
        results.append(ok)
        say(rt, f"  {'ok  ' if ok else 'FAIL'}  {label}: {inert_error(detail)}")  # detail may quote the board

    say(rt, f"Checking RelayHall connector {name!r} ({manifest['harness']}, {manifest['board']})")
    token = None
    try:
        token = load_custody_token(rt, name, manifest)
        record("custody", True, rt.custody().label)
    except CustodyError as error:
        record("custody", False, str(error))
    board = manifest["board"]
    try:
        status, _parsed = board_json(rt, board, "GET", "/health")
        record("board", status is not None and status < 500,
               f"reachable over {urllib.parse.urlsplit(board).scheme.upper()} (GET /api/health: HTTP {status})")
    except ConnectorError as error:
        record("board", False, str(error))
    if token:
        try:
            principal, scopes = whoami(rt, board, token)
            same = principal.get("id") == (manifest.get("principal") or {}).get("id")
            record("whoami", same, f"{principal.get('id')} ({principal.get('handle')})"
                   + ("" if same else "; NOT the principal install recorded"))
            missing = missing_harness_scopes(scopes)
            record("scopes", not missing, "the harness set" if not missing else
                   f"missing {', '.join(missing)}; widen the credential on the Credentials page")
        except ConnectorError as error:
            safe_err = scrub(error, token)
            record("whoami", False, safe_err)
        ok, detail = mcp_round_trip(rt, name, (manifest.get("principal") or {}).get("id"))
        safe_detail = scrub(detail, token)
        record("mcp proxy", ok, safe_detail)
    say(rt, f"  info  mcp entry: {config_state(rt, manifest)}")
    if manifest.get("task"):
        say(rt, f"  info  task: {manifest['task']['name']!r}: {task_state(rt, manifest['task'])}")
    if token:
        check_collector(rt, name, manifest, record)
        check_ring(rt, name, manifest, record, token)
    if manifest.get("telemetry") or (manifest.get("relay") or {}).get("enabled"):
        say(rt, f"  info  telemetry: {telemetry_line(manifest, state_dir(rt, name))}")
    skew_warning = detect_live_daemon_skew(rt, name, manifest)
    if skew_warning:
        say(rt, f"  WARN  version skew: {skew_warning}")
    board_setup = setup_module.fetch_board_setup(board_json, rt, board, token) if token else None
    state_payload = setup_module.build_state_payload(
        rt, name, manifest,
        folder=state_dir(rt, name),
        home=_home(rt),
        config_state_fn=config_state,
        settings_path_fn=relay_module.settings_path,
        load_settings_fn=relay_module._load_settings,
        identity_module=identity_module,
        collector_module=collector_module,
        ring_module=ring_module,
        board_setup=board_setup,
    )
    for row_text in setup_module.format_readiness_lines(
        rt, name, manifest, state_payload,
        folder=state_dir(rt, name),
        task_state_fn=task_state,
        ring_module=ring_module,
    ):
        say(rt, row_text)
    if board_setup is None:
        say(rt, "  info  not checked in this version: service descriptor")
    passed = all(results)
    say(rt, "All checks passed." if passed else "Some checks failed.")
    return 0 if passed else EXIT_FAILED


def wake_status(rt, board, token, seconds=10.0):
    """Design 3.4 step 4: open the wake socket, read the board's wake.status frame, close. Sends nothing."""
    url = ring_module.socket_url(board, "/api/events/ws?wake=2")
    try:
        sock = rt.ws_connect(url, {"Authorization": f"Bearer {token}"}, 30.0)
    except ring_module.WebSocketError as error:
        return False, f"the wake socket was refused ({error.code}{', HTTP ' + str(error.status) if error.status else ''})"
    try:
        deadline = datetime.datetime.now().timestamp() + seconds
        while True:
            remaining = deadline - datetime.datetime.now().timestamp()
            if remaining <= 0:
                return False, "no wake.status frame arrived"
            text = sock.recv(remaining)
            if text is None:
                continue
            try:
                frame = json.loads(text)
            except ValueError:
                continue
            if isinstance(frame, dict) and frame.get("type") == "wake.status":
                if frame.get("enabled") is True:
                    return True, "wake=2 enabled (one published connector)"
                reason = frame.get("reason")
                return False, f"wake disabled: {reason if isinstance(reason, str) else 'no reason given'}"
    except ring_module.WebSocketError as error:
        return False, f"the wake socket closed ({error.code}, close code {sock.close_code})"
    finally:
        sock.close()


def check_ring(rt, name, manifest, record, token):
    """The ring (slice S5): its policy file, the task's limit, and the wake status frame."""
    try:
        policy = ring_module.load_policy(state_dir(rt, name))
    except ring_module.RingError as error:
        record("ring policy", False, f"{ring_module.RING_FILE} is not valid ({error.board_code}); the daemon runs "
                                     "nothing until it is")
        return
    if policy is None:
        say(rt, f"  info  ring: not configured ({ring_module.RING_FILE} in {state_dir(rt, name)}); "
                "see docs/connector-onboarding.md")
    else:
        runs = policy["kinds"]
        record("ring policy", True, f"{'enabled' if policy['enabled'] else 'disabled'}; implement {runs['implement']}, "
                                    f"verify {runs['verify']}, stuck {runs['stuck']}; at most "
                                    f"{policy['maxConcurrentRuns']} run(s), {len(policy['workdirs'])} working folder(s)")
        if policy["enabled"] and manifest.get("task"):
            task_rec = manifest["task"]
            kind = task_rec.get("kind") or ("schtasks" if (rt.platform or sys.platform) == "win32" else "posix")
            if kind == "schtasks":
                result = rt.run(task_query_xml_argv(task_rec["name"]))
                text = result.stdout or ""
                limited = result.returncode == 0 and f"<ExecutionTimeLimit>{TASK_EXECUTION_LIMIT}</ExecutionTimeLimit>" \
                    not in text
                record("ring task", not limited, "the task lets the daemon run" if not limited else
                       "the registered task still stops the connector after 15 minutes; re-run `relayhall connector "
                       "install` once to register it again")
            else:
                ours = task_is_ours(rt, task_rec, name)
                record("ring task", bool(ours), "the background service targets this connector" if ours else
                       "the background service unit/plist is missing or targets another command; re-run "
                       "`relayhall connector install`")
    ok, detail = wake_status(rt, manifest["board"], token)
    record("wake", ok, detail)


def check_collector(rt, name, manifest, record):
    """Design 3.4 steps 5 and 6: a trust check of the harness binary and a quota dry read (posts nothing)."""
    if not (state_dir(rt, name) / collector_module.COLLECTOR_FILE).is_file():
        say(rt, "  info  usage quotas: the collector is not configured "
                f"({collector_module.COLLECTOR_FILE} in {state_dir(rt, name)}); see docs/connector-onboarding.md")
        return
    result = rt.collector(name, manifest).run("check")
    state = result.get("trust") or {}
    if state.get("status") == "accepted":
        record("harness binary trust", True, f"{state.get('product')} {state.get('version')} by verified publisher "
                                             f"{state.get('publisher')}")
    elif state.get("status") == "refused":
        record("harness binary trust", False, f"refused: {state.get('code')}")
    regs = result.get("registrations") or []
    failed = sorted({r.get("failureCode") for r in regs if r.get("result") != "ok"})
    if result.get("failureCode"):
        failed = [result["failureCode"]] + failed
    record("quota dry read", not failed and result.get("status") == "checked",
           f"{sum(1 for r in regs if r.get('result') == 'ok')}/{len(regs)} accounts read"
           + (f"; {', '.join(str(code) for code in failed)}" if failed else ""))


def cmd_collect(args, rt):
    name = resolve_name(rt, args.name)
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    collector = rt.collector(name, manifest)
    result = collector.run("check" if args.check else "once")
    say(rt, f"relayhall connector collect {name}: {collector_module.summary(result)}")
    for entry in result.get("registrations") or []:
        detail = entry.get("failureCode") or entry.get("outcome") or entry.get("phase") or ""
        say(rt, f"  {entry.get('registrationId')}: {entry.get('result')} {detail}".rstrip())
    return collector.exit_code(result)


def cmd_status(args, rt):
    names = [validate_name(args.name)] if args.name else installed_names(rt)
    if not names:
        say(rt, "No RelayHall connector is installed for this user.")
        return 0
    for name in names:
        manifest = load_manifest(rt, name)
        if not manifest:
            say(rt, f"connector  {name}: not installed")
            continue
        principal = manifest.get("principal") or {}
        board_id = custody_board_id(manifest)
        ident = rt.installed_identity()
        try:
            custody = rt.custody()
            present = custody.exists(name, board_id=board_id) or (bool(board_id) and custody.exists(name))
            held = ("present" if present else "missing") + f" ({custody.label})"
        except CustodyError as error:
            held = f"unavailable ({error})"
        say(rt, f"connector  {name}")
        say(rt, f"  harness    {manifest.get('harness')}")
        say(rt, f"  board      {manifest.get('board')}")
        if board_id:
            trust_val = manifest.get("trustRoot", "publisher")
            trust_note = " (client signed by this instance, not by the RelayHall publisher)" if trust_val == "instance" else ""
            say(rt, f"  boardId    {board_id} (trust={trust_val}{trust_note})")
        if manifest.get("bundleLayout"):
            bl = manifest["bundleLayout"]
            say(rt, f"  client     {manifest.get('clientVersion') or ident['version']} ({bl.get('currentDir')})")
        elif ident.get("sourceDigest"):
            say(rt, f"  client     {ident['version']} (sourceDigest={ident['sourceDigest'][:16]})")
        else:
            say(rt, f"  client     {ident['version']}")
        say(rt, f"  principal  {principal.get('id')} ({principal.get('handle')})")
        say(rt, f"  custody    {held}")
        say(rt, f"  mcp entry  {manifest.get('alias')}: {config_state(rt, manifest)}")
        say(rt, f"  skill      {(manifest.get('skill') or {}).get('path') or 'not installed'}")
        if manifest.get("task"):
            say(rt, f"  task       {manifest['task']['name']!r}: {task_state(rt, manifest['task'])}")
        else:
            say(rt, "  task       not registered")
        folder = state_dir(rt, name)
        if (folder / collector_module.COLLECTOR_FILE).is_file():
            last = collector_module._read_json(folder / collector_module.RUNTIME_DIR / "last-attempt.json")
            say(rt, f"  collector  {collector_module.summary(last) + ' at ' + str(last.get('finishedAt')) if last else 'configured, not run yet'}")
        else:
            local_state = collector_module._read_json(folder / collector_module.RUNTIME_DIR / local_quotas_module.LOCAL_STATE_FILE)
            if isinstance(local_state, dict) and local_state.get("status"):
                src = ", ".join(local_state.get("sources") or []) or "local"
                err = f" ({local_state['errorCode']})" if local_state.get("errorCode") else ""
                say(rt, f"  collector  local quotas ({src}): {local_state['status']}{err} at {local_state.get('checkedAt')}")
            else:
                declared = collector_module._read_json(folder / collector_module.RUNTIME_DIR
                                                       / collector_module.NOT_CONFIGURED_RECORD) or {}
                when = declared.get("at") if declared.get("result") == "declared" else None
                say(rt, "  collector  not configured" + (f" (quota not collected, declared to the board at {when})"
                                                         if isinstance(when, str) else ""))
        say(rt, f"  ring       {ring_status(folder)}")
        say(rt, f"  telemetry  {telemetry_line(manifest, folder)}")
    boards = layout_module.list_boards(rt.client_root()) if rt.client_dir is not None or (rt.environ.get("LOCALAPPDATA") or not str(rt.platform).lower().startswith("win")) else []
    if len(boards) > 1 or any((load_manifest(rt, n) or {}).get("bundleLayout") for n in names):
        say(rt, f"  {layout_module.MULTI_BOARD_BOUNDARY_NOTICE}")
    return 0


def telemetry_line(manifest, folder):
    """One line from local state: the export switch and the relay. No network."""
    relay = manifest.get("relay") if isinstance(manifest.get("relay"), dict) else {}
    if not manifest.get("telemetry") and not relay.get("enabled"):
        return "off"
    state = relay_module.state_line(folder) if relay.get("enabled") else "relay disabled"
    return f"{'on' if manifest.get('telemetry') else 'relay only'}; {state}"


def ring_status(folder):
    """One line from local state: policy, pending and active runs, the last run's outcome. No network."""
    try:
        policy = ring_module.load_policy(folder)
    except ring_module.RingError as error:
        return f"policy invalid ({error.board_code})"
    if policy is None:
        return "not configured"
    state = ring_module.RingState(folder)
    last = state.runs[-1] if state.runs else None
    text = (f"{'enabled' if policy['enabled'] else 'disabled'}; {len(state.active)} run(s) active, "
            f"{len(state.pending)} pending, {len(state.revocations)} revocation(s) to retry")
    if last:
        text += f"; last run {str(last.get('runId'))[:8]} {last.get('code') or 'exited cleanly'}"
    return text


def cmd_uninstall(args, rt):
    name = resolve_name(rt, args.name)
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed; nothing was changed.")
    rt.custody()  # refuses on a platform without custody
    notes = []
    ok = remove_recorded(rt, manifest, notes)
    for note in notes:
        say(rt, f"  {note}")
    say(rt, f"Uninstalled RelayHall connector {name!r}." if ok else
        f"Connector {name!r} was only partly uninstalled; see above.")
    return 0 if ok else EXIT_FAILED


def cmd_mcp_run(args, rt):
    """A harness run's proxy (slice S5): the run folder's Agent credential, never the connector's token."""
    try:
        record = ring_module.check_run_folder(args.run)
        board = validate_board(record["board"])
        agent_secret = ring_module.load_run_credential(args.run, record["runId"])
    except ring_module.RingError as error:
        raise ConnectorError(f"the run folder cannot serve a proxy ({error.code}).") from None
    # TRM Shepherd execution delta v2 section 3.5: a Shepherd run's proxy exposes only the Shepherd tools.
    allowed = ring_module.SHEPHERD_TOOLS if record.get("kind") in ring_module.SHEPHERD_RUN_KINDS else None
    ready_file = Path(args.run) / "mcp-ready.json"
    proxy = McpProxy(agent_secret, mcp_url_for(board), stdout=rt.stdout_binary(), stderr=rt.stderr,
                     opener=rt.opener_for(board), allowed_tools=allowed, ready_file=ready_file)
    return proxy.serve(rt.stdin_binary())


def cmd_mcp(args, rt):
    if getattr(args, "run", None):
        return cmd_mcp_run(args, rt)
    if not args.name:
        raise ConnectorError("--name is required (or --run, for a harness run's proxy).")
    name = validate_name(args.name)
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    token = load_custody_token(rt, name, manifest)
    proxy = McpProxy(token, mcp_url_for(manifest["board"]), stdout=rt.stdout_binary(), stderr=rt.stderr,
                     opener=rt.opener_for(manifest["board"]))
    return proxy.serve(rt.stdin_binary())


def _run_state(rt, name, moment, result):
    _write_text(state_dir(rt, name) / "run-state.json",
                json.dumps({"lastRunAt": _iso(moment), "result": result}, indent=2) + "\n")
    print(f"relayhall connector run {name}: {inert_error(result)}", file=rt.stderr)


def cmd_run(args, rt):
    name = validate_name(args.name)
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    moment = rt.now()
    note = ""
    try:
        policy = ring_module.load_policy(state_dir(rt, name))
    except ring_module.RingError as error:
        policy, note = None, f"; ring policy invalid ({error.board_code}), ring not started"
    try:
        relay = relay_module.relay_settings(manifest)
    except relay_module.RelayError as error:
        relay, note = None, note + f"; relay settings invalid ({error.code}), relay not started"
    ring_on = policy is not None and policy["enabled"]
    if ring_on or relay is not None:
        # The long-running daemon: the ring, the relay (telemetry design S-B), or both in one process.
        return run_ring(rt, name, manifest, policy if ring_on else None, moment, relay)
    # One bounded cycle. The fifteen-minute outer net the task's execution limit used to give (E463) is kept
    # in-process: past it, the process ends, and the OS releases its locks and ends its owned children.
    watchdog = threading.Timer(ONESHOT_LIMIT_SECONDS, rt.hard_exit, args=(EXIT_ONESHOT_WATCHDOG,))
    watchdog.daemon = True
    watchdog.start()
    try:
        try:
            rt.custody().load(name)
            result, code = "custody ok", 0
        except CustodyError as error:
            result, code = f"custody failed: {error}", EXIT_FAILED
        if code == 0:
            if (state_dir(rt, name) / collector_module.COLLECTOR_FILE).is_file():
                collector = rt.collector(name, manifest)
                outcome = collector.run("once")
                result += "; " + collector_module.summary(outcome)
                # Another cycle already running (a person's `collect --once`) is not this run's failure.
                code = 0 if outcome.get("status") == "busy" else collector.exit_code(outcome)
            elif manifest.get("harness") in collector_module.SOURCES:
                local_res = local_quotas_module.collect_local_quotas(
                    manifest,
                    state_dir(rt, name),
                    lambda: load_custody_token(rt, name, manifest),
                    environ=rt.environ,
                    home=_home(rt),
                    opener=rt.opener_for(manifest["board"]),
                    wall=rt.now,
                )
                if local_res.get("status") == "no-source":
                    result += "; collector not configured"
                    declared = rt.declare_not_configured(name, manifest)
                    if declared in ("declared", "already"):
                        result += " (quota not collected, declared to the board)"
                    elif declared != "no-quota-source":
                        result += f" (not declared to the board: {declared})"
                else:
                    result += f"; {local_res.get('outcome')}"
                    if local_res.get("status") in ("refused", "failed"):
                        code = EXIT_FAILED
            else:
                result += "; collector not configured"
        _run_state(rt, name, moment, result + note)
        return code
    finally:
        watchdog.cancel()


def run_ring(rt, name, manifest, policy, moment, relay=None):
    """The daemon (slice S5): one instance per connector, until it is stopped or fails. It serves the ring when
    `policy` is given and the loopback relay when `relay` is (telemetry design S-B: the same lock, the same task)."""
    try:
        daemon_token = load_custody_token(rt, name, manifest)
    except CustodyError as error:
        _run_state(rt, name, moment, f"custody failed: {error}")
        return EXIT_FAILED
    try:
        harness_name = manifest.get("harness")
        live_models = setup_module.discover_live_models(
            harness_name, rt.environ,
            binary_override=(policy.get(harness_name) or {}).get("binary") if isinstance(policy, dict) and harness_name in ("antigravity", "hermes") else None,
            runner=ring_module.run_bounded,
        )
        caps = setup_module.build_discovered_capabilities(live_models, harness=harness_name)
        cs_res = setup_module.send_client_state_report(
            rt, name, manifest, daemon_token,
            folder=state_dir(rt, name), home=_home(rt), board_json_fn=board_json,
            config_state_fn=config_state, settings_path_fn=relay_module.settings_path,
            load_settings_fn=relay_module._load_settings, identity_module=identity_module,
            collector_module=collector_module, ring_module=ring_module,
            discovered_capabilities=caps, force=True,
        )
        setup_module.publish_connector_descriptor(
            rt, name, manifest, daemon_token,
            board_json_fn=board_json, policy=policy, runner=ring_module.run_bounded,
            client_state_res=cs_res,
        )
    except Exception:
        pass
    try:
        with collector_module.exclusive(state_dir(rt, name) / ring_module.STATE_DIR / "ring.lock"):
            started_client = daemon_client_state(rt, name)
            runtime_file = daemon_runtime_path(rt, name)
            ident = rt.installed_identity()
            _write_text(runtime_file, json.dumps({
                "pid": os.getpid(),
                "version": started_client[0] or ident.get("version"),
                "sourceDigest": started_client[1] or ident.get("sourceDigest"),
                "currentTarget": started_client[2],
                "startedAt": _iso(moment),
            }, indent=2) + "\n")
            server, relay_note = start_relay(rt, name, manifest, relay)
            watch = SettingsWatch(rt, name, daemon_settings_shape(policy, relay), started_client=started_client)
            try:
                if policy is None:
                    return serve_relay_only(rt, name, manifest, moment, server, relay_note, watch)
                _run_state(rt, name, moment, "ring started" + relay_note)
                ring = rt.ring(name, manifest, policy)
                watch.follow(ring.stop, getattr(ring, "idle", lambda: True))
                try:
                    code = ring.serve()
                    _run_state(rt, name, rt.now(), "ring stopped" + watch.note())
                    return code
                except ring_module.RingError as error:
                    ring.stop()
                    _run_state(rt, name, rt.now(), f"ring stopped: {error.code}")
                    return EXIT_FAILED
            finally:
                watch.close()
                if server is not None:
                    server.stop()
                try:
                    runtime_file.unlink()
                except FileNotFoundError:
                    pass
    except collector_module.Refusal as refusal:
        if refusal.code == "ALREADY_RUNNING":
            _run_state(rt, name, moment, "ring already running")
            return collector_module.EXIT_BUSY
        raise


def start_relay(rt, name, manifest, relay):
    """(the started relay or None, a note for the run state). A port in use never moves the relay: the harness
    setting names the port, so it records RELAY_PORT_IN_USE and the ring (if any) still runs."""
    if relay is None:
        return None, ""
    try:
        server = rt.relay(name, manifest, relay).start()
    except relay_module.RelayError as error:
        return None, f"; relay not started ({error.code})"
    except CustodyError as error:
        return None, f"; relay not started (custody failed: {error})"
    return server, f"; relay on 127.0.0.1:{relay['port']}"


def serve_relay_only(rt, name, manifest, moment, server, relay_note, watch):
    if server is None:
        _run_state(rt, name, moment, "relay stopped" + relay_note)
        return EXIT_FAILED
    _run_state(rt, name, moment, "relay started" + relay_note)
    daemon = rt.relay_daemon(name, manifest, server)
    watch.follow(daemon.stop)
    code = daemon.serve()
    _run_state(rt, name, rt.now(), "relay stopped" + watch.note())
    return code


def daemon_settings_shape(policy, relay):
    """Settings that require daemon turnover. Per-consent secrets are checked by the running relay."""
    ring_enabled = policy is not None and bool(policy["enabled"])
    relay_shape = (relay["port"], relay.get("allSignals", False)) if relay else None
    return ring_enabled, relay_shape


def daemon_shape(rt, name):
    """Reload the normalized settings for the daemon. Invalid records count as off."""
    try:
        policy = ring_module.load_policy(state_dir(rt, name))
    except ring_module.RingError:
        policy = None
    try:
        relay = relay_module.relay_settings(load_manifest(rt, name))
    except (relay_module.RelayError, ConnectorError):
        relay = None
    return daemon_settings_shape(policy, relay)


def daemon_runtime_path(rt, name):
    return state_dir(rt, name) / ring_module.STATE_DIR / "daemon-runtime.json"


def daemon_client_state(rt, name):
    """On-disk client bundle version, sourceDigest, and `current` link target for skew/update checks (RH-23)."""
    m = load_manifest(rt, name) or {}
    layout_rec = m.get("bundleLayout") if isinstance(m.get("bundleLayout"), dict) else {}
    version = m.get("clientVersion")
    digest = layout_rec.get("sourceDigest")
    board_dir = layout_rec.get("boardDir")
    if not board_dir and m.get("board"):
        try:
            board_dir = str(rt.client_root() / layout_module.board_dir_name(m["board"]))
        except Exception:
            board_dir = None
    current_target = None
    if board_dir:
        bpath = Path(str(board_dir))
        cur_link = bpath / "current"
        try:
            if cur_link.exists():
                current_target = os.path.realpath(cur_link)
        except OSError:
            current_target = None
        board_meta = layout_module._read_json(bpath / layout_module.BOARD_METADATA)
        if isinstance(board_meta, dict):
            version = board_meta.get("installedVersion") or version
            digest = board_meta.get("sourceDigest") or digest
    if not version or not digest:
        try:
            ident = rt.installed_identity()
            version = version or ident.get("version")
            digest = digest or ident.get("sourceDigest")
        except Exception:
            pass
    return (version, digest, current_target)


def _pid_is_alive(pid):
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    if os.name == "nt":
        if pid == os.getpid():
            return True
        try:
            import ctypes
            kernel32 = ctypes.WinDLL("kernel32")
            handle = kernel32.OpenProcess(0x1000, False, pid)
            if not handle:
                return False
            kernel32.CloseHandle(handle)
            return True
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _daemon_lock_held(lock_path, platform=None):
    if not Path(lock_path).is_file():
        return False
    try:
        with collector_module.exclusive(lock_path, platform=platform):
            return False
    except collector_module.Refusal as refusal:
        return refusal.code == "ALREADY_RUNNING"
    except OSError:
        return False


def detect_live_daemon_skew(rt, name, manifest):
    """Compare live running daemon runtime record against on-disk `current` bundle state (RH-23)."""
    runtime_path = daemon_runtime_path(rt, name)
    if not runtime_path.is_file():
        return None
    try:
        info = json.loads(runtime_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(info, dict):
        return None
    lock_path = state_dir(rt, name) / ring_module.STATE_DIR / "ring.lock"
    if lock_path.is_file():
        if not _daemon_lock_held(lock_path, rt.platform):
            return None
    elif not _pid_is_alive(info.get("pid")):
        return None

    live_ver = info.get("version")
    live_dig = info.get("sourceDigest")
    live_tgt = info.get("currentTarget")
    disk_ver, disk_dig, disk_tgt = daemon_client_state(rt, name)
    skewed = bool(
        (live_ver and disk_ver and live_ver != disk_ver)
        or (live_dig and disk_dig and live_dig != disk_dig)
        or (live_tgt and disk_tgt and live_tgt != disk_tgt)
    )
    if not skewed:
        return None
    return (
        f"running daemon reports v{live_ver or 'unknown'} (digest {(live_dig or '')[:12]}), "
        f"disk has v{disk_ver or 'unknown'} (digest {(disk_dig or '')[:12]}); restart the connector service"
    )


class SettingsWatch:
    """Review B1: the per-user task ignores a start while a daemon holds the lock, so a running daemon must follow a
    later `telemetry on|off`, a port or signal-mode change, a ring enable, or a `current` bundle update itself."""

    def __init__(self, rt, name, started, started_client=None):
        self.rt, self.name, self.started = rt, name, started
        self.started_client = started_client if started_client is not None else daemon_client_state(rt, name)
        self.done, self.changed, self.client_changed = threading.Event(), threading.Event(), threading.Event()
        self.thread = None

    def follow(self, stop, idle=lambda: True):
        def loop():
            while not self.done.wait(self.rt.settings_poll_seconds):
                try:
                    m_cur = load_manifest(self.rt, self.name)
                    if m_cur:
                        tok_cur = load_custody_token(self.rt, self.name, m_cur)
                        setup_module.send_client_state_report(
                            self.rt, self.name, m_cur, tok_cur,
                            folder=state_dir(self.rt, self.name), home=_home(self.rt), board_json_fn=board_json,
                            config_state_fn=config_state, settings_path_fn=relay_module.settings_path,
                            load_settings_fn=relay_module._load_settings, identity_module=identity_module,
                            collector_module=collector_module, ring_module=ring_module, force=False,
                        )
                except Exception:
                    pass
                try:
                    client_now = daemon_client_state(self.rt, self.name)
                except Exception:
                    client_now = self.started_client
                if client_now != self.started_client and any(client_now) and idle():
                    self.client_changed.set()
                    stop()
                    return
                try:
                    shape = daemon_shape(self.rt, self.name)
                except Exception:  # noqa: BLE001 - an unreadable record is read again next tick
                    continue
                if shape != self.started and idle():
                    self.changed.set()
                    stop()
                    return
        self.thread = threading.Thread(target=loop, daemon=True)
        self.thread.start()

    def note(self):
        if self.client_changed.is_set():
            return "; client updated on disk, restarting in the new version"
        return "; settings changed, the task starts it again in the new shape" if self.changed.is_set() else ""

    def close(self):
        self.done.set()
        if self.thread is not None and self.thread is not threading.current_thread():
            self.thread.join(timeout=5)


def statusline_command_for(rt, name):
    """Build the command Claude Code runs on stdin to cache `rate_limits` for this connector."""
    argv = [rt.python, str(rt.script), "connector", "statusline", "--name", validate_name(name)]
    if str(rt.platform).lower().startswith("win"):
        return subprocess.list2cmdline(argv)
    return shlex.join(argv)


def cmd_statusline(args, rt):
    """Ingest Claude Code `statusLine` stdin JSON, strip all non-quota fields, and cache atomically."""
    name = validate_name(args.name) if getattr(args, "name", None) else resolve_name(rt, None)
    if not load_manifest(rt, name):
        return 0
    raw = rt.stdin.read(local_quotas_module.MAX_STATUSLINE_BYTES + 1)
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    try:
        local_quotas_module.capture_claude_status_line(
            raw,
            local_quotas_module.statusline_cache_path(state_dir(rt, name)),
            wall=rt.now,
        )
    except collector_module.Refusal:
        return 0
    return 0


def cmd_telemetry(args, rt):
    """`telemetry on | off | status` (telemetry design S-B2): Claude Code or VS Code export, pointed at the relay."""
    name = resolve_name(rt, args.name)
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    folder = state_dir(rt, name)
    if args.telemetry_command == "status":
        lines = relay_module.telemetry_status(manifest, rt.environ, _home(rt), folder)
    elif args.telemetry_command == "on":
        vscode_allowed = False
        if manifest.get("harness") == "vscode":
            token = load_custody_token(rt, name, manifest)
            setup = setup_module.fetch_board_setup(board_json, rt, manifest["board"], token)
            vscode_allowed = setup_module.vscode_reporting_allowed(setup)
            if not vscode_allowed:
                raise ConnectorError("VS Code telemetry requires a published vscode product and a current board "
                                     "policy allowing reporting. Nothing was changed.")
        lines = relay_module.telemetry_on(
            manifest, rt.environ, _home(rt), lambda m: save_manifest(rt, m),
            port=args.port, statusline_command=statusline_command_for(rt, name), vscode_allowed=vscode_allowed,
            all_signals=args.all_signals,
        )
    else:
        lines = relay_module.telemetry_off(manifest, rt.environ, _home(rt), lambda m: save_manifest(rt, m))
    say(rt, f"connector  {name}")
    for text in lines:
        say(rt, text)
    return 0


def cmd_default(args, rt):
    """Explicitly move the plain `relayhall` launcher to another installed board (E1316)."""
    if getattr(args, "list_boards", False):
        boards = layout_module.list_boards(rt.client_root())
        if not boards:
            say(rt, "No installed board layouts found.")
            return 0
        for b in boards:
            marker = " [default]" if b.get("isDefault") else ""
            say(rt, f"  {b.get('alias')}  {b.get('board')} ({b.get('boardId')}, trust={b.get('trustRoot')}){marker}")
        if len(boards) > 1:
            say(rt, f"  {layout_module.MULTI_BOARD_BOUNDARY_NOTICE}")
        return 0
    if not getattr(args, "board", None):
        raise ConnectorError("pass a board alias, boardId, or origin (or --list).")
    switched = layout_module.set_default_board(rt.client_root(), args.board, platform_name=rt.platform)
    say(rt, f"Default launcher `relayhall` now points to {switched['alias']} ({switched['board']}, {switched['launcherPath']}).")
    say(rt, f"  {layout_module.MULTI_BOARD_BOUNDARY_NOTICE}")
    return 0


def confirm_install_trust(rt, board, trust, *, assume_yes, from_terminal=False):
    say(rt, f"Trust root for {board}: {trust}.")
    if trust == "publisher":
        say(rt, "Publisher trust: core client updates require the publisher signature; a compromised board cannot forge core code.")
    else:
        say(rt, "Instance trust: this board signs core updates with its instance key.")
    if assume_yes:
        return
    prompt = f"Confirm trust root '{trust}' for {board} and install? [y/N]: "
    if from_terminal and not rt.stdin.isatty():
        terminal = "CONIN$" if rt.platform.startswith("win") else "/dev/tty"
        try:
            with open(terminal, encoding="utf-8") as human_input:
                say(rt, prompt)
                accepted = human_input.readline().strip().lower() in ("y", "yes")
        except OSError:
            raise ConnectorError("Trust root confirmation needs an interactive terminal. Pairing has not started.") from None
    else:
        accepted = _ask_machine_yes(rt, prompt)
    if not accepted:
        raise ConnectorError("Install cancelled: trust root confirmation declined. Nothing was changed.")


def _ask_machine_yes(rt, prompt):
    say(rt, prompt)
    line = rt.stdin.readline()
    return isinstance(line, str) and line.strip().lower() in ("y", "yes")


def _resolve_update_target(args, rt):
    client_root = rt.client_root()
    board_selector = getattr(args, "board", None)
    conn_name = getattr(args, "name", None)
    manifest = None
    if conn_name:
        conn_name = validate_name(conn_name)
        manifest = load_manifest(rt, conn_name)
        if not manifest:
            raise ConnectorError(f"connector {conn_name!r} is not installed.")
        board_id = custody_board_id(manifest) or layout_module.board_id_for(manifest["board"], manifest.get("instanceKeyFingerprint"))
    elif board_selector:
        boards = layout_module.list_boards(client_root)
        matched = [b for b in boards if board_selector in (b.get("alias"), b.get("boardId"), b.get("board"))]
        if not matched:
            raise ConnectorError(f"no installed board matches {board_selector!r}.")
        board_id = matched[0]["boardId"]
    else:
        names = installed_names(rt)
        if len(names) == 1:
            conn_name = names[0]
            manifest = load_manifest(rt, conn_name)
            board_id = custody_board_id(manifest) or layout_module.board_id_for(manifest["board"], manifest.get("instanceKeyFingerprint"))
        else:
            boards = layout_module.list_boards(client_root)
            if len(boards) == 1:
                board_id = boards[0]["boardId"]
            elif not boards and not names:
                raise ConnectorError("no RelayHall connector or board client is installed.")
            else:
                raise ConnectorError("multiple boards or connectors installed; pass --name or --board.")
    board_dir = client_root / board_id
    board_record = layout_module._read_json(board_dir / layout_module.BOARD_METADATA)
    if not isinstance(board_record, dict):
        if manifest and manifest.get("board"):
            board_record = {
                "boardId": board_id,
                "board": manifest["board"],
                "trustRoot": manifest.get("trustRoot", "publisher"),
                "instanceKeyFingerprint": manifest.get("instanceKeyFingerprint"),
                "installedVersion": manifest.get("clientVersion") or rt.installed_identity().get("version"),
                "sourceDigest": (manifest.get("bundleLayout") or {}).get("sourceDigest"),
                "lastServedSetSequence": 0,
            }
        else:
            raise ConnectorError(f"board metadata missing for {board_id}; re-install the client bundle first.")
    return conn_name, manifest, board_id, board_dir, board_record


def cmd_update(args, rt):
    conn_name, manifest, board_id, board_dir, board_record = _resolve_update_target(args, rt)
    board_url = validate_board(board_record["board"])
    trust_root = board_record.get("trustRoot") or "publisher"
    if trust_root not in layout_module.TRUST_ROOTS:
        raise ConnectorError(f"invalid recorded trustRoot {trust_root!r}.")

    pub_override = getattr(rt, "publisher_key_path", None)
    publisher_key = None
    try:
        publisher_key = signing_module.load_bundled_publisher_public_key(rt.script, override_path=pub_override)
    except SigningError as error:
        if trust_root == "publisher" or error.code != "PUBLISHER_KEY_UNCONFIGURED":
            raise

    pinned_fp = board_record.get("instanceKeyFingerprint")
    inst_pub_raw = board_record.get("instancePublicKey")
    opener = rt.opener_for(board_url)
    instance_key = None
    if inst_pub_raw:
        instance_key = signing_module.parse_ed25519_public_key(inst_pub_raw)
        if pinned_fp and not signing_module.key_fingerprint(instance_key).lower().startswith(str(pinned_fp).lower()):
            raise UpdateVerificationError("INSTANCE_KEY_MISMATCH", "Saved instancePublicKey does not match saved fingerprint.")
    elif pinned_fp:
        # TOFU-verified against the pinned instance fingerprint (§6.6) on first update.
        raw_stmt = update_module._http_get_bytes(
            opener, f"{board_url.rstrip('/')}/connectors/client/served-set", max_bytes=update_module.MAX_SERVED_SET_BYTES
        )
        parsed_stmt = json.loads(raw_stmt.decode("utf-8"))
        cand_pub_b64 = parsed_stmt.get("instancePublicKeyBase64") if isinstance(parsed_stmt, dict) else None
        if not cand_pub_b64:
            raise UpdateVerificationError("INSTANCE_KEY_MISSING", "Served-set missing instancePublicKeyBase64 for pinned board.")
        instance_key = signing_module.parse_ed25519_public_key(cand_pub_b64)
        if not signing_module.key_fingerprint(instance_key).lower().startswith(str(pinned_fp).lower()):
            raise UpdateVerificationError("INSTANCE_KEY_MISMATCH", "Board public key does not match pinned --instance-key fingerprint.")
        inst_pub_raw = cand_pub_b64

    ident = rt.installed_identity()
    installed_version = board_record.get("installedVersion") or (manifest.get("clientVersion") if manifest else None) or ident.get("version")
    installed_digest = board_record.get("sourceDigest") or ((manifest.get("bundleLayout") or {}).get("sourceDigest") if manifest else None) or ident.get("sourceDigest")
    plat_key = getattr(args, "platform", None) or update_module.platform_key_for_identity(rt.platform, getattr(rt, "machine", None))
    last_seq = int(board_record.get("lastServedSetSequence") or 0)

    res = update_module.perform_board_update(
        client_root=rt.client_root(),
        board_dir=board_dir,
        board_url=board_url,
        instance_key_fingerprint=pinned_fp,
        trust_root=trust_root,
        installed_version=installed_version,
        installed_source_digest=installed_digest,
        instance_public_key=instance_key,
        publisher_public_key=publisher_key,
        last_sequence=last_seq,
        platform_key=plat_key,
        opener=opener,
        ask_yes_fn=lambda prompt: _ask_machine_yes(rt, prompt),
        platform_name=rt.platform,
        link_fn=rt.link_dir,
        path_fn=rt.update_user_path,
        now_utc=rt.now(),
        yes=bool(getattr(args, "yes", False)),
        confirm_downgrade=bool(getattr(args, "confirm_downgrade", False)),
    )

    # Persist updated sequence & pinned full instance public key while keeping trustRoot fixed (§6.4).
    updated_board = layout_module._read_json(board_dir / layout_module.BOARD_METADATA)
    if isinstance(updated_board, dict):
        updated_board["lastServedSetSequence"] = max(int(updated_board.get("lastServedSetSequence") or 0), int(res["sequence"]))
        if inst_pub_raw and not updated_board.get("instancePublicKey"):
            updated_board["instancePublicKey"] = inst_pub_raw
        layout_module._write_json(board_dir / layout_module.BOARD_METADATA, updated_board)

    if res["status"] == "up_to_date":
        say(rt, f"Connector client on {board_url} is already up to date ({res['version']}).")
        return 0

    layout_info = res["layoutInfo"]
    say(rt, f"Updated connector client on {board_url} to {res['version']} (digest {res['sourceDigest'][:12]}, trust={trust_root}).")
    targets = []
    if manifest and conn_name:
        targets.append((conn_name, manifest))
    else:
        for cand_name in installed_names(rt):
            cand_m = load_manifest(rt, cand_name)
            if cand_m and str(cand_m.get("board") or "").rstrip("/") == board_url.rstrip("/"):
                targets.append((cand_name, cand_m))
    if not targets:
        say(rt, "  warning    no service-managed connector configured for this board; restart any running `relayhall connector run` process manually.")
    for t_name, t_manifest in targets:
        t_manifest["clientVersion"] = layout_info["installedVersion"]
        t_manifest["bundleLayout"] = {
            "clientRoot": layout_info["clientRoot"],
            "boardDir": layout_info["boardDir"],
            "currentDir": layout_info["currentDir"],
            "runtimeDigest": layout_info["runtimeDigest"],
            "sourceDigest": layout_info["sourceDigest"],
            "alias": layout_info["alias"],
        }
        save_manifest(rt, t_manifest)
        try:
            tok_upd = load_custody_token(rt, t_name, t_manifest)
            setup_module.send_client_state_report(
                rt, t_name, t_manifest, tok_upd,
                folder=state_dir(rt, t_name), home=_home(rt), board_json_fn=board_json,
                config_state_fn=config_state, settings_path_fn=relay_module.settings_path,
                load_settings_fn=relay_module._load_settings, identity_module=identity_module,
                collector_module=collector_module, ring_module=ring_module, force=True,
            )
        except Exception:
            pass
        if t_manifest.get("task"):
            restarted, restart_note = restart_task(rt, t_manifest["task"], t_name)
            say(rt, f"  {'service   ' if restarted else 'warning   '} {t_name}: {restart_note}")
        else:
            say(rt, f"  warning    {t_name}: not service-managed; restart any running `relayhall connector run --name {t_name}` process manually.")
    return 0


def cmd_configure(args, rt):
    """Regenerate §4 steps 4-5 (reporting + wake) from board descriptor/policy or user flags."""
    name = resolve_name(rt, getattr(args, "name", None))
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    token = load_custody_token(rt, name, manifest)
    board = manifest["board"]
    board_setup = setup_module.fetch_board_setup(board_json, rt, board, token)
    requested_rep = getattr(args, "reporting", None)
    prev_rep = manifest.get("reporting") if isinstance(manifest.get("reporting"), dict) else {}
    board_rep = (board_setup or {}).get("reporting") if isinstance(board_setup, dict) else None
    policy_allowed = True if board_rep is None else bool(board_rep.get("allowed", True))
    widening = (
        policy_allowed
        and (
            (requested_rep == "on" and prev_rep.get("choice") == "off")
            or (requested_rep is None and prev_rep.get("mode") == "policy" and bool(board_rep and board_rep.get("defaultOn")))
        )
    )
    if widening and not getattr(args, "yes", False):
        if not _ask_machine_yes(rt, f"Policy allows reporting for {name!r}. Enable collector/OTLP reporting? [y/N]: "):
            requested_rep = "off"
    notes = []
    notes.extend(setup_module.apply_reporting_setup(
        rt, manifest, rt.now(),
        folder=state_dir(rt, name),
        board_setup=board_setup,
        requested_reporting=requested_rep,
        home=_home(rt),
        save_manifest_fn=lambda m: save_manifest(rt, m),
        relay_module=relay_module,
        collector_module=collector_module,
        iso_fn=_iso,
    ))
    desired_wake = getattr(args, "wake", None) or "keep"
    notes.extend(setup_module.apply_wake_setup(
        manifest,
        folder=state_dir(rt, name),
        desired_wake=desired_wake,
        ring_module=ring_module,
        save_manifest_fn=lambda m: save_manifest(rt, m),
    ))
    try:
        ring_pol = ring_module.load_policy(state_dir(rt, name))
    except ring_module.RingError:
        ring_pol = None
    harness_name = manifest.get("harness")
    live_models = setup_module.discover_live_models(
        harness_name, rt.environ,
        binary_override=(ring_pol.get(harness_name) or {}).get("binary") if isinstance(ring_pol, dict) and harness_name in ("antigravity", "hermes") else None,
        runner=ring_module.run_bounded,
    )
    caps = setup_module.build_discovered_capabilities(live_models, harness=harness_name)
    cs = setup_module.send_client_state_report(
        rt, name, manifest, token,
        folder=state_dir(rt, name), home=_home(rt), board_json_fn=board_json,
        config_state_fn=config_state, settings_path_fn=relay_module.settings_path,
        load_settings_fn=relay_module._load_settings, identity_module=identity_module,
        collector_module=collector_module, ring_module=ring_module, board_setup=board_setup,
        discovered_capabilities=caps, force=True,
    )
    if cs.get("ok"):
        notes.append("client state: reported to board (§7.1)")
    desc_res = setup_module.publish_connector_descriptor(
        rt, name, manifest, token,
        board_json_fn=board_json, board_setup=board_setup,
        policy=ring_pol, runner=ring_module.run_bounded,
        client_state_res=cs,
    )
    if desc_res.get("published"):
        notes.append(f"descriptor: published v{desc_res.get('version')} ({len(desc_res['models'])} live model(s))")
    elif desc_res.get("unchanged"):
        notes.append(f"descriptor: live model(s) already current ({len(desc_res['models'])})")
    elif not desc_res.get("skipped"):
        notes.append(f"descriptor: sync deferred ({desc_res.get('reason')}, HTTP {desc_res.get('status')})")
    say(rt, f"Configured RelayHall connector {name!r}.")
    for row_text in notes:
        say(rt, f"  {row_text}")
    return 0


def cmd_session_hook(args, rt):
    """Emit deterministic Claude Code SessionStart JSON with zero credentials."""
    board_url = getattr(args, "board", None)
    if not board_url:
        name_arg = getattr(args, "name", None)
        names = [validate_name(name_arg)] if name_arg else installed_names(rt)
        boards = set()
        for cname in names:
            man = load_manifest(rt, cname)
            if isinstance(man, dict) and isinstance(man.get("board"), str) and man["board"].strip():
                boards.add(man["board"].strip())
        if len(boards) == 1:
            board_url = next(iter(boards))
    say(rt, setup_module.session_hook_output(board_url=board_url))
    return 0


def cmd_doctor(args, rt):
    """Comprehensive diagnostic report for installed connectors and Hermes/provider readiness."""
    name_arg = getattr(args, "name", None)
    names = [validate_name(name_arg)] if name_arg else installed_names(rt)
    reports = []
    overall_ok = True
    for name in names:
        manifest = load_manifest(rt, name)
        if not manifest:
            reports.append({"name": name, "installed": False, "ok": False})
            overall_ok = False
            continue
        folder = state_dir(rt, name)
        harness = manifest.get("harness") or ""
        token = None
        custody_ok = False
        custody_detail = "missing"
        try:
            token = load_custody_token(rt, name, manifest)
            custody_ok = True
            custody_detail = rt.custody().label
        except CustodyError as error:
            custody_detail = inert_error(str(error))
        board_ok = None
        role_readiness = None
        if token:
            try:
                status, _ = board_json(rt, manifest["board"], "GET", "/health")
                board_ok = status is not None and status < 500
            except ConnectorError:
                board_ok = False
            if board_ok:
                try:
                    _principal, token_scopes = whoami(rt, manifest["board"], token)
                    role_readiness = role_readiness_for_scopes(token_scopes)
                except ConnectorError:
                    role_readiness = None
        mcp_state = config_state(rt, manifest)
        mcp_ok = mcp_state.startswith("present in ")
        ring_policy = None
        ring_error = None
        try:
            ring_policy = ring_module.load_policy(folder)
        except ring_module.RingError as error:
            ring_error = error.board_code

        fix_mode = bool(getattr(args, "fix", False))
        install_harness_flag = bool(getattr(args, "install_harness", False))
        agy_binary_override = ((ring_policy or {}).get("antigravity") or {}).get("binary") if harness == "antigravity" else None
        cli_probe = (
            setup_module.install_harness_cli(harness, rt.environ, runner=ring_module.run_bounded, platform=rt.platform)
            if (install_harness_flag or fix_mode)
            else setup_module.detect_harness_cli(
                harness, rt.environ, binary_override=agy_binary_override, runner=ring_module.run_bounded,
            )
        )
        if fix_mode and not mcp_ok and token:
            try:
                plan = plan_config(rt, harness, manifest.get("alias") or DEFAULT_ALIAS, name, token)
                if plan is not None and not plan.unchanged:
                    apply_config(rt, plan, manifest, rt.now(), backup=True)
                    mcp_state = config_state(rt, manifest)
                    mcp_ok = mcp_state.startswith("present in ")
            except Exception:
                pass
        auth_probe = setup_module.check_isolated_harness_auth(harness, rt.environ, _home(rt), policy=ring_policy)
        workdirs_arg = getattr(args, "workdir", None) or []
        if fix_mode and (ring_policy is None or ring_error is not None or workdirs_arg):
            valid_ring = setup_module.build_valid_ring_policy(
                harness,
                ring_module=ring_module,
                enabled=True,
                unattended=bool(getattr(args, "enable_runs", False) or workdirs_arg),
                workdirs=workdirs_arg,
                existing=ring_policy,
                auth_file=auth_probe["authPath"] if auth_probe.get("ok") else None,
                binary_path=cli_probe.get("binaryPath") if cli_probe.get("trusted") else None,
            )
            setup_module._write_json_atomic(folder / ring_module.RING_FILE, valid_ring)
            ring_policy = valid_ring
            ring_error = None

        workdir_ok = bool(ring_policy and ring_policy.get("workdirs")) and any(
            ring_module.Path(rule["path"]).is_dir() and not ring_module._has_symlink_ancestor(rule["path"])
            for rule in (ring_policy or {}).get("workdirs") or []
        )
        hermes_probe = None
        if harness == "hermes":
            hcfg = (ring_policy or {}).get("hermes") or {}
            hermes_probe = hermes_module.probe_hermes_health(
                rt.environ, _home(rt), binary_override=hcfg.get("binary"),
                docker_image=hcfg.get("dockerImage"), docker_binary=hcfg.get("dockerBinary"),
                runner=ring_module.run_bounded
            )
        antigravity_probe = None
        if harness == "antigravity":
            agcfg = (ring_policy or {}).get("antigravity") or {}
            antigravity_probe = antigravity_module.probe_agy_health(
                rt.environ, _home(rt), binary_override=agcfg.get("binary"),
                runner=ring_module.run_bounded, auth_file=agcfg.get("authFile"),
            )
        conn_ok = bool(custody_ok and mcp_ok and (board_ok is not False) and ring_error is None)
        if not conn_ok:
            overall_ok = False
        reports.append({
            "name": name,
            "installed": True,
            "harness": harness,
            "board": manifest.get("board"),
            "custody": {"ok": custody_ok, "detail": custody_detail},
            "boardReachable": board_ok,
            "mcpEntry": {"ok": mcp_ok, "detail": mcp_state},
            "harnessCli": cli_probe,
            "isolatedAuth": auth_probe,
            "collectorConfigured": (folder / collector_module.COLLECTOR_FILE).is_file(),
            "ring": {
                "configured": ring_policy is not None,
                "enabled": bool(ring_policy and ring_policy.get("enabled")),
                "error": ring_error,
                "workdirOk": workdir_ok,
            },
            "hermes": hermes_probe,
            "antigravity": antigravity_probe,
            "roleReadiness": role_readiness,
            "ok": conn_ok,
        })
    readiness = {}
    for rep in reports:
        if rep.get("installed") and rep.get("harness"):
            row = {"workdirOk": rep["ring"]["workdirOk"], "authValid": rep["custody"]["ok"]}
            if rep.get("hermes") is not None:
                row["trustOk"] = rep["hermes"]["binaryTrusted"]
                row["isolationOk"] = rep["hermes"]["isolatesChatFlags"]
            if rep.get("antigravity") is not None:
                row["trustOk"] = rep["antigravity"]["binaryTrusted"]
                row["isolationOk"] = rep["antigravity"]["isolatesCliFlags"]
            readiness[rep["harness"]] = row
    matrix = adapters_module.provider_capability_matrix(readiness_by_provider=readiness)
    harness_envs = {
        h: setup_module.detect_harness_cli(h, rt.environ, runner=ring_module.run_bounded)
        for h in ("antigravity", "claude-code", "codex", "hermes")
    }
    agy_env_probe = antigravity_module.probe_agy_health(rt.environ, _home(rt), runner=ring_module.run_bounded)
    configured_agy_rep = next(
        (rep.get("antigravity") for rep in reports if rep.get("harness") == "antigravity" and isinstance(rep.get("antigravity"), dict) and rep["antigravity"].get("binaryPath")),
        None,
    )
    if configured_agy_rep:
        if not harness_envs["antigravity"].get("installed"):
            harness_envs["antigravity"] = setup_module.detect_harness_cli(
                "antigravity", rt.environ, binary_override=configured_agy_rep["binaryPath"], runner=ring_module.run_bounded,
            )
        if not agy_env_probe.get("binaryPath"):
            agy_env_probe = antigravity_module.probe_agy_health(
                rt.environ, _home(rt), binary_override=configured_agy_rep["binaryPath"], runner=ring_module.run_bounded,
            )
    hermes_env_probe = hermes_module.probe_hermes_health(rt.environ, _home(rt), runner=ring_module.run_bounded)
    configured_hermes_rep = next(
        (rep.get("hermes") for rep in reports if rep.get("harness") == "hermes" and isinstance(rep.get("hermes"), dict) and rep["hermes"].get("binaryPath")),
        None,
    )
    if configured_hermes_rep:
        if not harness_envs["hermes"].get("installed"):
            harness_envs["hermes"] = setup_module.detect_harness_cli(
                "hermes", rt.environ, binary_override=configured_hermes_rep["binaryPath"], runner=ring_module.run_bounded,
            )
        if not hermes_env_probe.get("binaryPath"):
            hermes_env_probe = hermes_module.probe_hermes_health(
                rt.environ, _home(rt), binary_override=configured_hermes_rep["binaryPath"], runner=ring_module.run_bounded,
            )
    payload = {
        "schemaVersion": "rh.connector-doctor/1",
        "ok": overall_ok,
        "connectors": reports,
        "harnessEnvironments": harness_envs,
        "hermesEnvironment": hermes_env_probe,
        "antigravityEnvironment": agy_env_probe,
        "matrix": matrix,
    }
    if getattr(args, "json", False):
        say(rt, json.dumps(payload, indent=2))
        return 0 if overall_ok else EXIT_FAILED
    if not reports:
        say(rt, "No RelayHall connector installed; inspected provider capability matrix.")
    for rep in reports:
        if not rep.get("installed"):
            say(rt, f"connector {rep['name']!r}: NOT INSTALLED")
            continue
        say(rt, f"Doctor report for {rep['name']!r} ({rep['harness']}, {rep['board']})")
        say(rt, f"  {'ok  ' if rep['custody']['ok'] else 'FAIL'}  custody: {rep['custody']['detail']}")
        say(rt, f"  {'ok  ' if rep['mcpEntry']['ok'] else 'FAIL'}  mcp entry: {rep['mcpEntry']['detail']}")
        if rep["boardReachable"] is not None:
            say(rt, f"  {'ok  ' if rep['boardReachable'] else 'FAIL'}  board health: "
                    f"{'reachable' if rep['boardReachable'] else 'unreachable'}")
        if rep.get("hermes"):
            hp = rep["hermes"]
            say(rt, f"  {'ok  ' if hp['binaryTrusted'] else 'info'}  hermes binary: "
                    f"{hp['binaryPath'] or 'not on PATH'} (isolated={hp['isolatesChatFlags']})")
            say(rt, f"  info  hermes home: {hp['hermesHome']} (config={hp['configExists']}, db={hp['stateDbExists']})")
        if rep.get("antigravity"):
            ap = rep["antigravity"]
            say(rt, f"  {'ok  ' if ap['binaryTrusted'] else 'info'}  antigravity CLI (agy): "
                    f"{ap['binaryPath'] or 'not installed'} (isolated={ap['isolatesCliFlags']})")
            say(rt, f"  info  antigravity home: {ap['antigravityHome']} "
                    f"(mcpConfig={ap['mcpConfigExists']}, summariesDb={ap['summariesDbExists']})")
        if isinstance(rep.get("roleReadiness"), dict):
            rr = rep["roleReadiness"]
            parts = []
            for rname, label in (("implement", "worker"), ("shepherd", "shepherd"), ("verify", "verifier")):
                entry = rr.get(rname) or {}
                if entry.get("ready"):
                    suffix = " (legacy tasks:write)" if entry.get("legacyTasksWriteFallback") else ""
                    parts.append(f"{label}=ready{suffix}")
                else:
                    missing_str = ",".join(entry.get("missingScopes") or [])
                    parts.append(f"{label}=widen({missing_str})")
            say(rt, f"  info  roles: {', '.join(parts)}")
    return 0 if overall_ok else EXIT_FAILED


def cmd_matrix(args, rt):
    """Show the verified provider capability contract and live readiness matrix."""
    name = getattr(args, "name", None)
    manifest = None
    policy = None
    custom_adapters = None
    readiness = {}
    if name:
        name = validate_name(name)
        manifest = load_manifest(rt, name)
        if not manifest:
            raise ConnectorError(f"connector {name!r} is not installed.")
        folder = state_dir(rt, name)
        try:
            policy = ring_module.load_policy(folder)
        except ring_module.RingError:
            policy = None
        if policy:
            custom_adapters = policy.get("customAdapters")
            harness = manifest.get("harness")
            if harness:
                workdir_ok = bool(policy.get("workdirs")) and any(
                    ring_module.Path(rule["path"]).is_dir() and not ring_module._has_symlink_ancestor(rule["path"])
                    for rule in policy.get("workdirs") or []
                )
                readiness[harness] = {
                    "workdirOk": workdir_ok,
                    "authValid": True,
                }
                if harness == "antigravity":
                    agcfg = policy.get("antigravity") or {}
                    ap = antigravity_module.probe_agy_health(
                        rt.environ, _home(rt), binary_override=agcfg.get("binary"),
                        runner=ring_module.run_bounded,
                    )
                    readiness[harness]["trustOk"] = ap["binaryTrusted"]
                    readiness[harness]["isolationOk"] = ap["isolatesCliFlags"]
    matrix = adapters_module.provider_capability_matrix(
        custom_adapters=custom_adapters,
        readiness_by_provider=readiness,
    )
    if getattr(args, "json", False):
        say(rt, json.dumps(matrix, indent=2))
        return 0
    for row in matrix["providers"]:
        say(
            rt,
            f"{row['providerId']} ({row['displayName']}): state={row['effectiveState']} "
            f"unattended={row['unattendedStart']} notify={row['notificationOnly']} "
            f"manualOpen={row['manualOpen']} telemetry={row['telemetryMode']}",
        )
    return 0


def cmd_disable(args, rt):
    """Disable unattended ring execution without deleting local custody or sign-in state."""
    name = resolve_name(rt, getattr(args, "name", None))
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    folder = state_dir(rt, name)
    ring_path = folder / ring_module.RING_FILE
    existing = collector_module._read_json(ring_path)
    if existing is None:
        raw = {
            "schemaVersion": ring_module.RING_SCHEMA,
            "enabled": False,
            "kinds": dict(ring_module.DEFAULT_KINDS),
            "hold": False,
            "notify": True,
        }
    else:
        raw = dict(existing)
        raw["enabled"] = False
    reason = str(getattr(args, "reason", None) or "disabled by operator")[:240]
    stamp = _iso(rt.now())
    raw["disabledAt"] = stamp
    raw["disabledReason"] = reason
    ring_module.validate_policy(raw)
    ring_module.write_state(ring_path, raw)
    st = ring_module.RingState(folder)
    st.update(lambda s: (setattr(s, "disabled_at", stamp), setattr(s, "disabled_reason", reason)))
    say(rt, f"Disabled unattended ring execution for {name!r} ({reason}); custody and sign-in kept.")
    return 0


def cmd_enable(args, rt):
    """Re-enable unattended ring execution after verifying policy, folder, and capability contract."""
    name = resolve_name(rt, getattr(args, "name", None))
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    folder = state_dir(rt, name)
    ring_path = folder / ring_module.RING_FILE
    existing = collector_module._read_json(ring_path)
    if not isinstance(existing, dict):
        raise ConnectorError(f"ring policy {ring_path} is missing; run `connector configure` first.")
    raw = dict(existing)
    harness = manifest.get("harness") or ""
    contract = adapters_module.resolve_provider_contract(harness, custom_adapters=raw.get("customAdapters"))
    kinds = dict(raw.get("kinds") or ring_module.DEFAULT_KINDS)
    if contract["unattendedStart"] != "qualified":
        running_kinds = [k for k in ("implement", "verify", "armable", "orchestrate") if kinds.get(k) == "run"]
        if running_kinds:
            if not getattr(args, "allow_notify_only", False):
                code = "ADAPTER_MANUAL_ONLY" if contract["manualOpen"] else "ADAPTER_UNSUPPORTED"
                raise ConnectorError(f"{code}: provider {harness!r} cannot run unattended ({contract['launchNotes']})")
            for k in running_kinds:
                kinds[k] = "notify"
            raw["kinds"] = kinds
    raw["enabled"] = True
    raw.pop("disabledAt", None)
    raw.pop("disabledReason", None)
    ring_module.validate_policy(raw)
    ring_module.write_state(ring_path, raw)
    st = ring_module.RingState(folder)
    st.update(lambda s: (setattr(s, "disabled_at", None), setattr(s, "disabled_reason", None)))
    say(rt, f"Enabled ring policy for {name!r}.")
    return 0


def cmd_rollback(args, rt):
    """Atomically roll back a board's client bundle to its previous verified digest."""
    conn_name, manifest, board_id, _board_dir, board_record = _resolve_update_target(args, rt)
    cur_ver = board_record.get("installedVersion") or "unknown"
    prev_ver = board_record.get("previousVersion") or "unknown"
    prev_dig = board_record.get("previousSourceDigest")
    if not prev_dig:
        raise LayoutError("ROLLBACK_UNAVAILABLE: no previous verified bundle digest recorded for rollback.")
    if not getattr(args, "yes", False):
        if not _ask_machine_yes(rt, f"Roll back client {cur_ver} -> {prev_ver} ({prev_dig[:12]})? [yes/no]: "):
            raise UpdateVerificationError("ROLLBACK_DECLINED", "Rollback canceled at the machine; nothing was changed.")
    res = layout_module.rollback_board_bundle(
        rt.client_root(),
        board_id,
        platform_name=rt.platform,
        link_fn=rt.link_dir,
        path_fn=rt.update_user_path,
        now_iso=_iso(rt.now()),
    )
    if manifest and conn_name:
        manifest["clientVersion"] = res["installedVersion"]
        if isinstance(manifest.get("bundleLayout"), dict):
            manifest["bundleLayout"]["sourceDigest"] = res["sourceDigest"]
            manifest["bundleLayout"]["runtimeDigest"] = res["runtimeDigest"]
        save_manifest(rt, manifest)
    say(rt, f"Rolled back connector client on {res['board']} to {res['installedVersion']} ({res['sourceDigest'][:12]}).")
    return 0


def cmd_trust_check(args, rt):
    """Review served-set and publisher/instance distribution trust before installing or updating."""
    board_arg = getattr(args, "board", None)
    name_arg = getattr(args, "name", None)
    trust_root = getattr(args, "trust_root", None) or "publisher"
    installed_version = None
    last_seq = 0
    instance_key = None
    if board_arg and not name_arg:
        board_url = validate_board(board_arg)
    else:
        conn_name, manifest, _bid, _bdir, board_record = _resolve_update_target(args, rt)
        board_url = validate_board(board_record["board"])
        trust_root = getattr(args, "trust_root", None) or board_record.get("trustRoot") or "publisher"
        installed_version = board_record.get("installedVersion") or (manifest.get("clientVersion") if manifest else None)
        last_seq = int(board_record.get("lastServedSetSequence") or 0)
        if board_record.get("instancePublicKey"):
            instance_key = signing_module.parse_ed25519_public_key(board_record["instancePublicKey"])

    pub_override = getattr(rt, "publisher_key_path", None)
    pub_key = None
    pub_err = None
    try:
        pub_key = signing_module.load_bundled_publisher_public_key(rt.script, override_path=pub_override)
    except SigningError as error:
        pub_err = error.code
    plat_key = getattr(args, "platform", None) or update_module.platform_key_for_identity(
        rt.platform, getattr(rt, "machine", None)
    )
    report = update_module.review_distribution_trust(
        board_url=board_url,
        platform_key=plat_key,
        trust_root=trust_root,
        instance_public_key=instance_key,
        publisher_public_key=pub_key,
        publisher_key_error=pub_err,
        installed_version=installed_version,
        last_sequence=last_seq,
        opener=rt.opener_for(board_url),
        now_utc=rt.now(),
    )
    if getattr(args, "json", False):
        say(rt, json.dumps(report, indent=2))
    else:
        status_label = "TRUSTED" if report["trusted"] else f"UNTRUSTED ({', '.join(report['issues'])})"
        say(rt, f"distribution trust  {board_url} ({plat_key}): {status_label}")
        say(rt, f"publisher key       {'configured' if report['publisherKeyConfigured'] else 'unconfigured'}")
        if report.get("servedVersion"):
            say(rt, f"served version      {report['servedVersion']} (signer={report.get('signerKind')})")
    return 0 if report["trusted"] else EXIT_FAILED


def cmd_sync_descriptor(args, rt):
    """Discover live harness models (`agy models`, etc.) and publish to the Service Capability Descriptor."""
    name = resolve_name(rt, getattr(args, "name", None))
    manifest = load_manifest(rt, name)
    if not manifest:
        raise ConnectorError(f"connector {name!r} is not installed.")
    token = load_custody_token(rt, name, manifest)
    try:
        policy = ring_module.load_policy(state_dir(rt, name))
    except ring_module.RingError:
        policy = None
    res = setup_module.publish_connector_descriptor(
        rt, name, manifest, token,
        board_json_fn=board_json, policy=policy, runner=ring_module.run_bounded,
        fallback_sync_fn=lambda caps: setup_module.send_client_state_report(
            rt, name, manifest, token,
            folder=state_dir(rt, name), home=_home(rt), board_json_fn=board_json,
            config_state_fn=config_state, settings_path_fn=relay_module.settings_path,
            load_settings_fn=relay_module._load_settings, identity_module=identity_module,
            collector_module=collector_module, ring_module=ring_module,
            discovered_capabilities=caps, force=True,
        ),
    )
    if getattr(args, "json", False):
        say(rt, json.dumps(res, indent=2))
    elif res.get("published"):
        say(rt, f"Published live capability descriptor v{res.get('version')} for {name!r} ({len(res['models'])} models).")
    elif res.get("unchanged"):
        say(rt, f"Capability descriptor for {name!r} is already up to date ({len(res['models'])} models).")
    else:
        say(rt, f"Descriptor sync for {name!r} did not publish ({res.get('reason')}, status={res.get('status')}).")
    return 0 if res.get("ok") else EXIT_FAILED


VERBS = {"install": cmd_install, "configure": cmd_configure, "session-hook": cmd_session_hook,
         "sync-descriptor": cmd_sync_descriptor,
         "check": cmd_check, "status": cmd_status, "doctor": cmd_doctor, "update": cmd_update, "rollback": cmd_rollback,
         "trust-check": cmd_trust_check, "matrix": cmd_matrix, "enable": cmd_enable, "disable": cmd_disable,
         "uninstall": cmd_uninstall, "mcp": cmd_mcp, "run": cmd_run, "collect": cmd_collect,
         "telemetry": cmd_telemetry, "statusline": cmd_statusline, "default": cmd_default}


def register(sub):
    parser = sub.add_parser(
        "connector",
        help="Install and run the local RelayHall connector for one harness (token in OS custody)",
    )
    verbs = parser.add_subparsers(dest="connector_command", required=True)
    install = verbs.add_parser("install", help="Store the token in OS custody, write the harness MCP entry, "
                                               "register the per-user task")
    install.add_argument("--harness", required=True, help=", ".join(HARNESSES))
    install.add_argument("--board", required=True, help="The board's origin, e.g. https://board.example")
    install.add_argument("--name", help="Local connector name (default: the connector's board handle)")
    install.add_argument("--alias", default=DEFAULT_ALIAS, help=f"MCP server name in the harness (default {DEFAULT_ALIAS})")
    stdin_mode = install.add_mutually_exclusive_group()
    stdin_mode.add_argument("--token-stdin", action="store_true",
                            help="Read the token as one line on stdin instead of the hidden prompt")
    stdin_mode.add_argument("--pair-stdin", action="store_true",
                            help="Read a one-time pairing code as one line on stdin and exchange it for a token")
    install.add_argument("--instance-key", help="Board instance key or 16-64 hex fingerprint for per-board layout")
    install.add_argument("--instance-public-key", help="Pinned Ed25519 public key (base64/hex) for served-set verification")
    install.add_argument("--trust-root", choices=layout_module.TRUST_ROOTS,
                         help="Pin trust root for this board (publisher or instance; fixed at install)")
    install.add_argument("--board-alias", help="Per-board launcher suffix (relayhall-<alias>)")
    install.add_argument("--bundle-dir", help="Path to verified unpacked self-contained client bundle")
    install.add_argument("--migrate", action="store_true",
                         help="Migrate an existing Python-based install onto this board's bundle & custody")
    install.add_argument("--yes", action="store_true",
                         help="Confirm trust root and install non-interactively")
    install.add_argument("--reporting", choices=("on", "off"), default=None,
                         help="Set reporting on or off when policy allows (default: follow board policy)")
    install.add_argument("--wake", choices=("notify", "off"), default=None,
                         help="Configure wake receiver mode (default: receive and notify; never switches unattended runs on)")
    install.add_argument("--no-device-name", action="store_true",
                         help="Do not share the local OS hostname with the board when pairing")
    install.add_argument("--workdir", action="append", default=None,
                         help="Approved working directory for ring.json (repeatable; enables validated ring.json)")
    install.add_argument("--install-harness", action="store_true",
                         help="Detect and install the harness CLI (agy/claude/codex/hermes) if missing")
    cfg = verbs.add_parser("configure", help="Regenerate reporting and wake settings from board descriptor/policy")
    cfg.add_argument("--name", help="Connector name (default: the only one installed)")
    cfg.add_argument("--reporting", choices=("on", "off"), default=None,
                     help="Override reporting choice when policy allows")
    cfg.add_argument("--wake", choices=("notify", "off", "keep"), default="keep",
                     help="Update wake receiver mode without switching unattended runs on")
    cfg.add_argument("--yes", action="store_true", help="Confirm widening non-interactively")
    sh = verbs.add_parser("session-hook", help="Print Claude Code SessionStart JSON (called by user hook)")
    sh.add_argument("--name", help="Connector name (default: single installed connector)")
    sh.add_argument("--board", help="Active board origin URL")
    upd = verbs.add_parser("update", help="Download, verify (§6.2), and replace the installed client bundle")
    upd.add_argument("--name", help="Connector name to update")
    upd.add_argument("--board", help="Board alias, boardId, or origin URL")
    upd.add_argument("--platform", help="Override target platform key (e.g. windows-x64)")
    upd.add_argument("--yes", action="store_true", help="Confirm update installation non-interactively")
    upd.add_argument("--confirm-downgrade", action="store_true", help="Second yes required for admin-pinned downgrade")
    rb = verbs.add_parser("rollback", help="Roll back an updated client bundle to its previous verified version")
    rb.add_argument("--name", help="Connector name")
    rb.add_argument("--board", help="Board alias, boardId, or origin URL")
    rb.add_argument("--yes", action="store_true", help="Confirm rollback non-interactively")
    tc = verbs.add_parser("trust-check", help="Review distribution served-set and publisher trust before install")
    tc.add_argument("--name", help="Connector name")
    tc.add_argument("--board", help="Board origin URL")
    tc.add_argument("--platform", help="Target platform key (e.g. windows-x64)")
    tc.add_argument("--trust-root", choices=layout_module.TRUST_ROOTS, help="Trust root mode (publisher or instance)")
    tc.add_argument("--json", action="store_true", help="Print JSON trust report")
    mx = verbs.add_parser("matrix", help="Show the verified provider capability contract and launch matrix")
    mx.add_argument("--name", help="Include live readiness checks for an installed connector")
    mx.add_argument("--json", action="store_true", help="Print JSON capability matrix")
    doc = verbs.add_parser("doctor", help="Diagnose connector custody, config, collector, ring, Hermes, and Antigravity readiness")
    doc.add_argument("--name", help="Connector name (default: all installed connectors)")
    doc.add_argument("--json", action="store_true", help="Print JSON diagnostic report")
    doc.add_argument("--fix", action="store_true", help="Automate harness CLI detect/install, MCP config repair, and valid ring.json generation")
    doc.add_argument("--install-harness", action="store_true", help="Install missing harness CLI (agy/claude/codex/hermes)")
    doc.add_argument("--workdir", action="append", default=None, help="Approved working directory for generated ring.json")
    doc.add_argument("--enable-runs", action="store_true", help="Enable unattended implement/verify runs in generated ring.json")
    sd = verbs.add_parser("sync-descriptor", help="Discover live harness models and publish Service Capability Descriptor")
    sd.add_argument("--name", help="Connector name (default: the only one installed)")
    sd.add_argument("--json", action="store_true", help="Print JSON sync result")
    en = verbs.add_parser("enable", help="Enable ring policy after verifying contract and working folders")
    en.add_argument("--name", help="Connector name (default: the only one installed)")
    en.add_argument("--allow-notify-only", action="store_true", help="Downgrade unattended kinds to notify for manual/unsupported providers")
    dis = verbs.add_parser("disable", help="Disable unattended ring execution while preserving custody")
    dis.add_argument("--name", help="Connector name (default: the only one installed)")
    dis.add_argument("--reason", help="Operator reason recorded in ring state")
    default_p = verbs.add_parser("default", help="Switch the plain `relayhall` launcher to a chosen board")
    default_p.add_argument("board", nargs="?", help="Board alias, boardId, or origin URL")
    default_p.add_argument("--list", dest="list_boards", action="store_true", help="List installed boards")
    for verb, text in (("check", "Verify custody, the board, whoami and the MCP proxy"),
                       ("status", "Show names, ids and states (local only)"),
                       ("uninstall", "Remove exactly what install created")):
        child = verbs.add_parser(verb, help=text)
        child.add_argument("--name", help="Connector name (default: the only one installed)")
    mcp = verbs.add_parser("mcp", help="The stdio MCP proxy a harness starts (not for interactive use)")
    target = mcp.add_mutually_exclusive_group(required=True)
    target.add_argument("--name")
    target.add_argument("--run", help="A harness run's folder: serve that run's Agent credential (the daemon writes it)")
    run_parser = verbs.add_parser("run", help="What the per-user task runs")
    run_parser.add_argument("--name", required=True)
    collect = verbs.add_parser("collect", help="Read the harness's usage quotas (publisher-trusted binary only)")
    collect.add_argument("--name", help="Connector name (default: the only one installed)")
    mode = collect.add_mutually_exclusive_group(required=True)
    mode.add_argument("--once", action="store_true", help="One cycle: read every configured account and post")
    mode.add_argument("--check", action="store_true", help="Trust check and a dry read: post nothing")
    telemetry = verbs.add_parser("telemetry", help="Point Claude Code or VS Code usage export at the connector's "
                                                   "loopback relay (on), remove it (off), or show it (status)")
    switch = telemetry.add_subparsers(dest="telemetry_command", required=True)
    for verb, text in (("on", "Write the managed export keys into user settings and enable the relay "
                              "(again: a new path secret)"),
                       ("off", "Remove exactly the keys `on` wrote and disable the relay"),
                       ("status", "Show the switch and the relay's counts (local only)")):
        child = switch.add_parser(verb, help=text)
        child.add_argument("--name", help="Connector name (default: the only one installed)")
        if verb == "on":
            child.add_argument("--all-signals", action="store_true",
                               help="Opt in to content-filtered JSON traces and logs for VS Code as well as metrics")
            child.add_argument("--port", type=int, help="The relay's loopback port (default: the one chosen before, "
                                                         "else a free one)")
    statusline = verbs.add_parser("statusline", help="Ingest Claude Code statusLine stdin JSON and cache rate_limits (not for interactive use)")
    statusline.add_argument("--name", help="Connector name (default: the only one installed)")


def run(args, global_token=None, rt=None):
    rt = Runtime() if rt is None else rt
    verb = args.connector_command
    if global_token:
        print("relayhall connector: refusing --token. The connector reads its token only at install's hidden "
              "prompt and then from OS custody; a token typed on a command line is in your shell history, so treat "
              "it as exposed.", file=rt.stderr)
        return EXIT_FAILED
    try:
        # install validates its arguments first, then refuses the same way. A run's proxy (`mcp --run`) reads
        # only its run folder, never the connector's custody; `statusline` caches only rate_limits locally.
        if (verb not in ("install", "statusline", "session-hook")
                and not (verb == "mcp" and getattr(args, "run", None))
                and not (verb == "matrix" and not getattr(args, "name", None))
                and not (verb == "trust-check" and getattr(args, "board", None) and not getattr(args, "name", None))):
            rt.custody()  # macOS and Linux: the Windows-only sentence, before any local state is read
        return VERBS[verb](args, rt)
    except relay_module.TelemetryUnsupported as error:
        print(f"relayhall connector {verb}: {strip_terminal_controls(error)}", file=rt.stderr)
        return EXIT_UNSUPPORTED
    except relay_module.TelemetryRefusal as error:
        print(f"relayhall connector {verb}: {strip_terminal_controls(error)}", file=rt.stderr)
        return EXIT_FAILED
    except UnsupportedPlatform as error:
        # The CLI composed this message (it may be multi-line, e.g. an "add this entry by hand" block); board text in
        # it was made inert where it was interpolated. Last guard: controls stripped, the CLI's line breaks kept.
        print(f"relayhall connector {verb}: {strip_terminal_controls(error)}", file=rt.stderr)
        return EXIT_UNSUPPORTED
    except (ConnectorError, CustodyError, LayoutError, UpdateVerificationError, SigningError) as error:
        # The CLI composed this message (it may be multi-line, e.g. an "add this entry by hand" block); board text in
        # it was made inert where it was interpolated. Last guard: controls stripped, the CLI's line breaks kept.
        print(f"relayhall connector {verb}: {strip_terminal_controls(error)}", file=rt.stderr)
        return EXIT_FAILED
    except KeyboardInterrupt:
        print(f"relayhall connector {verb}: interrupted.", file=rt.stderr)
        return EXIT_FAILED
    except Exception as error:  # never a traceback: it could quote a value
        print(f"relayhall connector {verb}: unexpected {type(error).__name__}.", file=rt.stderr)
        return EXIT_FAILED
