"""The CLI step-up hand-off client (CLI step-up design sections 4-6; slice CS-4).

A program may only ASK. The CLI composes the exact request it wants made and
uploads it to `POST /auth/cli-handoffs` with its requester credential (an `rh_`
Connector credential its Account enabled as a hand-off requester on the
dashboard) and a PKCE S256 challenge. The person opens the printed URL in her
own signed-in dashboard, reads the act, checks the pairing phrase, steps up
and approves. The one-time code comes back to this process:

  loopback (default)  the page sends her browser to
                      http://127.0.0.1:<port>/relayhall-cli/callback?code=...&handoff=...
                      (or http://[::1]:<port>/...), which only this process listens on;
  typed-back          (`--no-browser`) she types the 8-character code the page shows.

The CLI exchanges code + verifier, with the SAME requester credential, for an
act session (`rhca_`) that authenticates exactly one request (that method,
route and body) once within 120 seconds, plus the step-up bound to it and the
final stored body, which it sends verbatim. A read hand-off (`approvals
list|show`) is the same exchange for `GET /approvals[/{id}]`, for 5 minutes.

MEMORY ONLY (design C6). The code, the act session and its step-up live in
this process and are never written anywhere or printed. The CLI never reads
RELAYHALL_PASSWORD and never takes a password: the step-up is the browser's.
Before it opens or prints a hand-off URL the CLI checks that the URL's origin
is its configured API origin (HANDOFF_URL_FOREIGN otherwise), and that the
pairing phrase the board answered is the one this hand-off derives.

Standard library only.
"""
import base64
import hashlib
import http.server
import json
import math
import re
import secrets
import socket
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
    import os
    sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
    from relayhall_inert import inert_error
    from relayhall_http import safe_urlopen

LOOPBACK_PATH = '/relayhall-cli/callback'
LOOPBACK_HOSTS = ('127.0.0.1', '::1')
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', re.IGNORECASE)
LOOPBACK_CODE_RE = re.compile(r'^[A-Za-z0-9_-]{43}$')
# Crockford base32 without I, L, O, U (section 4.1).
TYPED_CODE_RE = re.compile(r'^[0-9A-HJKMNP-TV-Z]{8}$')
ACT_TOKEN_RE = re.compile(r'^rhca_[A-Za-z0-9_-]{43}$')
STEP_UP_TOKEN_RE = re.compile(r'^rhsu_[A-Za-z0-9_-]{20,}$')
CODE_VERIFIER_HEADER = 'X-RelayHall-Code-Verifier'
READ_ACT = 'approvals.read'
# The fields only the person's browser adds to a stored body (section 6.4), per act.
BROWSER_FIELDS = {'knowledge.source.register': ('confirmedFingerprint', 'confirmation')}
HANDOFF_URL_FOREIGN = 'HANDOFF_URL_FOREIGN'
TYPED_BACK_WARNING = 'Type this only into a terminal you are using yourself'
STATUS_POLL_SECONDS = 5
APPROVAL_WINDOW_SECONDS = 5 * 60
# The code lives 60 seconds after approval (section 4.1): the wait ends a minute after the approval window.
CODE_GRACE_SECONDS = 60


class HandoffFailure(Exception):
    """A hand-off that stops here: a message, an optional stable code, the CLI exit code."""

    def __init__(self, message, exit_code, code=None):
        super().__init__(message)
        self.message = message
        self.exit_code = exit_code
        self.code = code


# ─── exit codes (the CLI's stable ones) ──────────────────────────────────────

def exit_code_for(status):
    """0 ok, 2 usage, 3 auth/forbidden, 4 absent or concealed, 5 conflict, 6 validation, 7 transport/server."""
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
    if status in (400, 413, 415, 422):
        return 6
    return 7


def envelope_of(text):
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def refusal_of(status, text, where):
    envelope = envelope_of(text)
    message = envelope.get('message') or envelope.get('error') or (f'HTTP {status}' if status else 'no answer')
    code = envelope.get('code')
    if not (isinstance(code, str) and re.fullmatch(r'[A-Z][A-Z0-9_]{1,63}', code)):
        code = None
    return HandoffFailure(f'{where}: {inert_error(message)}', exit_code_for(status), code)


# ─── RFC 8785 (JCS): the body digest the page and the CLI both show ──────────

