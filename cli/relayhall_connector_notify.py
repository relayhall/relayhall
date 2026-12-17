"""Branded cross-platform OS notifications for RelayHall Connector."""
from __future__ import annotations

import os
from pathlib import Path
import pkgutil
import shlex
import struct
import subprocess
import sys
import zlib
import tempfile
import urllib.parse
from xml.sax.saxutils import escape as xml_escape
import zipfile

WINDOWS_APP_USER_MODEL_ID = "RelayHall.Connector"
WINDOWS_APP_DISPLAY_NAME = "RelayHall"
WINDOWS_APP_ID_REG_PATH = r"Software\Classes\AppUserModelId\RelayHall.Connector"
WINDOWS_POWERSHELL_APP_ID = (
    "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"
)
ICON_PNG_FILENAME = "relayhall-icon.png"
ICON_ICO_FILENAME = "relayhall-icon.ico"
ICON_ICNS_FILENAME = "relayhall-icon.icns"
MACOS_BUNDLE_ID = "com.relayhall.connector.notifier"
MACOS_APP_DISPLAY_NAME = "RelayHall"
MACOS_APP_BUNDLE_NAME = "RelayHall.app"
MACOS_APP_EXECUTABLE = "relayhall-notify"
MACOS_LSREGISTER_BIN = (
    "/System/Library/Frameworks/CoreServices.framework/Frameworks/"
    "LaunchServices.framework/Support/lsregister"
)

KIND_TEXT = {
    "implement": "work is ready",
    "verify": "verification is waiting",
    "stuck": "a Task is stuck",
    "armable": "a Task can be armed",
    "orchestrate": "orchestration is ready",
    "possibly_stalled": "a Task may be stalled",
    "review_waiting": "a Task is waiting for review",
    "guidance": "guidance arrived",
}

TOAST_SCRIPT = (
    "$ErrorActionPreference='Stop';"
    "[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]>$null;"
    "[Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]>$null;"
    "$x=New-Object Windows.Data.Xml.Dom.XmlDocument;$x.LoadXml($env:RH_TOAST_XML);"
    "$t=[Windows.UI.Notifications.ToastNotification]::new($x);"
    f"$fallback='{WINDOWS_POWERSHELL_APP_ID}';"
    "$appId=$env:RH_TOAST_APP_ID;if(-not $appId){$appId=$fallback};"
    "try{[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($t)}"
    "catch{if($appId -ne $fallback){[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($fallback).Show($t)}else{throw}}"
)

MACOS_NOTIFY_SCRIPT = (
    "on run argv\n"
    "  if (count of argv) >= 3 then\n"
    "    display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)\n"
    "  else\n"
    "    display notification (item 2 of argv) with title (item 1 of argv)\n"
    "  end if\n"
    "end run\n"
)


def _board_host(board: str) -> str:
    parsed = urllib.parse.urlsplit(board.strip())
    if parsed.netloc:
        return parsed.netloc
    return board.rstrip("/")


def notification_parts(board: str, task_id: str, kind: str, reason: str | None = None) -> tuple[str, str, str, str]:
    """Return (link, label, subtitle, board_host) without exposing Task free text."""
    link = f"{board.rstrip('/')}/dashboard/tasks/{task_id}"
    label = KIND_TEXT.get(kind, str(kind).replace("_", " "))
    subtitle = f"Task {task_id[:8]}" + (f" ({reason})" if reason else "")
    return link, label, subtitle, _board_host(board)


def notification_content(board: str, task_id: str, kind: str, reason: str | None = None) -> tuple[str, str]:
    """Structured notification (title, body) with clean subtitle and board host."""
    _, label, subtitle, host = notification_parts(board, task_id, kind, reason)
    title = f"RelayHall: {label}"
    body = f"{subtitle} - {host}" if host else subtitle
    return title, body


def _path_to_file_uri(icon_path: str | Path) -> str:
    raw = str(icon_path).strip()
    if raw.startswith("file://"):
        return raw
    # Support native Windows paths (C:\...) even when tests construct win32 URIs on POSIX hosts.
    if len(raw) >= 3 and raw[1] == ":" and raw[2] in ("\\", "/"):
        norm = raw.replace("\\", "/")
        return "file:///" + urllib.parse.quote(norm, safe="/:")
    try:
        return Path(raw).resolve().as_uri()
    except ValueError:
        return Path(raw).as_posix()


