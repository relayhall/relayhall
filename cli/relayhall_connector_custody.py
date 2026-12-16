"""Where a RelayHall connector keeps its one token (universal harness connector
design v1.5 section 3.2; owner ruling E462, slice S2).

The token a harness connector holds enters ONCE, at `relayhall connector
install`, and from then on lives only in the operating system's per-user
keystore and in the memory of the process that is using it. It is never written
to a file a harness reads, never put on a command line or in an environment,
and never printed or logged.

WINDOWS (this version). The token is encrypted with DPAPI in the CurrentUser
scope: `CryptProtectData` from crypt32.dll, called through ctypes, with
`CRYPTPROTECT_UI_FORBIDDEN` and WITHOUT `CRYPTPROTECT_LOCAL_MACHINE`, so only
the same Windows user on the same machine can decrypt it. The optional entropy
binds the blob to the connector's name, so a blob copied under another
connector's name does not decrypt. The encrypted blob is written to

    %LOCALAPPDATA%\\RelayHall\\connector\\<name>\\token.dpapi

which is the store the design names. DPAPI CurrentUser is NOT a boundary
against another process of the same user: such a process can ask DPAPI to
decrypt the blob just as the connector does (design section 8, gap 7).

macOS (login Keychain via `/usr/bin/security -i` stdin) and Linux (Secret
Service via `secret-tool` stdin, with fail-closed `0600` owner-only file
custody in headless environments without a D-Bus keyring) are supported beside
Windows DPAPI. Other operating systems refuse via `custody_for_platform`.

`MemoryCustodyForTests` is the in-memory backend the CLI suite uses. Nothing
selects it except a test passing it in by hand: there is no flag, environment
variable or configuration key that turns it on.
"""
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

# The credential grammar the board mints, `rh_<env>_<keyId>.<secret>`, with the
# environment segment left open so a new prefix still validates. The same shape
# `relayhall_connection_skill.TOKEN_SHAPE` refuses in a rendered file.
TOKEN_SHAPE = re.compile(r"rh_[a-z]+_[A-Za-z0-9]{6,64}\.[A-Za-z0-9_-]{20,128}")
NAME_SHAPE = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
BLOB_FILE = "token.dpapi"
TOKEN_FILE = "token"
KEYCHAIN_SERVICE = "relayhall-connector"
ENTROPY_PREFIX = b"RelayHall connector token v1\x00"
ENTROPY_V2_PREFIX = b"RelayHall connector token v2\x00"
BOARD_ID_SHAPE = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
CRYPTPROTECT_UI_FORBIDDEN = 0x01

UNSUPPORTED_PLATFORM = (
    "the connector keeps its token in the operating system's own keystore, and this version "
    "supports Windows (DPAPI), macOS (Keychain), and Linux (Secret Service / headless 0600). "
    "Nothing was installed."
)


class CustodyError(Exception):
    """A custody failure. Its text never carries the token."""


class UnsupportedPlatform(CustodyError):
    """This operating system has no custody backend in this version."""


def validate_token(value):
    """The token, stripped, if it has the board's credential shape.

    The refusal names the expected SHAPE and nothing of what was entered, so a
    mistyped secret never reaches a terminal or a log through an error.
    """
    candidate = (value or "").strip()
    if not TOKEN_SHAPE.fullmatch(candidate):
        raise CustodyError(
            "that is not a RelayHall credential (expected rh_<env>_<keyId>.<secret>, as the "
            "dashboard showed it once). Nothing was stored.")
    return candidate


def validate_name(name):
    if not isinstance(name, str) or not NAME_SHAPE.fullmatch(name):
        raise CustodyError(
            "a connector name is 1-63 lowercase letters, digits or '-', starting with a letter or "
            "digit.")
    return name


def validate_board_id(board_id):
    if not isinstance(board_id, str) or not BOARD_ID_SHAPE.fullmatch(board_id):
        raise CustodyError("board id must be 1-63 lowercase letters, digits or '-'.")
    return board_id


