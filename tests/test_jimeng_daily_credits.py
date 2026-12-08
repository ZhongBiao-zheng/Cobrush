from unittest.mock import Mock

from character_workflow.lib import jimeng_daily_credits as credits


def test_after_login_clears_retry_and_refreshes_balance_on_claim(monkeypatch):
    credits._write_state("login_required")
    assert credits.status()["today"] == "login_required"
    begin = Mock()
    monkeypatch.setattr(credits, "claim_in_background", begin)
    credits.after_login()
    assert credits.status()["last"] is None
    begin.assert_called_once_with(credits.refresh_balance)


def test_forget_removes_profiles_and_state():
    profile = credits.profile_dir()
    profile.mkdir(parents=True)
    profile.with_suffix(".pending").mkdir()
    credits._write_state("already")
    credits.forget()
    assert credits.status() == {"enabled": False, "running": False, "today": None, "last": None}
    assert not profile.with_suffix(".pending").exists()
    assert credits.claim() is None
