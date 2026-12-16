"""`relayhall connectors pair` and `relayhall connectors pairing list|approve|deny`.

Card 008d6ef1, slice C (design "Connect your agent, last step", section 7;
Verifier V-196 conditions K1, K2 and K4 as agreed in V-202).

These verbs are the CLI plane of the pairing flow the dashboard already has.
They use the existing routes only:

  GET    /connectors/pairing/policy
  GET    /connectors/client/status?platform=P
  GET    /principals/me, GET /principals/me/connectors
  POST   /connectors/{id}/pairing
  GET    /connectors/{id}/pairing
  POST   /connectors/{id}/pairing/{reservation}/approve
  POST   /connectors/{id}/pairing/{reservation}/deny
  DELETE /connectors/{id}/pairing/{reservation}

THE IDENTITY (K4). Every verb here uses the kept `relayhall login --account`
login session (a full login session, the same kind as the browser's), which
the pairing routes accept as the owner's stored session. An `rh_` credential
in --token or RELAYHALL_TOKEN is refused before anything is sent: a Connector
credential is what an agent holds, and pairing belongs to the person. Any
other --token value is not used here.

THE HUMAN CHECK (K2). `pairing approve` is the person's act, as on the page:
  - it runs only when standard input AND standard output are a terminal, so
    a piped answer or a captured run is refused before anything is sent;
  - it prints the device name and the three words before it asks, and sends
    the approval only on a typed "yes";
  - it asks for no step-up (owner decision D-46: the person issued the code in
    their own session; the approval adds no authority).

WHAT `pair` RESERVES (K1, the same rule as the dashboard's Pair a computer):
the connection's current credential scopes, cut to the harness set and to
what the Account may pass on now, and never a scope that is only added with a
step-up check (tasks:verify). A connection without a live credential starts
from the harness set, cut the same way. The agent-first path is used only when
device confirmation is on and a signed client is served for the chosen system;
if the reservation answer says confirmation is off, the code is cancelled and
never shown (K3).
"""
import ipaddress
import json
import re
import sys
import urllib.parse

try:
    from relayhall_inert import inert_error
except ImportError:  # pragma: no cover - loaded beside the CLI
    import os
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from relayhall_inert import inert_error


# ─── the pairing prompt (one renderer, three copies) ─────────────────────────
#
# Byte-for-byte the same text as composePairingBootstrapPrompt in
# backend/src/utils/onboardingPack.ts and its frontend mirror in
# frontend/src/types/connections.ts. All three are compared with one committed
# fixture (backend/src/__tests__/fixtures/pairing-bootstrap-prompt/).

CONNECTOR_READ_BOUNDARY = (
    "Read only the board, through this MCP server, and this connector's own folders (its MCP entry, its local "
    "connection skill and its state folder); never the owner's private working set, other sessions' scratchpads "
    "or other hosts."
)
PAIRING_PERSON_APPROVES = (
    "The installer then prints three words and waits for approval. Show me the three words. I approve this device "
    "myself on the RelayHall page; never approve it yourself."
)
MCP_SERVER_ALIAS = "relayhall"


