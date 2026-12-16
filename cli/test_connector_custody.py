"""Connector custody (E462 slice S2; design v1.5 section 3.2).

Pins:
 - the token's shape is validated, and a refusal never quotes what was entered;
 - the in-memory test backend round-trips (store, load, exists, delete);
 - Windows gets DPAPI CurrentUser under %LOCALAPPDATA%\\RelayHall\\connector;
   macOS and Linux are refused with a sentence that says why (a later release);
 - the DPAPI store's file layout, entropy binding and flags, with the two
   crypt32 calls replaced by a reversible double (runs everywhere);
 - on Windows only, a REAL DPAPI round trip: the blob on disk never holds the
   token, a tampered blob and a blob copied under another name both refuse.
"""
import sys

import pytest

import relayhall_connector_custody as custody
from connector_testkit import TOKEN


def test_a_token_of_the_board_shape_validates_and_is_stripped():
    assert custody.validate_token(f"  {TOKEN}\n") == TOKEN


@pytest.mark.parametrize("bad", [
    "", "   ", "not-a-token", "rh_live_short.x", TOKEN + " trailing", "Bearer " + TOKEN,
    TOKEN.replace("rh_", "xx_"), TOKEN[:-40],
])
def test_a_refusal_never_quotes_what_was_entered(bad):
    with pytest.raises(custody.CustodyError) as refused:
        custody.validate_token(bad)
    text = str(refused.value)
    assert "rh_<env>_<keyId>.<secret>" in text
    for fragment in (bad.strip(), TOKEN.split(".")[1]):
        if len(fragment) >= 8:
            assert fragment not in text


@pytest.mark.parametrize("name", ["laptop-claude-code", "a", "desk-codex", "x" * 63])
def test_connector_names_that_are_accepted(name):
    assert custody.validate_name(name) == name


@pytest.mark.parametrize("name", ["", "-lead", "Upper", "has space", "../escape", "a/b", "x" * 64, None])
def test_connector_names_that_are_refused(name):
    with pytest.raises(custody.CustodyError):
        custody.validate_name(name)


def test_memory_backend_round_trip():
    store = custody.MemoryCustodyForTests()
    assert not store.exists("laptop")
    store.store("laptop", TOKEN)
    assert store.exists("laptop")
    assert store.load("laptop") == TOKEN
    assert store.delete("laptop") is True
    assert store.delete("laptop") is False
    with pytest.raises(custody.CustodyError) as missing:
        store.load("laptop")
    assert "install" in str(missing.value)


def test_memory_backend_refuses_a_malformed_token():
    store = custody.MemoryCustodyForTests()
    with pytest.raises(custody.CustodyError):
        store.store("laptop", "nope")
    assert not store.exists("laptop")


@pytest.mark.parametrize("platform", ["freebsd13", "sunos5"])
def test_unsupported_platforms_are_refused_with_the_reason(platform):
    with pytest.raises(custody.UnsupportedPlatform) as refused:
        custody.custody_for_platform(platform, {"LOCALAPPDATA": "/tmp/x"})
    text = str(refused.value)
    assert "Nothing was installed" in text
    assert "macOS" in text and "Linux" in text


def test_macos_and_linux_default_roots_and_custody_selection(tmp_path):
    mac = custody.custody_for_platform("darwin", {"HOME": str(tmp_path)})
    assert isinstance(mac, custody.MacOSKeychainCustody)
    assert mac.kind == "macos-keychain"
    assert custody.default_root({"HOME": str(tmp_path)}, platform="darwin") == (
        tmp_path / "Library" / "Application Support" / "RelayHall" / "connector"
    )

    lin = custody.custody_for_platform("linux", {"HOME": str(tmp_path), "XDG_DATA_HOME": str(tmp_path / "xdg")})
    assert isinstance(lin, custody.LinuxCustody)
    assert custody.default_root({"HOME": str(tmp_path), "XDG_DATA_HOME": str(tmp_path / "xdg")}, platform="linux") == (
        tmp_path / "xdg" / "relayhall" / "connector"
    )


