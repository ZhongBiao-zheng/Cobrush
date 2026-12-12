from __future__ import annotations

import asyncio
import json
import os
import struct
import zlib
from pathlib import Path

import pytest

from character_workflow.lib import job_runner
from character_workflow.lib.jobs import read_job, save_job, write_job
from character_workflow.lib.schemas import Job, JobKind, JobParams, JobStatus


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setenv("GAME_ATELIER_DATA_ROOT", str(tmp_path))
    runtime = tmp_path / ".runtime"
    (runtime / "jobs").mkdir(parents=True)
    monkeypatch.chdir(tmp_path)
    (tmp_path / "characters" / "holy" / "source").mkdir(parents=True)
    (tmp_path / "characters" / "holy" / "promo").mkdir()
    return tmp_path


def _write_png(path: Path, width: int = 2, height: int = 2) -> None:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
        )

    raw = b"".join(b"\x00" + b"\xff\xff\xff" * width for _ in range(height))
    body = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )
    path.write_bytes(body)


def _write_jpeg_with_large_metadata(path: Path, width: int = 2048, height: int = 2048) -> None:
    app = b"\xff\xe1" + struct.pack(">H", 5002) + (b"x" * 5000)
    sof = (
        b"\xff\xc0"
        + struct.pack(">H", 17)
        + b"\x08"
        + struct.pack(">HH", height, width)
        + b"\x03\x01\x11\x00\x02\x11\x00\x03\x11\x00"
    )
    path.write_bytes(b"\xff\xd8" + app + sof + b"\xff\xd9")


def _add_stale_error(project_root: Path, job_id: str) -> None:
    path = project_root / ".runtime" / "jobs" / f"{job_id}.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    data["error"] = "stale timeout"
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def test_run_job_normalizes_refs_clears_error_and_skips_invalid_artifact(
    project, monkeypatch,
):
    src = project / "characters" / "holy" / "source" / "ref.png"
    _write_png(src)
    write_job(
        job_id="promo-001",
        character_id="holy",
        prompt="圣灵祭祀冒险启程 KV",
        model="generate_image_gpt_image_2",
        params={"size": "2048x1152", "n": 1, "reference_images": []},
        status=JobStatus.PENDING_CONFIRM,
        source_image=str(src),
        alias="oai",
    )
    _add_stale_error(project, "promo-001")

    captured: dict[str, object] = {}

    def fake_dispatch(*, prompt, model, alias, output_dir, n, size, params, **kw):
        captured.update({
            "prompt": prompt,
            "model": model,
            "alias": alias,
            "output_dir": Path(output_dir),
            "n": n,
            "size": size,
            "reference_images": list(params.get("reference_images") or []),
        })
        # First artifact is a zero-byte (invalid) file that must be skipped.
        bad = Path(output_dir) / "bad.png"
        bad.write_bytes(b"")
        good = Path(output_dir) / "good.png"
        _write_png(good, width=3, height=2)
        return [str(bad), str(good)]

    monkeypatch.setattr(job_runner, "dispatch", fake_dispatch)

    final = job_runner.run_job("promo-001")

    expected_path = project / "studio" / "promo-001" / "v1.png"
    assert final.status == JobStatus.DONE
    assert final.error is None
    assert final.output_paths == [str(expected_path)]
    assert expected_path.exists()
    assert (expected_path.with_suffix(".md")).exists()
    params = final.params.model_dump()
    # source_image gets normalized into reference_images and forwarded to dispatch.
    assert params["reference_images"] == [str(src)]
    assert captured["reference_images"] == [str(src)]
    assert params["requested_size"] == "2048x1152"
    assert params["actual_size"] == "3x2"
    assert captured["alias"] == "oai"
    assert captured["size"] == "2048x1152"
    assert captured["output_dir"] != expected_path.parent
    assert read_job("promo-001").output_paths == [str(expected_path)]




def test_run_job_routes_custom_provider_through_dispatch(project, monkeypatch):
    save_job(Job(
        job_id="studio-zz-001",
        character_id="zz-main",
        prompt="fox",
        submitted_at="2026-05-28T00:00:00+08:00",
        model="gpt-image-2-all",
        params=JobParams(size="2048x2048", n=1),
        output_paths=[],
        status=JobStatus.PENDING,
        error=None,
        kind=JobKind.IMAGE,
        namespace="studio",
        alias="zz-main",
        provider="custom",
    ))

    captured: dict[str, object] = {}

    def fake_dispatch(*, prompt, model, alias, output_dir, n, size, params, **kw):
        captured.update({
            "prompt": prompt,
            "model": model,
            "alias": alias,
            "output_dir": Path(output_dir),
            "n": n,
            "size": size,
            "params": params,
        })
        out = Path(output_dir) / "v1.png"
        _write_png(out, width=5, height=4)
        return [str(out)]

    monkeypatch.setattr(job_runner, "dispatch", fake_dispatch)

    final = job_runner.run_job("studio-zz-001")

    expected = project / "studio" / "studio-zz-001" / "v1.png"
    assert final.status == JobStatus.DONE
    assert final.output_paths == [str(expected)]
    assert expected.exists()
    assert expected.with_suffix(".md").exists()
    assert final.params.actual_size == "5x4"
    assert captured["alias"] == "zz-main"
    assert captured["model"] == "gpt-image-2-all"
    assert captured["output_dir"] != expected.parent


