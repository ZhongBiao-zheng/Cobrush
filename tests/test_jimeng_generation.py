import base64
import json
import threading
import time
from pathlib import Path
from uuid import UUID

import pytest
from fastapi import HTTPException

from character_workflow.lib import (
    data_root, jimeng_cli, jimeng_cli_errors as errors, jimeng_quotes as quotes, job_runner, jobs,
)
from viewer_server import routes

pytest_plugins = ("tests.fakes.jimeng_fixtures", "tests.fakes.jimeng_provider")

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jI9sAAAAASUVORK5CYII="
MP4 = base64.b64encode(b"\0\0\0\x10ftypisom").decode()


def scenario(kind="image", **overrides):
    return {"version": [{"data": {"version": "1.5.1"}}],
            "canvas create": [{"data": {"project": {"projectId": "P"}}}],
            "resource upload": [{"data": {"resourceId": "R1"}}, {"data": {"resourceId": "R2"}}],
            "node create": [{"data": {"node": {"nodeId": "N"}}}],
            "node quote": [{"data": {"totalMaxCredits": 4, "draftVersion": 1, "items": [{"nodeId": "N", "maxCredits": 4}]}}],
            "auth account": [{"data": {"userId": 1, "availableCredits": "10", "vipLevel": "VIP"}}],
            "node confirm": [{"data": {"creditConfirmationToken": "token-secret", "creditCeiling": 4,
                                       "expiresAt": "2026-12-02T10:00:00Z"}}],
            "node run": [{"accept_submit": True}],
            "operation wait": [{"exit": 20}, {"data": {"state": "succeeded", "resources": [
                {"state": "succeeded", "resourceId": "output"}]}}],
            "resource download": [{"file": PNG if kind == "image" else MP4}], **overrides}


def body(kind="image", **params):
    return routes._StudioJobCreate(prompt="测试", alias="local", kind=kind,
                                   model="model-i" if kind == "image" else "model-v", params=params)


def create_job(request, quote):
    request.params.jimeng_quote_id = quote["quote_id"]
    return routes._create_user_job(request, namespace="studio")


def matching(calls, *command):
    return [argv for argv in calls() if argv[:len(command)] == list(command)]


def test_quote_image_job(fake, supplier, monkeypatch):
    calls = fake(**scenario())
    request = body(n=3, ratio="16:9", resolution="3K")
    quote = routes.quote_jimeng(request)
    assert quote["balance"] == 10 and quote["credits"] == 4
    assert json.loads((data_root.config_dir() / "jimeng-cli.json").read_text())["project_id"] == "P"
    job = create_job(request, quote)
    with pytest.raises(HTTPException) as reused:
        create_job(request, quote)
    assert reused.value.detail["code"] == "jimeng_quote_used"
    original = jimeng_cli.run

    def observe(args, **kw):
        if args[:2] == ["node", "run"]:
            persisted = jobs.read_job(job.job_id).params
            assert persisted.jimeng_cli == {"project_id": "P", "node_id": "N"}
            assert persisted.provider_task_ids == [args[args.index("--submit-id") + 1]]
            assert UUID(persisted.provider_task_ids[0]).version == 4
        return original(args, **kw)

    monkeypatch.setattr(jimeng_cli, "run", observe)
    final = job_runner.run_job(job.job_id)
    assert final.status == "done" and Path(final.output_paths[0]).read_bytes() == base64.b64decode(PNG)
    create, = matching(calls, "node", "create")
    assert "--run" not in create and create[create.index("--count") + 1] == "3"
    assert [create[create.index(flag) + 1] for flag in ("--mode", "--resolution", "--ratio")] == ["t2i", "3K", "16:9"]
    confirm, = matching(calls, "node", "confirm")
    assert confirm[confirm.index("--credit-ceiling") + 1] == "4" and confirm[confirm.index("--node-id") + 1] == "N"
    run, = matching(calls, "node", "run")
    assert "--wait" not in run and "--credit-ceiling" not in run
    assert run[run.index("--credit-token") + 1] == "token-secret"
    assert "token-secret" not in json.dumps(jobs.read_job(job.job_id).model_dump(mode="json"))
    assert len(matching(calls, "operation", "wait")) == 2


