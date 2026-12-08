"""From prototypes/embedded-login: python measure_electron.py [--electron /path/to/Electron]"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from fake_site.app import app as fixture
from loopback import running

ROOT = Path(__file__).resolve().parent
SCRIPTS = ROOT / "electron"


def installed_electron():
    package = ROOT.parents[1] / "desktop/node_modules/electron"
    manifest = package / "path.txt"
    if manifest.is_file():
        return package / "dist" / manifest.read_text(encoding="utf-8").strip()
    return None


def run(command, env):
    try:
        proc = subprocess.run(command, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                              capture_output=True, text=True, timeout=60)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "process_timeout"}
    except OSError as exc:
        return {"ok": False, "error": type(exc).__name__, "errno": exc.errno}
    records = []
    for line in proc.stdout.splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and "experiment" in row:
            records.append(row)
    if not records:
        return {"ok": False, "error": "no_result", "exit_code": proc.returncode}
    result = records[-1]
    if proc.returncode and result.get("ok"):
        return {"ok": False, "error": "unexpected_exit", "exit_code": proc.returncode}
    return result


def experiments(electron, report):
    if not electron or not electron.is_file():
        report["error"] = "electron_missing"
        return
    report["step"] = "fixture_listen"
    with tempfile.TemporaryDirectory() as tmp, running(fixture) as site:
        env = os.environ.copy()
        home = Path(tmp) / "home"
        home.mkdir()
        env.update(PROTO_DIR=tmp, HOME=str(home), GAME_ATELIER_DATA_ROOT=str(Path(tmp) / "data"))
        env.pop("ELECTRON_RUN_AS_NODE", None)
        report["step"] = "login_and_export"
        source = run([electron, SCRIPTS / "login-view.mjs", "--url", site, "--fixture-export"], env)
        report["source"] = source
        report["step"] = "hidden_claim"
        dock_modes = [False, True] if sys.platform == "darwin" else [False]
        report["A"] = []
        for hide in dock_modes:
            cmd = [electron, SCRIPTS / "hidden-claim.mjs", "--url", site]
            if hide:
                cmd.append("--dock-hide")
            report["A"].append(run(cmd, env))
        report["step"] = "sync_and_restart"
        if source["ok"]:
            report["B"] = run([sys.executable, "-B", SCRIPTS / "sync-to-chrome.py",
                               Path(tmp) / "fixture-cookies.json"], env)
        else:
            report["B"] = {"ok": False, "error": "source_export_failed"}
        report["step"] = "complete"
        report["ok"] = (report["B"]["ok"] and all(r.get("ok") and r.get("status") == 200
                        and r.get("ret") == "0" and r.get("fixture_login") == "true"
                        and r.get("window_visible") is False for r in report["A"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--electron", type=Path, default=installed_electron())
    args = parser.parse_args()
    report = {"experiments": ["A", "B"], "ok": False, "step": "electron_preflight"}
    try:
        experiments(args.electron, report)
    except Exception as exc:
        report["error"] = type(exc).__name__
        if isinstance(exc, OSError):
            report["errno"] = exc.errno
        elif isinstance(exc, RuntimeError):
            report["detail"] = str(exc)
    print(json.dumps(report, ensure_ascii=False))
    raise SystemExit(0 if report["ok"] else 1)
