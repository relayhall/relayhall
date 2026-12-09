"""CLI commands for unified object sharing (`access targets|show` and `share`) — fce79f19."""
import json
import os
import re
import sys
from urllib.parse import quote, urlencode

try:
    from relayhall_inert import inert_error
except ModuleNotFoundError as _inert_missing:
    if _inert_missing.name != "relayhall_inert":
        raise
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from relayhall_inert import inert_error

UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
OBJECT_ACCESS_TYPES = ("project", "phase", "task", "report", "skill", "blueprint")
OBJECT_SHARE_ROLES = ("user", "manager", "admin")


def _valid_uuid(value, label):
    if not isinstance(value, str) or not UUID_RE.fullmatch(value.strip()):
        raise ValueError(f"Expected a valid UUID for {label}.")
    return value.strip().lower()


def refuse(result):
    """Print the board's refusal envelope inertly on stderr and exit 1."""
    print(inert_error(json.dumps(result, ensure_ascii=False)), file=sys.stderr)
    raise SystemExit(1)


def _call_api(api, method, path, body=None):
    try:
        if body is None:
            result = api(method, path, exit_on_error=False)
        else:
            result = api(method, path, body, exit_on_error=False)
    except TypeError:
        result = api(method, path) if body is None else api(method, path, body)
    if isinstance(result, dict) and result.get("success") is False:
        refuse(result)
    return result


def register_access_verbs(verbs):
    """Attach `access targets` and `access show` under the `access` command group."""
    targets = verbs.add_parser("targets", help="List shareable People and Groups for object sharing")
    targets.add_argument("--q", help="Filter People or Groups by handle, display name, or email")
    targets.add_argument("--limit", type=int, choices=range(1, 51), help="Maximum shareable targets to return (1-50)")

    show = verbs.add_parser("show", help="Inspect current grants, effective people, and viewer standing on an object")
    show.add_argument("object_type", choices=OBJECT_ACCESS_TYPES)
    show.add_argument("object_id", help="Exact object UUID")


def register_share(sub):
    """Attach top-level `relayhall share` command."""
    share = sub.add_parser("share", help="Preview or commit delegated object role shares on an object")
    share.add_argument("object_type", choices=OBJECT_ACCESS_TYPES)
    share.add_argument("object_id", help="Exact object UUID")
    share.add_argument("--account", action="append", default=[], help="Account principal UUID (repeatable)")
    share.add_argument("--group", action="append", default=[], help="Group UUID (repeatable)")
    share.add_argument("--role", choices=OBJECT_SHARE_ROLES, help="Role to grant or update (user, manager, admin)")
    share.add_argument("--expires", help="Optional ISO 8601 expiry instant")
    share.add_argument("--remove", action="append", default=[], help="Existing object role grant UUID to revoke (repeatable)")
    share.add_argument("--dry-run", action="store_true", help="Compute preview diff and step-up requirements without writing")
    share.add_argument("--step-up-token", help="Fresh object_share.admin step-up token when required")
    return share


def run_access_verb(args, api):
    action = getattr(args, "access_command", None)
    try:
        if action == "targets":
            query = {}
            if getattr(args, "q", None):
                query["q"] = args.q
            if getattr(args, "limit", None) is not None:
                query["limit"] = args.limit
            suffix = "?" + urlencode(query) if query else ""
            result = _call_api(api, "GET", "/object-access/shareable-targets" + suffix)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return result
        if action == "show":
            object_id = _valid_uuid(args.object_id, "object_id")
            path = f"/object-access/{quote(args.object_type, safe='')}/{quote(object_id, safe='')}"
            result = _call_api(api, "GET", path)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return result
    except ValueError as error:
        print(f"❌ {inert_error(error)}", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit("Use relayhall access preview|request|targets|show")


def run_share(args, api):
    try:
        object_id = _valid_uuid(args.object_id, "object_id")
        accounts = [_valid_uuid(a, "--account") for a in (getattr(args, "account", None) or [])]
        groups = [_valid_uuid(g, "--group") for g in (getattr(args, "group", None) or [])]
        removals = [_valid_uuid(r, "--remove") for r in (getattr(args, "remove", None) or [])]
        if not accounts and not groups and not removals:
            raise ValueError("Specify at least one --account, --group, or --remove grant UUID.")
        if (accounts or groups) and not getattr(args, "role", None):
            raise ValueError("--role <user|manager|admin> is required when adding or updating shares.")
        upserts = []
        for account_id in accounts:
            entry = {"subjectType": "account", "subjectId": account_id, "role": args.role}
            if getattr(args, "expires", None):
                entry["expiresAt"] = args.expires
            upserts.append(entry)
        for group_id in groups:
            entry = {"subjectType": "group", "subjectId": group_id, "role": args.role}
            if getattr(args, "expires", None):
                entry["expiresAt"] = args.expires
            upserts.append(entry)
        body = {"upserts": upserts, "removals": removals}
        base = f"/object-access/{quote(args.object_type, safe='')}/{quote(object_id, safe='')}"
        if getattr(args, "dry_run", False):
            path = base + "/preview"
        else:
            path = base + "/grants"
            if getattr(args, "step_up_token", None):
                body["stepUpToken"] = args.step_up_token
        result = _call_api(api, "POST", path, body)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return result
    except ValueError as error:
        print(f"❌ {inert_error(error)}", file=sys.stderr)
        raise SystemExit(2)