def _number(value):
    """A number exactly as ECMAScript's Number::toString writes it (RFC 8785 section 3.2.2.3)."""
    if isinstance(value, int):
        return str(value)
    if not math.isfinite(value):
        raise ValueError('a non-finite number has no JSON form')
    if value == 0:
        return '0'
    sign = '-' if value < 0 else ''
    text = repr(abs(value))  # the shortest round-trip digits, as ECMAScript chooses them
    mantissa, _, exponent = text.partition('e')
    whole, _, fraction = mantissa.partition('.')
    raw = whole + fraction
    digits = raw.lstrip('0').rstrip('0')
    point = len(raw) - (len(raw) - len(raw.lstrip('0'))) + int(exponent or 0) - len(fraction)
    k, n = len(digits), point
    if k <= n <= 21:
        out = digits + '0' * (n - k)
    elif 0 < n <= 21:
        out = digits[:n] + '.' + digits[n:]
    elif -6 < n <= 0:
        out = '0.' + '0' * (-n) + digits
    else:
        e = n - 1
        out = (digits if k == 1 else digits[0] + '.' + digits[1:]) + 'e' + ('-' if e < 0 else '+') + str(abs(e))
    return sign + out


def canonical_json(value, depth=0):
    """The RFC 8785 canonical form of a parsed JSON value (as the board's utils/jcs.ts)."""
    if depth > 64:
        raise ValueError('the value nests deeper than 64 levels')
    if value is None:
        return 'null'
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (int, float)):
        return _number(value)
    if isinstance(value, (list, tuple)):
        return '[' + ','.join(canonical_json(item, depth + 1) for item in value) + ']'
    if isinstance(value, dict):
        names = sorted(value.keys(), key=lambda name: name.encode('utf-16-be'))
        return '{' + ','.join(f'{json.dumps(name, ensure_ascii=False)}:{canonical_json(value[name], depth + 1)}'
                              for name in names) + '}'
    raise ValueError(f'a {type(value).__name__} has no JSON form')


def body_digest(body):
    """The first 16 hex of the canonical sha256 (section 4.2), or None for a read."""
    if body is None:
        return None
    return hashlib.sha256(canonical_json(body).encode('utf-8')).hexdigest()[:16]


# ─── PKCE and the pairing phrase ─────────────────────────────────────────────

def new_pkce():
    """A fresh verifier (64 base64url characters) and its S256 challenge (43)."""
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode('ascii')).digest()).decode('ascii').rstrip('=')
    return verifier, challenge


_C1 = 'bdfghjklmnprstvz'
_V = 'aeio'
_C2 = 'bdklmnrs'


def _word(index):
    return _C1[(index >> 7) & 15] + _V[(index >> 5) & 3] + _C2[(index >> 2) & 7] + _V[index & 3]


def pairing_phrase(handoff_id, code_challenge):
    """The three words this hand-off derives (as the board derives them): the page shows the same."""
    digest = hashlib.sha256(
        f'relayhall-cli-handoff-pairing-v1\n{handoff_id.lower()}\n{code_challenge}'.encode('utf-8')).digest()
    bits = int.from_bytes(digest[:5], 'big') >> 7  # the first 33 bits
    return '-'.join(_word((bits >> shift) & 2047) for shift in (22, 11, 0))


# ─── the URL check (section 9.1) ─────────────────────────────────────────────

def _origin(url):
    parts = urllib.parse.urlsplit(url)
    scheme = (parts.scheme or '').lower()
    if scheme not in ('http', 'https') or not parts.hostname or parts.username or parts.password:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    return scheme, parts.hostname.lower(), port or (443 if scheme == 'https' else 80)


def same_origin(url, api_url):
    """True only when url's origin is exactly the configured API's origin."""
    if not isinstance(url, str) or not isinstance(api_url, str):
        return False
    mine = _origin(api_url)
    return mine is not None and _origin(url) == mine


def loopback_redirect_uri(host, port):
    """The exact redirect shape the board and the page accept: http, a loopback literal, an explicit port, the path."""
    if host not in LOOPBACK_HOSTS or isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ValueError('the loopback listener binds 127.0.0.1 or [::1] on an explicit port')
    literal = '[::1]' if host == '::1' else host
    return f'http://{literal}:{port}{LOOPBACK_PATH}'


# ─── the loopback listener ───────────────────────────────────────────────────

_DONE_PAGE = (b'<!doctype html><meta charset="utf-8"><title>RelayHall CLI</title>'
              b'<p>The code reached your terminal. You can close this tab.</p>')
_NOT_THIS_PAGE = (b'<!doctype html><meta charset="utf-8"><title>RelayHall CLI</title>'
                  b'<p>This is not the hand-off this terminal is waiting for.</p>')