def test_run_job_persists_openrouter_actual_cost_in_cny(project, monkeypatch):
    save_job(Job(
        job_id="studio-openrouter-cost",
        character_id="OpenRouter",
        prompt="fox",
        submitted_at="2026-08-28T00:00:00+08:00",
        model="openai/gpt-image-2",
        params=JobParams(size="1:1", n=1, estimated_cost_cny=99),
        output_paths=[],
        status=JobStatus.PENDING,
        error=None,
        kind=JobKind.IMAGE,
        namespace="studio",
        alias="OpenRouter",
        provider="openrouter",
    ))

    def fake_dispatch(*, output_dir, on_cost_usd, **kwargs):
        on_cost_usd(0.04)
        assert read_job("studio-openrouter-cost").params.actual_cost_cny == 0.28
        out = Path(output_dir) / "v1.png"
        _write_png(out)
        return [str(out)]

    monkeypatch.setattr(job_runner, "dispatch", fake_dispatch)
    final = job_runner.run_job("studio-openrouter-cost")

    assert final.params.actual_cost_cny == 0.28
    assert final.params.estimated_cost_cny == 99


def test_run_job_persists_provider_task_id_before_dispatch_finishes(project, monkeypatch):
    save_job(Job(
        job_id="studio-tuzi-async",
        character_id="Tuzi",
        prompt="fox",
        submitted_at="2026-08-28T00:00:00+08:00",
        model="gpt-image-2",
        params=JobParams(size="2048x2048", n=1),
        output_paths=[],
        status=JobStatus.PENDING,
        error=None,
        kind=JobKind.IMAGE,
        namespace="studio",
        alias="Tuzi",
        provider="custom",
    ))

    def fake_dispatch(*, on_params_changed, params, **kwargs):
        params["provider_task_protocol"] = "tuzi_async"
        params["provider_task_ids"] = ["tuzi-task-1"]
        on_params_changed()
        persisted = read_job("studio-tuzi-async")
        assert persisted.params.provider_task_protocol == "tuzi_async"
        assert persisted.params.provider_task_ids == ["tuzi-task-1"]
        out = Path(kwargs["output_dir"]) / "v1.png"
        _write_png(out)
        return [str(out)]

    monkeypatch.setattr(job_runner, "dispatch", fake_dispatch)

    final = job_runner.run_job("studio-tuzi-async")

    assert final.status == JobStatus.DONE
    assert final.params.provider_task_ids == ["tuzi-task-1"]


def test_run_job_keeps_resumable_tuzi_task_pending_on_poll_abandon(project, monkeypatch):
    from character_workflow.lib.callers.tuzi_async import TuziAsyncPendingError

    save_job(Job(
        job_id="studio-tuzi-polling",
        character_id="Tuzi",
        prompt="fox",
        submitted_at="2026-08-28T00:00:00+08:00",
        model="gpt-image-2",
        params=JobParams(
            size="2048x2048",
            provider_task_protocol="tuzi_async",
            provider_task_ids=["paid-task"],
        ),
        output_paths=[], status=JobStatus.PENDING, error=None,
        kind=JobKind.IMAGE, namespace="studio", alias="Tuzi", provider="custom",
    ))
    monkeypatch.setattr(
        job_runner,
        "dispatch",
        lambda **kwargs: (_ for _ in ()).throw(
            TuziAsyncPendingError("查询任务状态连续失败（task_id=paid-task）")
        ),
    )

    result = job_runner.run_job("studio-tuzi-polling")

    saved = read_job("studio-tuzi-polling")
    assert result.status == JobStatus.PENDING
    assert saved.status == JobStatus.PENDING
    assert saved.params.provider_task_ids == ["paid-task"]


def test_studio_runner_wrapper_does_not_overwrite_resumable_tuzi_pending(project, monkeypatch):
    from character_workflow.lib.callers.tuzi_async import TuziAsyncPendingError
    from viewer_server.routes import _run_studio_job_safely

    save_job(Job(
        job_id="studio-tuzi-wrapper",
        character_id="Tuzi",
        prompt="fox",
        submitted_at="2026-08-28T00:00:00+08:00",
        model="gpt-image-2",
        params=JobParams(
            provider_task_protocol="tuzi_async",
            provider_task_ids=["paid-task"],
        ),
        output_paths=[], status=JobStatus.PENDING, error=None,
        kind=JobKind.IMAGE, namespace="studio", alias="Tuzi", provider="custom",
    ))
    monkeypatch.setattr(
        job_runner,
        "dispatch",
        lambda **kwargs: (_ for _ in ()).throw(
            TuziAsyncPendingError("查询任务状态连续失败（task_id=paid-task）")
        ),
    )

    asyncio.run(_run_studio_job_safely("studio-tuzi-wrapper", max_recovery_attempts=1))

    assert read_job("studio-tuzi-wrapper").status == JobStatus.PENDING


def test_studio_runner_retries_without_occupying_executor_during_delay(monkeypatch):
    from viewer_server import routes

    attempts = iter([True, False])
    calls: list[str] = []

    def fake_attempt(job_id: str) -> bool:
        calls.append(job_id)
        return next(attempts)

    monkeypatch.setattr(routes, "_run_studio_job_once", fake_attempt)
    monkeypatch.setattr(routes, "_STUDIO_RECOVERY_DELAY_SECONDS", 0)
    routes._reset_studio_recovery_workers()

    asyncio.run(routes._run_studio_job_safely("studio-paid"))

    assert calls == ["studio-paid", "studio-paid"]