@pytest.mark.parametrize("kind,refs,frame,mode", [("image", 1, None, "i2i"), ("video", 0, None, "t2v"),
    ("video", 1, "first", "first_last_frame"), ("video", 2, "firstlast", "first_last_frame"),
    ("video", 2, None, "m2v")])
def test_modes(fake, supplier, kind, refs, frame, mode):
    calls = fake(**scenario(kind))
    images = []
    for i in range(refs):
        path = data_root.runtime_dir() / "uploads" / f"input-{i}.png"
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(base64.b64decode(PNG))
        images.append(str(path))
    request = body(kind, reference_images=images, duration=8, frame_mode=frame)
    job = create_job(request, routes.quote_jimeng(request))
    assert job_runner.run_job(job.job_id).status == "done"
    argv, = matching(calls, "node", "create")
    assert argv[argv.index("--mode") + 1] == mode
    assert [argv[i+1] for i, v in enumerate(argv) if v == "--ref"] == [f"res:R{i+1}" for i in range(refs)]
    uploads = matching(calls, "resource", "upload")
    assert [cmd[cmd.index("--name") + 1] for cmd in uploads] == [Path(p).name for p in images]
    if kind == "video":
        assert argv[argv.index("--duration") + 1] == "8"


def media_file(name, data=b"media"):
    path = data_root.runtime_dir() / "uploads" / name
    path.parent.mkdir(exist_ok=True)
    path.write_bytes(data)
    return str(path)


def test_video_and_audio_references(fake, supplier):
    calls = fake(**scenario("video", **{"resource upload": [
        {"data": {"resourceId": f"R{i}"}} for i in (1, 2, 3)]}))
    video, audio = media_file("clip.mp4"), media_file("voice.wav")
    request = body("video", reference_images=[media_file("a.png", base64.b64decode(PNG))],
                   reference_videos=[video], reference_audios=[audio], duration=8)
    quote = routes.quote_jimeng(request)
    argv, = matching(calls, "node", "create")
    assert argv[argv.index("--mode") + 1] == "m2v"
    assert [argv[i + 1] for i, v in enumerate(argv) if v == "--ref"] == ["res:R1", "res:R2", "res:R3"]
    uploads = matching(calls, "resource", "upload")
    assert [cmd[cmd.index("--type") + 1] for cmd in uploads] == ["image", "video", "audio"]
    # 换了参考视频，旧报价不能再认领。
    Path(video).write_bytes(b"other")
    with pytest.raises(HTTPException) as mismatch:
        create_job(request, quote)
    assert mismatch.value.detail["code"] == "jimeng_quote_mismatch"
    Path(video).write_bytes(b"media")
    assert job_runner.run_job(create_job(request, quote).job_id).status == "done"


@pytest.mark.parametrize("params,message", [
    ({}, "需要参考图"),  # 没有 t2v 模式（Vidu Q4）
    ({"frame_mode": "firstlast", "images": 2}, "需要首帧或首尾帧"),  # 首尾帧只收首帧（HappyHorse）
])
def test_mode_limits_from_model_ls(fake, supplier, monkeypatch, params, message):
    from character_workflow.lib import jimeng_model_caps
    row = {**jimeng_model_caps.TABLE["video"]["即梦 Seedance 2.5"], "t2v": False, "max_frames": 1}
    monkeypatch.setitem(jimeng_model_caps.TABLE["video"], "即梦 Seedance 2.5", row)
    fake(**scenario("video"))
    images = [media_file(f"f{i}.png", base64.b64decode(PNG)) for i in range(params.pop("images", 0))]
    with pytest.raises(HTTPException, match=message):
        routes.quote_jimeng(body("video", reference_images=images, **params))
    assert not (data_root.config_dir() / "jimeng-cli.json").exists()  # 没发任何 CLI 命令