def compose_pairing_bootstrap_prompt(origin, harness, harness_label, platform, archive_filename, archive_sha256,
                                     instance_key_fingerprint, pairing_code, connector_name=None, trust_root=None):
    origin = checked_board(origin)
    download_url = f"{origin}/connectors/client/{platform}/{archive_filename}"
    name_flag = f' --name "{connector_name}"' if connector_name else ""
    trust_flags = {
        "instance": " --trust-root instance --instance-public-key '<verified-instance-key>'",
        "publisher": " --trust-root publisher",
    }.get(trust_root, "")
    install_args = (f"connector install --harness {harness} --board {origin} --pair-stdin "
                    f"--instance-key {instance_key_fingerprint}{trust_flags}{name_flag}")
    is_windows = platform.startswith("windows")
    is_mac = platform.startswith("darwin")
    tool = "Get-FileHash -Algorithm SHA256" if is_windows else "shasum -a 256" if is_mac else "sha256sum"
    verification = (
        f". Before extraction or execution, fetch {origin}/connectors/client/served-set without redirects. Require this board, a current validity window and the exact {platform} archive name and SHA-256 above. Verify the Ed25519 signature (signature.signatureBase64) with instancePublicKeyBase64 (DER SPKI), pinning SHA-256 of its raw 32-byte key to {instance_key_fingerprint}. Signable bytes are UTF-8 relayhall-served-set/v1 followed by LF and compact recursively key-sorted JSON without the top-level signature. Stop on any mismatch or failed check. Then extract"
        if harness == "vscode" or trust_flags else ", and extract"
    )
    download_step = (
        f"Download the RelayHall client from {download_url}, verify its SHA-256 checksum with {tool} equals {archive_sha256}{verification}"
        + (" it with Expand-Archive into a folder." if is_windows else " the archive into a folder.")
    )
    if is_windows:
        run_cmd = f"'{pairing_code}' | & '<folder>\\relayhall.cmd' {install_args}"
        status_cmd = "& '<folder>\\relayhall.cmd' connector status"
    else:
        run_cmd = f"printf '%s\\n' '{pairing_code}' | <folder>/relayhall {install_args}"
        status_cmd = "<folder>/relayhall connector status"
    return "\n".join([
        f"Set up my RelayHall {harness_label} connection to {origin} and verify it is working:",
        CONNECTOR_READ_BOUNDARY,
        f"1. {download_step}",
        f"2. Before installing, run: {status_cmd}. If it lists a connector with harness {harness} and board {origin}, "
        "stop here, change nothing, and ask me what to do.",
        *(["Review and confirm the verified signing trust root in an interactive terminal before exchange. If this terminal cannot prompt, stop and ask me to run the command in my terminal. Replace <verified-instance-key> with the verified served-set public key for an instance-signed client."] if trust_flags else []),
        f"3. Run (piping the pairing code via stdin only, never as a command argument): {run_cmd}",
        f"4. {PAIRING_PERSON_APPROVES}",
        "5. Confirm setup with: relayhall connector check",
        *([f"For VS Code, read GET {origin}/api/connectors/setup locally with the connector credential. Never put a bearer in OTEL_EXPORTER_OTLP_HEADERS. Only if reporting.allowed and telemetrySetup permit the loopback relay, ask me before enabling metrics. For the Copilot extension in the default Windows VS Code profile, with consent and the verified client, run relayhall connector telemetry on --name <installed-name>, restart VS Code with OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta and check relayhall connector telemetry status --name <installed-name> after a Copilot interaction. On other profiles or without this client, use only a trusted local relay with protected credential storage or leave export off and report the missing relay. Distinguish presence from confirmed metrics."] if harness == "vscode" else []),
        f'6. Open the "{MCP_SERVER_ALIAS}" MCP server, call relayhall_brief_compile with {{"session": true}}, and give '
        "me a compact readiness matrix with real ids and any remaining gaps.",
        "Do not arm or claim unrelated work.",
    ])


# ─── shared helpers ──────────────────────────────────────────────────────────

UUID_PATTERN = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
# What the prompt may carry from the board's answers: the prompt is text an agent
# runs, so every value placed in it has a plain, quote-free shape.
SAFE = {
    "pairingCode": re.compile(r"^[A-Za-z0-9-]{4,64}$"),
    "archiveFilename": re.compile(r"^[A-Za-z0-9._-]{1,200}$"),
    "archiveSha256": re.compile(r"^[0-9a-f]{64}$"),
    "instanceKeyFingerprint": re.compile(r"^[0-9A-Za-z:_-]{8,200}$"),
    "platform": re.compile(r"^[a-z0-9-]{1,40}$"),
    "slug": re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$"),
}
STEP_UP_ONLY_SCOPES = ("tasks:verify",)
ROOT_SCOPE = "root"


def fail(message, code):
    print(f"❌ {inert_error(message)}", file=sys.stderr)
    sys.exit(code)