def test_run_job_does_not_dispatch_when_another_worker_owns_job(project, monkeypatch):
    from character_workflow.lib.jobs import job_execution_lock

    save_job(Job(
        job_id="studio-claimed",
        character_id="Tuzi",
        prompt="fox",
        submitted_at="2026-08-28T00:00:00+08:00",
        model="gpt-image-2",
        params=JobParams(), output_paths=[], status=JobStatus.PENDING, error=None,
        kind=JobKind.IMAGE, namespace="studio", alias="Tuzi", provider="custom",
    ))
    monkeypatch.setattr(
        job_runner, "dispatch", lambda **kwargs: pytest.fail("duplicate worker dispatched"),
    )

    with job_execution_lock("studio-claimed") as acquired:
        assert acquired is True
        with pytest.raises(job_runner.JobExecutionBusy):
            job_runner.run_job("studio-claimed")

    assert read_job("studio-claimed").status == JobStatus.PENDING


def test_deferred_image_attempt_keeps_job_pending_and_appends_new_output(project, monkeypatch):
    existing = project / "studio" / "studio-batch" / "existing.png"
    existing.parent.mkdir(parents=True)
    _write_png(existing)
    save_job(Job(
        job_id="studio-batch",
        character_id="zz-main",
        prompt="fox",
        submitted_at="2026-05-28T00:00:00+08:00",
        model="gpt-image-2-all",
        params=JobParams(size="1024x1024", n=1),
        output_paths=[str(existing)],
        status=JobStatus.PENDING,
        error=None,
        kind=JobKind.IMAGE,
        namespace="studio",
        alias="zz-main",
        provider="custom",
    ))

    def fake_dispatch(*, output_dir, **_kwargs):
        output = Path(output_dir) / "new.png"
        _write_png(output, width=4, height=3)
        return [str(output)]

    monkeypatch.setattr(job_runner, "dispatch", fake_dispatch)

    attempt = job_runner.run_job("studio-batch", defer_terminal=True)

    assert attempt.status == JobStatus.PENDING
    assert attempt.completed_at is None
    assert attempt.error is None
    assert attempt.output_paths[0] == str(existing)
    assert len(attempt.output_paths) == 2
    assert Path(attempt.output_paths[1]).is_file()


def test_valid_image_rejects_zero_byte(project):
    zero = project / "characters" / "holy" / "promo" / "lovart_empty.png"
    zero.write_bytes(b"")
    valid = project / "characters" / "holy" / "promo" / "v1.png"
    _write_png(valid)

    assert job_runner.is_valid_image(zero) is False
    assert job_runner.is_valid_image(valid) is True


def test_valid_image_accepts_jpeg_with_large_metadata(project):
    valid = project / "characters" / "holy" / "promo" / "seedream.jpg"
    _write_jpeg_with_large_metadata(valid)

    assert job_runner.image_dimensions(valid) == (2048, 2048)
    assert job_runner.is_valid_image(valid) is True


def _write_mp4(path: Path) -> None:
    # mp4 magic: "ftyp" 在偏移 4（不是字节 0）
    path.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 32)


def test_run_job_video_branch_writes_mp4_and_done(project, monkeypatch):
    from character_workflow.lib.schemas import JobKind
    write_job(
        job_id="vid-1", character_id="ark", prompt="a calm sea",
        model="doubao-seedance-2-0-fast-260128", params={"duration": 5, "frame_mode": "auto"},
        status=JobStatus.PENDING, alias="ark",
    )
    # video job 落 studio namespace；用 save_job 直接打 kind/namespace
    job = read_job("vid-1").model_copy(update={"kind": JobKind.VIDEO, "namespace": "studio"})
    save_job(job)

    def fake_dispatch_video(*, prompt, model, alias, output_dir, params=None, **kw):
        out = Path(output_dir) / "v1.mp4"
        _write_mp4(out)
        return [str(out)]

    monkeypatch.setattr(job_runner, "dispatch_video", fake_dispatch_video)
    result = job_runner.run_job("vid-1")
    assert result.status == JobStatus.DONE
    assert len(result.output_paths) == 1
    assert result.output_paths[0].endswith(".mp4")
    assert Path(result.output_paths[0]).exists()


def test_video_submission_metadata_survives_failure(project, monkeypatch):
    from character_workflow.lib.schemas import JobKind
    write_job(job_id="vid-diagnostic", character_id="ark", prompt="p", model="seedance-2.0-mini",
              params={}, status=JobStatus.PENDING, alias="ark")
    save_job(read_job("vid-diagnostic").model_copy(update={"kind": JobKind.VIDEO}))

    def dispatch(**kwargs):
        kwargs["on_submission"]({"attempt": 1, "method": "POST", "url": "https://example.test/tasks",
                                  "started_at": "2026-09-28T00:00:00+00:00", "outcome": "response",
                                  "elapsed_ms": 10, "http_status": 200})
        kwargs["on_task_id"]("task-kept")
        persisted = read_job("vid-diagnostic")
        assert persisted.params.provider_task_ids == ["task-kept"]
        assert persisted.params.video_submission_attempts[0].http_status == 200
        raise RuntimeError("poll failed")

    monkeypatch.setattr(job_runner, "dispatch_video", dispatch)
    with pytest.raises(job_runner.JobRunnerError):
        job_runner.run_job("vid-diagnostic")
    result = read_job("vid-diagnostic")
    assert result.params.provider_task_ids == ["task-kept"]
    assert result.params.provider_task_protocol == "seedance"
    assert result.status == JobStatus.FAILED


