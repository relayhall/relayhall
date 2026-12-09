"""HTTP transport helpers shared by the RelayHall CLI and its helper modules.

Stdlib `urllib.request.HTTPRedirectHandler` forwards request headers such as
`Authorization`, `Cookie`, and `Proxy-Authorization` across redirects even
when `Location` points to a different origin. `safe_urlopen` preserves those
headers strictly on same-origin redirects (`(scheme, hostname, effective_port)`)
and strips them whenever a redirect crosses scheme, host, or port.
"""

import urllib.parse
import urllib.request

CREDENTIAL_HEADERS = frozenset({"authorization", "cookie", "proxy-authorization"})
_DEFAULT_PORTS = {"http": 80, "https": 443}
_STDLIB_URLOPEN = urllib.request.urlopen


def origin_of(url):
    """Return normalized `(scheme, hostname, effective_port)` for `url`."""
    try:
        parts = urllib.parse.urlsplit(url or "")
        port = parts.port
    except ValueError:
        return ("", "", None)
    scheme = (parts.scheme or "").lower()
    host = (parts.hostname or "").lower()
    effective_port = port if port is not None else _DEFAULT_PORTS.get(scheme)
    return (scheme, host, effective_port)


def is_same_origin(old_url, new_url):
    """True iff `new_url` resolves to the exact same `(scheme, host, port)` as `old_url`."""
    resolved = urllib.parse.urljoin(old_url or "", new_url or "")
    old_origin = origin_of(old_url)
    new_origin = origin_of(resolved)
    return bool(old_origin[0] and old_origin[1] and old_origin == new_origin)


class CrossOriginCredentialStripRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip credential headers when a redirect leaves the originating origin."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        if not is_same_origin(req.full_url, new_req.full_url):
            for mapping in (new_req.headers, new_req.unredirected_hdrs):
                for name in list(mapping):
                    if name.lower() in CREDENTIAL_HEADERS:
                        del mapping[name]
        return new_req


_SAFE_OPENER = urllib.request.build_opener(CrossOriginCredentialStripRedirectHandler())


def safe_urlopen(req, timeout=30):
    """Open `req` with cross-origin redirect credential stripping.

    Delegates to `urllib.request.urlopen` when unit tests have monkeypatched it.
    """
    if urllib.request.urlopen is not _STDLIB_URLOPEN or getattr(urllib.request.urlopen, "__module__", None) != "urllib.request":
        return urllib.request.urlopen(req, timeout=timeout)
    return _SAFE_OPENER.open(req, timeout=timeout)