@pytest.mark.parametrize("kind,params,message", [
    ("image", {"reference_videos": ["v"]}, "图片生成仅支持图片参考"),
    ("video", {"reference_videos": ["v"], "frame_mode": "first"}, "首尾帧只能用图片"),
    ("video", {"reference_videos": [f"v{i}" for i in range(11)]}, "最多支持 10 个参考视频"),
])
def test_media_reference_rejected_before_cli(fake, supplier, kind, params, message):
    fake(**scenario(kind))
    params["reference_videos"] = [media_file(f"{name}.mp4") for name in params["reference_videos"]]
    with pytest.raises(HTTPException, match=message):
        routes.quote_jimeng(body(kind, **params))
    assert not (data_root.config_dir() / "jimeng-cli.json").exists()  # 没发任何 CLI 命令


def test_m2v_limits_by_type():
    caps = {"m2v_refs": {"image": 9, "total": 9}, "m2v_requires": ["image", "video"]}
    with pytest.raises(ValueError, match="不支持参考音频"):
        quotes._check_m2v(caps, [("image", "a"), ("audio", "b")])
    with pytest.raises(ValueError, match="还需要至少一个参考图或参考视频"):
        quotes._check_m2v({**caps, "m2v_refs": {"image": 9, "audio": 3, "total": 12}}, [("audio", "b")])
    quotes._check_m2v({}, [("audio", "b")])  # 能力表没有的模型交给即梦校验


def test_cancel_quote_and_unknown_price(fake, supplier):
    calls = fake(**scenario(**{"node quote": [{"data": {"totalMaxCredits": 0}}, {"data": {}}]}))
    quote = routes.quote_jimeng(body())
    assert quote["credits"] == 0
    before_delete = calls()
    # 余额查询和建节点、报价并行，顺序不定；其余命令按顺序各一次。
    assert [cmd[:2] for cmd in before_delete if cmd[0] not in ("auth", "version")] == [
        ["canvas", "create"], ["node", "create"], ["node", "quote"]]
    assert len(matching(calls, "auth", "account")) == 1
    assert "--run" not in matching(calls, "node", "create")[0]
    routes.delete_jimeng_quote(quote["quote_id"])
    assert calls() == before_delete
    assert not quotes._path(quote["quote_id"]).exists()
    assert not matching(calls, "node", "run")
    with pytest.raises(HTTPException, match="无法获取即梦报价"):
        routes.quote_jimeng(body())
    assert len(matching(calls, "canvas", "create")) == 1
    assert not list(quotes._path(quote["quote_id"]).parent.glob("*.json"))


def test_digest_and_age(fake, supplier):
    calls = fake(**scenario())
    request = body()
    original = routes.quote_jimeng(request)
    request.prompt = "新提示词"
    with pytest.raises(HTTPException) as mismatch:
        create_job(request, original)
    assert mismatch.value.detail["code"] == "jimeng_quote_mismatch"
    request.prompt = "测试"
    path = quotes._path(original["quote_id"])
    record = quotes._read(path)
    record["quoted_at"] -= 601
    path.write_text(json.dumps(record))
    with pytest.raises(HTTPException) as stale:
        create_job(request, original)
    assert stale.value.detail["code"] == "jimeng_quote_stale"
    create_job(request, routes.refresh_jimeng_quote(original["quote_id"]))
    assert len(matching(calls, "node", "create")) == 1
    assert not matching(calls, "node", "run")


