import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from character_workflow.lib import data_root, keys
from character_workflow.lib.web_bridge import profiles, sites
from character_workflow.lib.web_bridge.errors import WebBridgeError

FAKE = Path(__file__).parents[1] / "fixtures/web_sites/fake/site.json"


def register_fake(monkeypatch, url=None):
    site = sites.Site.model_validate_json(FAKE.read_text())
    if url:
        site.home_url = url
    monkeypatch.setattr(sites, "catalog", lambda: {"fake": site})
    return site


def test_bundled_sites():
    assert all(site.matches(site.home_url) for site in sites.list_sites(True))
    assert "fake" not in sites.catalog()


@pytest.mark.parametrize(("url", "risk", "code"), [
    ("/login", False, "web_login_required"), ("/captcha", False, "web_captcha"), ("/", True, "web_risk"),
])
def test_guard(monkeypatch, url, risk, code):
    fake = register_fake(monkeypatch)
    page = SimpleNamespace(frame_urls=lambda: [fake.home_url, "http://localhost" + url], eval=lambda _: risk)
    with pytest.raises(WebBridgeError) as error:
        sites.guard_for(fake)(page)
    assert error.value.code == code


def test_sidecar_and_profile(monkeypatch, tmp_path):
    register_fake(monkeypatch)
    assert not sites.list_sites(False)
    assert profiles.profile_dir("fake").is_relative_to(tmp_path)
    record = keys.KeySpec(provider="web_account", alias="网页", web_site="fake", created_at="now")
    keys.add_key(record)
    assert "web_account" not in data_root.keys_file().read_text()
    saved = json.loads((data_root.config_dir() / "web-account-fake.json").read_text())["provider"]
    assert "access_key" not in saved and "secret_key" not in saved
    assert keys.find_by_alias("网页").web_site == "fake"
    with pytest.raises(keys.DuplicateJimengCliError):
        keys.add_key(record.model_copy(update={"alias": "另一条"}))
    monkeypatch.setattr(sites, "catalog", lambda: {})
    assert not keys.read_keys_db().keys
    with pytest.raises(ValueError):
        keys.add_key(record)