def test_unconfirmed_submission_error_is_not_replaced():
    message = "视频提交结果未确认：厂商接口返回 HTTP 504，未自动重新提交。"
    assert job_runner._friendly_error(RuntimeError(message)) == message
    assert "已自动重试" not in job_runner._friendly_error(RuntimeError("Bad Gateway"))


def test_run_job_video_branch_writes_progress_phases(project, monkeypatch):
    """caller 的 on_phase 回调要把 sent/downloading 真实卡点写进 job 文件，终态清空。"""
    from character_workflow.lib.schemas import JobKind
    write_job(
        job_id="vid-phase", character_id="ark", prompt="a calm sea",
        model="doubao-seedance-2-0-fast-260128", params={"frame_mode": "auto"},
        status=JobStatus.PENDING, alias="ark",
    )
    job = read_job("vid-phase").model_copy(update={"kind": JobKind.VIDEO, "namespace": "studio"})
    save_job(job)

    observed: list[str | None] = []

    def fake_dispatch_video(*, prompt, model, alias, output_dir, params=None, on_phase=None, **kw):
        on_phase("sent")
        observed.append(read_job("vid-phase").progress_phase)
        on_phase("downloading")
        observed.append(read_job("vid-phase").progress_phase)
        out = Path(output_dir) / "v1.mp4"
        _write_mp4(out)
        return [str(out)]

    monkeypatch.setattr(job_runner, "dispatch_video", fake_dispatch_video)
    result = job_runner.run_job("vid-phase")
    assert observed == ["sent", "downloading"]
    # DONE 终态清空进度卡点
    assert result.status == JobStatus.DONE
    assert result.progress_phase is None


def test_is_valid_video_accepts_mp4_rejects_empty(project, tmp_path):
    good = tmp_path / "good.mp4"
    _write_mp4(good)
    bad = tmp_path / "bad.mp4"
    bad.write_bytes(b"")
    assert job_runner.is_valid_video(good) is True
    assert job_runner.is_valid_video(bad) is False


def test_run_job_video_branch_marks_failed_on_no_valid_artifacts(project, monkeypatch):
    from character_workflow.lib.schemas import JobKind
    write_job(
        job_id="vid-bad", character_id="ark", prompt="x",
        model="doubao-seedance-2-0-fast-260128", params={"frame_mode": "auto"},
        status=JobStatus.PENDING, alias="ark",
    )
    job = read_job("vid-bad").model_copy(update={"kind": JobKind.VIDEO, "namespace": "studio"})
    save_job(job)

    # dispatch_video 返回空 → 无有效视频产物 → 必须落 FAILED 并抛 JobRunnerError。
    monkeypatch.setattr(job_runner, "dispatch_video", lambda **kw: [])

    with pytest.raises(job_runner.JobRunnerError):
        job_runner.run_job("vid-bad")
    assert read_job("vid-bad").status == JobStatus.FAILED


# ---- _friendly_error 报错分类（图生图上传/网关掐断 实测挖出的两类误报修正）----

def test_friendly_error_write_timeout_reads_as_upload_not_upstream():
    # 实测：connect 超时兜不住 1.6MB 参考图上传 → 上传阶段 write 超时。
    # 旧版命中通用 timeout 分支报「上游过载」，误导；应识别为上传超时。
    err = Exception("('Connection aborted.', TimeoutError('The write operation timed out'))")
    msg = job_runner._friendly_error(err)
    assert "上传参考图超时" in msg
    assert "上游过载" not in msg


def test_friendly_error_remote_disconnect_reads_as_gateway_not_network():
    # 实测：上传过后网关等上游出图 ~136s 直接掐连接（RemoteDisconnected）。
    # 旧版「connection aborted」命中「网络连不上/检查代理」，把人往代理坑带；应识别为网关中途断开。
    err = Exception(
        "('Connection aborted.', RemoteDisconnected('Remote end closed connection without response'))"
    )
    msg = job_runner._friendly_error(err)
    assert "网关中途断开" in msg
    assert "网络连不上" not in msg
    assert "代理" not in msg


def test_friendly_error_canvas_invariant_gets_chinese_before_the_english_assertion():
    """canvas_runs 里那批英文断言（事务 / Run 上下文 / 归属 / 版本冲突）会原样落进 job.error、
    显示在节点卡上。断言原文对开发者有用，保留；但前面必须先有一句人话。"""
    for raw in (
        "canvas job is missing run context",
        "canvas transaction document fingerprint mismatch",
        "job does not belong to this canvas project",
        "job is not a Canvas Run",
        "canvas content version already exists",
    ):
        msg = job_runner._friendly_error(Exception(raw))
        assert "画布内部状态校验未通过" in msg, raw
        # 原文照留，不然没法查。
        assert raw in msg, raw
        # 别把人往网络 / 代理坑带 —— 这类根本不是网络问题。
        assert "代理" not in msg and "网络连不上" not in msg, raw