def toast_xml(
    board: str,
    task_id: str,
    kind: str,
    reason: str | None = None,
    *,
    icon_path: str | Path | None = None,
) -> str:
    """Build branded Windows ToastGeneric XML with launch deep-link and Open Task action."""
    link, label, subtitle, host = notification_parts(board, task_id, kind, reason)
    link_attr = xml_escape(link, {'"': "&quot;"})
    image_xml = ""
    if icon_path:
        icon_uri = xml_escape(_path_to_file_uri(icon_path), {'"': "&quot;"})
        image_xml = f'<image placement="appLogoOverride" src="{icon_uri}"/>'
    attribution_xml = (
        f'<text placement="attribution">{xml_escape(host)}</text>' if host else ""
    )
    return (
        f'<toast activationType="protocol" launch="{link_attr}">'
        '<visual><binding template="ToastGeneric">'
        f"{image_xml}"
        f"<text>{xml_escape(f'RelayHall: {label}')}</text>"
        f"<text>{xml_escape(subtitle)}</text>"
        f"{attribution_xml}"
        "</binding></visual>"
        '<actions>'
        f'<action content="Open Task" activationType="protocol" arguments="{link_attr}"/>'
        "</actions>"
        "</toast>"
    )


def _default_icon_cache_dir(platform: str, environ: dict[str, str]) -> Path:
    if platform == "win32":
        base = environ.get("LOCALAPPDATA") or environ.get("TEMP") or str(Path.home())
        return Path(base) / "RelayHall" / "assets"
    xdg_cache = environ.get("XDG_CACHE_HOME")
    if xdg_cache:
        return Path(xdg_cache) / "relayhall"
    home = environ.get("HOME") or str(Path.home())
    return Path(home) / ".cache" / "relayhall"


def _load_embedded_asset(filename: str, *, module_file: str | Path | None = None) -> bytes | None:
    try:
        data = pkgutil.get_data(__name__, filename)
        if data:
            return data
    except OSError:
        pass

    candidate_archives: list[Path] = []
    if module_file:
        for parent in Path(module_file).parents:
            if parent.suffix.lower() == ".pyz" and parent.is_file():
                candidate_archives.append(parent)
                break
    argv0 = sys.argv[0] if sys.argv else ""
    if argv0 and argv0 not in ("-c", "-m"):
        p0 = Path(argv0)
        if p0.suffix.lower() == ".pyz" and p0.is_file():
            candidate_archives.append(p0)

    for archive in candidate_archives:
        try:
            with zipfile.ZipFile(archive, "r") as zf:
                if filename in zf.namelist():
                    return zf.read(filename)
        except (OSError, zipfile.BadZipFile):
            continue
    return None


def _read_png_rgba(data: bytes) -> tuple[int, int, list[bytes]]:
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG image")
    pos = 8
    w = h = 0
    idat = bytearray()
    while pos < len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        chunk = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            w, h, bit_depth, color_type, comp, flt, inter = struct.unpack(">IIBBBBB", chunk)
            if bit_depth != 8 or color_type != 6 or comp != 0 or flt != 0 or inter != 0:
                raise ValueError("unsupported PNG format for ICNS conversion")
        elif ctype == b"IDAT":
            idat.extend(chunk)
        elif ctype == b"IEND":
            break
    if w <= 0 or h <= 0 or not idat:
        raise ValueError("incomplete PNG image")
    raw = zlib.decompress(bytes(idat))
    stride = w * 4
    rows: list[bytes] = []
    prev = bytearray(stride)
    idx = 0
    for _ in range(h):
        ftype = raw[idx]
        idx += 1
        scan = bytearray(raw[idx : idx + stride])
        idx += stride
        if ftype == 1:
            for x in range(4, stride):
                scan[x] = (scan[x] + scan[x - 4]) & 0xFF
        elif ftype == 2:
            for x in range(stride):
                scan[x] = (scan[x] + prev[x]) & 0xFF
        elif ftype == 3:
            for x in range(stride):
                left = scan[x - 4] if x >= 4 else 0
                scan[x] = (scan[x] + ((left + prev[x]) >> 1)) & 0xFF
        elif ftype == 4:
            for x in range(stride):
                a = scan[x - 4] if x >= 4 else 0
                b = prev[x]
                c = prev[x - 4] if x >= 4 else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                scan[x] = (scan[x] + pr) & 0xFF
        rows.append(bytes(scan))
        prev = scan
    return w, h, rows