def callback_code(request_path, handoff_id):
    """The code of a request to the listener, or None: exactly the callback path, exactly `code` and `handoff`."""
    parts = urllib.parse.urlsplit(request_path)
    if parts.path != LOOPBACK_PATH or parts.fragment or not handoff_id:
        return None
    try:
        pairs = urllib.parse.parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True)
    except ValueError:
        return None
    if sorted(key for key, _ in pairs) != ['code', 'handoff']:
        return None
    values = dict(pairs)
    if values['handoff'].lower() != handoff_id.lower() or not LOOPBACK_CODE_RE.fullmatch(values['code']):
        return None
    return values['code']


class _Server(http.server.HTTPServer):
    allow_reuse_address = False

    def __init__(self, address, family):
        self.address_family = family
        super().__init__(address, _CallbackHandler)
        self.handoff_id = None
        self.code = None

    def handle_error(self, request, client_address):  # never print a traceback (or a query) to the terminal
        pass


class _CallbackHandler(http.server.BaseHTTPRequestHandler):
    server_version = 'relayhall-cli'
    sys_version = ''

    def log_message(self, *args):  # the query carries the code: never logged
        pass

    def _answer(self, status, page):
        self.send_response(status)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Length', str(len(page)))
        self.end_headers()
        self.wfile.write(page)

    def do_GET(self):
        code = callback_code(self.path, self.server.handoff_id)
        if code is None:
            self._answer(404 if urllib.parse.urlsplit(self.path).path != LOOPBACK_PATH else 400, _NOT_THIS_PAGE)
            return
        if self.server.code is None:
            self.server.code = code
        self._answer(200, _DONE_PAGE)

    def do_POST(self):
        self._answer(405, _NOT_THIS_PAGE)


class LoopbackListener:
    """One ephemeral listener on 127.0.0.1 (else [::1]); never `localhost`, never another interface."""

    def __init__(self):
        self.server = None
        last = None
        for host, family in (('127.0.0.1', socket.AF_INET), ('::1', socket.AF_INET6)):
            try:
                self.server = _Server((host, 0), family)
                self.host = host
                break
            except OSError as error:
                last = error
        if self.server is None:
            raise HandoffFailure(f'Could not listen on a loopback address ({last.__class__.__name__ if last else "none"}); '
                                 'run again with --no-browser to type the code instead', 7)
        self.port = self.server.server_address[1]
        self.redirect_uri = loopback_redirect_uri(self.host, self.port)

    def expect(self, handoff_id):
        self.server.handoff_id = handoff_id

    def poll(self, seconds):
        """Serve requests for up to `seconds`; answer the code once it arrived, else None."""
        deadline = time.monotonic() + max(0.0, seconds)
        while self.server.code is None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            self.server.timeout = min(0.5, remaining)
            self.server.handle_request()
        return self.server.code

    def close(self):
        if self.server is not None:
            self.server.server_close()
            self.server = None


# ─── one HTTP call ───────────────────────────────────────────────────────────

def http_call(api_url, method, path, data=None, headers=None, timeout=30):
    """One call; (status, body_text). Never raises for an HTTP status; status None on a transport failure."""
    url = f"{api_url.rstrip('/')}{path}"
    body = json.dumps(data).encode('utf-8') if data is not None else None
    request = urllib.request.Request(url, data=body, method=method)
    request.add_header('Content-Type', 'application/json')
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    try:
        with safe_urlopen(request, timeout=timeout) as response:
            return response.status, response.read().decode('utf-8')
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode('utf-8', 'replace')
    except (urllib.error.URLError, OSError) as error:
        message = f'Transport error: {error.__class__.__name__}'
        return None, json.dumps({'success': False, 'code': 'TRANSPORT_ERROR', 'message': message})


def read_line_on_stderr(prompt):
    """input() with the prompt on stderr, so --json output stays clean; EOF raises EOFError."""
    print(prompt, end='', file=sys.stderr, flush=True)
    line = sys.stdin.readline()
    if not line:
        raise EOFError()
    return line


# ─── the client ──────────────────────────────────────────────────────────────

