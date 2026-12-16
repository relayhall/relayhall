"""Provider capability contract and verified launch matrix for Windows connectors
(Task 2a1cdd41: OpenAI Codex CLI, Antigravity, Claude Code, DeepSeek, and newly
registered providers).

Stdlib-only. Keeps unattended fresh bounded execution strictly distinct from
interactive conversations, and fails closed whenever a provider lacks verified
publisher trust, MCP isolation, custody/cancellation, or role support.
"""
import datetime
import os
import re

ADAPTER_CONTRACT_SCHEMA = "rh.connector-adapter/1"
PROVIDER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
ROLE_KINDS = ("implement", "verify", "shepherd", "notify", "manual_open")
EXECUTION_ROLES = ("implement", "verify", "shepherd")
SUPPORTED_USAGE_SCHEMAS = ("rh.ai.telemetry/1.0", "rh.ai.telemetry/1.1", "rh.ai.telemetry/1.2")


class AdapterRefusal(Exception):
    """Typed refusal when a provider cannot launch unattended for a requested act."""

    def __init__(self, code, detail=None):
        super().__init__(detail or code)
        self.code = code
        self.detail = detail or code


BUILTIN_CONTRACTS = {
    "claude-code": {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "providerId": "claude-code",
        "displayName": "Claude Code",
        "unattendedStart": "qualified",
        "notificationOnly": True,
        "manualOpen": True,
        "telemetryMode": "supported",
        "supportedRoles": ["implement", "verify", "shepherd"],
        "isolationMode": "strict-mcp-config",
        "publisherTrustProduct": "claude-code",
        "supportsInteractiveInjection": False,
        "qualificationState": "qualified",
        "missingSupport": [],
        "launchNotes": (
            "Fresh bounded subprocess (`claude -p --strict-mcp-config`) in a private run folder "
            "with verified publisher trust (Anthropic, PBC) and closed stdin."
        ),
    },
    "codex": {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "providerId": "codex",
        "displayName": "OpenAI Codex CLI",
        "unattendedStart": "qualified",
        "notificationOnly": True,
        "manualOpen": True,
        "telemetryMode": "unsupported",
        "supportedRoles": ["implement", "verify"],
        "isolationMode": "ignore-user-config",
        "publisherTrustProduct": "codex",
        "supportsInteractiveInjection": False,
        "qualificationState": "qualified",
        "missingSupport": ["otlp_telemetry_export_pending_sc2"],
        "launchNotes": (
            "Fresh bounded subprocess (`codex exec --json --ignore-user-config`) with Microsoft Store "
            "package/binary trust, isolation probe, and non-expired authorization; routine OTLP export "
            "remains unsupported until S-C2 (ring usage envelopes are supported)."
        ),
    },
    "hermes": {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "providerId": "hermes",
        "displayName": "Hermes CLI",
        "unattendedStart": "qualified",
        "notificationOnly": True,
        "manualOpen": True,
        "telemetryMode": "sqlite-collector",
        "supportedRoles": ["implement", "verify", "shepherd"],
        "isolationMode": "isolated-hermes-home",
        "publisherTrustProduct": "hermes",
        "supportsInteractiveInjection": False,
        "qualificationState": "qualified",
        "missingSupport": [],
        "launchNotes": (
            "Fresh bounded subprocess (`hermes chat -q ... --source tool-task-<id>`) in an isolated "
            "per-run HERMES_HOME config.yaml with SHA-256 binary integrity check, isolation probe, and "
            "closed stdin; read-only state.db collector reports session telemetry."
        ),
    },
    "antigravity": {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "providerId": "antigravity",
        "displayName": "Antigravity",
        "unattendedStart": "qualified",
        "notificationOnly": True,
        "manualOpen": True,
        "telemetryMode": "transcript-collector",
        "supportedRoles": ["implement", "verify", "shepherd"],
        "isolationMode": "isolated-agy-home",
        "publisherTrustProduct": "antigravity",
        "supportsInteractiveInjection": False,
        "qualificationState": "qualified",
        "missingSupport": [],
        "launchNotes": (
            "Fresh bounded subprocess (`agy -p ... --output-format stream-json --settings <run>/settings.json`) "
            "in an isolated per-run HOME/USERPROFILE `.gemini` folder holding ONLY the `relayhall` MCP proxy, "
            "with closed stdin, workspace `.agents/mcp_config.json` isolation guard, and SHA-256 binary custody; "
            "never injects prompts into an open conversation, and retains transcript telemetry & notify-only mode."
        ),
    },
    "deepseek": {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "providerId": "deepseek",
        "displayName": "DeepSeek",
        "unattendedStart": "unsupported",
        "notificationOnly": True,
        "manualOpen": False,
        "telemetryMode": "unsupported",
        "supportedRoles": ["notify"],
        "isolationMode": "unqualified",
        "publisherTrustProduct": None,
        "supportsInteractiveInjection": False,
        "qualificationState": "unqualified",
        "missingSupport": [
            "verified_runtime_adapter",
            "publisher_trust_chain",
            "mcp_isolation_proof",
            "usage_telemetry_mapping",
        ],
        "launchNotes": (
            "Registration is distinct from launch capability. Notification-only until an adapter passes "
            "publisher trust, MCP isolation, cancellation, evidence, and cost qualification."
        ),
    },
}