def exact_uuid(value, what):
    text = str(value or "").strip()
    if not UUID_PATTERN.fullmatch(text):
        fail(f"{what} must be an exact UUID; nothing was sent.", 2)
    return text.lower()


def envelope_of(text):
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def exit_code(status):
    if status is None:
        return 7
    if status < 400:
        return 0
    if status in (401, 403):
        return 3
    if status == 404:
        return 4
    if status in (409, 412):
        return 5
    if status in (400, 422):
        return 6
    return 7


def refuse_answer(status, text, what):
    envelope = envelope_of(text)
    message = envelope.get("message") or envelope.get("error") or f"HTTP {status}"
    stable = envelope.get("code") or ""
    text = f"{what}: {message}" + (f" [{stable}]" if stable else "")
    print(f"❌ {inert_error(text)}", file=sys.stderr)
    sys.exit(exit_code(status))


HOSTNAME_PATTERN = re.compile(
    r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$"
)


def _validate_origin_parts(parts, message):
    if parts.scheme not in ("http", "https") or not parts.netloc or "@" in parts.netloc:
        fail(message, 2)
    try:
        port = parts.port
        host = parts.hostname
    except ValueError:
        fail(message, 2)
    if not host or any(c.isspace() for c in parts.netloc):
        fail(message, 2)
    is_ip = False
    try:
        ipaddress.ip_address(host)
        is_ip = True
    except ValueError:
        is_ip = False
    if not is_ip and not HOSTNAME_PATTERN.fullmatch(host):
        fail(message, 2)
    expected_host = f"[{host}]" if ":" in host else host
    expected_netloc = f"{expected_host}:{port}" if port is not None else expected_host
    if parts.netloc != expected_netloc:
        fail(message, 2)
    return f"{parts.scheme}://{parts.netloc}"


def board_origin(api_url):
    """The board's origin (scheme://host[:port]) from the CLI's API address."""
    parts = urllib.parse.urlsplit(str(api_url or "").strip())
    return _validate_origin_parts(
        parts,
        "The board's address could not be read from --api; pass --board https://<board>.",
    )


def checked_board(value):
    text = str(value or "").strip()
    parts = urllib.parse.urlsplit(text)
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        fail("--board is the board's origin only, e.g. https://board.example (no path, query or user part).", 2)
    return _validate_origin_parts(
        parts,
        "--board must be a well-formed http(s) origin only, e.g. https://board.example (valid host, optional port, no path/query/userinfo).",
    )


# ─── the identity (K4, K2: no rh_ credential) ────────────────────────────────

def session_transport(session_module, api_url, config_dir, explicit_token):
    """The kept `login --account` session, or a refusal before anything is sent."""
    if explicit_token and str(explicit_token).startswith("rh_"):
        fail("Pairing is the person's act: an rh_ credential (RELAYHALL_TOKEN or --token) never pairs or approves "
             "a device, so nothing was sent. Run it in your own terminal without RELAYHALL_TOKEN, signed in with "
             "`relayhall login --account <your handle>`.", 3)
    if explicit_token:
        print("ℹ️  --token/RELAYHALL_TOKEN is not used here: pairing uses your kept `login --account` session.",
              file=sys.stderr)
    kept = session_module.load_session(config_dir, api_url)
    if not kept:
        fail(f"Pairing needs your Account's login session; none is kept for {api_url}, so nothing was sent. Run "
             "`relayhall login --account <your handle>` first.", 3)
    return session_module.Transport(api_url, cookie=kept["cookie"], account=kept.get("account"))


# ─── pair ────────────────────────────────────────────────────────────────────

def pair_scopes(credential_scopes, delegable, harness_scopes):
    """K1: the harness set, limited to the credential's scopes and to what is delegable now; no step-up-only scope."""
    return [scope for scope in harness_scopes
            if scope in credential_scopes and scope in delegable and scope not in STEP_UP_ONLY_SCOPES]


def _get_json(transport, path, what):
    status, text = transport.call("GET", path)
    if status is None or status >= 400:
        refuse_answer(status, text, what)
    return envelope_of(text)


