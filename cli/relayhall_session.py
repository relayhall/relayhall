"""A person signs in AS ITSELF from the CLI, then files and decides change requests.

The universal change request (design ratified by owner ruling E325, section 9.3
and section 12 Q27 (a); train T2 slice S6):

  relayhall login --account <handle>      POST /auth/session; the session cookie is kept
  relayhall logout                        DELETE /auth/session; the kept cookie is removed
  relayhall access request preview|file|preview-bulk|file-bulk|bulk-items|status|withdraw  the SESSION door
  relayhall approval list|show|approve|deny                  the hub (/approvals), decide with a step-up

WHAT THE SESSION IS. `POST /auth/session` answers with an httpOnly cookie and no
token (it can never become an `Authorization: Bearer` value). This module keeps
that cookie, and only that cookie, in `<config dir>/session.json`, readable by
its owner only (0600), bound to the API it was issued by. It is sent ONLY as a
`Cookie` header, ONLY by the verbs of this module, and never printed.

IT NEVER WIDENS A CREDENTIAL. Signing in does not touch the cached break-glass
token or any `rh_` credential, and no other verb reads the session. The verbs
here choose their identity in this order: an explicit credential (`--token` or
RELAYHALL_TOKEN) first, exactly as every other verb would use it; then the
named-Account session; then the cached break-glass login. So an Agent or a
Connector configured with its own `rh_` credential keeps acting as itself,
whatever session the machine holds; and an `rh_` credential is refused before
anything is sent for the acts that are login-session acts (filing on the
session door, deciding). Without a named-Account session the CLI tier is
"bearer files on `relayhall access-request`, break-glass root decides" (Q27).

THE STEP-UP. Deciding needs a single-use step-up bound to (approval.decide, id),
minted at POST /auth/step-up by the SAME session that then decides, with the
password re-entered at a hidden terminal prompt (never an argument or the
environment; without a terminal nothing is sent: CLI step-up design C9,
owner ruling E645). The SSO arm is not in the CLI (design
section 14 R7). `relayhall approvals decide` carries a decision through a CLI
hand-off instead, with the step-up in the browser.

Exit codes are the CLI's stable ones: 0 ok, 2 usage, 3 auth/forbidden, 4 absent
or concealed, 5 conflict/stale, 6 validation, 7 transport/server.
"""
import getpass
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    from relayhall_inert import inert_error
    from relayhall_http import safe_urlopen
except ModuleNotFoundError as _inert_missing:
    if _inert_missing.name not in ('relayhall_inert', 'relayhall_http'):
        raise
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from relayhall_inert import inert_error
    from relayhall_http import safe_urlopen

SESSION_COOKIE = 'relayhall_session'
SESSION_FILE_NAME = 'session.json'
DECIDE_STEP_UP_ACTION = 'approval.decide'
APPROVAL_DECIDE_BATCH_ACTION = 'approval.decide_batch'
APPROVAL_BATCH_MAX = 10
CLI_USER_AGENT = 'relayhall-cli/1.0'
_UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', re.IGNORECASE)
_HEX64_RE = re.compile(r'^[0-9a-f]{64}$', re.IGNORECASE)
REASON_MIN, REASON_MAX = 20, 2000
TARGET_OBJECT_TYPES = ['task', 'phase', 'project', 'report', 'skill', 'personality', 'service', 'blueprint']
STATUSES = ['pending', 'approved', 'denied', 'collected', 'lapsed', 'fulfilled']
KINDS = ['change', 'grant', 'credential', 'authority-edit', 'agent-mint']
# My requests (card aa3f2a58, design v0.2 section 3.2): the states `GET /approvals?view=mine` takes; `open` is its default.
MINE_STATUSES = ['open', 'pending', 'approved', 'collected', 'denied', 'lapsed', 'fulfilled', 'all']
MINE_FLAGS = (('status', 'status'), ('kind', 'kind'), ('target_type', 'targetType'), ('filed_by', 'filedBy'),
              ('needs', 'needs'), ('limit', 'limit'), ('cursor', 'cursor'))


def add_mine_flags(parser):
    """The filters of `view=mine`, the same on the login-session verb and the hand-off verb."""
    parser.add_argument('--status', choices=MINE_STATUSES, help='Default open: pending, or approved and awaiting collect')
    parser.add_argument('--kind', choices=KINDS)
    parser.add_argument('--target-type', help='A change target type (kind change)')
    parser.add_argument('--filed-by', help='me, connectors, agents or a principal id of your own chain')
    parser.add_argument('--needs', choices=['someone-else', 'me'], help='Pending requests someone else (or you) must decide')
    parser.add_argument('--limit', type=int, help='1-100 (default 50)')
    parser.add_argument('--cursor', help='The nextCursor of the previous page')
    parser.add_argument('--json', action='store_true')


def mine_path(args):
    """`GET /approvals?view=mine` with the given filters, in a fixed order; the board validates every value."""
    query = [('view', 'mine')] + [(key, str(getattr(args, flag))) for flag, key in MINE_FLAGS
                                  if getattr(args, flag, None) not in (None, '')]
    return f'/approvals?{urllib.parse.urlencode(query)}'
LIFETIMES = ['keep', 'until-task', 'until-date']