def _copy_contract(raw):
    out = dict(raw)
    out["supportedRoles"] = list(raw.get("supportedRoles") or [])
    out["missingSupport"] = list(raw.get("missingSupport") or [])
    return out


def _iso_utc_valid(raw):
    if not isinstance(raw, str) or not raw.strip():
        return False
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(text)
    except ValueError:
        return False
    return dt.tzinfo is not None


def validate_custom_adapter_contract(provider_id, declaration):
    """Evaluate a custom or newly registered provider adapter contract.

    Fail closed: unless every safety and runtime qualification proof is explicitly
    present and valid, the returned contract keeps `unattendedStart: "unsupported"`
    and lists exact `missingSupport` codes.
    """
    pid = str(provider_id or "").strip().lower()
    if not PROVIDER_ID_RE.fullmatch(pid):
        raise AdapterRefusal("INVALID_PROVIDER_ID", "providerId must match [a-z0-9][a-z0-9._-]{0,63}")

    if declaration is None:
        return {
            "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
            "providerId": pid,
            "displayName": pid,
            "unattendedStart": "unsupported",
            "notificationOnly": True,
            "manualOpen": False,
            "telemetryMode": "unsupported",
            "supportedRoles": ["notify"],
            "isolationMode": "unqualified",
            "publisherTrustProduct": None,
            "supportsInteractiveInjection": False,
            "qualificationState": "unqualified",
            "missingSupport": [
                "adapter_contract_declaration",
                "publisher_trust_proof",
                "mcp_isolation_proof",
                "cancellation_and_cleanup_proof",
                "usage_telemetry_mapping",
            ],
            "launchNotes": (
                "Newly registered provider defaults to notification-only/unsupported until a qualified "
                "rh.connector-adapter/1 contract passes verification."
            ),
        }

    if not isinstance(declaration, dict):
        raise AdapterRefusal("INVALID_ADAPTER_CONTRACT", "Adapter contract must be a JSON object.")

    missing = []
    if declaration.get("schemaVersion") != ADAPTER_CONTRACT_SCHEMA:
        missing.append("schema_version")
    if declaration.get("providerId") not in (None, pid):
        missing.append("provider_id_mismatch")
    if declaration.get("publisherTrustVerified") is not True:
        missing.append("publisher_trust_proof")
    if declaration.get("isolationVerified") is not True:
        missing.append("mcp_isolation_proof")
    if declaration.get("processCleanupVerified") is not True:
        missing.append("cancellation_and_cleanup_proof")
    if declaration.get("supportsInteractiveInjection") is not False:
        missing.append("interactive_injection_not_prohibited")
    exe = declaration.get("executablePath")
    if not isinstance(exe, str) or not os.path.isabs(exe):
        missing.append("executable_path")
    iso_args = declaration.get("isolationArgs")
    if not isinstance(iso_args, list) or not iso_args or not all(isinstance(a, str) and a for a in iso_args):
        missing.append("isolation_args")
    usage_schema = declaration.get("usageSchema")
    if usage_schema not in SUPPORTED_USAGE_SCHEMAS:
        missing.append("usage_telemetry_mapping")
    if not _iso_utc_valid(declaration.get("qualifiedAt")):
        missing.append("qualified_timestamp")
    roles = declaration.get("supportedRoles")
    valid_exec_roles = (
        isinstance(roles, list)
        and len(roles) > 0
        and all(isinstance(r, str) and r in EXECUTION_ROLES for r in roles)
    )
    if not valid_exec_roles:
        missing.append("supported_execution_roles")

    display_name = str(declaration.get("displayName") or pid)[:80]
    qualified = len(missing) == 0
    return {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "providerId": pid,
        "displayName": display_name,
        "unattendedStart": "qualified" if qualified else "unsupported",
        "notificationOnly": bool(declaration.get("notificationOnly", True)),
        "manualOpen": bool(declaration.get("manualOpen", False)),
        "telemetryMode": "supported" if qualified else "unsupported",
        "supportedRoles": list(roles) if qualified else ["notify"],
        "isolationMode": str(declaration.get("isolationMode") or ("qualified-custom" if qualified else "unqualified")),
        "publisherTrustProduct": declaration.get("publisherTrustProduct") if qualified else None,
        "supportsInteractiveInjection": False,
        "qualificationState": "qualified" if qualified else "unqualified",
        "missingSupport": missing,
        "launchNotes": (
            f"Qualified custom adapter ({declaration.get('isolationMode') or 'isolated subprocess'})"
            if qualified
            else "Custom adapter failed qualification checks; unattended execution remains refused."
        ),
    }