def _find_connector(transport, connector_id):
    envelope = _get_json(transport, "/principals/me/connectors", "Your connections could not be read")
    for item in envelope.get("connectors") or []:
        if isinstance(item, dict) and str(item.get("principalId") or "").lower() == connector_id:
            return item
    fail(f"Connector {connector_id} is not one of your connections; nothing was reserved.", 4)


def _live_credential(connector, chosen_id):
    live = [c for c in connector.get("credentials") or [] if isinstance(c, dict) and c.get("state") == "live"]
    if chosen_id:
        for credential in live:
            if str(credential.get("id") or "").lower() == chosen_id:
                return credential
        fail(f"Credential {chosen_id} is not a live credential of this connection; nothing was reserved.", 4)
    if len(live) > 1:
        ids = ", ".join(str(c.get("id")) for c in live)
        fail(f"This connection has {len(live)} live credentials ({ids}); pass --from-credential to say which one "
             "the new computer starts from. Nothing was reserved.", 2)
    return live[0] if live else None


SUPPORTED_PAIR_PLATFORMS = (
    "windows-x64",
    "darwin-arm64",
    "darwin-x64",
    "linux-x64",
    "linux-arm64",
)


def run_pair(args, transport, api_url, harnesses, harness_scopes):
    connector_id = exact_uuid(args.connector_id, "connector")
    from_credential = exact_uuid(args.from_credential, "--from-credential") if getattr(args, "from_credential", None) else None
    harness = args.harness
    if harness not in harnesses:
        fail(f"--harness must be one of {', '.join(sorted(harnesses))}.", 2)
    platform = (getattr(args, "platform", None) or "windows-x64").strip()
    if not SAFE["platform"].fullmatch(platform):
        fail("--platform is a client platform name such as windows-x64.", 2)
    if platform not in SUPPORTED_PAIR_PLATFORMS:
        fail(
            f"Unsupported client platform {platform!r}; supported platforms: {', '.join(SUPPORTED_PAIR_PLATFORMS)}. "
            "Nothing was reserved.",
            5,
        )
    origin = checked_board(args.board) if getattr(args, "board", None) else board_origin(api_url)
    explicit_scopes = None
    if getattr(args, "scopes", None) is not None:
        explicit_scopes = [s.strip() for s in args.scopes.split(",") if s.strip()]
        outside = [s for s in explicit_scopes if s not in harness_scopes or s in STEP_UP_ONLY_SCOPES]
        if not explicit_scopes or outside:
            fail("--scopes names scopes from the harness set only, never a step-up-only scope "
                 f"({', '.join(STEP_UP_ONLY_SCOPES)}); nothing was reserved."
                 + (f" Not allowed: {', '.join(outside)}." if outside else ""), 2)

    # The agent-first path only when confirmation is guaranteed (design section 4; K3).
    policy = _get_json(transport, "/connectors/pairing/policy", "The pairing policy could not be read")
    confirm = policy["policy"].get("confirmNewDevice") if isinstance(policy.get("policy"), dict) else None
    if confirm is not True:
        fail("Device confirmation is off on this board (or could not be read), so a pairing code alone would release "
             "a token. Nothing was reserved: set the computer up by hand with a one-time token instead.", 5)
    status_envelope = _get_json(transport, f"/connectors/client/status?platform={urllib.parse.quote(platform)}",
                                "The client distribution status could not be read")
    fingerprint = status_envelope.get("instanceKeyFingerprint")
    served = None
    for entry in status_envelope.get("platforms") or []:
        if isinstance(entry, dict) and entry.get("platform") == platform and entry.get("servable") is True:
            served = entry
            break
    if not status_envelope.get("configured"):
        fail("No client signing key is configured on this board, so it serves no signed client. Nothing was reserved.", 5)
    if served is None:
        fail(f"No signed client is served for {platform} on this board. Nothing was reserved.", 5)
    if not fingerprint:
        fail("This board has no instance key for its signed client. Nothing was reserved.", 5)

    connector = _find_connector(transport, connector_id)
    if connector.get("connectorOrigin") not in (None, "registry") or connector.get("status") != "active":
        fail("Only an active connection you registered can pair a computer; nothing was reserved.", 5)
    service = connector.get("service") if isinstance(connector.get("service"), dict) else {}
    name = str(service.get("name") or connector.get("displayName") or connector.get("handle") or connector_id)
    slug = str(service.get("slug") or "")
    credential = _live_credential(connector, from_credential)
    transport_kind = credential.get("transport") if credential and credential.get("transport") in ("mcp", "api") else "any"

    me = _get_json(transport, "/principals/me", "Your session's scopes could not be read")
    delegable = [s for s in (me.get("delegableScopes") or []) if s != ROOT_SCOPE]
    start = (credential.get("effectiveScopes") or credential.get("scopes") or []) if credential else list(harness_scopes)
    target_scopes = explicit_scopes if explicit_scopes is not None else harness_scopes
    scopes = pair_scopes(start, delegable, target_scopes)
    if explicit_scopes is not None:
        dropped = [s for s in explicit_scopes if s not in scopes]
        if not scopes:
            fail("None of the requested --scopes can be passed from this connection's credential and your current session; "
                 "nothing was reserved.", 3)
        if dropped:
            print(f"⚠️  Trimmed --scopes to what this connection and your session may pass on; "
                  f"excluded: {', '.join(dropped)}.", file=sys.stderr)
    elif not scopes:
        fail("None of this connection's scopes can be passed to a new computer now; nothing was reserved.", 3)

    status, text = transport.call("POST", f"/connectors/{connector_id}/pairing",
                                  {"scopes": scopes, "transport": transport_kind, "label": name[:128]})
    if status is None or status >= 400:
        refuse_answer(status, text, "The pairing code was not made")
    reservation = envelope_of(text).get("reservation") or {}
    reservation_id = str(reservation.get("id") or "")
    if reservation.get("confirmNewDevice") is not True:
        # K3: confirmation was switched off after the policy read. Cancel; never show the code.
        cancelled = False
        if UUID_PATTERN.fullmatch(reservation_id):
            cancel_status, _ = transport.call("DELETE", f"/connectors/{connector_id}/pairing/{reservation_id}")
            cancelled = cancel_status is not None and cancel_status < 400
        fail("Device confirmation was switched off on this board while the code was made, so "
             + ("the code was cancelled and is not shown." if cancelled else
                f"the code is not shown; cancel it with `relayhall connectors pairing deny {connector_id} "
                f"{reservation_id or '<reservation>'}`.")
             + " Set the computer up by hand with a one-time token instead.", 5)

    values = {
        "pairingCode": str(reservation.get("pairingCode") or ""),
        "archiveFilename": str(served.get("archiveFilename") or ""),
        "archiveSha256": str(served.get("archiveSha256") or ""),
        "instanceKeyFingerprint": str(fingerprint),
        "platform": platform,
    }
    for key, value in values.items():
        if not SAFE[key].fullmatch(value):
            fail(f"The board's answer carries an unexpected {key}; the prompt is not printed. Cancel the code with "
                 f"`relayhall connectors pairing deny {connector_id} {reservation_id}`.", 7)
    if slug and not SAFE["slug"].fullmatch(slug):
        slug = ""
    prompt = compose_pairing_bootstrap_prompt(
        origin=origin, harness=harness, harness_label=harnesses[harness]["label"], platform=platform,
        archive_filename=values["archiveFilename"], archive_sha256=values["archiveSha256"],
        instance_key_fingerprint=values["instanceKeyFingerprint"], pairing_code=values["pairingCode"],
        connector_name=slug or None,
        trust_root=served.get("signerKind") if served.get("signerKind") in ("publisher", "instance") else None,
    )
    if getattr(args, "json", False):
        print(json.dumps({"reservation": reservation, "prompt": prompt}, ensure_ascii=False, indent=2))
        return 0
    print(f"✅ Pairing code made for {inert_error(name)} ({connector_id}).")
    print(f"   Reservation {inert_error(reservation_id)}, expires {inert_error(str(reservation.get('expiresAt')))}; "
          f"the new computer's token gets {len(scopes)} scope(s). The code is shown only now.")
    print("   The first computer stays connected; once this one pairs, the connection has one token per computer.")
    print()
    print("Paste this setup prompt into the agent's chat on the computer to pair:")
    print("-" * 72)
    print(prompt)
    print("-" * 72)
    print()
    print("When the installer on that computer prints three words, approve the device yourself on the RelayHall page")
    print("(My connections > Pair a computer) or in your own terminal:")
    print(f"   relayhall connectors pairing approve {connector_id} {reservation_id}")
    print("   It shows the device name and the three words first. Deny it with `pairing deny` if they differ.")
    return 0