class Session:
    """What an exchange yields. Held in memory by the verb that asked; never written, never printed."""

    def __init__(self, client, handoff_id, verifier, exchanged):
        self._client = client
        self.handoff_id = handoff_id
        self._verifier = verifier
        self._act_token = exchanged['actToken']
        self._step_up = exchanged.get('stepUpToken')
        self.final_body = exchanged.get('finalBody')
        self.method = exchanged.get('method')
        self.route = exchanged.get('route')
        self.kind = exchanged.get('kind')
        self.expires_at = exchanged.get('expiresAt')

    def _headers(self, extra=None):
        headers = {'Authorization': f'Bearer {self._act_token}'}
        headers.update(extra or {})
        return headers

    def perform(self, headers=None):
        """The ONE act: the stored method and route, finalBody verbatim plus the hand-off's step-up. Never re-sent."""
        if self.kind != 'act' or self._act_token is None:
            raise HandoffFailure('This hand-off carries no act to perform', 2)
        body = dict(self.final_body or {})
        if self._step_up:
            body['stepUpToken'] = self._step_up
        status, text = self._client.http(self._client.api_url, self.method, self.route, body, self._headers(headers))
        self._act_token = None
        self._step_up = None
        return status, text

    def read(self, path):
        """A read hand-off's GET (`/approvals` or `/approvals/{id}`, a query allowed)."""
        if self.kind != 'read' or self._act_token is None:
            raise HandoffFailure('This hand-off carries no reads', 2)
        return self._client.http(self._client.api_url, 'GET', path, None, self._headers())

    def status(self):
        """Section 6.5: pending | approved | closed | used (with the act's status)."""
        return self._client.status(self.handoff_id, self._verifier)

    @property
    def verifier(self):
        return self._verifier