def _resize_rgba_bilinear(w: int, h: int, rows: list[bytes], tw: int, th: int) -> list[bytes]:
    out: list[bytes] = []
    for ty in range(th):
        sy = (ty + 0.5) * h / th - 0.5
        y0 = max(0, min(h - 1, int(sy)))
        y1 = max(0, min(h - 1, y0 + 1))
        fy = max(0.0, min(1.0, sy - y0))
        r0, r1 = rows[y0], rows[y1]
        line = bytearray(tw * 4)
        for tx in range(tw):
            sx = (tx + 0.5) * w / tw - 0.5
            x0 = max(0, min(w - 1, int(sx)))
            x1 = max(0, min(w - 1, x0 + 1))
            fx = max(0.0, min(1.0, sx - x0))
            for ch in range(4):
                c00 = r0[x0 * 4 + ch]
                c10 = r0[x1 * 4 + ch]
                c01 = r1[x0 * 4 + ch]
                c11 = r1[x1 * 4 + ch]
                val = (
                    c00 * (1.0 - fx) * (1.0 - fy)
                    + c10 * fx * (1.0 - fy)
                    + c01 * (1.0 - fx) * fy
                    + c11 * fx * fy
                )
                line[tx * 4 + ch] = max(0, min(255, int(round(val))))
        out.append(bytes(line))
    return out


def _encode_png_rgba(w: int, h: int, rows: list[bytes]) -> bytes:
    def _chunk(tag: bytes, payload: bytes) -> bytes:
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)

    raw = bytearray()
    for row in rows:
        raw.append(0)
        raw.extend(row)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
        + _chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + _chunk(b"IEND", b"")
    )


def build_icns_from_png(png_bytes: bytes) -> bytes:
    """Build a valid multi-resolution Apple ICNS icon container from an RGBA PNG."""
    w, h, rows = _read_png_rgba(png_bytes)
    elements = bytearray()
    for ostype, size in ((b"icp6", 64), (b"ic07", 128), (b"ic08", 256)):
        encoded = _encode_png_rgba(size, size, _resize_rgba_bilinear(w, h, rows, size, size))
        elements.extend(ostype)
        elements.extend(struct.pack(">I", 8 + len(encoded)))
        elements.extend(encoded)
    return b"icns" + struct.pack(">I", 8 + len(elements)) + bytes(elements)


def resolve_icon_path(
    *,
    environ: dict[str, str] | None = None,
    platform: str | None = None,
    cache_dir: str | Path | None = None,
    prefer_ico: bool = False,
    prefer_icns: bool = False,
    module_file: str | Path | None = None,
) -> str | None:
    """Resolve an on-disk path to the bundled RelayHall icon, returning None if unavailable."""
    env = dict(os.environ if environ is None else environ)
    plat = (sys.platform if platform is None else platform).lower()
    if prefer_icns:
        names: tuple[str, ...] = (ICON_ICNS_FILENAME, ICON_PNG_FILENAME, ICON_ICO_FILENAME)
    elif prefer_ico:
        names = (ICON_ICO_FILENAME, ICON_PNG_FILENAME)
    else:
        names = (ICON_PNG_FILENAME, ICON_ICO_FILENAME)
    mod_path = Path(module_file if module_file is not None else __file__)

    search_dirs: list[Path] = []
    if mod_path.parent.is_dir():
        search_dirs.append(mod_path.parent)
    argv0 = sys.argv[0] if sys.argv else ""
    if argv0 and argv0 not in ("-c", "-m"):
        argv_dir = Path(argv0).resolve().parent
        if argv_dir not in search_dirs:
            search_dirs.append(argv_dir)

    for fname in names:
        for base_dir in search_dirs:
            candidate = base_dir / fname
            if candidate.is_file():
                return str(candidate)

        data = _load_embedded_asset(fname, module_file=mod_path)
        if not data and fname == ICON_ICNS_FILENAME:
            png_data = None
            for base_dir in search_dirs:
                png_candidate = base_dir / ICON_PNG_FILENAME
                if png_candidate.is_file():
                    try:
                        png_data = png_candidate.read_bytes()
                        break
                    except OSError:
                        pass
            if not png_data:
                png_data = _load_embedded_asset(ICON_PNG_FILENAME, module_file=mod_path)
            if png_data:
                try:
                    data = build_icns_from_png(png_data)
                except (ValueError, zlib.error, struct.error):
                    data = None
        if not data:
            continue
        target_dir = Path(cache_dir) if cache_dir is not None else _default_icon_cache_dir(plat, env)
        try:
            target_dir.mkdir(parents=True, exist_ok=True)
            dest = target_dir / fname
            if not dest.is_file() or dest.read_bytes() != data:
                fd, tmp_name = tempfile.mkstemp(prefix=f".{fname}.", dir=str(target_dir))
                tmp_path = Path(tmp_name)
                try:
                    with os.fdopen(fd, "wb") as handle:
                        handle.write(data)
                    os.replace(tmp_path, dest)
                except OSError:
                    tmp_path.unlink(missing_ok=True)
                    raise
            return str(dest)
        except OSError:
            continue

    return None


