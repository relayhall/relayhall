"""Unit and bundle-asset tests for branded cross-platform OS notifications."""
from __future__ import annotations

from pathlib import Path
import plistlib
import stat
import sys
import xml.etree.ElementTree as ET
import zipfile

CLI_DIR = Path(__file__).resolve().parent
ROOT_DIR = CLI_DIR.parent
if str(CLI_DIR) not in sys.path:
    sys.path.insert(0, str(CLI_DIR))

import relayhall_connector_notify as notify_module  # noqa: E402
import relayhall_connector_ring as ring_module  # noqa: E402

TASK_ID = "8e671641-cbf5-4683-813e-2cbaf4e2c181"


class _FakeRegKey:
    def __init__(self, store, subkey):
        self.store = store
        self.subkey = subkey
        self.closed = False

    def Close(self):
        self.closed = True


class _FakeWinReg:
    HKEY_CURRENT_USER = object()
    KEY_SET_VALUE = 0x0002
    REG_SZ = 1

    def __init__(self, fail_create=False):
        self.fail_create = fail_create
        self.calls = []
        self.values = {}
        self.last_key = None

    def CreateKeyEx(self, root, subkey, reserved, access):
        if self.fail_create:
            raise OSError("registry unavailable")
        self.calls.append((root, subkey, reserved, access))
        key = _FakeRegKey(self.values, subkey)
        self.last_key = key
        return key

    def SetValueEx(self, key, name, reserved, reg_type, value):
        self.values[(key.subkey, name)] = (reg_type, value)

    def CloseKey(self, key):
        key.Close()


def test_bundled_icon_assets_match_frontend_brand_and_resolve_from_cli():
    png = CLI_DIR / "relayhall-icon.png"
    ico = CLI_DIR / "relayhall-icon.ico"
    assert png.is_file() and png.read_bytes() == (ROOT_DIR / "frontend" / "public" / "apple-touch-icon.png").read_bytes()
    assert ico.is_file() and ico.read_bytes() == (ROOT_DIR / "frontend" / "public" / "favicon.ico").read_bytes()

    icns_bytes = notify_module.build_icns_from_png(png.read_bytes())
    assert icns_bytes[:4] == b"icns" and b"ic07" in icns_bytes and b"ic08" in icns_bytes

    resolved_png = notify_module.resolve_icon_path()
    resolved_ico = notify_module.resolve_icon_path(prefer_ico=True)
    assert resolved_png and Path(resolved_png).name == "relayhall-icon.png"
    assert resolved_ico and Path(resolved_ico).name == "relayhall-icon.ico"


def test_resolve_icon_path_extracts_from_pyz_and_handles_unwritable_cache(tmp_path):
    pyz_path = tmp_path / "relayhall-connector.pyz"
    icon_bytes = (CLI_DIR / "relayhall-icon.png").read_bytes()
    with zipfile.ZipFile(pyz_path, "w") as zf:
        zf.writestr("relayhall_connector_notify.py", b"# stub")
        zf.writestr("relayhall-icon.png", icon_bytes)

    cache_dir = tmp_path / "cache"
    extracted = notify_module.resolve_icon_path(
        cache_dir=cache_dir,
        module_file=pyz_path / "relayhall_connector_notify.py",
    )
    assert extracted is not None
    assert Path(extracted).read_bytes() == icon_bytes

    # If cache destination cannot be created/written, returns None gracefully (never raises).
    blocked = tmp_path / "not-a-dir"
    blocked.write_text("file", encoding="utf-8")
    missing = notify_module.resolve_icon_path(
        cache_dir=blocked,
        module_file=pyz_path / "relayhall_connector_notify.py",
    )
    assert missing is None


def test_windows_app_user_model_id_registration_and_fallback():
    reg = _FakeWinReg()
    ok = notify_module.ensure_windows_app_id(
        r"C:\Users\me\AppData\Local\RelayHall\relayhall-icon.png",
        platform="win32",
        reg_module=reg,
    )
    assert ok is True
    assert reg.calls[0][0] is _FakeWinReg.HKEY_CURRENT_USER
    assert reg.calls[0][1] == r"Software\Classes\AppUserModelId\RelayHall.Connector"
    assert reg.values[(r"Software\Classes\AppUserModelId\RelayHall.Connector", "DisplayName")] == (1, "RelayHall")
    assert reg.values[(r"Software\Classes\AppUserModelId\RelayHall.Connector", "IconUri")] == (
        1, r"C:\Users\me\AppData\Local\RelayHall\relayhall-icon.png",
    )
    assert reg.last_key is not None and reg.last_key.closed is True

    # Non-win32 or failing registry returns False without raising.
    assert notify_module.ensure_windows_app_id("x.png", platform="linux", reg_module=reg) is False
    assert notify_module.ensure_windows_app_id("x.png", platform="win32", reg_module=_FakeWinReg(fail_create=True)) is False


