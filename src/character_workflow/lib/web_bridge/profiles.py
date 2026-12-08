import json
from pathlib import Path
import shutil

import platformdirs

from .. import data_root
from ..atomic_io import atomic_write_json
from .launcher import find_browser
from .sites import get_site


def profiles_root():
    return Path(platformdirs.user_data_dir("game-atelier", appauthor=False)) / "web-profiles"


def profile_dir(site):
    get_site(site)
    root = profiles_root()
    path = root / site
    if root.is_symlink() or path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
        raise ValueError("浏览器用户目录不能是符号链接")
    return path


def delete_profile(site):
    path = profile_dir(site)
    if path.exists():
        shutil.rmtree(path)


def browser_path():
    try:
        override = json.loads((data_root.config_dir() / "web-browser.json").read_text(encoding="utf-8"))["path"]
    except (OSError, ValueError, KeyError, TypeError):
        override = None
    return find_browser(Path(override) if isinstance(override, str) and override else None)


# The override is launched later, so only Chromium-family browser executables are accepted.
_BROWSER_NAMES = {
    "chrome", "chrome.exe", "msedge", "msedge.exe", "chromium", "chromium-browser",
    "google chrome", "microsoft edge", "google-chrome", "google-chrome-stable",
    "microsoft-edge", "microsoft-edge-stable",
}


def set_browser(value):
    path = Path(value).expanduser() if value else None
    if path and (not path.is_absolute() or not path.is_file() or find_browser(path) != path):
        raise ValueError("请选择存在且可执行的浏览器路径")
    if path and path.name.lower() not in _BROWSER_NAMES:
        raise ValueError("请选择 Chrome、Edge 或 Chromium 的可执行文件")
    atomic_write_json(data_root.config_dir() / "web-browser.json", {"path": str(path) if path else None})