def resolve_provider_contract(provider_id, custom_adapters=None):
    """Return the normalized capability contract for built-in or newly registered providers."""
    pid = str(provider_id or "").strip().lower()
    if pid in BUILTIN_CONTRACTS:
        return _copy_contract(BUILTIN_CONTRACTS[pid])
    custom_map = custom_adapters if isinstance(custom_adapters, dict) else {}
    return validate_custom_adapter_contract(pid or "newly-registered", custom_map.get(pid))


def evaluate_provider_readiness(
    provider_id,
    *,
    role=None,
    trust_ok=None,
    isolation_ok=None,
    auth_valid=True,
    auth_expired=False,
    profile_stale=False,
    workdir_ok=True,
    custom_adapters=None,
):
    """Combine the provider contract with live local checks into an honest readiness report."""
    contract = resolve_provider_contract(provider_id, custom_adapters=custom_adapters)
    missing = list(contract["missingSupport"])
    reasons = []

    if contract["unattendedStart"] != "qualified":
        if contract["manualOpen"]:
            reasons.append("ADAPTER_MANUAL_ONLY")
        else:
            reasons.append("ADAPTER_UNSUPPORTED")
    else:
        if role and role not in contract["supportedRoles"]:
            reasons.append("ROLE_NOT_SUPPORTED")
            missing.append(f"role:{role}")
        if trust_ok is False:
            reasons.append("UNTRUSTED_BINARY")
            missing.append("binary_publisher_trust")
        if isolation_ok is False:
            reasons.append("HARNESS_CONFIG_NOT_ISOLATED")
            missing.append("isolation_probe")
        if not auth_valid or auth_expired:
            reasons.append("AUTH_EXPIRED" if auth_expired else "AUTH_INVALID")
            missing.append("valid_authorization")
        if profile_stale:
            reasons.append("PROFILE_STALE")
            missing.append("fresh_role_profile")
        if not workdir_ok:
            reasons.append("WORKDIR_NOT_CONFIGURED")
            missing.append("approved_workdir")

    can_launch = contract["unattendedStart"] == "qualified" and len(reasons) == 0
    if can_launch:
        effective = "supported"
    elif contract["manualOpen"] and contract["unattendedStart"] != "qualified":
        effective = "manual_open"
    elif contract["notificationOnly"] and contract["unattendedStart"] != "qualified":
        effective = "notification_only"
    elif contract["unattendedStart"] == "qualified":
        effective = "blocked"
    else:
        effective = "unsupported"

    return {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "providerId": contract["providerId"],
        "displayName": contract["displayName"],
        "effectiveState": effective,
        "unattendedStart": contract["unattendedStart"],
        "canLaunchUnattended": can_launch,
        "notificationOnly": contract["notificationOnly"],
        "manualOpen": contract["manualOpen"],
        "telemetryMode": contract["telemetryMode"],
        "supportedRoles": list(contract["supportedRoles"]),
        "isolationMode": contract["isolationMode"],
        "interactiveInjectionPrevented": True,
        "missingSupport": sorted(set(missing)),
        "reasons": reasons,
        "launchNotes": contract["launchNotes"],
    }