def add_lifetime_flags(parser, what):
    """--lifetime and --revert-at: a change request's lifetime (design section 7.4)."""
    parser.add_argument('--lifetime', choices=LIFETIMES, help=f'How long the change lasts ({what})')
    parser.add_argument('--revert-at', help='For until-date (or until-task with a date): the ISO instant it ends')


def lifetime_of(args):
    """The `lifetime` body field, or None when no --lifetime was given (--revert-at alone is a usage error)."""
    choice = getattr(args, 'lifetime', None)
    revert_at = getattr(args, 'revert_at', None)
    if not choice:
        if revert_at:
            _fail('--revert-at needs --lifetime until-date or until-task', 2)
        return None
    lifetime = {'choice': choice}
    if revert_at:
        lifetime['revertAt'] = revert_at
    return lifetime


# ─── the kept session ────────────────────────────────────────────────────────

def session_path(config_dir):
    return os.path.join(config_dir, SESSION_FILE_NAME)


def _write_private(path, payload):
    """Write JSON readable by its owner only, replacing any earlier file atomically."""
    directory = os.path.dirname(path)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    temporary = f'{path}.{os.getpid()}.tmp'
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
        json.dump(payload, handle)
    os.replace(temporary, path)
    os.chmod(path, 0o600)


def load_session(config_dir, api_url, now=None):
    """The kept session for THIS API, or None (absent, unreadable, expired, or issued by another API)."""
    try:
        with open(session_path(config_dir), encoding='utf-8') as handle:
            kept = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(kept, dict) or not isinstance(kept.get('cookie'), str) or not kept['cookie']:
        return None
    if kept.get('api') != api_url.rstrip('/'):
        return None
    expires = kept.get('expiresAtEpoch')
    if not isinstance(expires, (int, float)) or expires <= (now if now is not None else time.time()):
        return None
    return kept


def forget_session(config_dir):
    try:
        os.remove(session_path(config_dir))
        return True
    except FileNotFoundError:
        return False


def _session_cookie(headers):
    """The value of the session cookie among the Set-Cookie headers, or None."""
    values = headers.get_all('Set-Cookie') if hasattr(headers, 'get_all') else headers.get('Set-Cookie', [])
    if isinstance(values, str):
        values = [values]
    for value in values or []:
        first = str(value).split(';', 1)[0].strip()
        name, _, cookie = first.partition('=')
        if name.strip() == SESSION_COOKIE and cookie:
            return cookie
    return None


def _epoch(iso):
    try:
        from datetime import datetime
        return datetime.fromisoformat(str(iso).replace('Z', '+00:00')).timestamp()
    except (TypeError, ValueError):
        return None


# ─── one HTTP call ───────────────────────────────────────────────────────────

def http_call(api_url, method, path, data=None, headers=None, timeout=30):
    """One call; returns (status, body_text, response_headers). Never raises for an HTTP status."""
    url = f"{api_url.rstrip('/')}{path}"
    body = json.dumps(data).encode() if data is not None else None
    request = urllib.request.Request(url, data=body, method=method)
    request.add_header('Content-Type', 'application/json')
    if not any(str(name).lower() == 'user-agent' for name in (headers or {})):
        request.add_header('User-Agent', CLI_USER_AGENT)
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    try:
        with safe_urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode(), response.headers
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode(), error.headers
    except (urllib.error.URLError, OSError) as error:
        message = f'Transport error: {error}'
        return None, json.dumps({'success': False, 'code': 'TRANSPORT_ERROR', 'message': message}), {}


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


def _envelope(text):
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _fail(message, code):
    """This module's one refusal printer: the message may quote the board, so all of it is made inert."""
    print(f'❌ {inert_error(message)}', file=sys.stderr)
    sys.exit(code)



def finish(status, text, as_json):
    """Print the answer (raw with --json) and exit with the stable code."""
    code = exit_code(status)
    if as_json:
        print(text)
        sys.exit(code)
    envelope = _envelope(text)
    if code != 0:
        message = inert_error(envelope.get('message') or envelope.get('error') or f'HTTP {status}')
        stable = inert_error(envelope.get('code') or '')
        print(f"❌ {message}{f' [{stable}]' if stable else ''}", file=sys.stderr)
        if envelope.get('rule'):
            print(f"   rule: {inert_error(envelope['rule'])}", file=sys.stderr)
        if envelope.get('suggestion'):
            print(f"   💡 {inert_error(envelope['suggestion'])}", file=sys.stderr)
        if isinstance(envelope.get('file'), dict) and envelope['file'].get('targetType'):
            print(f"   file: {inert_error(envelope['file'].get('cli', 'relayhall access-request file'))} --target-type {inert_error(envelope['file']['targetType'])}", file=sys.stderr)
        elif isinstance(envelope.get('notFileable'), dict) and envelope['notFileable'].get('reason'):
            print(f"   notFileable: {inert_error(envelope['notFileable']['reason'])}", file=sys.stderr)
        sys.exit(code)
    print(json.dumps(envelope, ensure_ascii=False, indent=2))
    sys.exit(0)


# ─── the identity a session verb uses ────────────────────────────────────────

class Transport:
    """How a session verb authenticates: a kept named-Account cookie, or a bearer value."""

    def __init__(self, api_url, cookie=None, bearer=None, account=None):
        self.api_url = api_url
        self.cookie = cookie
        self.bearer = bearer
        self.account = account

    def headers(self):
        if self.cookie is not None:
            return {'Cookie': f'{SESSION_COOKIE}={self.cookie}'}
        return {'Authorization': f'Bearer {self.bearer}'}

    def call(self, method, path, data=None, caller=http_call, extra_headers=None):
        headers = self.headers()
        if extra_headers:
            headers.update(extra_headers)
        status, text, _ = caller(self.api_url, method, path, data, headers)
        return status, text


