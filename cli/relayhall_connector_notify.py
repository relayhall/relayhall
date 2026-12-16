"""Branded cross-platform OS notifications for RelayHall Connector."""
from __future__ import annotations

import os
from pathlib import Path
import pkgutil
import sys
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


def resolve_icon_path(
    *,
    environ: dict[str, str] | None = None,
    platform: str | None = None,
    cache_dir: str | Path | None = None,
    prefer_ico: bool = False,
    module_file: str | Path | None = None,
) -> str | None:
    """Resolve an on-disk path to the bundled RelayHall icon, returning None if unavailable."""
    env = dict(os.environ if environ is None else environ)
    plat = (sys.platform if platform is None else platform).lower()
    names = (ICON_ICO_FILENAME, ICON_PNG_FILENAME) if prefer_ico else (ICON_PNG_FILENAME, ICON_ICO_FILENAME)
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

    for fname in names:
        data = _load_embedded_asset(fname, module_file=mod_path)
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


def darwin_argv(
    osascript_bin: str,
    title: str,
    body: str,
    *,
    subtitle: str | None = None,
) -> list[str]:
    if subtitle is not None:
        return [osascript_bin, "-e", MACOS_NOTIFY_SCRIPT, WINDOWS_APP_DISPLAY_NAME, subtitle, body]
    return [osascript_bin, "-e", MACOS_NOTIFY_SCRIPT, title, body]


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