def test_ceiling(fake, supplier):
    calls = fake(**scenario(**{"node confirm": [{"exit": 10, "payload": {"creditConfirmation": {"minimumCreditCeiling": 9}}}]}))
    request = body()
    job = create_job(request, routes.quote_jimeng(request))
    with pytest.raises(job_runner.JobRunnerError, match="即梦报价已变为 9 积分，请重新生成"):
        job_runner.run_job(job.job_id)
    from fastapi import BackgroundTasks
    assert jobs.read_job(job.job_id).params.jimeng_cli["rejected"] is True
    background = BackgroundTasks()
    with pytest.raises(HTTPException) as refused:
        routes.requery_studio_job(job.job_id, background)
    assert refused.value.status_code == 409 and not background.tasks
    assert jobs.read_job(job.job_id).status == "failed"
    # 报价变了在 node confirm 就被拒，node run 一次都不会发。
    assert len(matching(calls, "node", "create")) == len(matching(calls, "node", "confirm")) == 1
    assert not matching(calls, "node", "run") and not matching(calls, "operation", "wait")


def test_resume_after_process_exit(fake, supplier, monkeypatch):
    calls = fake(**scenario())
    req = body()
    job = create_job(req, routes.quote_jimeng(req))
    original = jimeng_cli.run

    def crash_after_run(args, **kw):
        result = original(args, **kw)
        if args[:2] == ["node", "run"]:
            raise SystemExit()
        return result
    with monkeypatch.context() as patch:
        patch.setattr(jimeng_cli, "run", crash_after_run)
        with pytest.raises(SystemExit):
            job_runner.run_job(job.job_id)
    assert jobs.is_resumable_studio_job(jobs.read_job(job.job_id))
    assert job_runner.run_job(job.job_id).status == "done"
    assert len(matching(calls, "node", "create")) == len(matching(calls, "node", "run")) == 1


def test_stop_running_cli(fake, supplier):
    calls = fake(**scenario(**{"operation wait": [{"sleep": 20}]}))
    req = body()
    job = create_job(req, routes.quote_jimeng(req))
    stop = threading.Event()

    def worker():
        with pytest.raises(job_runner.JobCanceled):
            job_runner.run_job(job.job_id, should_cancel=stop.is_set)
    thread = threading.Thread(target=worker)
    thread.start()
    try:
        for _ in range(200):
            if matching(calls, "operation", "wait"):
                break
            time.sleep(.02)
    finally:
        before_stop = calls()
        stop.set()
        thread.join(4)
    final = jobs.read_job(job.job_id)
    assert calls() == before_stop and matching(calls, "operation", "wait")
    assert not thread.is_alive() and final.status == "canceled" and final.error == errors.CANCELED


@pytest.mark.parametrize("skip", [False, True])
def test_mixed_group(fake, supplier, monkeypatch, skip):
    from character_workflow.lib import canvas_group_runs as groups, canvas_projects as projects
    from tests.test_canvas_group_plan import group_document
    from viewer_server import canvas_group_routes

    calls = fake(**scenario())
    pid = projects.create_canvas_project("混合分组").project_id
    doc = group_document(pid, drafts=["a", "b"])
    draft = doc.nodes[0].data.generation_draft
    draft.alias, draft.model = supplier.alias, supplier.models[0].id
    (projects.canvas_project_dir(pid) / "canvas.json").write_text(doc.model_dump_json())
    plan = canvas_group_routes.plan(pid, "group")
    assert [row["node_id"] for row in plan["steps"] if row.get("jimeng_cli")] == ["a"]
    monkeypatch.setattr(groups, "_launch", lambda *_: None)
    quote = routes.quote_jimeng(routes._CanvasQuote(project_id=pid, surface_node_id="a", expected_revision=doc.revision))
    if skip:
        quotes.delete(quote["quote_id"])
    run = groups.start(pid, "group", plan["order"], plan["total_cny"], skip_jimeng=skip,
                       jimeng_quotes=None if skip else {"a": quote["quote_id"]})
    if skip:
        assert run["order"] == ["b"] and not matching(calls, "node", "run")
    else:
        step = next(s for s in run["steps"] if s["node_id"] == "a")
        step["job_id"] = "test-mixed"
        job = groups._submit_step(pid, groups._load(pid, run["run_id"]), step)
        assert job.params.jimeng_quote_id == quote["quote_id"] and set(run["order"]) == {"a", "b"}


