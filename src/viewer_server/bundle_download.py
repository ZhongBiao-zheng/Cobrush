"""Prepare a verified, independently runnable bundle without changing the active version."""
from __future__ import annotations

from collections import deque
import copy
import hashlib
import http.client
import json
import os
from pathlib import Path, PurePosixPath
import platform
import posixpath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

from character_workflow.lib.atomic_io import atomic_write_json, read_text_with_retry
from character_workflow.lib.file_lock import file_lock, try_file_lock
from character_workflow.lib.win_subprocess import no_window_kwargs
from viewer_server import python_layer

# Where release archives live and how they are named: one file shared with the desktop shell, which
# downloads the runtime on first start (docs/contracts/desktop-shell.md).
RELEASE = json.loads((Path(__file__).with_name("release_sources.json")).read_text(encoding="utf-8"))
SOURCES = [source["base"] for source in RELEASE["sources"]]
CNB = next(source["base"] for source in RELEASE["sources"] if source["id"] == "cnb")
CNB_TAG_PATH = urllib.parse.urlsplit(CNB).path + "/tag/"
GITHUB_LATEST = "https://api.github.com/repos/ZhongBiao-zheng/Cobrush-releases/releases/latest"
VERSION = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\Z")
MAX_ARCHIVE = 2 * 1024**3
MAX_UNPACKED = 4 * 1024**3
MAX_MEMBERS = 100_000


def asset_name(version: str, platform_name: str, *, layer: str = "full") -> str:
    """整包（`full`）或只含代码层的包（`app`：版本目录去掉 python/，带 python-layer.json）。"""
    return RELEASE["asset" if layer == "full" else "app_asset"].format(
        version=version, platform=platform_name, ext=RELEASE["archive_ext"][platform_name])


def asset_url(base: str, version: str, filename: str) -> str:
    return RELEASE["download"].format(base=base, version=version, asset=filename)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _read_json(path: Path) -> dict:
    try:
        value = json.loads(read_text_with_retry(path))
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError, http.client.HTTPException):
        return {}


def block_version(root: Path, version: str, reason: str) -> None:
    with file_lock(root / "updates/blocked.lock"):
        blocked = _read_json(root / "updates/blocked.json")
        blocked[version] = reason
        atomic_write_json(root / "updates/blocked.json", blocked)


def _platform_name() -> str:
    machine = platform.machine().lower()
    if sys.platform == "win32" and machine in {"amd64", "x86_64"}:
        return "windows-x64"
    if sys.platform == "darwin" and machine in {"arm64", "aarch64"}:
        return "macos-arm64"
    if sys.platform.startswith("linux") and machine in {"amd64", "x86_64"}:
        return "linux-x64"
    raise ValueError("当前平台没有可用安装包。")


def _test_feed() -> str | None:
    value = os.environ.get("GAME_ATELIER_TEST_UPDATE_FEED")
    if not value or os.environ.get("GAME_ATELIER_TESTING") != "1":
        return None
    url = urllib.parse.urlsplit(value)
    if (url.scheme != "http" or url.hostname not in {"127.0.0.1", "::1"}
            or url.username or url.password or url.query or url.fragment):
        raise ValueError("测试更新源必须是本机 HTTP 地址。")
    return value.rstrip("/")


def _tag_from_url(location: str) -> str:
    tag = urllib.parse.urlsplit(location).path.rstrip("/").rsplit("/", 1)[-1]
    if not tag.startswith("v") or not VERSION.fullmatch(tag[1:]):
        raise ValueError("更新源没有正式版本。")
    return tag[1:]


def _routes(source: dict) -> list:
    """How to reach one source, in order: without any proxy first when release_sources.json says
    `direct_first` (CNB: a broken local proxy is the usual reason a domestic download stalls),
    then through the system proxy. The desktop shell reads the same flag."""
    def direct(*handlers):
        return urllib.request.build_opener(urllib.request.ProxyHandler({}), *handlers)
    if source.get("direct_first"):
        return [direct, urllib.request.build_opener]
    return [urllib.request.build_opener]


def _release_tag(data) -> str:
    if (not isinstance(data, dict) or data.get("draft") is not False
            or data.get("prerelease") is not False or not data.get("published_at")):
        raise ValueError("更新源没有正式发布版。")
    return _tag_from_url(str(data.get("tag_name", "")))