def test_toast_xml_card_layout_uses_app_logo_attribution_and_open_task_action():
    xml = notify_module.toast_xml(
        "https://relayhall.example/",
        TASK_ID,
        "verify",
        "REVIEW_READY",
        icon_path=r"C:\RelayHall\relayhall-icon.png",
    )
    root = ET.fromstring(xml)
    expected_link = f"https://relayhall.example/dashboard/tasks/{TASK_ID}"
    assert root.tag == "toast"
    assert root.attrib["activationType"] == "protocol"
    assert root.attrib["launch"] == expected_link

    binding = root.find("./visual/binding")
    assert binding is not None and binding.attrib["template"] == "ToastGeneric"
    img = binding.find("./image")
    assert img is not None
    assert img.attrib["placement"] == "appLogoOverride"
    assert img.attrib["src"] == "file:///C:/RelayHall/relayhall-icon.png"

    texts = [el.text for el in binding.findall("./text")]
    assert texts[0] == "RelayHall: verification is waiting"
    assert texts[1] == f"Task {TASK_ID[:8]} (REVIEW_READY)"
    assert texts[2] == "relayhall.example"
    assert all(expected_link not in (t or "") for t in texts)

    action = root.find("./actions/action")
    assert action is not None
    assert action.attrib == {
        "content": "Open Task",
        "activationType": "protocol",
        "arguments": expected_link,
    }


def test_notifier_powershell_sets_app_id_and_falls_back_cleanly(monkeypatch):
    seen_env = []
    monkeypatch.setattr(
        ring_module,
        "run_bounded",
        lambda argv, env, timeout, tag, **kw: seen_env.append((argv, dict(env))) or (0, b""),
    )

    notifier = ring_module.Notifier(
        "https://relayhall.example",
        platform="win32",
        environ={"LOCALAPPDATA": r"C:\Users\me\AppData\Local", "SYSTEMROOT": r"C:\Windows"},
        icon_resolver=lambda **_: r"C:\Users\me\AppData\Local\RelayHall\relayhall-icon.png",
        app_id_registrar=lambda icon, **_: icon is not None,
    )
    assert notifier.notify(TASK_ID, "implement") is True
    assert len(seen_env) == 1
    assert seen_env[0][1]["RH_TOAST_APP_ID"] == "RelayHall.Connector"
    assert 'src="file:///C:/Users/me/AppData/Local/RelayHall/relayhall-icon.png"' in seen_env[0][1]["RH_TOAST_XML"]
    assert "$fallback=" in notify_module.TOAST_SCRIPT

    # Registration failure falls back cleanly: omits RH_TOAST_APP_ID and omits appLogoOverride when icon is None.
    seen_env.clear()
    fallback_notifier = ring_module.Notifier(
        "https://relayhall.example",
        platform="win32",
        environ={"SYSTEMROOT": r"C:\Windows"},
        icon_resolver=lambda **_: None,
        app_id_registrar=lambda icon, **_: False,
    )
    assert fallback_notifier.notify(TASK_ID, "stuck") is True
    assert "RH_TOAST_APP_ID" not in seen_env[0][1]
    assert "appLogoOverride" not in seen_env[0][1]["RH_TOAST_XML"]


def test_linux_notify_send_fallback_when_icon_unavailable():
    calls = []
    notifier = ring_module.Notifier(
        "https://relayhall.example",
        platform="linux",
        runner=lambda argv: calls.append(list(argv)) or (0, b""),
        which_fn=lambda cmd: "/usr/bin/notify-send" if cmd == "notify-send" else None,
        icon_resolver=lambda **_: None,
    )
    assert notifier.notify(TASK_ID, "verify", "MISSING") is True
    assert calls == [[
        "/usr/bin/notify-send",
        "-a",
        "RelayHall",
        "RelayHall: verification is waiting",
        f"Task {TASK_ID[:8]} (MISSING) - relayhall.example",
    ]]