def test_friendly_error_genuine_connect_failure_still_network():
    err = Exception(
        "HTTPSConnectionPool(host='api.openai-hk.com', port=443): Max retries exceeded "
        "(Caused by NewConnectionError('Failed to establish a new connection: "
        "[Errno 61] Connection refused'))"
    )
    assert "网络连不上供应商接口" in job_runner._friendly_error(err)


def test_friendly_error_provider_cors_points_to_server_api_url_not_browser():
    err = Exception("CORS policy: No 'Access-Control-Allow-Origin' header")
    msg = job_runner._friendly_error(err)
    assert "本地服务端直连" in msg
    assert "API 地址" in msg
    assert "浏览器" in msg


def test_friendly_error_generic_network_error_names_server_to_provider_hop():
    err = Exception("ERR_NETWORK Network Error")
    msg = job_runner._friendly_error(err)
    assert "Cobrush 服务" in msg
    assert "供应商接口" in msg


def test_friendly_error_dns_is_not_misread_as_invalid_image_resolution():
    err = Exception(
        "NameResolutionError: Failed to resolve 'provider.invalid' "
        "([Errno 8] nodename nor servname provided)"
    )
    msg = job_runner._friendly_error(err)
    assert "无法解析供应商接口域名" in msg
    assert "出图尺寸" not in msg


def test_friendly_error_redacts_local_paths_without_swallowing_task_id():
    err = Exception(
        "video failed task_id=cgt-keep-me source=/Volumes/Art Drive/private/ref.png; "
        r"cache=C:\Users\artist\My Documents\ref.png; "
        r"mirror=\\server\share\private\ref.png; "
        "mask=file:///Users/artist/private/mask.png; "
        "endpoint=https://example.com/v1/render?access_token=secret-value&token=second-secret"
        "&access_key=query-access&secret_key=query-secret&private_key=query-private"
        "&password=query-password&authorization=query-authorization"
        "&OSSAccessKeyId=oss-access&X-Amz-Credential=aws-credential"
        "&X-Amz-Security-Token=aws-token&X-Goog-Credential=gcs-credential"
        "&X-Goog-Signature=gcs-signature&access%5Fkey=encoded-access; "
        "request https://api.example.com/v1/render path=/Users/a/ref.png; "
        "authenticated=https://user:password@example.com/v1; "
        '{"access_key":"json secret token"}; '
        'api_key="quoted secret token"; '
        r'escaped={\"api_key\":\"escaped-secret\"}; '
        "X-API-Key: header-secret; X-Auth-Token=auth-secret; "
        "client_secret=client-secret; private_key=private-secret; "
        "Authorization: Bearer sk-private; provider said invalid API key sk-abcdefghijk"
    )
    msg = job_runner._friendly_error(err)
    assert "cgt-keep-me" in msg
    assert "/Volumes/Art Drive" not in msg
    assert "My Documents" not in msg
    assert "server\\share" not in msg
    assert "file:///Users" not in msg
    assert "secret-value" not in msg
    assert "second-secret" not in msg
    assert "query-access" not in msg
    assert "query-secret" not in msg
    assert "query-private" not in msg
    assert "query-password" not in msg
    assert "query-authorization" not in msg
    assert "oss-access" not in msg
    assert "aws-credential" not in msg
    assert "aws-token" not in msg
    assert "gcs-credential" not in msg
    assert "gcs-signature" not in msg
    assert "encoded-access" not in msg
    assert "json secret token" not in msg
    assert "quoted secret token" not in msg
    assert "escaped-secret" not in msg
    assert "header-secret" not in msg
    assert "auth-secret" not in msg
    assert "client-secret" not in msg
    assert "private-secret" not in msg
    assert "sk-private" not in msg
    assert "sk-abcdefghijk" not in msg
    assert "https://example.com/v1/render" in msg
    assert "https://api.example.com/v1/render" in msg
    assert "user:password" not in msg
    assert "https://<redacted>@example.com/v1" in msg
    assert "/Users/a/ref.png" not in msg
    assert msg.count("<local-path>") == 5
    assert msg.count("<redacted>") == 23


def test_friendly_error_path_redaction_preserves_following_task_id():
    err = Exception(
        "source=/workspace/ref.png: denied task_id=cgt-keep-after-path; "
        "mask=file:///Users/a/mask.png task_id=cgt-keep-after-file"
    )
    msg = job_runner._friendly_error(err)
    assert "/workspace/ref.png" not in msg
    assert "cgt-keep-after-path" in msg
    assert "cgt-keep-after-file" in msg


def test_friendly_error_preserves_exact_public_endpoint_but_not_local_paths():
    message = job_runner._friendly_error(Exception(
        "Tuzi async HTTP 410: generic async endpoint is no longer available; "
        "please use /v1/videos; source=/Users/alice/private.png; "
        "file=/v1/videos/private.png; secret_key=secret123"
    ))
    assert "please use /v1/videos;" in message
    assert "/Users/alice" not in message
    assert "/v1/videos/private.png" not in message
    assert "secret123" not in message