# ─── pairing list | approve | deny ───────────────────────────────────────────

def _reservations(transport, connector_id):
    envelope = _get_json(transport, f"/connectors/{connector_id}/pairing", "The pairing status could not be read")
    return [r for r in envelope.get("reservations") or [] if isinstance(r, dict)]


def run_list(args, transport):
    connector_id = exact_uuid(args.connector_id, "connector")
    status, text = transport.call("GET", f"/connectors/{connector_id}/pairing")
    if status is None or status >= 400:
        refuse_answer(status, text, "The pairing status could not be read")
    if getattr(args, "json", False):
        print(text)
        return 0
    envelope = envelope_of(text)
    rows = [r for r in envelope.get("reservations") or [] if isinstance(r, dict)]
    policy = envelope.get("policy") if isinstance(envelope.get("policy"), dict) else {}
    print(f"Device confirmation: {'on' if policy.get('confirmNewDevice') is True else 'off'}")
    if not rows:
        print("No pairing codes for this connection.")
        return 0
    for row in rows:
        device = row.get("deviceName") or "-"
        print(f"  {inert_error(str(row.get('id')))}  {inert_error(str(row.get('state')))}  "
              f"device: {inert_error(str(device))}  expires: {inert_error(str(row.get('expiresAt')))}")
        if row.get("state") == "awaiting_approval":
            print(f"    waiting for your approval; words: {inert_error(str(row.get('phrase') or '-'))}")
    return 0