def choose_transport(api_url, config_dir, explicit_token, cached_token, login_session_act):
    """The identity of one session verb, in the declared order (module docstring).

    `explicit_token` is --token or RELAYHALL_TOKEN (None when unset); `cached_token`
    is a callable for the cached break-glass login, called only when needed. An
    `rh_` credential is refused before anything is sent for a login-session act."""
    if explicit_token:
        if login_session_act and str(explicit_token).startswith('rh_'):
            _fail('This is a login-session act: an rh_ credential never performs it. Unset RELAYHALL_TOKEN (and --token) '
                  'and run `relayhall login --account <handle>`.', 3)
        return Transport(api_url, bearer=explicit_token)
    kept = load_session(config_dir, api_url)
    if kept:
        return Transport(api_url, cookie=kept['cookie'], account=kept.get('account'))
    token = cached_token()
    if login_session_act and str(token).startswith('rh_'):
        _fail('This is a login-session act: run `relayhall login --account <handle>` first.', 3)
    return Transport(api_url, bearer=token)


# ─── login / logout ──────────────────────────────────────────────────────────

def require_terminal(what):
    """Owner ruling E645: a password is typed at a hidden terminal prompt only, never an argument or the environment."""
    if not sys.stdin.isatty():
        _fail(f'{what} asks for the password at a hidden terminal prompt only; standard input is not a terminal, '
              'so nothing was sent', 2)


def cmd_login_account(args, api_url, config_dir, caller=http_call):
    """`relayhall login --account <handle>`: a named-Account login session, kept for the session verbs."""
    account = (args.account or '').strip()
    if not account:
        _fail('--account names the Account handle to sign in as', 2)
    # Owner ruling E645 (CLI step-up design C9): a hidden terminal prompt only; without a terminal nothing is sent.
    require_terminal('`relayhall login --account`')
    password = getpass.getpass(f'Password for {account}: ')
    status, text, headers = caller(api_url, 'POST', '/auth/session', {'account': account, 'password': password}, {})
    envelope = _envelope(text)
    if status != 200:
        message = envelope.get('message') or envelope.get('error') or f'HTTP {status}'
        hint = ''
        if envelope.get('code') == 'SESSIONS_DISABLED':
            hint = ' (this deployment does not offer per-Account login sessions)'
        _fail(f'Sign-in refused: {message}{hint}', exit_code(status) if status else 7)
    cookie = _session_cookie(headers)
    expires = _epoch(envelope.get('expiresAt'))
    if not cookie or expires is None:
        _fail('Sign-in answered without a session: nothing was kept', 7)
    principal = envelope.get('principal') or {}
    handle = str(principal.get('handle') or account)
    _write_private(session_path(config_dir), {
        'api': api_url.rstrip('/'), 'account': handle, 'cookie': cookie,
        'expiresAt': envelope.get('expiresAt'), 'expiresAtEpoch': expires,
    })
    print(f"✅ Signed in as {handle} until {envelope.get('expiresAt')}.")
    print('   The session is used by `relayhall access request`, `relayhall approval`, `relayhall connectors create` and '
          'the pairing verbs (`relayhall connectors pair|pairing`) only. An explicit --token or RELAYHALL_TOKEN '
          'still takes precedence, except for the pairing verbs: they use this session only and refuse an rh_ credential.')
    return 0


def cmd_logout(args, api_url, config_dir, caller=http_call):
    """`relayhall logout`: end the kept named-Account session on the board, then forget it."""
    kept = load_session(config_dir, api_url)
    if kept:
        status, _, _ = caller(api_url, 'DELETE', '/auth/session', None, {'Cookie': f"{SESSION_COOKIE}={kept['cookie']}"})
        ended = status == 204
    else:
        ended = False
    forgot = forget_session(config_dir)
    if ended:
        print(f"✅ Signed out {kept.get('account')}: the session is ended on the board and forgotten here.")
    elif forgot:
        print('✅ The kept session was forgotten here (the board did not confirm ending it; it expires on its own).')
    else:
        print('No named-Account session is kept.')
    return 0


# ─── access request (the session door) ───────────────────────────────────────