def test_friendly_error_ssl_handshake_failure_is_not_generic_network_error():
    err = Exception("SSLError: [SSL: WRONG_VERSION_NUMBER] wrong version number")
    msg = job_runner._friendly_error(err)
    assert "TLS / SSL 握手失败" in msg
    assert "协议或端口" in msg
    assert "证书失败" not in msg
    assert "网络连不上供应商接口" not in msg


def test_friendly_error_read_timeout_still_upstream_overload():
    err = Exception("HTTPSConnectionPool(host='api.openai-hk.com', port=443): Read timed out. (read timeout=180.0)")
    msg = job_runner._friendly_error(err)
    assert "供应商接口超时未响应" in msg
    assert "上传参考图" not in msg  # read 超时 ≠ 上传超时，别串台


def test_default_timeout_connect_covers_upload_phase():
    # 回归守卫：connect 超时兼管请求体上传阶段（urllib3 特性），压回 10s 会让大参考图图生图
    # 在上传阶段 write 超时。别再改回 10。
    from character_workflow.lib import net_env
    assert net_env.DEFAULT_TIMEOUT[0] >= 30


def test_default_timeout_read_has_headroom_over_generation():
    # 回归守卫：读超时须明显高于真实出图耗时（复杂生成 ~180s+）。若读超时 ≈ 生成耗时（旧 180s），
    # 首次请求会在响应到达前假超时 → _post_json 重试 → 再跑一次完整生成 → 墙钟翻倍 + 厂商双计费
    # （实测 180s→350s）。别再压回 180。
    from character_workflow.lib import net_env
    assert net_env.DEFAULT_TIMEOUT[1] >= 240


def test_direct_bypass_covers_tuzi(monkeypatch):
    # 回归守卫：tu-zi.com 必须在直连白名单——实测未放行时小火箭代理会 ProxyError 掐死 Tuzi 调用。
    from character_workflow.lib import net_env
    assert "tu-zi.com" in net_env.DIRECT_HOST_SUFFIXES
    monkeypatch.setenv("NO_PROXY", "localhost")
    net_env.configure_proxy_bypass()
    assert "tu-zi.com" in os.environ["NO_PROXY"]


def test_friendly_error_no_endpoints_reads_as_model_not_enabled_not_transient():
    # 实测（词元跳动 seedream-5.0-pro 打 OpenAI 兼容入口）：503 但错误体是确定性的
    # no_endpoints_available。旧版落到「网关瞬时超时…请稍后重试」，让画师白等。
    err = Exception(
        'image api 503: {"error":{"message":"模型 \'seedream-5.0-pro\' 下无可用端点",'
        '"code":"no_endpoints_available"}}'
    )
    msg = job_runner._friendly_error(err)
    assert "没有可用端点" in msg
    assert "未开通" in msg
    assert "瞬时" not in msg


def test_ark_closed_endpoint_does_not_blame_the_prompt_or_retry():
    from character_workflow.lib.model_routes import failover_reason

    err = RuntimeError('image api 400: {"error":{"code":"InvalidEndpoint.ClosedEndpoint"}}')
    assert job_runner._error_code(err) == "model_unavailable"
    assert job_runner._friendly_error(err).startswith("模型接入点已关闭或暂不可用")
    assert failover_reason(err) is None
    assert job_runner._error_code(RuntimeError("image api 400: InvalidParameter")) == "unknown"


def test_gif_chat_endpoint_rejection_suggests_changing_model():
    from character_workflow.lib.model_routes import failover_reason

    err = RuntimeError("image api 400: This model is not supported on the Chat Completions endpoint")
    assert job_runner._error_code(err) == "model_unavailable"
    assert "更换模型" in job_runner._friendly_error(err)
    assert failover_reason(err) is None


def test_friendly_error_ark_model_not_open_says_activate():
    # 实测（方舟 Seed Audio 1.5，12-04）：账号未开通模型回 404，旧版兜底成「找不到这个接口或模型」。
    err = Exception(
        "audio api 404 ModelNotOpen: Your account 1 has not activated the model "
        "doubao-seed-audio-1-5-261128. Please activate the model service in the Ark Console."
    )
    msg = job_runner._friendly_error(err)
    assert msg.startswith("当前账号还没有开通这个模型")
    assert "ModelNotOpen" in msg
    assert job_runner._error_code(err) == "model_unavailable"


def test_friendly_error_seed_audio_asks_for_full_speech_text():
    err = Exception(
        "audio api 400 SpeechContentNotSpecifiedByPrompt: The speech content to be synthesized "
        "is not fully specified in your prompt."
    )
    msg = job_runner._friendly_error(err)
    assert msg.startswith("提示词里要写出完整的台词原文")
    assert "SpeechContentNotSpecifiedByPrompt" in msg


def test_friendly_error_volcengine_account_overdue_points_to_balance():
    err = Exception(
        'text api 403: {"error":{"code":"AccountOverdueError",'
        '"message":"The account is overdue"}}'
    )
    msg = job_runner._friendly_error(err)
    assert "余额不足" in msg
    assert "充值" in msg


def test_friendly_error_pixel_floor_tells_user_to_enlarge():
    err = Exception(
        'image api 400: {"error":{"message":"The parameter `size` specified in the request '
        'is not valid: image size must be at least 3686400 pixels."}}'
    )
    msg = job_runner._friendly_error(err)
    assert "像素下限" in msg
    assert "尺寸调大" in msg