def run_approve(args, transport, stdin=None, stdout=None):
    """K2: an interactive terminal only; the device name and three words first; then a typed yes."""
    stdin = stdin if stdin is not None else sys.stdin
    stdout = stdout if stdout is not None else sys.stdout
    connector_id = exact_uuid(args.connector_id, "connector")
    reservation_id = exact_uuid(args.reservation_id, "reservation")
    if not (_is_terminal(stdin) and _is_terminal(stdout)):
        fail("Approving a device is the person's act at an interactive terminal: standard input and standard output "
             "must both be a terminal (no piped answer), so nothing was sent. The person who owns this connection "
             "approves it on the RelayHall page or in their own terminal.", 2)
    status, text = transport.call("GET", f"/connectors/{connector_id}/pairing/{reservation_id}")
    if status == 404:
        fail(f"Pairing code {reservation_id} was not found on this connection; nothing was approved.", 4)
    if status is None or status >= 400:
        refuse_answer(status, text, "The pairing status could not be read")
    row = envelope_of(text).get("reservation")
    if not isinstance(row, dict):
        fail(f"Pairing code {reservation_id} was not found on this connection; nothing was approved.", 4)
    if row.get("state") != "awaiting_approval":
        fail(f"No device is waiting for approval on this code (state: {row.get('state')}); nothing was approved.", 5)
    device = str(row.get("deviceName") or "Unknown device")
    phrase = str(row.get("phrase") or "")
    if not phrase:
        fail("The board did not return the three words for this device; nothing was approved.", 7)
    stdout.write("A device is waiting for your approval:\n")
    stdout.write(f"   Device:  {inert_error(device)}\n")
    stdout.write(f"   System:  {inert_error(str(row.get('deviceOs') or '-'))}, client {inert_error(str(row.get('clientVersion') or '-'))}\n")
    stdout.write(f"   Words:   {inert_error(phrase)}\n")
    stdout.write("Approve it only if these are the three words the installer printed on that computer.\n")
    stdout.write("Approve this device? Type yes to approve [y/N]: ")
    stdout.flush()
    answer = stdin.readline()
    if not isinstance(answer, str) or answer.strip().lower() not in ("y", "yes"):
        stdout.write("\n")
        fail("Not approved; nothing was sent. Deny it with `relayhall connectors pairing deny` if it is not yours.", 1)
    status, text = transport.call("POST", f"/connectors/{connector_id}/pairing/{reservation_id}/approve", {})
    if status is None or status >= 400:
        refuse_answer(status, text, "The device was not approved")
    approved = envelope_of(text).get("reservation") or {}
    stdout.write(f"✅ Approved {inert_error(str(approved.get('deviceName') or device))}. "
                 "Its installer receives the token on its next check.\n")
    return 0