def test_recreate_unavailable_project(fake, supplier):
    calls = fake(**scenario(**{
        "canvas create": [{"data": {"project": {"projectId": pid}}} for pid in ("gone", "new")],
        "node quote": [{"exit": 1, "payload": {"error": {"code": 20009}}},
                       {"data": {"totalMaxCredits": 7}}],
    }))
    quote = routes.quote_jimeng(body())
    assert quote["credits"] == 7
    assert len(matching(calls, "canvas", "create")) == 2
    commands = matching(calls, "node", "quote")
    assert [cmd[cmd.index("--project-id") + 1] for cmd in commands] == ["gone", "new"]
    assert quotes._read(quotes._path(quote["quote_id"]))["project_id"] == "new"


@pytest.mark.parametrize("submission,receipt", [({}, {"data": {}}), ({"items": [{"submitId": "different"}]}, None)])
def test_success_with_optional_receipt_fields(fake, supplier, submission, receipt, caplog):
    calls = fake(**scenario(**{
        "node run": [{"data": submission}],
        "resource download": [{"file": PNG, "payload": receipt}],
    }))
    request = body()
    job = create_job(request, routes.quote_jimeng(request))
    final = job_runner.run_job(job.job_id)
    assert final.status == "done" and final.params.jimeng_credits == 4
    assert "submitId" in caplog.text
    assert all(cmd[2] == final.params.provider_task_ids[0] for cmd in matching(calls, "operation", "wait"))
    assert len(matching(calls, "node", "run")) == 1
    from character_workflow.lib.usage_stats import mine_records
    row, = mine_records([final], {})
    assert row["jimeng_credits"] == 4 and row["cost_cny"] is None


def test_canvas_restart_after_submission(fake, supplier, monkeypatch):
    from character_workflow.lib import canvas_runs, canvas_projects
    from tests.fakes.jimeng_provider import canvas_draft

    calls = fake(**scenario())
    pid = canvas_draft(supplier)
    rev = canvas_projects.read_canvas_document(pid).revision
    quote = routes.quote_jimeng(routes._CanvasQuote(project_id=pid, surface_node_id="cat", expected_revision=rev))
    job, _ = canvas_runs.submit_canvas_run(pid, "cat", rev, jimeng_quote_id=quote["quote_id"])
    original = jimeng_cli.run

    def interrupted(args, **kw):
        result = original(args, **kw)
        if args[:2] == ["node", "run"]:
            raise SystemExit
        return result

    with monkeypatch.context() as patch:
        patch.setattr(jimeng_cli, "run", interrupted)
        with pytest.raises(SystemExit):
            canvas_runs.run_canvas_job(job.job_id)
    assert canvas_runs.reconcile_canvas_jobs(fail_pending=True) == [job.job_id]
    final = canvas_runs.run_canvas_job(job.job_id)
    assert final.status == "done" and final.canvas_run.candidates[0].version_id
    assert len(matching(calls, "node", "create")) == len(matching(calls, "node", "run")) == 1


def test_group_dependency_blocked_in_web_and_agent(fake, supplier):
    from character_workflow.lib import canvas_agent_runtime as agent, canvas_group_runs as groups, canvas_projects
    from tests.test_canvas_group_plan import group_document
    from viewer_server import canvas_group_routes

    fake(**scenario())
    pid = canvas_projects.create_canvas_project("上游").project_id
    doc = group_document(pid, edges=[("a", "b")], drafts=["a", "b"])
    draft = doc.nodes[1].data.generation_draft
    draft.alias, draft.model = supplier.alias, supplier.models[0].id
    (canvas_projects.canvas_project_dir(pid) / "canvas.json").write_text(doc.model_dump_json())
    web = canvas_group_routes.plan(pid, "group")
    plan, _ = agent.execute_tool(pid, "run_group", {"group_id": "group"})
    assert web["blocked"] == plan["blocked"] == [
        {"node_id": "b", "name": "b", "reason": "请先生成上游节点，再确认即梦积分"}]
    with pytest.raises(ValueError, match="请先生成上游节点"):
        groups.start(pid, "group", web["order"], web["total_cny"])
    from tests.canvas_agent_approval_helpers import confirmation_required
    args = {"group_id": "group", "quote_id": plan["quote_id"]}
    for mode in ("auto", "review"):
        assert not confirmation_required(pid, "run_group", args, mode)
    response, _ = agent.run_tool_safely(pid, "run_group", args)
    assert "请先生成上游节点" in str(response) and not groups.list_runs(pid)


