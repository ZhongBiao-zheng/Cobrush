import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from character_workflow.lib import data_root, provider_health


def test_health_reader_recovers_per_alias():
    path = data_root.runtime_dir() / "provider-health.json"
    assert provider_health.read_all() == {}
    path.write_bytes(b"\xff")
    assert provider_health.read_all() == {}
    path.write_text("{", encoding="utf-8")
    assert provider_health.read_all() == {}

    valid = provider_health.record("one", False, "job", "拒绝请求")
    assert datetime.fromisoformat(valid["at"]).utcoffset() is not None
    path.write_text(json.dumps({"one": valid, "two": {**valid, "future": 1},
                                "three": {"source": "test"}}), encoding="utf-8")
    # 带未知字段的记录照常读出（去掉未知字段）；缺必需字段的丢弃。
    assert provider_health.read_all() == {"one": valid, "two": valid}


def test_concurrent_health_reports_keep_other_aliases():
    aliases = [f"provider-{i}" for i in range(12)]
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(lambda alias: provider_health.record(alias, True, "test", None), aliases))
    provider_health.remove(aliases[0])
    assert set(provider_health.read_all()) == set(aliases[1:])