def run_deny(args, transport):
    connector_id = exact_uuid(args.connector_id, "connector")
    reservation_id = exact_uuid(args.reservation_id, "reservation")
    status, text = transport.call("POST", f"/connectors/{connector_id}/pairing/{reservation_id}/deny", {})
    if status is None or status >= 400:
        refuse_answer(status, text, "The pairing code was not denied")
    if getattr(args, "json", False):
        print(text)
        return 0
    print(f"✅ Denied: pairing code {reservation_id} is cancelled; no token is issued for it.")
    return 0


def _is_terminal(stream):
    try:
        return bool(stream.isatty())
    except (AttributeError, ValueError, OSError):
        return False


# ─── parser ──────────────────────────────────────────────────────────────────

def register(connectors_sub, harness_names):
    p_pair = connectors_sub.add_parser(
        "pair",
        help="Make a pairing code and the agent's setup prompt for one of your connections (login session)",
        description="Reserve a pairing code for one of your connections and print the setup prompt to paste into "
                    "the agent on the computer to pair. Needs your kept `relayhall login --account` session; an rh_ "
                    "credential is refused. You approve the device yourself with `relayhall connectors pairing "
                    "approve` in your own terminal, after checking its three words.")
    p_pair.add_argument("connector_id", help="Connector principal UUID (exact; see `relayhall connectors list`)")
    p_pair.add_argument("--harness", required=True, choices=sorted(harness_names), help="The agent on that computer")
    p_pair.add_argument("--platform", default="windows-x64", help="That computer's client platform (windows-x64, darwin-arm64, darwin-x64, linux-x64, linux-arm64; default windows-x64)")
    p_pair.add_argument("--from-credential", dest="from_credential",
                        help="The live credential whose scopes the new computer starts from (when there are several)")
    p_pair.add_argument("--scopes", help="Comma-separated scopes from the harness set, cut to the connection's credential and your session (default: the connection's own)")
    p_pair.add_argument("--board", help="The board origin the prompt names (default: the origin of --api)")
    p_pair.add_argument("--json", action="store_true", help="Raw JSON (carries the pairing code)")

    p_pairing = connectors_sub.add_parser("pairing", help="Pairing codes of one connection: list, approve, deny (login session)")
    pairing_sub = p_pairing.add_subparsers(dest="pairing_command")
    p_list = pairing_sub.add_parser("list", help="Pairing codes and waiting devices of one connection")
    p_list.add_argument("connector_id", help="Connector principal UUID (exact)")
    p_list.add_argument("--json", action="store_true", help="Raw JSON envelope")
    p_approve = pairing_sub.add_parser(
        "approve", help="Approve a waiting device (interactive terminal only; shows its name and three words first)")
    p_approve.add_argument("connector_id", help="Connector principal UUID (exact)")
    p_approve.add_argument("reservation_id", help="Pairing reservation UUID (exact; see `pairing list`)")
    p_deny = pairing_sub.add_parser("deny", help="Deny a waiting device or cancel a pairing code")
    p_deny.add_argument("connector_id", help="Connector principal UUID (exact)")
    p_deny.add_argument("reservation_id", help="Pairing reservation UUID (exact)")
    p_deny.add_argument("--json", action="store_true", help="Raw JSON envelope")
    return p_pairing