def default_root(environ=None, platform=None):
    """Per-user state/custody folder on Windows, macOS, or Linux."""
    environ = os.environ if environ is None else environ
    plat = (sys.platform if platform is None else platform).lower()
    if plat == "win32":
        base = environ.get("LOCALAPPDATA")
        if not base:
            raise CustodyError("LOCALAPPDATA is not set, so there is no per-user folder for the connector. "
                               "Nothing was stored.")
        return Path(base) / "RelayHall" / "connector"
    if plat == "darwin":
        home = environ.get("HOME") or os.path.expanduser("~")
        if not home or home == "~":
            raise CustodyError("HOME is not set, so there is no per-user folder for the connector. Nothing was stored.")
        return Path(home) / "Library" / "Application Support" / "RelayHall" / "connector"
    if plat.startswith("linux"):
        xdg = environ.get("XDG_DATA_HOME")
        if xdg:
            return Path(xdg) / "relayhall" / "connector"
        home = environ.get("HOME") or os.path.expanduser("~")
        if not home or home == "~":
            raise CustodyError("HOME is not set, so there is no per-user folder for the connector. Nothing was stored.")
        return Path(home) / ".local" / "share" / "relayhall" / "connector"
    raise UnsupportedPlatform(UNSUPPORTED_PLATFORM)


def entropy_for(name, board_id=None):
    valid_name = validate_name(name)
    if board_id is None:
        return ENTROPY_PREFIX + valid_name.encode("ascii")
    valid_board = validate_board_id(board_id)
    return ENTROPY_V2_PREFIX + valid_board.encode("ascii") + b"\x00" + valid_name.encode("ascii")


