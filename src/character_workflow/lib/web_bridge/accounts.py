"""Local browser account lifecycle. Only the bundled site catalog selects a driver."""
from contextlib import ExitStack, contextmanager
from threading import RLock

from .. import keys, ui_prefs
from . import profiles, sites
from .errors import WebBridgeError, NO_BROWSER, friendly
from .pool import browser_pool

_lock = RLock()
_health = {}
_site_locks = {}


def _site_lock(site):
    with _lock:
        return _site_locks.setdefault(site.site, RLock())


def account(site):
    return next((k for k in keys.read_keys_db().keys
                 if k.provider == "web_account" and k.web_site == site), None)


def catalog_status():
    browser = profiles.browser_path()
    saved_show = ui_prefs.read_prefs().get("web_accounts_show_unverified")
    show = True if saved_show is None else bool(saved_show)
    records = {k.web_site: k for k in keys.read_keys_db().keys if k.provider == "web_account"}
    rows = []
    for site in sites.list_sites(True):
        key = records.get(site.site)
        if not show and not site.verified and not key:
            continue
        with _lock:
            checked, error = _health.get(site.site, (False, None))
        rows.append(dict(site=site.site, name=site.name, verified=site.verified,
                         capabilities=site.capabilities, alias=key.alias if key else None,
                         profile_exists=profiles.profile_dir(site.site).is_dir(),
                         running=browser_pool.running(site.site), connected=checked,
                         error_code=error.code if error else None, error=friendly(error) if error else None))
    return dict(browser=str(browser) if browser else None, show_unverified=show, sites=rows)


def options(site):
    if not account(site.site):
        raise ValueError("请先添加网页账号")
    browser = profiles.browser_path()
    if not browser:
        raise WebBridgeError(NO_BROWSER)
    return dict(browser=browser, profile_dir=profiles.profile_dir(site.site), start_url=site.home_url)


@contextmanager
def visit(site, cancel=None):
    try:
        with ExitStack() as stack:
            # A delete can close an active page, but a queued caller must recheck its record
            # before starting another browser with a profile that was just removed.
            with _site_lock(site):
                page = stack.enter_context(browser_pool.acquire(
                    site.site, host_match=site.matches, cancel=cancel, **options(site)))
            guard = sites.guard_for(site)
            page.guard = lambda: guard(page)
            yield page
    except WebBridgeError as error:
        with _lock:
            _health[site.site] = False, WebBridgeError(error.code, error.step)
        raise WebBridgeError(error.code, error.step) from None


def window(site):
    with _site_lock(site):
        browser_pool.bring_to_front(site.site, host_match=site.matches,
                                    on_open=lambda page: sites.dismiss_optional_cookies(site, page),
                                    **options(site))


def check(site):
    with visit(site) as page:
        try:
            rows = sites.driver_for(site).self_check(page)
        except WebBridgeError as error:
            with _lock:
                _health[site.site] = False, WebBridgeError(error.code, error.step)
            return [{"step": error.step or "check", "ok": False, "detail": friendly(error)}]
        with _lock:
            ok = all(row["ok"] for row in rows)
            _health[site.site] = ok, None if ok else WebBridgeError("web_locator", next(r["step"] for r in rows if not r["ok"]))
        return rows


def remove(site):
    with _site_lock(site):
        key = account(site.site)
        if not key:
            raise ValueError("找不到网页账号")
        browser_pool.close(site.site)
        profiles.delete_profile(site.site)
        keys.delete_key(key.alias)
        with _lock:
            _health.pop(site.site, None)