def test_friendly_error_timeout_warns_about_probable_billing():
    """读超时 = 上游多半仍在出图且已计费；旧文案「稍后重试」等于引导再买一次。"""
    err = Exception("HTTPSConnectionPool(host='api.tu-zi.com', port=443): Read timed out.")
    msg = job_runner._friendly_error(err)
    assert "已经计费" in msg
    assert "确认" in msg


def test_friendly_error_no_image_response_is_not_a_network_problem():
    """实测 HK nano-banana-hd：跑满 28s 回 NO_IMAGE，有响应没图。"""
    err = Exception(
        "image api returned no downloadable image: {'data': [{'revised_prompt': 'NO_IMAGE'}]}"
    )
    msg = job_runner._friendly_error(err)
    assert "没有图片" in msg
    assert "内容审核" in msg


def test_friendly_error_never_swallows_task_id():
    """视频侧把 task_id 挂在报错里（产物已计费、要靠它人工找回）。

    翻译分支一旦整条替换，这个标识就没了 —— 而厂商原文里恰好常含 timeout / quota
    这类会命中翻译表的词。原文必须始终保留。
    """
    err = Exception(
        "seedance 任务轮询放弃 task_id=cgt-2026-abc123：connection reset by peer"
    )
    msg = job_runner._friendly_error(err)
    assert "cgt-2026-abc123" in msg


def test_friendly_error_passes_unknown_errors_through():
    err = Exception("something nobody has a translation for")
    # 认不出的英文报错兜一句中文类别，原文附在后面（审查 01 P8）。
    assert job_runner._friendly_error(err) == (
        "生成失败，供应商返回了无法识别的错误（原始报错：something nobody has a translation for）"
    )


def _studio_job(job_id: str, kind: JobKind, **over) -> Job:
    return Job(
        job_id=job_id, character_id="studio", prompt="p", submitted_at="2026-09-04T00:00:00Z",
        model="m", params=JobParams(), output_paths=[], status=JobStatus.PENDING, error=None,
        namespace="studio", kind=kind, alias="oa", provider="openai", **over,
    )


@pytest.mark.parametrize("outcome", ["done", "rejected", "offline", "canceled"])
def test_job_records_provider_health_after_settlement(project, monkeypatch, outcome):
    from character_workflow.lib import keys, provider_health

    keys.add_key(keys.KeySpec(alias="oa", provider="openai", created_at="today"))
    previous = provider_health.record("oa", True, "test", None)
    save_job(_studio_job("health-test", JobKind.IMAGE))

    def dispatch(*, output_dir, **kwargs):
        if outcome == "offline":
            raise ConnectionRefusedError("offline")
        if outcome == "rejected":
            raise RuntimeError("HTTP 403: forbidden")
        assert outcome == "done"
        target = output_dir / "image.png"
        _write_png(target)
        return [str(target)]

    monkeypatch.setattr(job_runner, "dispatch", dispatch)
    if outcome == "done":
        assert job_runner.run_job("health-test").status == JobStatus.DONE
    else:
        with pytest.raises(job_runner.JobRunnerError):
            job_runner.run_job("health-test", should_cancel=lambda: outcome == "canceled")
    job = read_job("health-test")
    row = provider_health.read_all()["oa"]
    if outcome in {"offline", "canceled"}:
        assert job.status == (JobStatus.CANCELED if outcome == "canceled" else JobStatus.FAILED)
        assert row == previous
    else:
        assert row == {"at": row["at"], "ok": outcome == "done", "source": "job", "error": job.error}
        if outcome == "rejected":
            assert job.status == JobStatus.FAILED and "403" in job.error


def test_content_rejected_job_keeps_provider_health(project, monkeypatch):
    from character_workflow.lib import keys, provider_health

    keys.add_key(keys.KeySpec(alias="oa", provider="openai", created_at="today"))
    previous = provider_health.record("oa", True, "test", None)
    save_job(_studio_job("rejected-prompt", JobKind.IMAGE))

    def dispatch(**_kwargs):
        raise RuntimeError("HTTP 400: Your request was rejected by the content policy")

    monkeypatch.setattr(job_runner, "dispatch", dispatch)
    with pytest.raises(job_runner.JobRunnerError):
        job_runner.run_job("rejected-prompt")
    job = read_job("rejected-prompt")
    assert job.status == JobStatus.FAILED and job.error_code == "content_rejected"
    # 提示词被审核拒绝不把供应商记成调用失败。
    assert provider_health.read_all()["oa"] == previous


def test_retired_interface_failure_keeps_provider_health(project):
    from character_workflow.lib import keys, provider_health

    keys.add_key(keys.KeySpec(alias="oa", provider="openai", created_at="today"))
    previous = provider_health.record("oa", True, "test", None)
    job = _studio_job("retired", JobKind.IMAGE).model_copy(
        update={"status": JobStatus.FAILED, "error": keys.RETIRED_INTERFACE_ERROR})
    job_runner.record_terminal_health(job)
    assert provider_health.read_all()["oa"] == previous