def register_access_request(verbs):
    """`relayhall access request …`, registered beside `relayhall access preview`."""
    request = verbs.add_parser('request', help='File and follow change requests as yourself (signed in with login --account)')
    actions = request.add_subparsers(dest='request_action', required=True)
    preview = actions.add_parser('preview', help='What may I request here (writes nothing)')
    for flag in ('--target-type', '--target-id', '--source', '--grantee'):
        preview.add_argument(flag)
    preview.add_argument('--object-type', choices=TARGET_OBJECT_TYPES)
    preview.add_argument('--grantee-type', choices=['principal', 'group'])
    preview.add_argument('--json', action='store_true')
    filing = actions.add_parser('file', help='File one change request')
    filing.add_argument('--target-type', required=True)
    filing.add_argument('--reason', required=True, help='20-2000 characters')
    filing.add_argument('--change-file', required=True, help='JSON object: the requested values')
    for flag in ('--target-id', '--grantee', '--related-task', '--related-phase'):
        filing.add_argument(flag)
    filing.add_argument('--grantee-type', choices=['principal', 'group'])
    add_lifetime_flags(filing, "default: the target's natural lifetime")
    filing.add_argument('--json', action='store_true')
    status = actions.add_parser('status', help='Read one of your requests, or list them')
    status.add_argument('approval_id', nargs='?')
    status.add_argument('--status', choices=STATUSES)
    status.add_argument('--json', action='store_true')
    pbulk = actions.add_parser('preview-bulk', help='Dry-run preview a multi-object bulk change (writes nothing)')
    pbulk.add_argument('--target-type', required=True, choices=['task.roles', 'task.access', 'phase.access', 'task.account_owner'])
    pbulk.add_argument('--target-ids', help='Comma/whitespace-separated list of up to 500 Task or Phase UUIDs')
    pbulk.add_argument('--target-id', action='append', help='Target UUID (repeatable, up to 500)')
    pbulk.add_argument('--selector-file', help='JSON object: typed closed predicate selector')
    pbulk.add_argument('--change-file', required=True, help='JSON object: requested change values')
    pbulk.add_argument('--on-ineligible', choices=['reject', 'skip'])
    pbulk.add_argument('--json', action='store_true')
    fbulk = actions.add_parser('file-bulk', help='File a multi-object bulk change request')
    fbulk.add_argument('--target-type', required=True, choices=['task.roles', 'task.access', 'phase.access', 'task.account_owner'])
    fbulk.add_argument('--reason', required=True, help='20-2000 characters')
    fbulk.add_argument('--target-ids', help='Comma/whitespace-separated list of up to 500 Task or Phase UUIDs')
    fbulk.add_argument('--target-id', action='append', help='Target UUID (repeatable, up to 500)')
    fbulk.add_argument('--selector-file', help='JSON object: typed closed predicate selector')
    fbulk.add_argument('--change-file', required=True, help='JSON object: requested change values')
    fbulk.add_argument('--on-ineligible', choices=['reject', 'skip'])
    fbulk.add_argument('--expected-preview-hash', help='64-hex previewHash from preview-bulk')
    fbulk.add_argument('--json', action='store_true')
    bitems = actions.add_parser('bulk-items', help='Read live-filtered bulk snapshot items for one approval')
    bitems.add_argument('approval_id')
    bitems.add_argument('--cursor', type=int)
    bitems.add_argument('--limit', type=int)
    bitems.add_argument('--filter', choices=['all', 'actionable', 'applied', 'skipped', 'failed'])
    bitems.add_argument('--json', action='store_true')
    withdraw = actions.add_parser('withdraw', help='Withdraw your pending request')
    withdraw.add_argument('approval_id')
    withdraw.add_argument('--json', action='store_true')


def _change_file(path):
    try:
        with open(path, encoding='utf-8') as handle:
            value = json.load(handle)
    except (OSError, ValueError) as error:
        _fail(f'--change-file: {error}', 2)
    if not isinstance(value, dict):
        _fail('--change-file must hold one JSON object', 2)
    return value