class WindowsDpapiCustody:
    """DPAPI CurrentUser, through ctypes. Windows only."""

    kind = "windows-dpapi-currentuser"
    label = "Windows DPAPI (CurrentUser)"

    def __init__(self, root):
        self.root = Path(root)

    # ── the two DPAPI calls ────────────────────────────────────────────────
    @staticmethod
    def _api():
        import ctypes
        from ctypes import wintypes

        class DATA_BLOB(ctypes.Structure):
            _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

        crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        crypt32.CryptProtectData.argtypes = [
            ctypes.POINTER(DATA_BLOB), wintypes.LPCWSTR, ctypes.POINTER(DATA_BLOB),
            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB)]
        crypt32.CryptProtectData.restype = wintypes.BOOL
        crypt32.CryptUnprotectData.argtypes = [
            ctypes.POINTER(DATA_BLOB), ctypes.c_void_p, ctypes.POINTER(DATA_BLOB),
            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(DATA_BLOB)]
        crypt32.CryptUnprotectData.restype = wintypes.BOOL
        kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        kernel32.LocalFree.restype = ctypes.c_void_p
        return ctypes, DATA_BLOB, crypt32, kernel32

    @classmethod
    def protect(cls, plaintext, entropy, description):
        ctypes, DATA_BLOB, crypt32, kernel32 = cls._api()
        source = ctypes.create_string_buffer(plaintext, len(plaintext))
        extra = ctypes.create_string_buffer(entropy, len(entropy))
        blob_in = DATA_BLOB(len(plaintext), ctypes.cast(source, ctypes.POINTER(ctypes.c_char)))
        blob_entropy = DATA_BLOB(len(entropy), ctypes.cast(extra, ctypes.POINTER(ctypes.c_char)))
        blob_out = DATA_BLOB()
        try:
            if not crypt32.CryptProtectData(ctypes.byref(blob_in), description, ctypes.byref(blob_entropy),
                                            None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(blob_out)):
                raise CustodyError(f"Windows refused to protect the token (error {ctypes.get_last_error()}). "
                                   "Nothing was stored.")
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            ctypes.memset(source, 0, len(plaintext))
            if blob_out.pbData:
                kernel32.LocalFree(blob_out.pbData)

    @classmethod
    def unprotect(cls, blob, entropy):
        ctypes, DATA_BLOB, crypt32, kernel32 = cls._api()
        source = ctypes.create_string_buffer(blob, len(blob))
        extra = ctypes.create_string_buffer(entropy, len(entropy))
        blob_in = DATA_BLOB(len(blob), ctypes.cast(source, ctypes.POINTER(ctypes.c_char)))
        blob_entropy = DATA_BLOB(len(entropy), ctypes.cast(extra, ctypes.POINTER(ctypes.c_char)))
        blob_out = DATA_BLOB()
        if not crypt32.CryptUnprotectData(ctypes.byref(blob_in), None, ctypes.byref(blob_entropy),
                                          None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(blob_out)):
            raise CustodyError(
                f"Windows could not decrypt the stored token (error {ctypes.get_last_error()}): it was stored "
                "by another Windows user, on another machine, or under another connector name. "
                "Re-run `relayhall connector install`.")
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            if blob_out.pbData:
                ctypes.memset(blob_out.pbData, 0, blob_out.cbData)
                kernel32.LocalFree(blob_out.pbData)

    # ── the store ──────────────────────────────────────────────────────────
    def path(self, name, board_id=None):
        valid_name = validate_name(name)
        if board_id is None:
            return self.root / valid_name / BLOB_FILE
        return self.root / "boards" / validate_board_id(board_id) / valid_name / BLOB_FILE

    def describe(self, name, board_id=None):
        return f"{self.label} blob at {self.path(name, board_id=board_id)}"

    def exists(self, name, board_id=None):
        return self.path(name, board_id=board_id).is_file()

    def store(self, name, token, board_id=None):
        token = validate_token(token)
        target = self.path(name, board_id=board_id)
        if target.is_symlink():
            raise CustodyError(f"{target} is a symbolic link; refusing to write through it. Nothing was stored.")
        desc = f"RelayHall connector {board_id}/{name}" if board_id else f"RelayHall connector {name}"
        blob = self.protect(token.encode("ascii"), entropy_for(name, board_id=board_id), desc)
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_name(f".{target.name}.{os.getpid()}.tmp")
        with open(temporary, "wb") as handle:
            handle.write(blob)
        os.replace(temporary, target)
        return target

    def load(self, name, board_id=None):
        target = self.path(name, board_id=board_id)
        try:
            blob = target.read_bytes()
        except FileNotFoundError:
            raise CustodyError(f"no token is stored for connector {name!r} ({target} is missing). "
                               "Run `relayhall connector install`.") from None
        plaintext = self.unprotect(blob, entropy_for(name, board_id=board_id))
        try:
            return validate_token(plaintext.decode("ascii"))
        except (UnicodeDecodeError, CustodyError):
            raise CustodyError(f"the stored token for connector {name!r} is damaged. "
                               "Re-run `relayhall connector install`.") from None

    def delete(self, name, board_id=None):
        target = self.path(name, board_id=board_id)
        try:
            target.unlink()
            return True
        except FileNotFoundError:
            return False


_UNSPECIFIED = object()


