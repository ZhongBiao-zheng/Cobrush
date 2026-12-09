"""源码安装的 Skill 链接已退役（ADR-0053）：install.sh / install.ps1 只输出迁移提示。

旧版一键启动器每次启动都会调用 `--sync` / `-Sync`，这两个模式必须静默成功，不在启动时报「Skill 同步失败」。
"""
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def test_launchers_sync_existing_skills_after_repository_updates():
    studio = (REPO_ROOT / "scripts/studio.sh").read_text(encoding="utf-8")
    windows = (REPO_ROOT / "Windows一键启动.bat").read_text(encoding="utf-8-sig")
    powershell = (REPO_ROOT / "install.ps1").read_text(encoding="utf-8-sig")
    posix = (REPO_ROOT / "install.sh").read_text(encoding="utf-8")

    # 断言里不写仓库根变量名：scripts/check_no_project_root.sh 禁止 .py 里出现那个旧环境变量名
    # （shell 脚本里的同名局部变量不在守卫范围内）。这里只断调用形态。
    assert 'install.sh" --sync' in studio
    assert 'install.ps1" -Sync' in windows
    assert "if ($Sync) { exit 0 }" in powershell
    assert '[ "${1:-}" = "--sync" ] && exit 0' in posix