def run_access_request(args, transport):
    action = args.request_action
    if action == 'preview':
        query = [(key, getattr(args, flag)) for flag, key in (
            ('target_type', 'targetType'), ('target_id', 'targetId'), ('object_type', 'objectType'),
            ('source', 'sourceId'), ('grantee', 'granteePrincipalId'), ('grantee_type', 'granteeType'))
            if getattr(args, flag, None)]
        suffix = f'?{urllib.parse.urlencode(query)}' if query else ''
        return finish(*transport.call('GET', f'/approvals/requests/preview{suffix}'), args.json)
    if action == 'file':
        reason = (args.reason or '').strip()
        if not REASON_MIN <= len(reason) <= REASON_MAX:
            _fail(f'--reason must be {REASON_MIN}-{REASON_MAX} characters', 2)
        body = {'kind': 'change', 'targetType': args.target_type, 'reason': reason, 'change': _change_file(args.change_file)}
        for flag, key in (('target_id', 'targetId'), ('grantee', 'granteePrincipalId'), ('grantee_type', 'granteeType'),
                          ('related_task', 'relatedTaskId'), ('related_phase', 'relatedPhaseId')):
            if getattr(args, flag, None):
                body[key] = getattr(args, flag)
        lifetime = lifetime_of(args)
        if lifetime:
            body['lifetime'] = lifetime
        return finish(*transport.call('POST', '/approvals/requests', body), args.json)
    if action == 'status':
        if args.approval_id:
            return finish(*transport.call('GET', f'/approvals/{urllib.parse.quote(args.approval_id, safe="")}'), args.json)
        query = [('kind', 'change')] + ([('status', args.status)] if args.status else [])
        return finish(*transport.call('GET', f'/approvals?{urllib.parse.urlencode(query)}'), args.json)
    if action in ('preview-bulk', 'file-bulk'):
        target_ids_arg = getattr(args, 'target_ids', None)
        target_id_list = getattr(args, 'target_id', None)
        selector_file = getattr(args, 'selector_file', None)
        has_ids = bool(target_ids_arg or target_id_list)
        has_selector = bool(selector_file)
        if has_ids == has_selector:
            _fail('Provide exactly one of --target-ids/--target-id or --selector-file', 2)
        body = {'targetType': args.target_type, 'change': _change_file(args.change_file)}
        if has_ids:
            tokens = []
            if target_ids_arg:
                tokens.extend(t for t in re.split(r'[\s,;]+', target_ids_arg.strip()) if t)
            if target_id_list:
                tokens.extend(t.strip() for t in target_id_list if t and t.strip())
            seen = set()
            ids = []
            uuid_re = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
            for tok in tokens:
                if not uuid_re.fullmatch(tok):
                    _fail(f'targetId must be an exact UUID (got {tok!r})', 2)
                low = tok.lower()
                if low not in seen:
                    seen.add(low)
                    ids.append(low)
            if not ids:
                _fail('Provide at least one target UUID', 2)
            if len(ids) > 500:
                _fail('Explicit bulk mode accepts at most 500 distinct target UUIDs', 2)
            body['targetIds'] = ids
        else:
            body['selector'] = _change_file(selector_file)
        if getattr(args, 'on_ineligible', None):
            body['onIneligible'] = args.on_ineligible
        if action == 'file-bulk':
            reason = (args.reason or '').strip()
            if not REASON_MIN <= len(reason) <= REASON_MAX:
                _fail(f'--reason must be {REASON_MIN}-{REASON_MAX} characters', 2)
            body['reason'] = reason
            if getattr(args, 'expected_preview_hash', None):
                h = args.expected_preview_hash.strip()
                if not re.fullmatch(r'[0-9a-fA-F]{64}', h):
                    _fail('--expected-preview-hash must be a 64-char hex SHA-256', 2)
                body['expectedPreviewHash'] = h.lower()
            return finish(*transport.call('POST', '/approvals/requests/bulk', body), args.json)
        return finish(*transport.call('POST', '/approvals/requests/preview-bulk', body), args.json)
    if action == 'bulk-items':
        uuid_re = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
        if not uuid_re.fullmatch(args.approval_id or ''):
            _fail(f'approval_id must be an exact UUID (got {args.approval_id!r})', 2)
        query = []
        if getattr(args, 'cursor', None) is not None:
            query.append(('cursor', str(args.cursor)))
        if getattr(args, 'limit', None) is not None:
            query.append(('limit', str(args.limit)))
        if getattr(args, 'filter', None):
            query.append(('filter', args.filter))
        suffix = f'?{urllib.parse.urlencode(query)}' if query else ''
        return finish(*transport.call('GET', f'/approvals/{args.approval_id.lower()}/bulk-items{suffix}'), args.json)
    if action == 'withdraw':
        return finish(*transport.call('POST', f'/approvals/{urllib.parse.quote(args.approval_id, safe="")}/withdraw', {}), args.json)
    _fail('Use relayhall access request preview|file|preview-bulk|file-bulk|bulk-items|status|withdraw', 2)


# ─── approval (the hub) ──────────────────────────────────────────────────────

def register_approval(sub):
    command = sub.add_parser(
        'approval', help='List, read and decide approvals (a login session; deciding takes a step-up). See also: relayhall approvals',
        description='List, read and decide approvals on a named-Account login session (relayhall login --account); deciding '
                    'takes a password step-up typed at a hidden prompt. See also: relayhall approvals, the same reads and '
                    'decisions through a CLI hand-off you approve in your signed-in browser.')
    verbs = command.add_subparsers(dest='approval_action', required=True)
    listing = verbs.add_parser('list', help='The approvals you may see: your own requests and those you may decide')
    listing.add_argument('--status', choices=STATUSES)
    listing.add_argument('--kind', choices=KINDS)
    listing.add_argument('--json', action='store_true')
    mine = verbs.add_parser('mine', help="My requests: everything you, your Connectors and their Agents filed (never anyone else's)")
    add_mine_flags(mine)
    show = verbs.add_parser('show', help='One approval with its events (and, for a decider, the before and after)')
    show.add_argument('approval_id')
    show.add_argument('--json', action='store_true')
    approve = verbs.add_parser('approve', help='Approve with a step-up (your password); optionally narrowed')
    approve.add_argument('approval_id')
    approve.add_argument('--change-file', help='JSON object: the narrowed change (kind change); never wider than requested')
    add_lifetime_flags(approve, 'kind change: default the filed one; never longer')
    approve.add_argument('--shown-digest', help='64-hex decisionDigest (required for bulk approvals)')
    approve.add_argument('--json', action='store_true')
    approve_batch = verbs.add_parser(
        'approve-batch',
        help='Approve 1-10 eligible pending requests with one password step-up')
    approve_batch.add_argument('approval_ids', nargs='*', help='1 to 10 approval UUIDs')
    approve_batch.add_argument('--manifest-file', help='JSON file of [{approvalId, decisionDigest}, ...]')
    approve_batch.add_argument('--json', action='store_true')
    deny = verbs.add_parser('deny', help='Deny with a step-up (your password) and a reason')
    deny.add_argument('approval_id')
    deny.add_argument('--reason', required=True)
    deny.add_argument('--json', action='store_true')
    withdraw = verbs.add_parser('withdraw', help='Withdraw a pending request (requester, or Task/Project owner/admin for connector selection)')
    withdraw.add_argument('approval_id')
    withdraw.add_argument('--json', action='store_true')
    revoke = verbs.add_parser('revoke', help='Revoke an approved connector selection with a step-up (your password)')
    revoke.add_argument('approval_id')
    revoke.add_argument('--reason')
    revoke.add_argument('--json', action='store_true')