class MemoryCustodyForTests:
    """In-memory custody for the CLI suite ONLY. Selected by nothing but a test."""

    kind = "memory-test-only"
    label = "in-memory test custody"

    def __init__(self):
        self._tokens = {}

    def _key(self, name, board_id=None):
        valid_name = validate_name(name)
        valid_board = validate_board_id(board_id) if board_id is not None else None
        return (valid_board, valid_name)

    def _resolve_unscoped(self, name):
        valid_name = validate_name(name)
        if (None, valid_name) in self._tokens:
            return (None, valid_name)
        matches = [key for key in self._tokens if key[1] == valid_name]
        return matches[0] if len(matches) == 1 else None

    def path(self, name, board_id=None):
        return None

    def describe(self, name, board_id=None):
        valid_name = validate_name(name)
        if board_id is not None:
            return f"{self.label} entry {validate_board_id(board_id)}/{valid_name}"
        return f"{self.label} entry {valid_name}"

    def exists(self, name, board_id=_UNSPECIFIED):
        if board_id is _UNSPECIFIED:
            return self._resolve_unscoped(name) is not None
        return self._key(name, board_id) in self._tokens

    def store(self, name, token, board_id=None):
        self._tokens[self._key(name, board_id)] = validate_token(token)
        return None

    def load(self, name, board_id=_UNSPECIFIED):
        key = self._resolve_unscoped(name) if board_id is _UNSPECIFIED else self._key(name, board_id)
        if key is None or key not in self._tokens:
            raise CustodyError(f"no token is stored for connector {name!r}. "
                               "Run `relayhall connector install`.") from None
        return self._tokens[key]

    def delete(self, name, board_id=_UNSPECIFIED):
        if board_id is _UNSPECIFIED:
            key = self._resolve_unscoped(name)
            return (self._tokens.pop(key, None) is not None) if key is not None else False
        return self._tokens.pop(self._key(name, board_id), None) is not None


def _account_key(name, board_id=None):
    valid_name = validate_name(name)
    if board_id is None:
        return valid_name
    return f"{validate_board_id(board_id)}:{valid_name}"


def _description_for(name, board_id=None):
    valid_name = validate_name(name)
    if board_id is None:
        return f"RelayHall connector {valid_name}"
    return f"RelayHall connector {validate_board_id(board_id)}/{valid_name}"


class _ChildEnvCarrier:
    def __init__(self, env):
        self._env = env

    def child_env(self):
        base = dict(os.environ if self._env is None else self._env)
        base.pop("RELAYHALL_TOKEN", None)
        return base


def _run_helper(argv, *, stdin_text=None, env=None):
    return subprocess.run(
        argv,
        input=stdin_text,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=30,
        env=_ChildEnvCarrier(env).child_env(),
    )


class MacOSKeychainCustody:
    """macOS login Keychain via `/usr/bin/security` (stdin `-i` for writes; never argv)."""

    kind = "macos-keychain"
    label = "macOS Keychain (security)"

    def __init__(self, root, *, service_name=KEYCHAIN_SERVICE, runner=None, which_fn=None, environ=None):
        self.root = Path(root)
        self.service_name = service_name
        self.runner = runner or _run_helper
        self.which_fn = which_fn or shutil.which
        self.environ = dict(os.environ if environ is None else environ)

    def _security_bin(self):
        found = self.which_fn("security")
        if found:
            return found
        if Path("/usr/bin/security").is_file():
            return "/usr/bin/security"
        raise CustodyError("macOS Keychain helper `security` is not available. Nothing was stored.")

    def _env(self):
        env = dict(self.environ)
        env.pop("RELAYHALL_TOKEN", None)
        return env

    def path(self, name, board_id=None):
        return None

    def describe(self, name, board_id=None):
        return f"{self.label} item {_account_key(name, board_id=board_id)}"

    def exists(self, name, board_id=None):
        acct = _account_key(name, board_id=board_id)
        try:
            sec = self._security_bin()
            res = self.runner([sec, "find-generic-password", "-s", self.service_name, "-a", acct],
                              stdin_text=None, env=self._env())
        except (OSError, subprocess.SubprocessError):
            return False
        return res.returncode == 0

    def store(self, name, token, board_id=None):
        token = validate_token(token)
        acct = _account_key(name, board_id=board_id)
        desc = _description_for(name, board_id=board_id)
        sec = self._security_bin()
        script = f'add-generic-password -U -s "{self.service_name}" -a "{acct}" -l "{desc}" -w "{token}"\n'
        res = self.runner([sec, "-i"], stdin_text=script, env=self._env())
        if res.returncode != 0:
            raise CustodyError(
                f"macOS Keychain refused to store the token for {name!r} (exit {res.returncode}). Nothing was stored."
            )
        return None

    def load(self, name, board_id=None):
        acct = _account_key(name, board_id=board_id)
        sec = self._security_bin()
        res = self.runner([sec, "find-generic-password", "-w", "-s", self.service_name, "-a", acct],
                          stdin_text=None, env=self._env())
        if res.returncode != 0:
            raise CustodyError(
                f"no token is stored for connector {name!r} in macOS Keychain. Run `relayhall connector install`."
            )
        try:
            return validate_token(res.stdout)
        except CustodyError:
            raise CustodyError(
                f"the stored token for connector {name!r} in macOS Keychain is damaged. "
                "Re-run `relayhall connector install`."
            ) from None

    def delete(self, name, board_id=None):
        acct = _account_key(name, board_id=board_id)
        sec = self._security_bin()
        res = self.runner([sec, "delete-generic-password", "-s", self.service_name, "-a", acct],
                          stdin_text=None, env=self._env())
        if res.returncode == 0:
            return True
        combined = f"{res.stdout or ''}\n{res.stderr or ''}".lower()
        if res.returncode == 44 or "could not be found" in combined:
            return False
        raise CustodyError(
            f"macOS Keychain refused to delete the token for {name!r} (exit {res.returncode})."
        )


