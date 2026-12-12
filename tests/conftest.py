import time

import pytest

_MONOTONIC = time.monotonic
_SLEEP = time.sleep


@pytest.fixture(autouse=True, scope="session")
def _session_global_data_root_pointer(tmp_path_factory):
    """整场测试的平台 data-root 指针都在临时目录：后台线程即使晚于单个测试的 monkeypatch 撤销才提交，
    也写不到真实指针。各测试再用自己的 monkeypatch 叠一层。"""
    from character_workflow.lib import data_root as data_root_module

    pointer = tmp_path_factory.mktemp("session-global-config") / "data-root"
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(data_root_module, "_global_config_file", lambda: pointer)
        yield


@pytest.fixture(autouse=True)
def isolated_data_root(tmp_path, monkeypatch):
    """Every test gets a clean data root via GAME_ATELIER_DATA_ROOT.

    Pollutes neither user data nor other tests.
    """
    root = tmp_path / "wf-data-root"
    root.mkdir()
    (root / ".config").mkdir()
    (root / ".runtime").mkdir()
    (root / "projects").mkdir()
    (root / "characters").mkdir()
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(root))
    # 更换数据目录会写平台配置文件 data-root：指到临时目录，测试绝不改真实指针。
    from character_workflow.lib import data_root as data_root_module
    monkeypatch.setattr(data_root_module, "_global_config_file",
                        lambda: tmp_path / "global-config" / "data-root")
    # 更新检查关网禁写：子进程跑 bootstrap --check 时既不联 GitHub 也不写真实用户 config 目录
    monkeypatch.setenv("GAME_ATELIER_NO_UPDATE_CHECK", "1")
    # 共享画布的网段查找会连本网段所有主机：测试里关掉。
    monkeypatch.setenv("GAME_ATELIER_COLLAB_SWEEP", "0")
    monkeypatch.delenv("GAME_ATELIER_DEV_ORIGIN", raising=False)
    # 打开 Agent 开关会写 Codex 配置：指到不存在的目录，测试绝不碰真实的 ~/.codex/config.toml。
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex-home-absent"))
    # Cursor / Claude Desktop 等客户端配置在用户目录下：同样指到临时目录（服务启动会改写已有条目）。
    from viewer_server import agent_clients
    client_home = tmp_path / "client-home"
    monkeypatch.setattr(agent_clients, "_home", lambda: client_home)
    monkeypatch.setenv("APPDATA", str(client_home / "AppData" / "Roaming"))
    # The discovery listener in lifespan must never join a real workspace's broadcast port.
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        probe.bind(("127.0.0.1", 0))
        monkeypatch.setenv("GAME_ATELIER_COLLAB_DISCOVERY_PORT", str(probe.getsockname()[1]))
    # 服务启动会起价格同步线程：测试里关掉，绝不联外网。
    from character_workflow.lib import (
        announcement_feed,
        evolink_prices,
        openai_hk_prices,
        openrouter_prices,
        tokendance_prices,
        tuzi_prices,
        zhenzhen_prices,
    )
    monkeypatch.setattr(tokendance_prices, "start_background_sync", lambda: None)
    monkeypatch.setattr(tokendance_prices, "start_missing_sync", lambda: None)

    def offline_pricing(origin, model_id):
        raise tokendance_prices.requests.ConnectionError("tests are offline")

    monkeypatch.setattr(tokendance_prices, "_fetch_pricing", offline_pricing)
    monkeypatch.setattr(tokendance_prices, "_missing_attempts", {})
    for mod in (tuzi_prices, openai_hk_prices, zhenzhen_prices, evolink_prices, openrouter_prices):
        monkeypatch.setattr(mod, "start_background_sync", lambda: None)
        monkeypatch.setattr(mod, "_next_stale_sync_at", float("inf"))
    # 公告源同理：启动不拉 CNB / GitHub。
    monkeypatch.setattr(announcement_feed, "start_background_sync", lambda: None)
    yield root
    # 更换数据目录的复制在后台线程里跑：拆除前等它结束。monkeypatch 在本 fixture 之后才撤销，
    # 线程若晚于撤销提交，会把临时目录写进真实的 data-root 指针（2026-12-01 发生过一次）。
    from character_workflow.lib import data_root_move
    if data_root_move.active():
        # 测试可能把 time.monotonic / sleep 换成假时钟：用导入时留下的原函数。
        deadline = _MONOTONIC() + 120
        while data_root_move.active() and _MONOTONIC() < deadline:
            _SLEEP(0.05)
        assert not data_root_move.active(), "data root move still running when the test ended"
    from character_workflow.lib import history_index
    history_index.close()
    for module in (
        announcement_feed, evolink_prices, openai_hk_prices, openrouter_prices,
        tokendance_prices, tuzi_prices, zhenzhen_prices,
    ):
        thread = module.stop_background_sync()
        if thread is not None:
            thread.join(10)
            assert not thread.is_alive(), f"{thread.name} did not stop"


@pytest.fixture(autouse=True)
def _gateway_cancel_outbox_stopped(isolated_data_root):
    """停止补发线程（gateway_cancel_outbox）是进程内的后台线程：用例结束时停掉并等它退出。

    否则上一条用例留下的待补发任务会让线程活过用例边界（连不上时每 30 秒再试），在下一条用例里读到下一条的
    数据目录、把那里的待补发任务送出去，时序不定。依赖 isolated_data_root：线程先退出，数据目录才还原。
    """
    yield
    from character_workflow.lib import gateway_cancel_outbox

    gateway_cancel_outbox.stop()
    thread = gateway_cancel_outbox._thread
    if thread is not None:
        thread.join(10)
        assert not thread.is_alive(), "停止补发线程 10 秒内没有退出"


@pytest.fixture(autouse=True)
def isolated_web_profiles(tmp_path, monkeypatch):
    from character_workflow.lib.web_bridge import profiles
    monkeypatch.setattr(profiles, "profiles_root", lambda: tmp_path / "os-app-data" / "web-profiles")