def _step_up(transport, target_id, password, action=DECIDE_STEP_UP_ACTION):
    status, text = transport.call('POST', '/auth/step-up', {
        'password': password, 'action': action, 'targetId': target_id})
    token = _envelope(text).get('stepUpToken')
    if status != 200 or not isinstance(token, str) or not token:
        message = _envelope(text).get('message') or f'HTTP {status}'
        _fail(f'Step-up refused: {message}. This is a login-session act: sign in with `relayhall login --account <handle>`.',
              exit_code(status) if status and status >= 400 else 3)
    return token


def run_approval(args, transport):
    action = args.approval_action
    approval_id = getattr(args, 'approval_id', None)
    quoted = urllib.parse.quote(approval_id, safe='') if approval_id else ''
    if action == 'list':
        query = [(key, getattr(args, key)) for key in ('status', 'kind') if getattr(args, key, None)]
        suffix = f'?{urllib.parse.urlencode(query)}' if query else ''
        return finish(*transport.call('GET', f'/approvals{suffix}'), args.json)
    if action == 'mine':
        return finish(*transport.call('GET', mine_path(args)), args.json)
    if action == 'show':
        return finish(*transport.call('GET', f'/approvals/{quoted}'), args.json)
    if action in ('approve', 'deny'):
        require_terminal(f'`relayhall approval {action}`')
        body = {}
        if action == 'approve' and getattr(args, 'change_file', None):
            body['editedChange'] = _change_file(args.change_file)
        if action == 'approve':
            lifetime = lifetime_of(args)
            if lifetime:
                body['lifetime'] = lifetime
            if getattr(args, 'shown_digest', None):
                digest = args.shown_digest.strip()
                if not re.fullmatch(r'[0-9a-fA-F]{64}', digest):
                    _fail('--shown-digest must be a 64-char hex SHA-256', 2)
                body['shownDigest'] = digest.lower()
        if action == 'deny':
            body['reason'] = args.reason
        password = getpass.getpass('Password (step-up): ')
        body['stepUpToken'] = _step_up(transport, approval_id, password)
        return finish(*transport.call('POST', f'/approvals/{quoted}/{action}', body), args.json)
    if action == 'withdraw':
        return finish(*transport.call('POST', f'/approvals/{quoted}/withdraw', {}), args.json)
    if action == 'approve-batch':
        return _run_approve_batch(args, transport)
    if action == 'revoke':
        require_terminal('`relayhall approval revoke`')
        body = {}
        if getattr(args, 'reason', None):
            body['reason'] = args.reason
        password = getpass.getpass('Password (step-up): ')
        body['stepUpToken'] = _step_up(transport, approval_id, password, action='task.connector_selection.revoke')
        return finish(*transport.call('POST', f'/approvals/{quoted}/revoke', body), args.json)
    _fail('Use relayhall approval list|mine|show|approve|approve-batch|deny|withdraw|revoke', 2)


def _batch_manifest_from_file(path):
    try:
        with open(path, encoding='utf-8') as handle:
            raw = json.load(handle)
    except (OSError, ValueError) as error:
        _fail(f'Cannot read --manifest-file: {error}', 2)
    if not isinstance(raw, list) or not (1 <= len(raw) <= APPROVAL_BATCH_MAX):
        _fail(f'--manifest-file must be a JSON array of 1 to {APPROVAL_BATCH_MAX} items', 2)
    items = []
    seen = set()
    for entry in raw:
        if not isinstance(entry, dict):
            _fail('Each --manifest-file entry must be a JSON object', 2)
        aid = entry.get('approvalId')
        dig = entry.get('decisionDigest')
        if not isinstance(aid, str) or not _UUID_RE.fullmatch(aid.strip()):
            _fail('Each --manifest-file entry requires a valid approvalId UUID', 2)
        if not isinstance(dig, str) or not _HEX64_RE.fullmatch(dig.strip()):
            _fail('Each --manifest-file entry requires a 64-hex decisionDigest', 2)
        norm_id = aid.strip().lower()
        if norm_id in seen:
            _fail(f'Duplicate approvalId in batch: {norm_id}', 2)
        seen.add(norm_id)
        items.append({'approvalId': norm_id, 'decisionDigest': dig.strip().lower()})
    return items


def _batch_ids_from_args(raw_ids):
    if not (1 <= len(raw_ids) <= APPROVAL_BATCH_MAX):
        _fail(f'Provide 1 to {APPROVAL_BATCH_MAX} approval UUIDs (or --manifest-file)', 2)
    ids = []
    seen = set()
    for raw in raw_ids:
        val = str(raw).strip()
        if not _UUID_RE.fullmatch(val):
            _fail(f'Invalid approval UUID: {raw}', 2)
        norm = val.lower()
        if norm in seen:
            _fail(f'Duplicate approvalId in batch: {norm}', 2)
        seen.add(norm)
        ids.append(norm)
    return ids


def _manifest_hash(manifest):
    pairs = sorted(
        [[item['approvalId'].lower(), item['decisionDigest'].lower()] for item in manifest],
        key=lambda pair: pair[0],
    )
    return hashlib.sha256(json.dumps(pairs, separators=(',', ':'), ensure_ascii=False).encode('utf-8')).hexdigest()