def _check_private_posix(target, *, is_dir, uid_fn=None):
    if target.is_symlink():
        raise CustodyError(f"{target} is a symbolic link; refusing fail-closed token custody.")
    try:
        st = target.lstat()
    except FileNotFoundError:
        raise
    if stat.S_ISLNK(st.st_mode):
        raise CustodyError(f"{target} is a symbolic link; refusing fail-closed token custody.")
    if is_dir and not stat.S_ISDIR(st.st_mode):
        raise CustodyError(f"{target} is not a directory; refusing fail-closed token custody.")
    if not is_dir and not stat.S_ISREG(st.st_mode):
        raise CustodyError(f"{target} is not a regular file; refusing fail-closed token custody.")
    if os.name == "posix":
        get_uid = uid_fn or os.getuid
        if st.st_uid != get_uid():
            raise CustodyError(f"{target} is not owned by the current user; refusing fail-closed token custody.")
        if stat.S_IMODE(st.st_mode) & 0o077 != 0:
            expected = "0700" if is_dir else "0600"
            raise CustodyError(
                f"{target} has overly permissive mode {oct(stat.S_IMODE(st.st_mode))}; "
                f"require {expected} (no group/other access)."
            )


class LinuxHeadlessFileCustody:
    """Fail-closed owner-only `0600` token file for headless Linux without Secret Service."""

    kind = "linux-file-0600"
    label = "Linux owner-only token file (0600, headless)"

    def __init__(self, root, *, uid_fn=None):
        self.root = Path(root)
        self.uid_fn = uid_fn

    def path(self, name, board_id=None):
        valid_name = validate_name(name)
        if board_id is None:
            return self.root / valid_name / TOKEN_FILE
        return self.root / "boards" / validate_board_id(board_id) / valid_name / TOKEN_FILE

    def describe(self, name, board_id=None):
        return f"{self.label} at {self.path(name, board_id=board_id)}"

    def exists(self, name, board_id=None):
        target = self.path(name, board_id=board_id)
        return target.exists() and not target.is_symlink() and target.is_file()

    def _ensure_private_dir(self, directory):
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        if os.name == "posix" and not directory.is_symlink():
            try:
                if stat.S_IMODE(directory.lstat().st_mode) & 0o077 != 0:
                    os.chmod(directory, 0o700)
            except OSError:
                pass
        _check_private_posix(directory, is_dir=True, uid_fn=self.uid_fn)

    def store(self, name, token, board_id=None):
        token = validate_token(token)
        target = self.path(name, board_id=board_id)
        self._ensure_private_dir(self.root)
        if board_id is not None:
            self._ensure_private_dir(self.root / "boards")
            self._ensure_private_dir(self.root / "boards" / validate_board_id(board_id))
        self._ensure_private_dir(target.parent)
        if target.is_symlink():
            raise CustodyError(f"{target} is a symbolic link; refusing to write through it. Nothing was stored.")
        tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.chmod(fd, 0o600)
            blob = token.encode("ascii")
            with os.fdopen(fd, "wb") as handle:
                handle.write(blob)
        except Exception:
            try:
                tmp.unlink()
            except OSError:
                pass
            raise
        os.replace(tmp, target)
        _check_private_posix(target, is_dir=False, uid_fn=self.uid_fn)
        return target

    def load(self, name, board_id=None):
        target = self.path(name, board_id=board_id)
        try:
            _check_private_posix(target.parent, is_dir=True, uid_fn=self.uid_fn)
            _check_private_posix(target, is_dir=False, uid_fn=self.uid_fn)
            raw = target.read_bytes()
        except FileNotFoundError:
            raise CustodyError(f"no token is stored for connector {name!r} ({target} is missing). "
                               "Run `relayhall connector install`.") from None
        try:
            return validate_token(raw.decode("ascii"))
        except (UnicodeDecodeError, CustodyError):
            raise CustodyError(f"the stored token for connector {name!r} is damaged. "
                               "Re-run `relayhall connector install`.") from None

    def delete(self, name, board_id=None):
        target = self.path(name, board_id=board_id)
        try:
            target.unlink()
            return True
        except FileNotFoundError:
            return False