def ensure_windows_app_id(
    icon_path: str | Path | None = None,
    *,
    platform: str | None = None,
    reg_module=None,
    app_id: str = WINDOWS_APP_USER_MODEL_ID,
) -> bool:
    """Register HKCU\\Software\\Classes\\AppUserModelId\\RelayHall.Connector without admin rights."""
    plat = (sys.platform if platform is None else platform).lower()
    if plat != "win32":
        return False

    reg = reg_module
    if reg is None:
        try:
            import winreg as reg  # type: ignore[import-not-found]
        except ImportError:
            return False

    subkey = (
        WINDOWS_APP_ID_REG_PATH
        if app_id == WINDOWS_APP_USER_MODEL_ID
        else f"Software\\Classes\\AppUserModelId\\{app_id}"
    )
    key = None
    try:
        key = reg.CreateKeyEx(reg.HKEY_CURRENT_USER, subkey, 0, reg.KEY_SET_VALUE)
        reg.SetValueEx(key, "DisplayName", 0, reg.REG_SZ, WINDOWS_APP_DISPLAY_NAME)
        if icon_path:
            reg.SetValueEx(key, "IconUri", 0, reg.REG_SZ, str(icon_path))
        return True
    except OSError:
        return False
    finally:
        if key is not None:
            close_fn = getattr(reg, "CloseKey", None)
            if close_fn is not None:
                try:
                    close_fn(key)
                except OSError:
                    pass
            elif hasattr(key, "Close"):
                try:
                    key.Close()
                except OSError:
                    pass