def _run_approve_batch(args, transport):
    raw_ids = list(getattr(args, 'approval_ids', None) or [])
    manifest_file = getattr(args, 'manifest_file', None)
    if manifest_file and raw_ids:
        _fail('Use either positional approval IDs or --manifest-file, not both', 2)
    if manifest_file:
        manifest = _batch_manifest_from_file(manifest_file)
        summaries = None
    else:
        ids = _batch_ids_from_args(raw_ids)
        manifest = None
        summaries = []

    require_terminal('`relayhall approval approve-batch`')
    if transport.cookie is None:
        _fail(
            'Batch approval requires a named-Account stored login session (`relayhall login --account <handle>`); '
            'break-glass JWT and bearer tokens have no stored session id.',
            3,
        )

    m_status, m_text = transport.call('GET', '/auth/step-up/methods')
    if m_status != 200:
        return finish(m_status, m_text, args.json)
    methods = _envelope(m_text).get('methods') or []
    if 'password' not in methods:
        _fail(
            'This Account uses SSO step-up only (`sso`), which cannot be completed inside `relayhall approval approve-batch`. '
            'Approve the batch in the Dashboard Approvals queue (SSO batch step-up), or use `relayhall approvals decide <id> approve` '
            'for a single-item browser hand-off.',
            3,
        )

    if manifest is None:
        manifest = []
        for aid in ids:
            g_status, g_text = transport.call('GET', f'/approvals/{urllib.parse.quote(aid, safe="")}')
            if g_status != 200:
                return finish(g_status, g_text, args.json)
            env = _envelope(g_text)
            offer = env.get('stepUpOffer')
            approval = env.get('approval') or {}
            if not isinstance(offer, dict) or offer.get('batch') is not True:
                _fail(
                    f'Approval {aid} is not eligible for batch approval (requires RELAYHALL_APPROVAL_BATCH=on and class L or B).',
                    6,
                )
            digest = offer.get('decisionDigest')
            if not isinstance(digest, str) or not _HEX64_RE.fullmatch(digest):
                _fail(f'Approval {aid} did not return a valid decisionDigest.', 7)
            manifest.append({'approvalId': aid, 'decisionDigest': digest.lower()})
            summaries.append({
                'approvalId': aid,
                'kind': approval.get('kind') or 'unknown',
                'targetType': approval.get('targetType') or '',
                'verifierFlags': offer.get('verifierFlags') or [],
            })

    m_hash = _manifest_hash(manifest)
    review_stream = sys.stderr if args.json else sys.stdout
    print(f'Batch manifest ({len(manifest)} request(s), hash {m_hash[:12]}...):', file=review_stream)
    for idx, item in enumerate(manifest):
        extra = ''
        if summaries is not None:
            s = summaries[idx]
            flags = f" [flags: {', '.join(inert_error(f) for f in s['verifierFlags'])}]" if s['verifierFlags'] else ''
            target = f"/{inert_error(s['targetType'])}" if s['targetType'] else ''
            extra = f" ({inert_error(s['kind'])}{target}){flags}"
        print(f"  - {item['approvalId']}  digest={item['decisionDigest'][:12]}...{extra}", file=review_stream)

    password = getpass.getpass('Password (batch step-up): ')
    s_status, s_text = transport.call('POST', '/auth/step-up', {
        'action': APPROVAL_DECIDE_BATCH_ACTION,
        'targetId': m_hash,
        'password': password,
        'manifest': manifest,
    })
    if s_status != 200:
        return finish(s_status, s_text, args.json)

    minted_batch = _envelope(s_text).get('batch') or []
    tokens_by_id = {
        str(entry.get('approvalId') or '').lower(): entry.get('stepUpToken')
        for entry in minted_batch
        if isinstance(entry, dict) and isinstance(entry.get('stepUpToken'), str)
    }

    results = []
    first_fail_status = None
    for item in manifest:
        aid = item['approvalId']
        token = tokens_by_id.get(aid)
        if not token:
            results.append({'approvalId': aid, 'status': None, 'ok': False, 'code': 'STEP_UP_MISSING', 'message': 'No step-up token minted for item'})
            if first_fail_status is None:
                first_fail_status = 500
            continue
        a_status, a_text = transport.call('POST', f'/approvals/{urllib.parse.quote(aid, safe="")}/approve', {
            'stepUpToken': token,
            'shownDigest': item['decisionDigest'],
        })
        a_env = _envelope(a_text)
        ok = a_status is not None and a_status < 400
        if not ok and first_fail_status is None:
            first_fail_status = a_status
        results.append({
            'approvalId': aid,
            'status': a_status,
            'ok': ok,
            'code': a_env.get('code'),
            'message': a_env.get('message') or a_env.get('error'),
        })

    ok_count = sum(1 for r in results if r['ok'])
    all_ok = ok_count == len(results)
    if args.json:
        print(json.dumps({
            'success': all_ok,
            'manifestHash': m_hash,
            'approvedCount': ok_count,
            'totalCount': len(results),
            'results': results,
        }, ensure_ascii=False, indent=2))
    else:
        for r in results:
            if r['ok']:
                print(f"✅ Approved {r['approvalId']}")
            else:
                msg = inert_error(r.get('message') or f"HTTP {r.get('status')}")
                if r.get('code'):
                    print(f"❌ {r['approvalId']}: {msg} [{inert_error(r['code'])}]", file=sys.stderr)
                else:
                    print(f"❌ {r['approvalId']}: {msg}", file=sys.stderr)
        print(f"Batch complete: {ok_count}/{len(results)} approved.")
    sys.exit(0 if all_ok else exit_code(first_fail_status))