class LinuxCustody:
    """Linux Secret Service (`secret-tool` stdin) with fail-closed `0600` headless fallback."""

    def __init__(self, root, *, service_name=KEYCHAIN_SERVICE, runner=None, which_fn=None, environ=None, uid_fn=None):
        self.root = Path(root)
        self.service_name = service_name
        self.runner = runner or _run_helper
        self.which_fn = which_fn or shutil.which
        self.environ = dict(os.environ if environ is None else environ)
        self._file_store = LinuxHeadlessFileCustody(self.root, uid_fn=uid_fn)
        self._last_backend = None

    def _has_secret_service(self):
        return bool(self.which_fn("secret-tool")) and bool((self.environ.get("DBUS_SESSION_BUS_ADDRESS") or "").strip())

    def _secret_tool_bin(self):
        return self.which_fn("secret-tool")

    def _env(self):
        env = dict(self.environ)
        env.pop("RELAYHALL_TOKEN", None)
        return env

    @property
    def kind(self):
        if self._last_backend:
            return self._last_backend
        return "linux-secret-service" if self._has_secret_service() else "linux-file-0600"

    @property
    def label(self):
        if self.kind == "linux-secret-service":
            return "Linux Secret Service (secret-tool)"
        return self._file_store.label

    def path(self, name, board_id=None):
        if self._file_store.exists(name, board_id=board_id):
            return self._file_store.path(name, board_id=board_id)
        if not self._has_secret_service():
            return self._file_store.path(name, board_id=board_id)
        return None

    def describe(self, name, board_id=None):
        if self._file_store.exists(name, board_id=board_id):
            return self._file_store.describe(name, board_id=board_id)
        if self._has_secret_service():
            return f"Linux Secret Service (secret-tool) entry {_account_key(name, board_id=board_id)}"
        return self._file_store.describe(name, board_id=board_id)

    @staticmethod
    def _is_headless_error(res):
        text = f"{res.stdout or ''}\n{res.stderr or ''}".lower()
        return any(sig in text for sig in (
            "autolaunch", "dbus", "secret.service", "cannot open display",
            "no such interface", "serviceunknown", "no such object",
        ))

    def _ss_lookup(self, acct):
        tool = self._secret_tool_bin()
        if not tool or not (self.environ.get("DBUS_SESSION_BUS_ADDRESS") or "").strip():
            return None, True
        try:
            res = self.runner([tool, "lookup", "service", self.service_name, "account", acct],
                              stdin_text=None, env=self._env())
        except (OSError, subprocess.SubprocessError):
            return None, True
        if res.returncode == 0 and (res.stdout or "").strip():
            return res.stdout, False
        return None, self._is_headless_error(res)

    def exists(self, name, board_id=None):
        acct = _account_key(name, board_id=board_id)
        if self._file_store.exists(name, board_id=board_id):
            return True
        val, _headless = self._ss_lookup(acct)
        return val is not None

    def store(self, name, token, board_id=None):
        token = validate_token(token)
        acct = _account_key(name, board_id=board_id)
        desc = _description_for(name, board_id=board_id)
        tool = self._secret_tool_bin()
        if tool and (self.environ.get("DBUS_SESSION_BUS_ADDRESS") or "").strip():
            try:
                res = self.runner(
                    [tool, "store", f"--label={desc}", "service", self.service_name, "account", acct],
                    stdin_text=token, env=self._env(),
                )
            except (OSError, subprocess.SubprocessError):
                res = None
            if res is not None and res.returncode == 0:
                self._last_backend = "linux-secret-service"
                self._file_store.delete(name, board_id=board_id)
                return None
            if res is not None and not self._is_headless_error(res):
                raise CustodyError(
                    f"Linux Secret Service refused to store the token for {name!r} (exit {res.returncode}). "
                    "Nothing was stored."
                )
        self._last_backend = "linux-file-0600"
        return self._file_store.store(name, token, board_id=board_id)

    def load(self, name, board_id=None):
        acct = _account_key(name, board_id=board_id)
        if self._file_store.exists(name, board_id=board_id):
            self._last_backend = "linux-file-0600"
            return self._file_store.load(name, board_id=board_id)
        val, _headless = self._ss_lookup(acct)
        if val is not None:
            self._last_backend = "linux-secret-service"
            try:
                return validate_token(val)
            except CustodyError:
                raise CustodyError(
                    f"the stored token for connector {name!r} in Secret Service is damaged. "
                    "Re-run `relayhall connector install`."
                ) from None
        return self._file_store.load(name, board_id=board_id)

    def delete(self, name, board_id=None):
        acct = _account_key(name, board_id=board_id)
        deleted = self._file_store.delete(name, board_id=board_id)
        tool = self._secret_tool_bin()
        if tool and (self.environ.get("DBUS_SESSION_BUS_ADDRESS") or "").strip():
            try:
                val, _ = self._ss_lookup(acct)
                res = self.runner([tool, "clear", "service", self.service_name, "account", acct],
                                  stdin_text=None, env=self._env())
                if res.returncode == 0 and val is not None:
                    deleted = True
            except (OSError, subprocess.SubprocessError):
                pass
        return deleted


def custody_for_platform(platform=None, environ=None):
    """The custody backend for this operating system, or a refusal that says why."""
    platform = (sys.platform if platform is None else platform).lower()
    if platform == "win32":
        return WindowsDpapiCustody(default_root(environ, platform="win32"))
    if platform == "darwin":
        return MacOSKeychainCustody(default_root(environ, platform="darwin"), environ=environ)
    if platform.startswith("linux"):
        return LinuxCustody(default_root(environ, platform=platform), environ=environ)
    raise UnsupportedPlatform(UNSUPPORTED_PLATFORM)


def migrate_legacy_to_board(custody, name, board_id):
    """Move a legacy connector-only token entry into board+connector scoped custody."""
    valid_name = validate_name(name)
    valid_board = validate_board_id(board_id)
    if custody.exists(valid_name, board_id=valid_board):
        if custody.exists(valid_name, board_id=None):
            custody.delete(valid_name, board_id=None)
        return False
    if not custody.exists(valid_name, board_id=None):
        return False
    secret = custody.load(valid_name, board_id=None)
    custody.store(valid_name, secret, board_id=valid_board)
    custody.delete(valid_name, board_id=None)
    return True