def test_macos_keychain_round_trip_uses_stdin_never_argv(tmp_path):
    import types
    items = {}
    calls = []

    def fake_runner(argv, *, stdin_text=None, env=None):
        calls.append((list(argv), stdin_text, env))
        assert TOKEN not in argv
        assert "RELAYHALL_TOKEN" not in (env or {})
        if argv[1] == "-i":
            # Parse add-generic-password -U -s "..." -a "..." -l "..." -w "..."
            assert stdin_text is not None and TOKEN in stdin_text
            parts = stdin_text.strip().split(" -")
            acct = [p[2:].strip('"') for p in parts if p.startswith("a ")][0]
            items[acct] = TOKEN
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        if argv[1] == "find-generic-password":
            acct = argv[argv.index("-a") + 1]
            if acct not in items:
                return types.SimpleNamespace(returncode=44, stdout="", stderr="SecKeychainSearchCopyNext: item not found")
            return types.SimpleNamespace(returncode=0, stdout=items[acct] + "\n" if "-w" in argv else "", stderr="")
        if argv[1] == "delete-generic-password":
            acct = argv[argv.index("-a") + 1]
            if acct not in items:
                return types.SimpleNamespace(returncode=44, stdout="", stderr="could not be found")
            del items[acct]
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        raise AssertionError(f"unexpected argv: {argv}")

    store = custody.MacOSKeychainCustody(tmp_path, runner=fake_runner, which_fn=lambda _: "/usr/bin/security")
    assert not store.exists("laptop", board_id="a1b2c3d4")
    store.store("laptop", TOKEN, board_id="a1b2c3d4")
    assert store.exists("laptop", board_id="a1b2c3d4")
    assert store.load("laptop", board_id="a1b2c3d4") == TOKEN
    assert store.delete("laptop", board_id="a1b2c3d4") is True
    assert store.delete("laptop", board_id="a1b2c3d4") is False
    with pytest.raises(custody.CustodyError) as err:
        store.load("laptop", board_id="a1b2c3d4")
    assert TOKEN.split(".")[1] not in str(err.value)


def test_linux_secret_service_round_trip_uses_stdin_and_clears_file(tmp_path):
    import types
    keyring = {}

    def fake_runner(argv, *, stdin_text=None, env=None):
        assert TOKEN not in argv
        assert "RELAYHALL_TOKEN" not in (env or {})
        cmd = argv[1]
        acct = argv[argv.index("account") + 1]
        if cmd == "store":
            assert stdin_text == TOKEN
            keyring[acct] = stdin_text
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        if cmd == "lookup":
            if acct not in keyring:
                return types.SimpleNamespace(returncode=1, stdout="", stderr="")
            return types.SimpleNamespace(returncode=0, stdout=keyring[acct] + "\n", stderr="")
        if cmd == "clear":
            keyring.pop(acct, None)
            return types.SimpleNamespace(returncode=0, stdout="", stderr="")
        raise AssertionError(f"unexpected argv: {argv}")

    store = custody.LinuxCustody(
        tmp_path,
        runner=fake_runner,
        which_fn=lambda name: "/usr/bin/secret-tool" if name == "secret-tool" else None,
        environ={"DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus"},
    )
    assert store.kind == "linux-secret-service"
    # Pre-existing stale headless file should be cleaned when Secret Service store succeeds.
    stale = store._file_store.store("laptop", TOKEN, board_id="deadbeef")
    assert stale.is_file()
    store.store("laptop", TOKEN, board_id="deadbeef")
    assert not stale.exists()
    assert store.exists("laptop", board_id="deadbeef")
    assert store.load("laptop", board_id="deadbeef") == TOKEN
    assert store.delete("laptop", board_id="deadbeef") is True
    assert not store.exists("laptop", board_id="deadbeef")


def test_linux_headless_file_0600_and_fail_closed_guards(tmp_path):
    import os
    import stat

    store = custody.LinuxCustody(
        tmp_path,
        which_fn=lambda _: None,
        environ={},
    )
    assert store.kind == "linux-file-0600"
    path = store.store("headless-conn", TOKEN, board_id="0123abcd")
    assert path == tmp_path / "boards" / "0123abcd" / "headless-conn" / "token"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert store.load("headless-conn", board_id="0123abcd") == TOKEN

    if os.name == "posix":
        # Widening file permissions must fail closed on read.
        os.chmod(path, 0o644)
        with pytest.raises(custody.CustodyError, match="overly permissive"):
            store.load("headless-conn", board_id="0123abcd")
        os.chmod(path, 0o600)
        assert store.load("headless-conn", board_id="0123abcd") == TOKEN

        # Symlink target must fail closed.
        real = tmp_path / "outside-token"
        real.write_text(TOKEN, encoding="utf-8")
        path.unlink()
        path.symlink_to(real)
        with pytest.raises(custody.CustodyError, match="symbolic link"):
            store.load("headless-conn", board_id="0123abcd")
        path.unlink()
        os.chmod(path.parent, 0o700)


def test_windows_gets_dpapi_under_localappdata(tmp_path):
    store = custody.custody_for_platform("win32", {"LOCALAPPDATA": str(tmp_path)})
    assert isinstance(store, custody.WindowsDpapiCustody)
    assert store.kind == "windows-dpapi-currentuser"
    assert store.path("laptop") == tmp_path / "RelayHall" / "connector" / "laptop" / "token.dpapi"


def test_windows_without_localappdata_is_a_refusal():
    with pytest.raises(custody.CustodyError):
        custody.custody_for_platform("win32", {})


