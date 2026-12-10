"""快速通道（ADR-0047）：重打包只换代码层、python 层逐个对清单，按改动范围与安装包时效选路线，门禁追溯代码提交。"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import tarfile
import zipfile

import pytest

from scripts import release_plan, repack_release
from viewer_server import bundle_download as download
from viewer_server import python_layer

OLD, NEW = "5.140.0", "5.140.1"
NOW = datetime(2026, 12, 3, 12, tzinfo=timezone.utc)
FEATURE = "5.141.0"
REQUIREMENTS = b"fastapi==0.115.0\n"


def _previous_tree(root: Path, *, links: bool = True) -> Path:
    folder = root / "GameAtelier"
    payload = folder / "versions" / OLD
    (payload / "python/bin").mkdir(parents=True)
    (payload / "python/lib/__pycache__").mkdir(parents=True)
    (payload / "python/bin/python3").write_bytes(b"#!interpreter\n")
    (payload / "python/bin/python3").chmod(0o755)
    (payload / "python/lib/site.py").write_bytes(b"print('site')\n")
    (payload / "python/lib/__pycache__/site.pyc").write_bytes(b"cache")
    if links:
        (payload / "python/bin/python").symlink_to("python3")
    (payload / "app").mkdir()
    (payload / "app/old.py").write_text("old\n")
    (payload / "requirements.txt").write_bytes(REQUIREMENTS)
    (payload / python_layer.MANIFEST).write_bytes(python_layer.build_manifest(payload))
    (folder / "updates").mkdir()
    (folder / "启动.command").write_text("#!/bin/sh\nexit 0\n")
    (folder / "启动.command").chmod(0o755)
    for pointer in ("current", "last-good"):
        (folder / pointer).write_text(OLD + "\n")
    return folder


def _archive(folder: Path, target: Path) -> Path:
    if target.name.endswith(".zip"):
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as out:
            for path in sorted(folder.rglob("*")):
                out.write(path, path.relative_to(folder.parent).as_posix())
    else:
        with tarfile.open(target, "w:gz") as out:
            out.add(folder, folder.name)
    return target


@pytest.fixture
def fake_code(monkeypatch):
    def write_code(payload: Path, version: str) -> None:
        (payload / "app").mkdir(parents=True)
        (payload / "app/new.py").write_text("new\n")
        (payload / "requirements.txt").write_bytes(REQUIREMENTS)
        (payload / "VERSION").write_text(version + "\n")
        (payload / "BUILD_ID").write_text("build\n")

    monkeypatch.setattr(repack_release.build_release, "write_code", write_code)
    monkeypatch.setattr(repack_release.build_release, "current_version", lambda: NEW)


@pytest.mark.skipif(os.name == "nt", reason="symlinks and exec bits; the pipeline repacks on Linux")
def test_tar_repack_keeps_python_layer_and_replaces_code(tmp_path, fake_code):
    previous = _archive(_previous_tree(tmp_path / "old"), tmp_path / f"GameAtelier-{OLD}-linux-x64.tar.gz")
    archive = repack_release.repack(previous, tmp_path / "out", "linux-x64")

    with tarfile.open(archive) as bundle:
        names = set(bundle.getnames())
        assert f"GameAtelier/versions/{NEW}/python/bin/python3" in names
        assert f"GameAtelier/versions/{NEW}/app/new.py" in names
        assert not any(f"/{OLD}" in name for name in names)
        assert bundle.getmember(f"GameAtelier/versions/{NEW}/python/bin/python3").mode & 0o100
        assert bundle.getmember(f"GameAtelier/versions/{NEW}/python/bin/python").linkname == "python3"
        assert bundle.extractfile("GameAtelier/current").read() == f"{NEW}\n".encode()
        assert bundle.extractfile("GameAtelier/启动.command").read() == b"#!/bin/sh\nexit 0\n"
    staged = download.extract_version(archive, tmp_path / "staged", NEW)
    manifest = (staged / python_layer.MANIFEST).read_bytes()
    assert python_layer.build_manifest(staged) == manifest
    app = archive.with_name(f"GameAtelier-{NEW}-linux-x64-app.tar.gz")
    with tarfile.open(app) as layer:
        assert not any("/python/" in name for name in layer.getnames())
        assert layer.extractfile(f"GameAtelier/versions/{NEW}/{python_layer.MANIFEST}").read() == manifest
    for built in (archive, app):
        assert Path(str(built) + ".sha256").read_text().endswith(f"  {built.name}\n")


def test_zip_repack_keeps_entry_attributes(tmp_path, fake_code):
    previous = _archive(_previous_tree(tmp_path / "old", links=False),
                        tmp_path / f"GameAtelier-{OLD}-windows-x64.zip")
    archive = repack_release.repack(previous, tmp_path / "out", "windows-x64")
    with zipfile.ZipFile(previous) as old, zipfile.ZipFile(archive) as new:
        before = old.getinfo(f"GameAtelier/versions/{OLD}/python/bin/python3")
        after = new.getinfo(f"GameAtelier/versions/{NEW}/python/bin/python3")
        assert (after.external_attr, after.date_time) == (before.external_attr, before.date_time)
        assert new.read("GameAtelier/last-good") == f"{NEW}\n".encode()
        assert not any(f"/{OLD}" in name for name in new.namelist())
    staged = download.extract_version(archive, tmp_path / "staged", NEW)
    assert (staged / "app/new.py").is_file() and not (staged / "app/old.py").exists()


@pytest.mark.parametrize("damage", ["content", "extra", "missing"])
def test_repack_refuses_a_python_layer_that_does_not_match_its_manifest(tmp_path, fake_code, damage):
    folder = _previous_tree(tmp_path / "old", links=False)
    python = folder / f"versions/{OLD}/python/lib"
    if damage == "content":
        (python / "site.py").write_bytes(b"tampered\n")
    elif damage == "extra":
        (python / "extra.py").write_bytes(b"extra\n")
    else:
        (python / "site.py").unlink()
    previous = _archive(folder, tmp_path / f"GameAtelier-{OLD}-windows-x64.zip")
    with pytest.raises(repack_release.RepackError):
        repack_release.repack(previous, tmp_path / "out", "windows-x64")


def test_repack_refuses_changed_dependencies(tmp_path, fake_code):
    folder = _previous_tree(tmp_path / "old", links=False)
    (folder / f"versions/{OLD}/requirements.txt").write_bytes(b"fastapi==0.116.0\n")
    previous = _archive(folder, tmp_path / f"GameAtelier-{OLD}-windows-x64.zip")
    with pytest.raises(repack_release.RepackError, match="依赖"):
        repack_release.repack(previous, tmp_path / "out", "windows-x64")


def test_ci_paths_follow_github_filter_rules():
    patterns = release_plan.ci_path_patterns(
        (release_plan.REPO / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
    def runs(name):
        return release_plan.ci_runs_for([name], patterns)
    assert runs("src/a.py") and runs("README.md") and runs("skills/x/SKILL.md")
    assert runs("docs/references/a.md") and runs("web/dist/assets/index.js")
    assert not runs("docs/adr/0001.md") and not runs("CLAUDE.md") and not runs("web/README.md")


def test_fast_path_whitelist():
    assert release_plan.fast_blockers([
        "src/a.py", "web/src/b.tsx", "docs/x.md", "CLAUDE.md", ".claude-plugin/plugin.json",
    ]) == []
    blocked = ["uv.lock", "desktop/src/main.mjs", "scripts/bootstrap.py", ".gitattributes",
               "src/viewer_server/bundle_download.py", "tests/test_release_bundle.py"]
    assert release_plan.fast_blockers(blocked) == blocked


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True,
                          text=True).stdout.strip()


def _commit(repo: Path, files: dict[str, str], message: str) -> str:
    for name, text in files.items():
        (repo / name).parent.mkdir(parents=True, exist_ok=True)
        (repo / name).write_text(text, encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", message)
    return _git(repo, "rev-parse", "HEAD")


def _release(tag: str, *, installers: bool, age: timedelta = timedelta(days=3)) -> dict:
    version = tag.removeprefix("v")
    names = release_plan.full_archives(version)
    if installers:
        names += [f"Cobrush-{version}-macos-arm64.dmg", f"Cobrush-{version}-windows-x64-setup.exe"]
    published_at = (NOW - age).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"tag_name": tag, "published_at": published_at,
            "draft": False, "prerelease": False, "assets": [{"name": n} for n in names]}


@pytest.fixture
def history(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "t@example.com")
    _git(repo, "config", "user.name", "t")
    ci = (release_plan.REPO / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    plugin = {"name": "game-atelier", "version": OLD}
    _commit(repo, {".github/workflows/ci.yml": ci, release_plan.PLUGIN: json.dumps(plugin),
                   "src/a.py": "1\n"}, "base")
    _git(repo, "tag", f"v{OLD}")
    monkeypatch.setattr(release_plan, "REPO", repo)
    return repo, plugin


def _release_commits(repo: Path, plugin: dict, version: str = NEW) -> str:
    _commit(repo, {release_plan.PLUGIN: json.dumps({**plugin, "version": version}),
                   "web/src/lib/changelog.ts": "x\n"}, "release")
    return _commit(repo, {"web/dist/index.js": "dist\n"}, "dist")


def _decide(tag: str, version: str = NEW, published=None, *, mode="auto") -> dict:
    return release_plan.decide(sha=tag, version=version, mode=mode, event="push" if mode == "auto" else "workflow_dispatch", now=NOW,
                               published=published or [_release(f"v{OLD}", installers=True)])


def test_patch_release_uses_code_commit_ci_and_fast_path(history):
    repo, plugin = history
    code = _commit(repo, {"src/a.py": "2\n"}, "fix")
    _commit(repo, {"docs/adr/x.md": "note\n"}, "docs")
    result = _decide(_release_commits(repo, plugin))
    assert result["mode"] == "fast" and result["ci_sha"] == code
    assert result["previous"] == f"v{OLD}" and result["installer_tag"] == f"v{OLD}"
    assert result["installer_assets"].split() == [f"Cobrush-{OLD}-macos-arm64.dmg",
                                                  f"Cobrush-{OLD}-windows-x64-setup.exe"]


def test_release_commit_touching_other_plugin_fields_counts_as_code(history):
    repo, plugin = history
    _commit(repo, {"src/a.py": "2\n"}, "fix")
    tag = _commit(repo, {release_plan.PLUGIN: json.dumps({**plugin, "version": NEW, "extra": 1})}, "release")
    assert _decide(tag)["ci_sha"] == tag


@pytest.mark.parametrize("change", ["uv.lock", "desktop/src/main.mjs", "src/viewer_server/bundle_download.py", "tools/manifest.lock.json"])
def test_patch_release_falls_back_to_full_when_the_change_needs_real_builds(history, change):
    repo, plugin = history
    _commit(repo, {change: "x\n"}, "change")
    result = _decide(_release_commits(repo, plugin))
    assert result["mode"] == "full" and change in "".join(result["reasons"])


def test_feature_release_uses_code_commit_ci_and_fast_path(history):
    repo, plugin = history
    _commit(repo, {"src/a.py": "2\n"}, "feature")
    tag = _release_commits(repo, plugin, FEATURE)
    result = _decide(tag, version=FEATURE)
    assert result["mode"] == "fast" and result["ci_sha"] == _git(repo, "rev-parse", f"{tag}~2")


def test_feature_release_outside_whitelist_uses_full_flow(history):
    repo, plugin = history
    _commit(repo, {"uv.lock": "changed"}, "dependency")
    result = _decide(_release_commits(repo, plugin, FEATURE), FEATURE)
    assert result["mode"] == "full"
    assert "uv.lock" in " ".join(result["reasons"])


@pytest.mark.parametrize(("version", "age", "mode", "expected"), [
    (FEATURE, timedelta(days=14), "auto", "fast"),
    (FEATURE, timedelta(days=14, seconds=1), "auto", "full"),
    (FEATURE, timedelta(days=15), "auto", "full"),
    (NEW, timedelta(days=15), "auto", "full"),
    (FEATURE, timedelta(days=30), "fast", "fast"),
])
def test_installer_age_controls_automatic_fast_path(history, version, age, mode, expected):
    repo, plugin = history
    _commit(repo, {"src/a.py": "changed"}, "code")
    installer = _release("v5.139.0", installers=True, age=age)
    published = [_release(f"v{OLD}", installers=False), installer]
    result = _decide(_release_commits(repo, plugin, version), version, published, mode=mode)
    assert result["mode"] == expected
    if expected == "full":
        summary = release_plan.summary(version, result)
        assert "规则「安装包不超过 14 天」：v5.139.0" in summary
        if age == timedelta(days=15):
            assert "发布于 2026-11-18，已 15 天" in summary


def test_forced_full_feature_release_still_uses_code_commit_ci(history):
    repo, plugin = history
    code = _commit(repo, {"src/a.py": "changed"}, "feature")
    result = _decide(_release_commits(repo, plugin, FEATURE), FEATURE, mode="full")
    assert result["mode"] == "full" and result["ci_sha"] == code


@pytest.mark.parametrize(("mode", "title"), [("fast", "快速通道"), ("full", "完整流程")])
def test_summary_names_the_packaging_route(mode, title):
    result = {"mode": mode, "ci_sha": "abcdef", "previous": f"v{OLD}",
              "installer_tag": f"v{OLD}", "reasons": []}
    assert release_plan.summary(FEATURE, result).splitlines()[0] == f"## {FEATURE}：{title}"


def test_latest_tag_can_have_an_older_installer():
    older = _release("v5.140.1", installers=True, age=timedelta(days=16))
    newer = _release("v5.140.2", installers=True, age=timedelta(days=2))
    assert release_plan.installer_release([older, newer]) == newer


def test_previous_release_missing_an_archive_falls_back(history):
    repo, plugin = history
    _commit(repo, {"src/a.py": "2\n"}, "fix")
    previous = _release(f"v{OLD}", installers=True)
    previous["assets"] = previous["assets"][1:]
    result = _decide(_release_commits(repo, plugin), published=[previous])
    assert result["mode"] == "full" and "整包齐全" in "".join(result["reasons"])


def test_installer_link_points_to_the_newest_release_with_installers():
    # releases() 的顺序：GitHub latest 在前，其余按发布时间倒序（号段可能换过，不按版本号大小排）。
    published = [_release("v0.5.134", installers=False), _release("v5.150.2", installers=True),
                 _release("v5.150.0", installers=True)]
    assert release_plan.installer_release(published)["tag_name"] == "v5.150.2"
    assert release_plan.latest(published)["tag_name"] == "v0.5.134"


def test_unsupported_ci_path_syntax_fails_loudly():
    with pytest.raises(ValueError):
        release_plan.glob_regex("docs/*.jsx?[ab]")


@pytest.mark.skipif(os.name == "nt", reason="the pipeline repacks on Linux")
def test_tar_repack_renames_long_paths_stored_in_pax_headers(tmp_path, fake_code):
    folder = _previous_tree(tmp_path / "old")
    deep = folder / f"versions/{OLD}/python/lib/site-packages/{'x' * 90}"
    deep.mkdir(parents=True)
    (deep / "mod.so").write_bytes(b"binary")
    (deep / "alias.so").symlink_to("mod.so")
    payload = folder / f"versions/{OLD}"
    (payload / python_layer.MANIFEST).write_bytes(python_layer.build_manifest(payload))
    previous = tmp_path / f"GameAtelier-{OLD}-macos-arm64.tar.gz"
    with tarfile.open(previous, "w:gz", format=tarfile.PAX_FORMAT) as out:
        out.add(folder, folder.name)
    with tarfile.open(previous) as old:
        assert "path" in old.getmember(f"GameAtelier/versions/{OLD}/python/lib/site-packages/{'x' * 90}/mod.so").pax_headers
    archive = repack_release.repack(previous, tmp_path / "out", "macos-arm64")
    with tarfile.open(archive) as bundle:
        assert not any(f"/{OLD}" in name for name in bundle.getnames())
    staged = download.extract_version(archive, tmp_path / "staged", NEW)
    assert (staged / f"python/lib/site-packages/{'x' * 90}/mod.so").read_bytes() == b"binary"
