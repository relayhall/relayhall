"""A person signs in AS ITSELF from the CLI, then files and decides change requests.

The universal change request (design ratified by owner ruling E325, section 9.3
and section 12 Q27 (a); train T2 slice S6):

  relayhall login --account <handle>      POST /auth/session; the session cookie is kept
  relayhall logout                        DELETE /auth/session; the kept cookie is removed
  relayhall access request preview|file|status|withdraw     the SESSION door (/approvals/requests)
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
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    from relayhall_inert import inert_error
except ModuleNotFoundError as _inert_missing:
    if _inert_missing.name != 'relayhall_inert':
        raise
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from relayhall_inert import inert_error

SESSION_COOKIE = 'relayhall_session'
SESSION_FILE_NAME = 'session.json'
DECIDE_STEP_UP_ACTION = 'approval.decide'
REASON_MIN, REASON_MAX = 20, 2000
TARGET_OBJECT_TYPES = ['task', 'phase', 'project', 'report', 'skill', 'personality', 'service', 'blueprint']
STATUSES = ['pending', 'approved', 'denied', 'collected', 'lapsed', 'fulfilled']
KINDS = ['change', 'grant', 'credential', 'authority-edit', 'agent-mint']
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
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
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

    def call(self, method, path, data=None, caller=http_call):
        status, text, _ = caller(self.api_url, method, path, data, self.headers())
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
    print('   The session is used by `relayhall access request` and `relayhall approval` only; '
          'an explicit --token or RELAYHALL_TOKEN still takes precedence.')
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
    if action == 'withdraw':
        return finish(*transport.call('POST', f'/approvals/{urllib.parse.quote(args.approval_id, safe="")}/withdraw', {}), args.json)
    _fail('Use relayhall access request preview|file|status|withdraw', 2)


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
    show = verbs.add_parser('show', help='One approval with its events (and, for a decider, the before and after)')
    show.add_argument('approval_id')
    show.add_argument('--json', action='store_true')
    approve = verbs.add_parser('approve', help='Approve with a step-up (your password); optionally narrowed')
    approve.add_argument('approval_id')
    approve.add_argument('--change-file', help='JSON object: the narrowed change (kind change); never wider than requested')
    add_lifetime_flags(approve, 'kind change: default the filed one; never longer')
    approve.add_argument('--json', action='store_true')
    deny = verbs.add_parser('deny', help='Deny with a step-up (your password) and a reason')
    deny.add_argument('approval_id')
    deny.add_argument('--reason', required=True)
    deny.add_argument('--json', action='store_true')


def _step_up(transport, approval_id, password):
    status, text = transport.call('POST', '/auth/step-up', {
        'password': password, 'action': DECIDE_STEP_UP_ACTION, 'targetId': approval_id})
    token = _envelope(text).get('stepUpToken')
    if status != 200 or not isinstance(token, str) or not token:
        message = _envelope(text).get('message') or f'HTTP {status}'
        _fail(f'Step-up refused: {message}. Deciding is a login-session act: sign in with `relayhall login --account <handle>`.',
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
        if action == 'deny':
            body['reason'] = args.reason
        password = getpass.getpass('Password (step-up): ')
        body['stepUpToken'] = _step_up(transport, approval_id, password)
        return finish(*transport.call('POST', f'/approvals/{quoted}/{action}', body), args.json)
    _fail('Use relayhall approval list|show|approve|deny', 2)
