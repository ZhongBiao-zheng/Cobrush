"""Read-only balance probes for verified provider integrations."""
from __future__ import annotations

import logging
import threading
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic

from . import data_root, jimeng_cli, jimeng_cli_errors
from .jimeng_cli_contract import CliError
from .keys import KeySpec


_cache: dict[tuple[Path, str, str, str], tuple[float, dict]] = {}
_lock = threading.Lock()
_TTL_SECONDS = 300


def _probe(key: KeySpec):
    if key.provider == "jimeng_cli":
        account, _ = jimeng_cli.query_account(timeout=8)
        if account is None:
            raise CliError(jimeng_cli_errors.NOT_LOGGED_IN)
        return account["credits"], "credits", account["membership"] or None
    return None, None, None


def get_balance(key: KeySpec, *, refresh: bool = False) -> dict:
    identity = (data_root.resolve_data_root(), key.alias, key.provider, key.created_at)
    started = monotonic()
    with _lock:
        for expired in [k for k, (at, _) in _cache.items() if started - at >= _TTL_SECONDS]:
            del _cache[expired]
        if not refresh and identity in _cache:
            return _cache[identity][1]
    try:
        value, unit, detail = _probe(key)
    except CliError as error:
        value, unit, detail = None, None, str(error)
    except TimeoutError:
        value, unit, detail = None, None, "查询供应商额度超时"
    except Exception as error:
        # CLI replies may change independently of this app. Keep raw account data out of logs.
        logging.getLogger(__name__).warning("无法读取 %s 额度（%s）", key.provider, type(error).__name__)
        value, unit, detail = None, None, "无法读取供应商额度"
    result = dict(value=value, unit=unit, detail=detail, at=datetime.now(timezone.utc).isoformat())
    with _lock:
        # A slow background probe must not replace a newer explicit refresh.
        if identity not in _cache or started >= _cache[identity][0]:
            _cache[identity] = (started, result)
    return result