def run_service_selectability(args, transport, action):
    quoted = urllib.parse.quote(str(getattr(args, 'service', '') or ''), safe='')
    if action == 'set-selectability':
        require_terminal('`relayhall service set-selectability`')
        status, text = transport.call('GET', f'/services/{quoted}')
        if status != 200:
            return finish(status, text, getattr(args, 'json', False))
        svc = _envelope(text).get('service') or {}
        service_id = svc.get('id')
        if not service_id:
            _fail('Could not resolve service id from GET /services', 7)
        mode = 'on_approval' if args.mode == 'on-approval' else args.mode
        password = getpass.getpass('Password (step-up): ')
        token = _step_up(transport, service_id, password, action='service.selectability.set')
        rev = getattr(args, 'revision', None) or svc.get('revision')
        headers = {'If-Match': rev} if rev else None
        return finish(*transport.call(
            'PUT',
            f'/services/{quoted}/selectability',
            {'selectability': mode, 'stepUpToken': token},
            extra_headers=headers,
        ), getattr(args, 'json', False))
    if action == 'request-shared':
        body = {'reason': args.reason} if getattr(args, 'reason', None) else {}
        return finish(*transport.call(
            'POST',
            f'/services/{quoted}/selectability/share-request',
            body,
        ), getattr(args, 'json', False))
    if action == 'selectability-preflight':
        return finish(*transport.call('GET', '/services/selectability/settings/preflight'), getattr(args, 'json', False))
    if action == 'execution-choices-preflight':
        return finish(*transport.call('GET', '/services/execution-choices/settings/preflight'), getattr(args, 'json', False))
    if action == 'enforce-selectability':
        require_terminal('`relayhall service enforce-selectability`')
        password = getpass.getpass('Password (step-up): ')
        token = _step_up(transport, 'connector-selectability-settings', password, action='service.selectability.enforce')
        enforced = not bool(getattr(args, 'disable', False))
        return finish(*transport.call(
            'PUT',
            '/services/selectability/settings',
            {'connectorSelectabilityEnforced': enforced, 'stepUpToken': token},
        ), getattr(args, 'json', False))
    if action == 'set-automation-mark':
        require_terminal('`relayhall service set-automation-mark`')
        status, text = transport.call('GET', f'/services/{quoted}')
        if status != 200:
            return finish(status, text, getattr(args, 'json', False))
        svc = _envelope(text).get('service') or {}
        service_id = svc.get('id')
        if not service_id:
            _fail('Could not resolve service id from GET /services', 7)
        marked = (args.mode == 'automation')
        payload = {'automationMarked': marked}
        if not marked:
            password = getpass.getpass('Password (step-up): ')
            payload['stepUpToken'] = _step_up(transport, service_id, password, action='service.automation_mark.remove')
        rev = getattr(args, 'revision', None) or svc.get('revision')
        headers = {'If-Match': rev} if rev else None
        return finish(*transport.call(
            'PUT',
            f'/services/{quoted}/automation-mark',
            payload,
            extra_headers=headers,
        ), getattr(args, 'json', False))
    if action == 'enforce-execution-choices':
        require_terminal('`relayhall service enforce-execution-choices`')
        password = getpass.getpass('Password (step-up): ')
        token = _step_up(transport, 'execution-choices-settings', password, action='service.execution_choices.enforce')
        enforced = not bool(getattr(args, 'disable', False))
        return finish(*transport.call(
            'PUT',
            '/services/execution-choices/settings',
            {'executionChoicesEnforced': enforced, 'stepUpToken': token},
        ), getattr(args, 'json', False))
    if action == 'set-invoker-disclosure':
        # Runner identity design v0.2 A-7: narrowing is immediate for the owner or an administrator;
        # widening is an administrator's act, so the step-up is asked for only when the board asks.
        require_terminal('`relayhall service set-invoker-disclosure`')
        payload = {}
        if getattr(args, 'groups', None) is not None:
            payload['groupIds'] = [g.strip() for g in args.groups.split(',') if g.strip()]
        if getattr(args, 'subject_mode', None):
            payload['subjectMode'] = args.subject_mode
        if getattr(args, 'handle', None):
            payload['handleDisclosed'] = args.handle == 'on'
        if getattr(args, 'push', None):
            payload['pushEnabled'] = args.push == 'on'
        if not payload:
            _fail('Name at least one of --groups, --subject-mode, --handle, --push', 2)
        path = f'/services/{quoted}/invoker-disclosure'
        status, text = transport.call('PUT', path, payload)
        envelope = _envelope(text)
        if status == 403 and envelope.get('code') == 'STEP_UP_REQUIRED':
            target = (envelope.get('stepUp') or {}).get('targetId')
            if not isinstance(target, str) or not target:
                _fail('The board asked for a step-up without naming its target', 3)
            password = getpass.getpass('Password (step-up): ')
            payload['stepUpToken'] = _step_up(transport, target, password, action='service.invoker_disclosure.widen')
            status, text = transport.call('PUT', path, payload)
        return finish(status, text, getattr(args, 'json', False))
    _fail('Unknown service selectability action', 2)