def test_group_start_does_not_partially_confirm(fake, supplier):
    fake(**scenario())
    fresh, stale = [routes.quote_jimeng(body())["quote_id"] for _ in range(2)]
    stale_path = quotes._path(stale)
    row = quotes._read(stale_path)
    row["quoted_at"] -= quotes.TTL + 1
    stale_path.write_text(json.dumps(row))
    with pytest.raises(quotes.QuoteError, match="已过期"):
        with quotes.confirm_group("project", "run", {"a": fresh, "b": stale}):
            pytest.fail("a stale quote must block the group")
    quotes.check_available(fresh)
    with pytest.raises(OSError):
        with quotes.confirm_group("project", "run", {"a": fresh}):
            raise OSError("无法保存群组运行记录")
    assert not quotes.check_available(fresh).get("confirmed_at")


@pytest.mark.parametrize("receipt,message", [
    ({"size": 1}, "下载结果校验失败"), ({"sha256": "incorrect"}, "下载结果校验失败"),
    (None, "可在即梦「Cobrush」画布查看"),
])
def test_completed_operation_validates_present_fields(fake, supplier, receipt, message):
    scenario_override = ({"resource download": [{"file": PNG, "payload": {"data": receipt}}]}
                         if receipt is not None else {"operation wait": [{"data": {"state": "succeeded"}}]})
    calls = fake(**scenario(**scenario_override))
    request = body()
    job = create_job(request, routes.quote_jimeng(request))
    with pytest.raises(job_runner.JobRunnerError, match=message):
        job_runner.run_job(job.job_id)
    assert len(matching(calls, "node", "run")) == 1


# 真机 1.5.1：非会员选 Seedream 5.5 / 2K，node create 退出码 1，错误 JSON 在 stderr，code 为整数 10000。
VIP_DENIED = {"exit": 1, "stderr": True, "payload": {"schemaVersion": "2", "ok": False, "error": {
    "code": 10000, "message": "Permission is denied for this request.", "reason": "generation_vip_required",
    "diagnostics": [{"detail": "The selected resolution requires VIP membership."}]}, "meta": {"requestId": "r"}}}


def test_error_written_to_stderr_is_translated_and_logged(fake, supplier, caplog):
    calls = fake(**scenario(**{"node create": [VIP_DENIED]}))
    with pytest.raises(HTTPException) as denied:
        routes.quote_jimeng(body())
    assert "所选分辨率需要即梦会员" in str(denied.value.detail)
    assert "node create 退出码 1" in caplog.text and "error.code=10000（int）" in caplog.text
    assert "generation_vip_required" in caplog.text and "测试" not in caplog.text
    assert not matching(calls, "node", "quote")


def test_non_member_is_stopped_before_creating_node(fake, supplier, monkeypatch):
    from character_workflow.lib import jimeng_cli
    calls = fake(**scenario())
    monkeypatch.setattr(jimeng_cli, "cached_account", lambda: {"is_vip": False, "credits": 40})
    with pytest.raises(HTTPException) as denied:
        routes.quote_jimeng(body(resolution="3K"))
    assert "需要即梦会员，可改用 1.5K" in str(denied.value.detail)
    assert not (data_root.config_dir() / "jimeng-cli.json").exists()  # 没发任何 CLI 命令
    quote = routes.quote_jimeng(body())
    create, = matching(calls, "node", "create")
    assert create[create.index("--resolution") + 1] == "1.5K"
    assert quote["balance"] == 40 and not matching(calls, "auth", "account")