def test_run_job_cancel_requested_before_dispatch_lands_canceled_without_calling_provider(
    project, monkeypatch,
):
    save_job(_studio_job("c1", JobKind.IMAGE, cancel_requested_at="2026-09-04T00:00:01Z"))
    calls: list[str] = []
    monkeypatch.setattr(job_runner, "dispatch", lambda **kw: calls.append("dispatch"))

    with pytest.raises(job_runner.JobCanceled):
        job_runner.run_job("c1")

    saved = read_job("c1")
    assert saved.status is JobStatus.CANCELED
    assert saved.error == "已停止"
    assert calls == []


def test_run_job_cancel_during_generation_beats_pending_and_names_paid_task(project, monkeypatch):
    """出图中途按停：caller 抛的是 Tuzi PendingError 也不能把 job 留在 PENDING；已提交的任务 id 写进 error。"""
    from character_workflow.lib.callers.tuzi_async import TuziAsyncPendingError

    save_job(_studio_job("c2", JobKind.IMAGE))

    def fake_dispatch(*, params, should_cancel, on_params_changed, **kw):
        params["provider_task_ids"] = ["paid-1"]
        on_params_changed()
        job_runner_jobs.request_job_cancel("c2")
        assert should_cancel()
        raise TuziAsyncPendingError("生成已按请求停止 [paid-1]")

    from character_workflow.lib import jobs as job_runner_jobs
    monkeypatch.setattr(job_runner, "dispatch", fake_dispatch)

    with pytest.raises(job_runner.JobCanceled):
        job_runner.run_job("c2")

    saved = read_job("c2")
    assert saved.status is JobStatus.CANCELED
    assert saved.error == "已停止；上游任务 paid-1 已提交，可能已扣费"


def test_run_job_video_cancel_requested_lands_canceled(project, monkeypatch):
    save_job(_studio_job("c3", JobKind.VIDEO, cancel_requested_at="2026-09-04T00:00:01Z"))
    monkeypatch.setattr(job_runner, "dispatch_video", lambda **kw: pytest.fail("must not dispatch"))

    with pytest.raises(job_runner.JobCanceled):
        job_runner.run_job("c3")

    assert read_job("c3").status is JobStatus.CANCELED


def test_run_job_keeps_real_jpeg_extension(project, monkeypatch):
    """caller 按真实格式落盘（JPEG 存 .jpg）；搬进资产目录时不能再改回 .png。"""
    from PIL import Image

    save_job(Job(
        job_id="studio-jpeg-001", character_id="zz-main", prompt="fox",
        submitted_at="2026-10-09T00:00:00+08:00", model="doubao-seedream-4-5-251128",
        params=JobParams(size="2048x2048", n=1), output_paths=[], status=JobStatus.PENDING,
        error=None, kind=JobKind.IMAGE, namespace="studio",
        alias="zz-main", provider="custom",
    ))

    def fake_dispatch(*, output_dir, **kw):
        out = Path(output_dir) / "v1.jpg"
        Image.new("RGB", (5, 4), "red").save(out, format="JPEG")
        return [str(out)]

    monkeypatch.setattr(job_runner, "dispatch", fake_dispatch)
    final = job_runner.run_job("studio-jpeg-001")
    expected = project / "studio" / "studio-jpeg-001" / "v1.jpg"
    assert final.output_paths == [str(expected)]
    assert expected.read_bytes()[:3] == b"\xff\xd8\xff"


def test_image_dimensions_reads_gif_header(project):
    """GIF 产物（GPT Image 2.6 动图）也能读出宽高，不会被当成无效图丢掉。"""
    import io
    from PIL import Image

    gif = project / "characters" / "holy" / "promo" / "loop.gif"
    frames = [Image.new("RGB", (48, 32), color) for color in ("red", "blue")]
    buffer = io.BytesIO()
    frames[0].save(buffer, format="GIF", save_all=True, append_images=frames[1:])
    gif.write_bytes(buffer.getvalue())

    assert job_runner.image_dimensions(gif) == (48, 32)
    assert job_runner.is_valid_image(gif) is True


def test_friendly_error_token_quota_points_to_token_limit_not_topup():
    # 12-07 Tuzi 实报：令牌自身额度上限不够，账户可能还有钱，充值解决不了。
    err = RuntimeError(
        'image api 403: {"error":{"message":"token quota is not enough, need quota: $0.330000",'
        '"type":"new_api_error","code":"pre_consume_token_quota_failed"}}'
    )
    msg = job_runner._friendly_error(err)
    assert "令牌" in msg and "调高" in msg
    assert "充值" not in msg
    assert job_runner._error_code(err) == "insufficient_balance"


def test_google_bad_request_field_violations_not_content_rejected_or_redacted():
    err = RuntimeError(
        'image api 400: { "error": { "code": 400, "message": "Invalid JSON payload received. '
        'Unknown name \\"stream\\": Cannot find field.", "status": "INVALID_ARGUMENT", '
        '"details": [ { "@type": "type.googleapis.com/google.rpc.BadRequest", '
        '"fieldViolations": [ { "description": "Invalid JSON payload received. '
        'Unknown name \\"stream\\": Cannot find field." } ] } ] } }'
    )
    assert job_runner._error_code(err) == "unknown"
    msg = job_runner._friendly_error(err)
    assert "type.googleapis.com/google.rpc.BadRequest" in msg
    assert "<local-path>" not in msg
    assert job_runner._error_code(RuntimeError("HTTP 400: Your request violates our usage policy")) == "content_rejected"