class HandoffClient:
    def __init__(self, api_url, requester_token, client_version=None, client_label=None, http=http_call,
                 err=None, open_browser=None, read_code=None, listener_factory=LoopbackListener,
                 clock=time.monotonic):
        self.api_url = api_url.rstrip('/')
        self.token = requester_token
        self.client_version = client_version
        self.client_label = client_label
        self.http = http
        self.err = err
        self.open_browser = open_browser
        self.read_code = read_code or read_line_on_stderr
        self.listener_factory = listener_factory
        self.clock = clock

    def say(self, line=''):
        print(line, file=self.err or sys.stderr, flush=True)

    def _requester_headers(self, extra=None):
        headers = {'Authorization': f'Bearer {self.token}'}
        headers.update(extra or {})
        return headers

    def require_requester(self):
        """Only an `rh_` credential can ask (the board decides whether it is an enabled requester Connector)."""
        if not (isinstance(self.token, str) and self.token.startswith('rh_')):
            raise HandoffFailure(
                'A CLI hand-off is asked for with your requester Connector credential: set RELAYHALL_TOKEN (or --token) '
                'to an rh_ credential of your own Connector that you enabled as a CLI hand-off requester on the '
                'dashboard (Credentials). You approve in your signed-in browser; the CLI never takes a password.',
                3, 'HANDOFF_REQUESTER_REQUIRED')

    def status(self, handoff_id, verifier):
        return self.http(self.api_url, 'GET', f'/auth/cli-handoffs/{handoff_id}/status', None,
                         self._requester_headers({CODE_VERIFIER_HEADER: verifier}))

    def obtain(self, act, method=None, route=None, body=None, no_browser=False):
        """Start, show, receive the code, exchange: the Session in memory, or HandoffFailure."""
        self.require_requester()
        if act != READ_ACT and (method is None or route is None or not isinstance(body, dict)):
            raise HandoffFailure('An act names its method, route and body', 2)
        verifier, challenge = new_pkce()
        listener = None if no_browser else self.listener_factory()
        try:
            request = {'act': act, 'codeChallenge': challenge, 'codeChallengeMethod': 'S256'}
            if act != READ_ACT:
                request.update({'method': method, 'route': route, 'body': body})
            if listener is not None:
                request['redirectUri'] = listener.redirect_uri
            if self.client_version:
                request['clientVersion'] = str(self.client_version)[:64]
            if self.client_label:
                request['clientLabel'] = str(self.client_label)[:64]
            status, text = self.http(self.api_url, 'POST', '/auth/cli-handoffs', request, self._requester_headers())
            if status != 201:
                raise refusal_of(status, text, 'The hand-off was not started')
            started = envelope_of(text)
            handoff_id = started.get('id')
            if not (isinstance(handoff_id, str) and UUID_RE.fullmatch(handoff_id)):
                raise HandoffFailure('The board answered the start without a hand-off id', 7)
            url = started.get('url')
            if not same_origin(url, self.api_url):
                raise HandoffFailure('The board answered a hand-off URL on another origin than the configured API; '
                                     'it is neither opened nor printed', 3, HANDOFF_URL_FOREIGN)
            phrase = pairing_phrase(handoff_id, challenge)
            if started.get('pairingPhrase') != phrase:
                raise HandoffFailure('The pairing phrase the board answered is not the one this hand-off derives; '
                                     'nothing was opened', 7)
            self._show(act, method, route, body, url, phrase, started.get('expiresAt'), listener is None)
            if listener is not None:
                listener.expect(handoff_id)
                if self.open_browser is not None:
                    try:
                        self.open_browser(url)
                    except Exception:  # a missing browser only means she opens the URL herself
                        pass
                code = self._wait_loopback(listener, handoff_id, verifier)
            else:
                code = self._typed_code()
        finally:
            if listener is not None:
                listener.close()
        status, text = self.http(self.api_url, 'POST', f'/auth/cli-handoffs/{handoff_id}/exchange',
                                 {'code': code, 'codeVerifier': verifier}, self._requester_headers())
        if status != 200:
            raise refusal_of(status, text, 'The code was not exchanged')
        exchanged = envelope_of(text)
        self._check_exchange(exchanged, act, method, route, body)
        return Session(self, handoff_id, verifier, exchanged)

    def _show(self, act, method, route, body, url, phrase, expires_at, typed_back):
        self.say('Confirm this in your browser, signed in to the dashboard as yourself:')
        self.say(f'  {url}')
        self.say(f'  Pairing phrase: {phrase}   (check that the page shows the same three words)')
        if act == READ_ACT:
            self.say(f'  Asks for: {act} (read your approvals for 5 minutes)')
        else:
            self.say(f'  Asks for: {act}  {method} {route}')
            self.say(f'  Body digest: {body_digest(body)}')
        self.say(f'  Waiting until {expires_at or "the hand-off expires (5 minutes)"}.')
        if typed_back:
            self.say(f'  After you approve, the page shows an 8-character code. {TYPED_BACK_WARNING}.')
        self.say('  If you did not just ask for this in your own terminal, choose Deny on the page.')

    def _wait_loopback(self, listener, handoff_id, verifier):
        deadline = self.clock() + APPROVAL_WINDOW_SECONDS + CODE_GRACE_SECONDS
        while self.clock() < deadline:
            code = listener.poll(min(STATUS_POLL_SECONDS, max(0.0, deadline - self.clock())))
            if code:
                return code
            status, text = self.status(handoff_id, verifier)
            if status in (400, 401, 403, 404):
                raise refusal_of(status, text, 'The hand-off status could not be read')
            if status == 200 and envelope_of(text).get('state') == 'closed':
                raise HandoffFailure('The hand-off is closed: denied, expired, or it names nothing you can see '
                                     '(the board does not say which)', 3, 'HANDOFF_CLOSED')
        raise HandoffFailure('No approval reached this terminal before the hand-off expired', 3, 'HANDOFF_EXPIRED')

    def _typed_code(self):
        for _ in range(3):
            try:
                raw = self.read_code('Code: ')
            except (EOFError, KeyboardInterrupt):
                raise HandoffFailure('No code was entered', 3)
            code = re.sub(r'[\s-]', '', str(raw or '')).upper()
            if TYPED_CODE_RE.fullmatch(code):
                return code
            self.say('  That is not an 8-character code (letters and digits, no I, L, O or U). Try again.')
        raise HandoffFailure('No valid code was entered', 2)

    def _check_exchange(self, exchanged, act, method, route, body):
        if not ACT_TOKEN_RE.fullmatch(str(exchanged.get('actToken') or '')):
            raise HandoffFailure('The exchange answered without an act session', 7)
        expected_kind = 'read' if act == READ_ACT else 'act'
        if exchanged.get('kind') != expected_kind:
            raise HandoffFailure('The exchange answered a different kind of hand-off', 7)
        if expected_kind == 'read':
            return
        if exchanged.get('method') != method or str(exchanged.get('route') or '').lower() != route.lower():
            raise HandoffFailure('The exchange answered another request than the one this CLI asked for; nothing was sent', 7)
        final = exchanged.get('finalBody')
        if not isinstance(final, dict):
            raise HandoffFailure('The exchange answered without the final body', 7)
        added = set(final) - set(body)
        changed = [key for key in body if key not in final or canonical_json(final[key]) != canonical_json(body[key])]
        if added - set(BROWSER_FIELDS.get(act, ())) or changed:
            raise HandoffFailure('The final body is not the request this CLI asked for; nothing was sent', 7)
        step_up = exchanged.get('stepUpToken')
        if step_up is not None and not STEP_UP_TOKEN_RE.fullmatch(str(step_up)):
            raise HandoffFailure('The exchange answered a malformed step-up', 7)