def _latest_from(opener, url: str, feed: str | None) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": "GameAtelier-Updater"})
    try:
        with opener.open(request, timeout=10) as response:
            if not feed:
                raise ValueError("CNB 未返回版本跳转。")
            return _release_tag(json.loads(response.read(65537)))
    except urllib.error.HTTPError as error:
        if error.code != 307:
            raise
        location = urllib.parse.urljoin(request.full_url, error.headers.get("Location", ""))
        parsed = urllib.parse.urlsplit(location)
        if not feed and (parsed.scheme != "https" or parsed.netloc != "cnb.cool"
                         or not parsed.path.startswith(CNB_TAG_PATH)):
            raise ValueError("CNB 版本跳转地址无效。") from None
        return _tag_from_url(location)


def latest_version() -> str:
    feed = _test_feed()
    if feed:
        return _latest_from(urllib.request.build_opener(_NoRedirect()), feed + "/latest", feed)
    cnb = next(source for source in RELEASE["sources"] if source["id"] == "cnb")
    for route in _routes(cnb):
        try:
            return _latest_from(route(_NoRedirect()), CNB + "/latest", None)
        except (OSError, ValueError, http.client.HTTPException):
            continue
    with urllib.request.urlopen(urllib.request.Request(
        GITHUB_LATEST, headers={"Accept": "application/vnd.github+json",
                                "User-Agent": "GameAtelier-Updater"}), timeout=10) as response:
        return _release_tag(json.loads(response.read(65537)))


def _member_path(name: str) -> PurePosixPath:
    path = PurePosixPath(name)
    if (not name or "\x00" in name or "\\" in name or path.is_absolute()
            or ".." in path.parts or ":" in name):
        raise ValueError("安装包包含不安全的路径。")
    return path


def extract_version(archive: Path, staging: Path, version: str) -> Path:
    """Extract only the selected payload; validate links before tar's data filter runs."""
    prefix = PurePosixPath("GameAtelier", "versions", version)
    staging.mkdir(parents=True, exist_ok=False)
    total = 0
    count = 0

    def selected(name: str, size: int) -> str | None:
        nonlocal total, count
        path = _member_path(name)
        count += 1
        if count > MAX_MEMBERS:
            raise ValueError("安装包文件数量超出限制。")
        if size < 0:
            raise ValueError("安装包文件大小无效。")
        total += size
        if total > MAX_UNPACKED:
            raise ValueError("安装包解压大小超出限制。")
        if not path.is_relative_to(prefix):
            return None
        relative = path.relative_to(prefix)
        return str(relative)

    try:
        if archive.suffix == ".zip":
            with zipfile.ZipFile(archive) as source:
                for member in source.infolist():
                    # ZipInfo normalizes Windows separators and truncates NULs. Validate
                    # the original archive name before using its normalized filename.
                    relative = selected(member.orig_filename, member.file_size)
                    if relative is None:
                        continue
                    mode = member.external_attr >> 16
                    if stat.S_IFMT(mode) not in {0, stat.S_IFREG, stat.S_IFDIR}:
                        raise ValueError("安装包包含不支持的链接或特殊文件。")
                    target = staging / relative
                    if member.is_dir():
                        target.mkdir(parents=True, exist_ok=True)
                    else:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with source.open(member) as src, target.open("xb") as dst:
                            shutil.copyfileobj(src, dst)
                        target.chmod((mode & 0o755) or 0o644)
        else:
            with tarfile.open(archive, "r:gz") as source:
                for member in source:
                    relative = selected(member.name, member.size)
                    if relative is None:
                        continue
                    if not (member.isfile() or member.isdir() or member.issym() or member.islnk()):
                        raise ValueError("安装包包含特殊文件。")
                    member = copy.copy(member)
                    member.name = relative
                    if member.issym():
                        link = member.linkname
                        if (not link or "\\" in link or ":" in link or link.startswith("/")
                                or posixpath.normpath(posixpath.join(posixpath.dirname(relative), link))
                                .startswith(("../", "/"))
                                or posixpath.normpath(posixpath.join(posixpath.dirname(relative), link)) == ".."):
                            raise ValueError("安装包链接指向版本目录外。")
                    elif member.islnk():
                        link = _member_path(member.linkname)
                        if not link.is_relative_to(prefix):
                            raise ValueError("安装包硬链接指向版本目录外。")
                        member.linkname = str(link.relative_to(prefix))
                    source.extract(member, path=staging, filter="data")
        return staging
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def probe_version(payload: Path, version: str) -> None:
    python = payload / "python" / ("python.exe" if os.name == "nt" else "bin/python3")
    entry = payload / "app/scripts/bootstrap.py"
    for path in (python, entry, payload / "VERSION"):
        if not path.is_file() or not path.resolve().is_relative_to(payload.resolve()):
            raise ValueError("新版安装包不完整。")
    if (payload / "VERSION").read_text(encoding="utf-8").strip() != version:
        raise ValueError("新版安装包版本不匹配。")
    with tempfile.TemporaryDirectory(prefix="atelier-update-probe-") as temporary:
        env = {**os.environ, "GAME_ATELIER_DATA_ROOT": temporary,
               "GAME_ATELIER_NO_UPDATE_CHECK": "1", "PYTHONUTF8": "1",
               "PYTHONPATH": str(payload / "app/src")}
        env.pop("VIRTUAL_ENV", None)
        env.pop("UV_PROJECT_ENVIRONMENT", None)
        env.pop("GAME_ATELIER_UPDATE_ID", None)
        env.pop("GAME_ATELIER_UPDATE_ROLLBACK_ID", None)
        result = subprocess.run([str(python), "-c", "import viewer_server.server"],
                                cwd=payload, env=env, capture_output=True, timeout=60,
                                **no_window_kwargs())
        if result.returncode:
            raise ValueError("新版无法启动，请检查系统运行权限或重新下载安装包。")