class FakeDpapi:
    """Reversible stand-in for crypt32: records what it was asked, binds entropy."""

    calls = []

    @classmethod
    def protect(cls, plaintext, entropy, description):
        cls.calls.append(("protect", entropy, description))
        key = sum(entropy) % 251 + 1
        return b"FAKEDPAPI" + bytes(b ^ key for b in plaintext) + entropy

    @classmethod
    def unprotect(cls, blob, entropy):
        cls.calls.append(("unprotect", entropy, None))
        if not blob.startswith(b"FAKEDPAPI") or not blob.endswith(entropy):
            raise custody.CustodyError("Windows could not decrypt the stored token (error 13)")
        key = sum(entropy) % 251 + 1
        return bytes(b ^ key for b in blob[len(b"FAKEDPAPI"):-len(entropy)])


@pytest.fixture
def fake_dpapi(monkeypatch):
    FakeDpapi.calls = []
    monkeypatch.setattr(custody.WindowsDpapiCustody, "protect", FakeDpapi.protect)
    monkeypatch.setattr(custody.WindowsDpapiCustody, "unprotect", FakeDpapi.unprotect)
    return FakeDpapi


def test_dpapi_store_layout_and_entropy_binding(tmp_path, fake_dpapi):
    store = custody.WindowsDpapiCustody(tmp_path)
    path = store.store("laptop", TOKEN)
    assert path == tmp_path / "laptop" / "token.dpapi"
    assert TOKEN.encode() not in path.read_bytes()
    assert TOKEN.split(".")[1].encode() not in path.read_bytes()
    assert store.load("laptop") == TOKEN
    protect = [c for c in fake_dpapi.calls if c[0] == "protect"][0]
    assert protect[1] == custody.ENTROPY_PREFIX + b"laptop"
    assert protect[2] == "RelayHall connector laptop"
    # A blob copied under another connector's name does not decrypt.
    other = tmp_path / "desktop" / "token.dpapi"
    other.parent.mkdir()
    other.write_bytes(path.read_bytes())
    with pytest.raises(custody.CustodyError):
        store.load("desktop")
    assert store.delete("laptop") is True
    assert not path.exists()
    assert store.delete("laptop") is False


def test_dpapi_load_of_a_missing_blob_says_install(tmp_path, fake_dpapi):
    with pytest.raises(custody.CustodyError) as missing:
        custody.WindowsDpapiCustody(tmp_path).load("laptop")
    assert "relayhall connector install" in str(missing.value)


def test_dpapi_store_refuses_to_write_through_a_symlink(tmp_path, fake_dpapi):
    target = tmp_path / "elsewhere"
    target.write_bytes(b"")
    link = tmp_path / "laptop" / "token.dpapi"
    link.parent.mkdir()
    try:
        link.symlink_to(target)
    except (OSError, NotImplementedError):
        pytest.skip("symlinks unavailable")
    with pytest.raises(custody.CustodyError):
        custody.WindowsDpapiCustody(tmp_path).store("laptop", TOKEN)
    assert target.read_bytes() == b""


def test_the_flags_are_currentuser_with_no_ui():
    # CRYPTPROTECT_LOCAL_MACHINE (0x4) would widen the blob to every user of the machine.
    assert custody.CRYPTPROTECT_UI_FORBIDDEN == 0x1
    source = open(custody.__file__, encoding="utf-8").read()
    # Both crypt32 calls pass exactly that flag word, and nothing ORs another in.
    assert source.count("None, None, CRYPTPROTECT_UI_FORBIDDEN, ctypes.byref(blob_out)") == 2
    assert "CRYPTPROTECT_UI_FORBIDDEN |" not in source and "| CRYPTPROTECT_UI_FORBIDDEN" not in source


@pytest.mark.skipif(sys.platform != "win32", reason="real DPAPI exists on Windows only")
def test_real_dpapi_round_trip(tmp_path):
    store = custody.custody_for_platform("win32", {"LOCALAPPDATA": str(tmp_path)})
    path = store.store("pytest-dpapi", TOKEN)
    blob = path.read_bytes()
    assert TOKEN.encode() not in blob and TOKEN.split(".")[1].encode() not in blob
    assert store.load("pytest-dpapi") == TOKEN
    copy = tmp_path / "RelayHall" / "connector" / "pytest-other" / "token.dpapi"
    copy.parent.mkdir(parents=True)
    copy.write_bytes(blob)
    with pytest.raises(custody.CustodyError):
        store.load("pytest-other")
    path.write_bytes(blob[:-1] + bytes([blob[-1] ^ 0xFF]))
    with pytest.raises(custody.CustodyError):
        store.load("pytest-dpapi")
    assert store.delete("pytest-dpapi") is True