def provider_capability_matrix(custom_adapters=None, readiness_by_provider=None):
    """Build the ordered provider capability matrix covering all built-ins plus any custom providers."""
    ordered = ["claude-code", "codex", "hermes", "antigravity", "deepseek"]
    if isinstance(custom_adapters, dict):
        for pid in sorted(custom_adapters):
            norm = str(pid).strip().lower()
            if norm and norm not in ordered:
                ordered.append(norm)
    if "newly-registered" not in ordered and not (
        isinstance(custom_adapters, dict) and any(k not in BUILTIN_CONTRACTS for k in custom_adapters)
    ):
        ordered.append("newly-registered")

    probes = readiness_by_provider if isinstance(readiness_by_provider, dict) else {}
    rows = []
    for pid in ordered:
        probe = probes.get(pid) if isinstance(probes.get(pid), dict) else {}
        rows.append(
            evaluate_provider_readiness(
                pid,
                trust_ok=probe.get("trustOk"),
                isolation_ok=probe.get("isolationOk"),
                auth_valid=probe.get("authValid", True),
                auth_expired=probe.get("authExpired", False),
                profile_stale=probe.get("profileStale", False),
                workdir_ok=probe.get("workdirOk", True),
                custom_adapters=custom_adapters,
            )
        )
    return {
        "schemaVersion": ADAPTER_CONTRACT_SCHEMA,
        "interactiveInjectionPrevented": True,
        "providers": rows,
    }


def assert_fresh_bounded_run(provider_id, *, role, spawn_context=None, custom_adapters=None):
    """Verify before spawning that the provider is qualified for fresh bounded execution
    and never attempts prompt injection into an open interactive session."""
    contract = resolve_provider_contract(provider_id, custom_adapters=custom_adapters)
    if contract["unattendedStart"] != "qualified":
        if contract["manualOpen"]:
            raise AdapterRefusal(
                "ADAPTER_MANUAL_ONLY",
                f"Provider {contract['providerId']} supports manual open and notifications only; "
                "unattended execution is unsupported and will not inject into an open conversation.",
            )
        raise AdapterRefusal(
            "ADAPTER_UNSUPPORTED",
            f"Provider {contract['providerId']} lacks a verified unattended runtime adapter.",
        )

    if role not in contract["supportedRoles"]:
        raise AdapterRefusal(
            "ROLE_NOT_SUPPORTED",
            f"Provider {contract['providerId']} does not support role {role!r}.",
        )

    if isinstance(spawn_context, dict):
        if spawn_context.get("injectIntoOpenConversation") or spawn_context.get("targetInteractivePid"):
            raise AdapterRefusal(
                "INTERACTIVE_SESSION_INJECTION_FORBIDDEN",
                "Unattended runs must launch in a fresh isolated process, never inject into an open conversation.",
            )
        if spawn_context.get("freshProcess") is False:
            raise AdapterRefusal("FRESH_SUBPROCESS_REQUIRED", "Provider launch requires a fresh bounded subprocess.")
        if spawn_context.get("stdinClosed") is False:
            raise AdapterRefusal("STDIN_MUST_BE_CLOSED", "Provider launch requires closed stdin (non-interactive).")
        if spawn_context.get("isolatedMcpConfig") is False:
            raise AdapterRefusal("HARNESS_CONFIG_NOT_ISOLATED", "Provider launch requires an isolated per-run MCP config.")

    return contract
