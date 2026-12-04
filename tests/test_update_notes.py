"""Tests for local bundle update notes loaded from the staged release package."""
import json
from pathlib import Path

from fastapi.testclient import TestClient

from tests.local_client import LocalTestClient
from viewer_server.connection_capabilities import local_capability
from viewer_server.server_app import build_app


def _write_changelog(bundle_root: Path, version: str, entries: list[dict]) -> None:
    target = bundle_root / "versions" / version / "app" / "web" / "dist" / "changelog.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(entries, ensure_ascii=False), encoding="utf-8")


def test_update_notes_filters_versions_and_caps_at_40(isolated_data_root, tmp_path):
    app = build_app()
    client = LocalTestClient(base_url="http://127.0.0.1", app=app)
    ctrl = app.state.update_controller
    ctrl.root = tmp_path / "bundle"
    ctrl.current = "5.100.0"

    entries = [
        {
            "version": f"5.{145 - idx}.0",
            "date": "2026-12-03",
            "headline": f"h-{idx}",
            "changes": [{"kind": "feat" if idx % 2 == 0 else "fix", "text": f"item {idx}"}],
        }
        for idx in range(50)  # 5.145.0 down to 5.96.0
    ]
    _write_changelog(ctrl.root, "5.145.0", entries)

    response = client.get("/api/update/notes?to=5.145.0")
    assert response.status_code == 200
    body = response.json()
    assert body["available"] is True
    assert body["from"] == "5.100.0"
    assert body["to"] == "5.145.0"
    assert body["total_versions"] == 45
    assert body["shown_versions"] == 40
    assert body["entries"][0]["version"] == "5.145.0"
    assert body["entries"][-1]["version"] == "5.106.0"


def test_update_notes_rejects_path_traversal_and_handles_missing_file(isolated_data_root, tmp_path):
    app = build_app()
    client = LocalTestClient(base_url="http://127.0.0.1", app=app)
    ctrl = app.state.update_controller
    ctrl.root = tmp_path / "bundle"
    ctrl.current = "5.150.0"

    bad = client.get("/api/update/notes?to=../5.152.0")
    assert bad.status_code == 200
    assert bad.json()["available"] is False

    missing = client.get("/api/update/notes?to=5.152.0")
    assert missing.status_code == 200
    assert missing.json()["available"] is False


def test_update_notes_requires_local_management_session(isolated_data_root):
    assert local_capability("GET", "/api/update/notes") == "manage"
    anonymous = TestClient(build_app(), base_url="http://127.0.0.1")
    assert anonymous.get("/api/update/notes").status_code == 401