def test_macos_app_bundle_staging_info_plist_icon_and_fallbacks(tmp_path):
    cache_dir = tmp_path / "icon-cache"
    resolved_icns = notify_module.resolve_icon_path(prefer_icns=True, cache_dir=cache_dir)
    assert resolved_icns and Path(resolved_icns).name == "relayhall-icon.icns"
    icns = Path(resolved_icns)
    assert icns.read_bytes()[:4] == b"icns"
    lsreg_calls = []
    app_path = notify_module.ensure_macos_app_bundle(
        icns,
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        lsregister_fn=lambda path: lsreg_calls.append(path),
    )
    assert app_path is not None
    bundle = Path(app_path)
    assert bundle.name == "RelayHall.app"
    plist_data = plistlib.loads((bundle / "Contents" / "Info.plist").read_bytes())
    assert plist_data["CFBundleIdentifier"] == "com.relayhall.connector.notifier"
    assert plist_data["CFBundleName"] == "RelayHall"
    assert plist_data["CFBundleDisplayName"] == "RelayHall"
    assert plist_data["CFBundleExecutable"] == "relayhall-notify"
    assert plist_data["CFBundleIconFile"] == "relayhall-icon.icns"
    assert plist_data["CFBundlePackageType"] == "APPL"
    assert plist_data["LSUIElement"] is True
    assert (bundle / "Contents" / "Resources" / "relayhall-icon.icns").read_bytes() == icns.read_bytes()
    runner = bundle / "Contents" / "MacOS" / "relayhall-notify"
    assert runner.is_file() and bool(runner.stat().st_mode & stat.S_IXUSR)
    assert "#!/bin/sh" in runner.read_text(encoding="utf-8")
    assert lsreg_calls == [str(bundle)]

    # Second run is idempotent and does not re-register unchanged bundle.
    assert notify_module.ensure_macos_app_bundle(
        icns,
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        lsregister_fn=lambda path: lsreg_calls.append(path),
    ) == str(bundle)
    assert len(lsreg_calls) == 1

    # Non-darwin, missing icon, or unwritable bundle location return None cleanly.
    assert notify_module.ensure_macos_app_bundle(icns, platform="linux", environ={"HOME": str(tmp_path)}) is None
    assert notify_module.ensure_macos_app_bundle(None, platform="darwin", environ={"HOME": str(tmp_path)}) is None
    assert notify_module.ensure_macos_app_bundle(tmp_path / "missing.icns", platform="darwin", environ={"HOME": str(tmp_path)}) is None
    blocked = tmp_path / "blocked"
    blocked.write_text("file", encoding="utf-8")
    assert notify_module.ensure_macos_app_bundle(icns, platform="darwin", app_dir=blocked / "RelayHall.app") is None


def test_macos_notifier_branding_app_bundle_terminal_notifier_and_fallbacks(tmp_path):
    # 1. Normal stock macOS path stages RelayHall.app and runs through its bundled executable.
    calls = []
    notifier = ring_module.Notifier(
        "https://relayhall.example",
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        runner=lambda argv: calls.append(list(argv)) or (0, b""),
        which_fn=lambda cmd: "/usr/bin/osascript" if cmd == "osascript" else None,
    )
    assert notifier.notify(TASK_ID, "verify", "REVIEW_READY") is True
    assert len(calls) == 1
    assert calls[0][0].endswith("/RelayHall.app/Contents/MacOS/relayhall-notify")
    assert calls[0][1] == "-e"
    assert calls[0][3] == "RelayHall"
    assert calls[0][4] == "verification is waiting"
    assert f"Task {TASK_ID[:8]} (REVIEW_READY) - relayhall.example" == calls[0][5]

    # 2. terminal-notifier path carries -sender + -appIcon when available.
    tn_calls = []
    tn_notifier = ring_module.Notifier(
        "https://relayhall.example",
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        runner=lambda argv: tn_calls.append(list(argv)) or (0, b""),
        which_fn=lambda cmd: "/opt/homebrew/bin/terminal-notifier" if cmd == "terminal-notifier" else "/usr/bin/osascript",
    )
    assert tn_notifier.notify(TASK_ID, "implement") is True
    assert tn_calls[0][0] == "/opt/homebrew/bin/terminal-notifier"
    assert "-sender" in tn_calls[0] and "com.relayhall.connector.notifier" in tn_calls[0]
    icon_idx = tn_calls[0].index("-appIcon")
    assert tn_calls[0][icon_idx + 1].endswith("relayhall-icon.icns")

    # 3. Missing icon asset / registration failure gracefully falls back to plain osascript.
    fb_calls = []
    fb_notifier = ring_module.Notifier(
        "https://relayhall.example",
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        runner=lambda argv: fb_calls.append(list(argv)) or (0, b""),
        which_fn=lambda cmd: "/usr/bin/osascript" if cmd == "osascript" else None,
        icon_resolver=lambda **_: None,
        macos_app_registrar=lambda *_, **__: None,
    )
    assert fb_notifier.notify(TASK_ID, "stuck") is True
    assert fb_calls[0][0] == "/usr/bin/osascript"
    assert fb_calls[0][3] == "RelayHall"

    # 4. Runtime failure of staged runner retries plain osascript once cleanly.
    retry_calls = []
    def flaky_runner(argv):
        retry_calls.append(list(argv))
        if argv[0] != "/usr/bin/osascript":
            return (1, b"bundle launch blocked")
        return (0, b"")

    retry_notifier = ring_module.Notifier(
        "https://relayhall.example",
        platform="darwin",
        environ={"HOME": str(tmp_path), "XDG_CACHE_HOME": str(tmp_path / "cache")},
        runner=flaky_runner,
        which_fn=lambda cmd: "/usr/bin/osascript" if cmd == "osascript" else None,
    )
    assert retry_notifier.notify(TASK_ID, "verify") is True
    assert len(retry_calls) == 2
    assert retry_calls[0][0].endswith("/RelayHall.app/Contents/MacOS/relayhall-notify")
    assert retry_calls[1][0] == "/usr/bin/osascript"