def _atomic_write_if_changed(dest: Path, data: bytes, *, mode: int | None = None) -> bool:
    """Atomically write bytes if missing or changed; returns True if newly written."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and dest.read_bytes() == data:
        if mode is not None:
            os.chmod(dest, mode)
        return False
    fd, tmp_name = tempfile.mkstemp(prefix=f".{dest.name}.", dir=str(dest.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        if mode is not None:
            os.chmod(tmp_path, mode)
        os.replace(tmp_path, dest)
    except OSError:
        tmp_path.unlink(missing_ok=True)
        raise
    return True


def macos_info_plist_xml(
    *,
    icon_filename: str = ICON_ICNS_FILENAME,
    bundle_id: str = MACOS_BUNDLE_ID,
    app_name: str = MACOS_APP_DISPLAY_NAME,
    executable: str = MACOS_APP_EXECUTABLE,
) -> str:
    """Build valid Apple XML Info.plist branding the user-scoped macOS notifier bundle."""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
        '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
        '<plist version="1.0">\n'
        '<dict>\n'
        '  <key>CFBundleIdentifier</key>\n'
        f'  <string>{xml_escape(bundle_id)}</string>\n'
        '  <key>CFBundleName</key>\n'
        f'  <string>{xml_escape(app_name)}</string>\n'
        '  <key>CFBundleDisplayName</key>\n'
        f'  <string>{xml_escape(app_name)}</string>\n'
        '  <key>CFBundleExecutable</key>\n'
        f'  <string>{xml_escape(executable)}</string>\n'
        '  <key>CFBundleIconFile</key>\n'
        f'  <string>{xml_escape(icon_filename)}</string>\n'
        '  <key>CFBundlePackageType</key>\n'
        '  <string>APPL</string>\n'
        '  <key>LSUIElement</key>\n'
        '  <true/>\n'
        '</dict>\n'
        '</plist>\n'
    )


def ensure_macos_app_bundle(
    icon_path: str | Path | None = None,
    *,
    platform: str | None = None,
    environ: dict[str, str] | None = None,
    app_dir: str | Path | None = None,
    osascript_bin: str = "/usr/bin/osascript",
    lsregister_fn=None,
) -> str | None:
    """Stage a user-scoped RelayHall.app notifier bundle with Info.plist and icon."""
    plat = (sys.platform if platform is None else platform).lower()
    if plat != "darwin" or not icon_path:
        return None
    src_icon = Path(icon_path)
    try:
        if not src_icon.is_file():
            return None
        icon_bytes = src_icon.read_bytes()
    except OSError:
        return None
    if not icon_bytes:
        return None
    target_icon_name = src_icon.name
    if src_icon.suffix.lower() == ".png":
        try:
            icon_bytes = build_icns_from_png(icon_bytes)
            target_icon_name = ICON_ICNS_FILENAME
        except (ValueError, zlib.error, struct.error):
            pass

    env = dict(os.environ if environ is None else environ)
    if app_dir is not None:
        bundle_dir = Path(app_dir)
    else:
        home = env.get("HOME") or str(Path.home())
        bundle_dir = Path(home) / "Library" / "Application Support" / MACOS_APP_DISPLAY_NAME / MACOS_APP_BUNDLE_NAME

    contents_dir = bundle_dir / "Contents"
    macos_dir = contents_dir / "MacOS"
    resources_dir = contents_dir / "Resources"
    plist_bytes = macos_info_plist_xml(icon_filename=target_icon_name).encode("utf-8")
    runner_bytes = f"#!/bin/sh\nexec {shlex.quote(osascript_bin)} \"$@\"\n".encode("utf-8")

    try:
        wrote_plist = _atomic_write_if_changed(contents_dir / "Info.plist", plist_bytes)
        wrote_icon = _atomic_write_if_changed(resources_dir / target_icon_name, icon_bytes)
        wrote_runner = _atomic_write_if_changed(macos_dir / MACOS_APP_EXECUTABLE, runner_bytes, mode=0o755)
    except OSError:
        return None

    if wrote_plist or wrote_icon or wrote_runner:
        if lsregister_fn is not None:
            try:
                lsregister_fn(str(bundle_dir))
            except OSError:
                pass
        elif Path(MACOS_LSREGISTER_BIN).is_file():
            try:
                subprocess.run(
                    [MACOS_LSREGISTER_BIN, "-f", str(bundle_dir)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                    check=False,
                )
            except (OSError, subprocess.SubprocessError):
                pass

    return str(bundle_dir)


def darwin_argv(
    osascript_bin: str,
    title: str,
    body: str,
    *,
    subtitle: str | None = None,
    icon_path: str | Path | None = None,
    app_bundle_path: str | Path | None = None,
    terminal_notifier_bin: str | None = None,
) -> list[str]:
    if terminal_notifier_bin and (icon_path or app_bundle_path):
        argv = [terminal_notifier_bin, "-title", MACOS_APP_DISPLAY_NAME, "-message", body]
        if subtitle is not None:
            argv.extend(["-subtitle", subtitle])
        if app_bundle_path:
            argv.extend(["-sender", MACOS_BUNDLE_ID])
        if icon_path:
            argv.extend(["-appIcon", _path_to_file_uri(icon_path)])
        return argv

    runner = osascript_bin
    if app_bundle_path:
        bundled_runner = Path(app_bundle_path) / "Contents" / "MacOS" / MACOS_APP_EXECUTABLE
        if bundled_runner.is_file():
            runner = str(bundled_runner)

    if subtitle is not None:
        return [runner, "-e", MACOS_NOTIFY_SCRIPT, WINDOWS_APP_DISPLAY_NAME, subtitle, body]
    return [runner, "-e", MACOS_NOTIFY_SCRIPT, title, body]


def linux_argv(
    notify_send_bin: str,
    title: str,
    body: str,
    *,
    icon_path: str | Path | None = None,
) -> list[str]:
    argv = [notify_send_bin, "-a", WINDOWS_APP_DISPLAY_NAME]
    if icon_path:
        argv.extend(["-i", str(icon_path)])
    argv.extend([title, body])
    return argv