PART_SUFFIX = ".part"
CHUNK = 256 * 1024
STATE_INTERVAL = 0.75
RATE_WINDOW = 2.5


class DownloadCancelled(Exception):
    """服务要重启（应用内更新、退出）：停在当前字节，留下 .part 下次续传。"""


class ReleaseMissing(ValueError):
    """所有源都明确回 404/410：这个版本的安装包已下架，断点没有用了。"""


class _ProbeFailed(Exception):
    """新版目录准备好了但起不来（整包也试过）：拉黑这个版本，等用户手动重试。"""


class _RestartFromZero(Exception):
    """断点续不上（416、起点不对的 206）：丢掉已有字节，不带 Range 重下。"""


def _content_range(value: str) -> tuple[int, int, int] | None:
    """`bytes 起-止/总长` → (起, 止, 总长)；总长未知（`*`）记 0。"""
    match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+|\*)", value.strip())
    if not match:
        return None
    return int(match.group(1)), int(match.group(2)), 0 if match.group(3) == "*" else int(match.group(3))


class BundleDownloader:
    """后台准备新版程序包。

    只追最新版：确认最新版的安装包能下载后，比它旧的半截下载与已下好的旧版本一并丢弃，丢弃了什么、
    为什么记进 state.json 的 `discarded` 与服务日志；用户只会被提供最新版。`latest` 记下已确认的
    最新版，冷启动切换与「可更新」都只认它（bundle_update.downloaded_version）。
    下载可续传：`updates/<安装包名>.part` 加同名 `.json` 记录它对应的版本与 sha256，同一个最新版中断
    （关客户端、断网、重启）后下一次检查用 Range 从断点接着下，下完再校验。
    """

    def __init__(self, root: Path, current: str):
        self.root = root
        self.current = current
        self.updates = root / "updates"
        self.cancel = threading.Event()
        self.latest: str | None = None
        self.discarded: list[dict] = []
        self._confirmed: str | None = None

    def state(self) -> dict:
        return _read_json(self.updates / "state.json") or {
            "status": "idle", "to": None, "version": None, "bytes": 0, "reason": "",
        }

    def _state(self, status: str, version: str | None = None, *, size: int = 0,
               reason: str = "", total: int = 0, rate: float = 0, layer: str = "") -> dict:
        value = {"status": status, "to": version, "version": version, "bytes": size,
                 "total": total, "rate": round(rate), "reason": reason, "checked_at": time.time()}
        if layer:
            value["layer"] = layer  # 排障用：这次是只下了代码层（app）还是整包（full）
        if self.latest:
            value["latest"] = self.latest
        if self.discarded:
            value["discarded"] = self.discarded
        atomic_write_json(self.updates / "state.json", value)
        return value

    def _partials(self, target_platform: str) -> dict[str, list[Path]]:
        """updates/ 里已下了一部分的版本 → 它的 .part 文件（整包、代码层包）。"""
        found: dict[str, list[Path]] = {}
        # 只有记录、没有字节的 .part.json（首个请求就失败）也算，丢弃时一起清掉。
        candidates = {*self.updates.glob("*" + PART_SUFFIX),
                      *(record.with_name(record.name.removesuffix(".json"))
                        for record in self.updates.glob("*" + PART_SUFFIX + ".json"))}
        for part in sorted(candidates):
            match = re.search(r"(\d+\.\d+\.\d+)", part.name)
            if not (match and VERSION.fullmatch(match.group(1))):
                continue
            names = {asset_name(match.group(1), target_platform, layer=layer) + PART_SUFFIX
                     for layer in ("full", "app")}
            if part.name in names:
                found.setdefault(match.group(1), []).append(part)
        return found

    @staticmethod
    def _drop_partial(part: Path) -> None:
        part.unlink(missing_ok=True)
        part.with_name(part.name + ".json").unlink(missing_ok=True)

    @staticmethod
    def _hash(path: Path) -> str:
        digest = hashlib.sha256()
        with path.open("rb") as source:
            while block := source.read(1024 * 1024):
                digest.update(block)
        return digest.hexdigest()

    def _fetch(self, opener, url: str, part: Path, checksum: str, version: str) -> None:
        """把 url 下载进 part，已有的字节用 Range 续上；返回时 part 是完整且校验过的整包。"""
        record = part.with_name(part.name + ".json")
        saved = _read_json(record)
        # 记录对不上（同版本号换过包）才从头来；没有记录的 .part 是旧版下载器留下的，按前缀续传，
        # 下完整包校验兜底。
        if saved and (saved.get("version") != version or saved.get("sha256") != checksum):
            part.unlink(missing_ok=True)
        atomic_write_json(record, {"version": version, "sha256": checksum})
        offset = part.stat().st_size if part.is_file() else 0
        if offset > MAX_ARCHIVE:
            part.unlink()
            offset = 0
        if offset:
            # 上次已经下完、没来得及改名就退出了：整包对得上就不再请求（否则 Range 会收到 416）。
            if self._hash(part) == checksum:
                return
            try:
                self._receive(opener, url, part, checksum, version, offset)
                return
            except _RestartFromZero:
                part.unlink(missing_ok=True)
        self._receive(opener, url, part, checksum, version, 0)

    def _receive(self, opener, url: str, part: Path, checksum: str, version: str, offset: int) -> None:
        headers = {"User-Agent": "GameAtelier-Updater"}
        if offset:
            headers["Range"] = f"bytes={offset}-"
        try:
            response = opener.open(urllib.request.Request(url, headers=headers), timeout=15)
        except urllib.error.HTTPError as error:
            if offset and error.code == 416:
                raise _RestartFromZero from None
            raise
        with response:
            content_range = _content_range(response.headers.get("Content-Range", ""))
            if offset and response.status == 206 and (content_range is None or content_range[0] != offset):
                raise _RestartFromZero  # 起点对不上的局部响应：不能接在已有字节后面
            if offset and response.status != 206:
                offset = 0  # 源忽略了 Range、回了整包：从头写
            if offset:
                total = content_range[2] if content_range else 0
            else:
                total = int(response.headers.get("Content-Length", 0) or 0)
            if total > MAX_ARCHIVE:
                raise ValueError("安装包大小超出限制。")
            digest = hashlib.sha256()
            if offset:
                with part.open("rb") as existing:
                    while block := existing.read(1024 * 1024):
                        digest.update(block)
            size = offset
            started = time.monotonic()
            reported = 0.0
            samples: deque[tuple[float, int]] = deque([(started, size)])
            self._state("downloading", version, size=size, total=total)
            with part.open("ab" if offset else "wb") as output:
                # read1：收到多少处理多少，慢速连接也能及时响应取消、更新进度。
                while chunk := response.read1(CHUNK):
                    if self.cancel.is_set():
                        raise DownloadCancelled
                    size += len(chunk)
                    if size > MAX_ARCHIVE:
                        raise ValueError("安装包大小超出限制。")
                    output.write(chunk)
                    digest.update(chunk)
                    now = time.monotonic()
                    if now - reported >= STATE_INTERVAL:
                        reported = now
                        samples.append((now, size))
                        while len(samples) > 2 and now - samples[0][0] > RATE_WINDOW:
                            samples.popleft()
                        base_t, base_size = samples[0]
                        self._state("downloading", version, size=size, total=total,
                                    rate=(size - base_size) / max(now - base_t, 0.001))
        if total and size < total:
            # 连接提前关闭时 read 只返回空串、不报 IncompleteRead：按断网处理，保留已下的字节。
            raise ConnectionError("下载中断")
        if digest.hexdigest() != checksum:
            self._drop_partial(part)
            raise ValueError("安装包校验失败，请重新检查。")

    def _download(self, version: str, filename: str) -> Path:
        archive = self.updates / filename
        part = archive.with_name(filename + PART_SUFFIX)
        feed = _test_feed()
        attempts = ([(feed, urllib.request.build_opener)] if feed else
                    [(source["base"], route) for source in RELEASE["sources"] for route in _routes(source)])
        missing = 0
        for base, route in attempts:
            if self.cancel.is_set():
                raise DownloadCancelled
            opener = route()
            try:
                url = asset_url(base, version, filename)
                with opener.open(url + RELEASE["checksum_suffix"], timeout=15) as response:
                    checksum = response.read(1025).decode("ascii").split()
                if not checksum or not re.fullmatch(r"[a-fA-F0-9]{64}", checksum[0]):
                    raise ValueError("安装包校验文件无效。")
                digest = checksum[0].lower()
                # 最新版确实能下：从这一刻起旧版本的下载和已就绪的旧版都不再要了。
                self._confirm_latest(version)
                # 上次下完、没解压完就退出：同名整包校验通过就直接用。
                if archive.is_file() and self._hash(archive) == digest:
                    return archive
                self._fetch(opener, url, part, digest, version)
                part.replace(archive)
                part.with_name(part.name + ".json").unlink(missing_ok=True)
                return archive
            except urllib.error.HTTPError as error:
                missing += error.code in {404, 410}
            except (OSError, ValueError, http.client.HTTPException):
                # 断网、超时：.part 留着，下一个源或下一次检查接着下。
                continue
        if missing == len(attempts):
            raise ReleaseMissing(version)
        raise ValueError("安装包下载或校验失败，下次检查会从断点继续。")

    def _stage_full(self, version: str, staging: Path) -> Path:
        archive = self._download(version, asset_name(version, _platform_name()))
        self._state("verifying", version, size=archive.stat().st_size, total=archive.stat().st_size)
        extract_version(archive, staging, version)
        return archive

    def _donors(self, version: str, manifest_name: str = python_layer.MANIFEST) -> list[tuple[Path, str]]:
        """本机已装、带指定层清单的版本目录 → (目录, 清单摘要)，正在用的版本排前面。"""
        from viewer_server.bundle_update import version_key
        names = []
        for pointer in ("current", "last-good", "previous"):
            try:
                names.append((self.root / pointer).read_text(encoding="utf-8").strip())
            except (OSError, UnicodeError):
                pass
        try:
            others = [p.name for p in (self.root / "versions").iterdir() if VERSION.fullmatch(p.name)]
        except OSError:
            others = []
        names += sorted(others, key=version_key, reverse=True)
        donors, seen = [], {version}
        for name in names:
            folder = self.root / "versions" / name
            if name in seen or not VERSION.fullmatch(name) or folder.is_symlink():
                continue
            seen.add(name)
            try:
                manifest = (folder / manifest_name).read_bytes()
            except OSError:
                continue
            donors.append((folder, python_layer.digest(manifest)))
        return donors

    def _copy_layer_from_donors(
        self, version: str, staging: Path, manifest: bytes, *, layer_name: str, manifest_name: str,
    ) -> bool:
        wanted = python_layer.digest(manifest)
        for donor, key in self._donors(version, manifest_name):
            if key != wanted:
                continue
            try:
                if layer_name == "python":
                    python_layer.copy_layer(manifest, donor, staging, self.cancel.is_set)
                else:
                    python_layer.copy_layer(
                        manifest, donor, staging, self.cancel.is_set, layer_name=layer_name,
                    )
                return True
            except InterruptedError:
                raise DownloadCancelled from None  # 代码层包留着，下次直接用
            except (python_layer.LayerMismatch, OSError):
                shutil.rmtree(staging / layer_name, ignore_errors=True)
        return False

    def _stage_layered(self, version: str, staging: Path) -> Path | None:
        """只下载代码层，python/ 与 tools/ 从本机已装版本按清单复制（逐个文件校验）。返回下载的代码层包；
        用不上分层时返回 None，由调用方改下整包：本机没有带清单的版本（分层更新之前装的）、
        这一版没发代码层包、python/tools 层变了（本机没有相同清单的版本）、本机那份与清单不符。"""
        donors = self._donors(version)
        full = self.updates / asset_name(version, _platform_name())
        # 已经开始（或下完）这一版的整包：上次已判定代码层用不上，接着下整包，不再先下代码层。
        if not donors or full.is_file() or full.with_name(full.name + PART_SUFFIX).is_file():
            return None
        try:
            archive = self._download(version, asset_name(version, _platform_name(), layer="app"))
        except ReleaseMissing:
            return None
        self._state("verifying", version, size=archive.stat().st_size, total=archive.stat().st_size)
        try:
            extract_version(archive, staging, version)
            manifest = (staging / python_layer.MANIFEST).read_bytes()
        except (OSError, EOFError, ValueError, tarfile.TarError, zipfile.BadZipFile):
            # 代码层包解不开（校验通过但内容不对）：不卡在这里反复失败，改下整包。
            manifest = None
        if manifest is not None and not (staging / "python").exists():
            if self._copy_layer_from_donors(
                version, staging, manifest, layer_name="python", manifest_name=python_layer.MANIFEST,
            ):
                tools_manifest_path = staging / python_layer.TOOLS_MANIFEST
                if not tools_manifest_path.is_file() or (staging / "tools").exists():
                    return archive
                try:
                    tools_manifest = tools_manifest_path.read_bytes()
                except OSError:
                    tools_manifest = None
                if tools_manifest is not None and self._copy_layer_from_donors(
                    version, staging, tools_manifest,
                    layer_name="tools", manifest_name=python_layer.TOOLS_MANIFEST,
                ):
                    return archive
        shutil.rmtree(staging, ignore_errors=True)
        archive.unlink(missing_ok=True)
        return None

    def _note(self, version: str, what: str, reason: str) -> None:
        """丢弃记录：留最近 10 条在 state.json，同时打进服务日志。"""
        self.discarded = [*self.discarded, {"version": version, "what": what, "reason": reason,
                                            "at": time.time()}][-10:]
        try:
            print(f"更新：丢弃 {version} 的{what}，{reason}", file=sys.stderr)
        except (OSError, ValueError):
            pass

    def _drop_partials(self, unwanted, reason: str) -> None:
        for version, parts in self._partials(_platform_name()).items():
            if not unwanted(version):
                continue
            for part in parts:
                self._drop_partial(part)
            self._note(version, "未下完的安装包", reason)

    def _confirm_latest(self, version: str) -> None:
        """最新版的安装包能下载：先把它记进 state.json（「可更新」与冷启动从此不认更旧的版本），
        再丢掉其他版本的半截下载。已下好的旧版本目录留到这轮检查结束再删（_discard_stale_versions），
        分层更新可能正要从它复制 python 目录。"""
        if self._confirmed == version:
            return
        self._confirmed = version
        self.latest = version
        self._state("preparing", version)
        self._drop_partials(lambda v: v != version, f"已改下最新版 {version}")

    def _switching(self) -> bool:
        """pending.json 在不在。Windows 上它被原地替换的一瞬名字查不到，用会重试的读法判断。"""
        try:
            read_text_with_retry(self.updates / "pending.json")
        except FileNotFoundError:
            return False
        except OSError:
            return True
        return True

    def _discard_stale_versions(self) -> None:
        """删掉比已确认最新版旧、比当前版本新的版本目录。正在切换（pending.json）时不动，下一轮再清；
        与选版本、登记事务同一把锁（bundle_update.SELECT_LOCK）。"""
        from viewer_server.bundle_update import SELECT_LOCK, version_key
        latest = self.latest
        if not latest:
            return
        reason = f"已改下最新版 {latest}"
        pointers = set()
        for name in ("current", "last-good", "previous"):
            try:
                pointers.add((self.root / name).read_text(encoding="utf-8").strip())
            except (OSError, UnicodeError):
                pass
        moved = []
        with try_file_lock(self.root / SELECT_LOCK) as acquired:
            if not acquired or self._switching():
                return  # 正在选版本或切换：不动目录，下一轮再清
            try:
                folders = list((self.root / "versions").iterdir())
            except OSError:
                folders = []
            for folder in folders:
                name = folder.name
                if (not VERSION.fullmatch(name) or name in pointers or folder.is_symlink()
                        or not version_key(self.current) < version_key(name) < version_key(latest)):
                    continue
                # 先整体挪出再删：中途退出也不会留下删了一半、看起来完整的版本目录。
                aside = self.updates / f"{name}.discard"
                try:
                    shutil.rmtree(aside, ignore_errors=True)
                    folder.replace(aside)
                except OSError as error:
                    self._note(name, "已下好的版本", f"{reason}；暂时删不掉（{error}），不再提供，下次再删")
                    continue
                moved.append((name, aside))
        for name, aside in moved:
            shutil.rmtree(aside, ignore_errors=True)
            self._note(name, "已下好的版本", reason)

    def check(self, retry_blocked: bool = False) -> dict:
        with try_file_lock(self.updates / "download.lock") as acquired:
            if not acquired:
                return self.state()
            try:
                previous = json.loads(read_text_with_retry(self.updates / "state.json"))
            except FileNotFoundError:
                previous = {}
            except (OSError, ValueError):
                # 读不出上次确认的最新版：不写状态（写了就丢掉 latest），这次先不检查。
                return {"status": "error", "to": None, "reason": "更新状态读不出，稍后会再检查。"}
            if not isinstance(previous, dict):
                previous = {}
            # 上次检查确认过的最新版与丢弃记录沿用到这次：中途出错时「可更新」仍只认最新版。
            if isinstance(previous.get("latest"), str) and VERSION.fullmatch(previous["latest"]):
                self.latest = previous["latest"]
            if isinstance(previous.get("discarded"), list):
                self.discarded = [d for d in previous["discarded"] if isinstance(d, dict)][-10:]
            for aside in self.updates.glob("*.discard"):
                shutil.rmtree(aside, ignore_errors=True)  # 上次删到一半退出留下的
            from viewer_server.bundle_update import version_key
            self._confirmed = None
            self._state("checking")
            try:
                latest = latest_version()
                if not VERSION.fullmatch(self.current):
                    raise ValueError("当前版本无效。")
            except (OSError, ValueError, http.client.HTTPException) as error:
                return self._state("error", reason=str(error))
            # 慢速下载期间可能又发了新版：下完后再问一次，有更新的就接着追，最多三轮。
            for _ in range(3):
                state = self._prepare(latest, retry_blocked)
                if state["status"] != "ready" or self.cancel.is_set() or self._confirmed is None:
                    break  # 这轮没下载任何东西（已是最新或已就绪）：不用再问
                try:
                    newer = latest_version()
                except (OSError, ValueError, http.client.HTTPException):
                    break
                if version_key(newer) <= version_key(latest):
                    break
                latest = newer
            if state["status"] == "missing":
                state = self._state("error", latest,
                                    reason=f"新版 {latest} 的安装包暂时下载不到，稍后会再检查。")
            if state["status"] == "ready" and state.get("to") == self.latest:
                # 最新版已经准备好：比它旧的已下好版本这时才删（之前只是不再提供），中途失败或
                # 取消时它们还留着，分层更新下次仍可从中复制 python 目录。
                before = len(self.discarded)
                self._discard_stale_versions()
                if len(self.discarded) != before:
                    state = self._merge_notes()
            return state

    def _merge_notes(self) -> dict:
        """只把 latest 与丢弃记录并进磁盘上的状态，不用这轮开头的快照覆盖别处刚写的状态。"""
        value = {**self.state(), "latest": self.latest, "discarded": self.discarded}
        atomic_write_json(self.updates / "state.json", value)
        return value

    def _prepare(self, latest: str, retry_blocked: bool) -> dict:
        from viewer_server.bundle_update import downloaded_version
        version = None
        staging = None
        try:
            from viewer_server.bundle_update import version_key
            ready = downloaded_version(self.root, self.current)
            blocked = _read_json(self.updates / "blocked.json")
            if self.latest and version_key(latest) < version_key(self.latest):
                # 更新源报的最新版比已确认的旧（镜像回退或延迟）：什么都不动，等下次检查。
                return self._state("error", self.latest,
                                   reason=f"更新源暂时报告的最新版 {latest} 比已确认的 {self.latest} 旧，稍后会再检查。")
            floor = max((v for v in (self.current, ready) if v), key=version_key)
            if version_key(latest) <= version_key(floor):
                # 已是最新（或最新版已就绪）：不比它新的半截下载用不上了。更新源暂时报了更旧的版本
                # （镜像回退）时，不动比它新的断点和记录。
                self._drop_partials(lambda v: version_key(v) <= version_key(floor), f"{floor} 已是最新")
                return self._state("ready", ready) if ready else self._state("idle")
            version = latest
            if version in blocked and not retry_blocked:
                return self._state("blocked", version, reason=str(blocked[version]))
            self._state("preparing", version)
            destination = self.root / "versions" / version
            # Never replace a directory referenced by either active pointer.
            for pointer in ("current", "last-good"):
                if (self.root / pointer).is_file() and (self.root / pointer).read_text().strip() == version:
                    raise ValueError("目标版本正在使用，不能重新下载。")
            staging = self.updates / f"{version}.staging"
            if staging.exists():
                shutil.rmtree(staging)
            archive = self._stage_layered(version, staging)
            layer = "app" if archive else "full"
            if archive is None:
                archive = self._stage_full(version, staging)
            size = archive.stat().st_size
            if self.cancel.is_set():
                raise DownloadCancelled
            try:
                probe_version(staging, version)
            except (OSError, ValueError, subprocess.SubprocessError):
                if layer == "full":
                    raise _ProbeFailed from None
                # 组装出的版本起不来，可能是本机那份 python 目录的问题：换整包再试一次，再下结论。
                archive.unlink(missing_ok=True)
                shutil.rmtree(staging)
                archive = self._stage_full(version, staging)
                layer = "full"
                size += archive.stat().st_size
                try:
                    probe_version(staging, version)
                except (OSError, ValueError, subprocess.SubprocessError):
                    raise _ProbeFailed from None
            destination.parent.mkdir(parents=True, exist_ok=True)
            if destination.exists():
                # 冷启动会把 versions/ 里的目录当作已就绪的新版；先整体挪出再删，
                # 中途退出也不会留下删了一半、看起来完整的版本目录。
                aside = self.updates / f"{version}.old"
                if aside.exists():
                    shutil.rmtree(aside)
                destination.replace(aside)
                shutil.rmtree(aside, ignore_errors=True)
            staging.replace(destination)
            with file_lock(self.updates / "blocked.lock"):
                blocked = _read_json(self.updates / "blocked.json")
                blocked.pop(version, None)
                atomic_write_json(self.updates / "blocked.json", blocked)
            archive.unlink(missing_ok=True)
            return self._state("ready", version, size=size, total=size, layer=layer)
        except _ProbeFailed:
            reason = "新版无法启动，已停止自动重试；可在设置中重新检查。"
            block_version(self.root, version, reason)
            for layer in ("full", "app"):
                (self.updates / asset_name(version, _platform_name(), layer=layer)).unlink(missing_ok=True)
            return self._state("blocked", version, reason=reason)
        except DownloadCancelled:
            return self.state()
        except ReleaseMissing:
            # 最新版暂时下载不到（刚发布还没传完、镜像延迟）：断点留着，下次接着下。
            return self._state("missing", version)
        except (OSError, ValueError, http.client.HTTPException,
                tarfile.TarError, zipfile.BadZipFile) as error:
            return self._state("error", version, reason=str(error))
        finally:
            if staging is not None and staging.exists():
                shutil.rmtree(staging, ignore_errors=True)
