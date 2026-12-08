"""Submit once, journal the pair of task IDs, then poll the original order."""
from datetime import datetime, timezone
import re
import shutil
import time
from pathlib import Path
from urllib.parse import urlsplit

from .. import data_root, pippit_cli as cli
from ..project_reference_assets import sniff_media_mime
from ..schemas import MEDIA_SUFFIXES
from .task_submission import SubmissionUnconfirmed
from .video_poll import with_task_ref


def _outputs(payload, kind, directory, output_dir, params):
    paths = []
    for item in payload.get(kind + "s") or []:
        value = item.get("output_path") if isinstance(item, dict) else None
        if not value:
            continue
        path = (directory / value).resolve()
        if not path.is_relative_to(directory) or path == directory:
            raise ValueError("小云雀返回的文件不在任务下载目录内")
        if not path.is_file():
            continue
        with path.open("rb") as stream:
            mime = sniff_media_mime(stream.read(32))
        if not mime or not mime.startswith(kind + "/"):
            raise ValueError("小云雀产物格式无法识别")
        dest = Path(output_dir) / f"result-{len(paths)}{MEDIA_SUFFIXES[mime]}"
        shutil.copyfile(path, dest)
        paths.append(str(dest))
    if not paths:
        raise ValueError("小云雀未下载有效产物")
    if payload.get("error_message") or len(paths) < len(payload.get(kind + "s") or []):
        params["warnings"] = [*(params.get("warnings") or []), "小云雀部分文件下载失败，已保留下载成功的产物"]
    return paths


def _render(kind, *, prompt, model, alias, output_dir, job_id, params, n=1, should_cancel=None,
            on_params_changed=None, on_task_id=None, on_submission=None, on_phase=None,
            poll_interval=10, max_unknown=30, **_):
    key = cli.member(alias)
    if not key.enabled or not any(m.id == model and m.modality == kind and m.protocol == "pippit_cli" for m in key.models):
        raise ValueError("小云雀模型不可用，请刷新模型列表")
    if not job_id or Path(job_id).name != job_id or job_id in (".", ".."):
        raise ValueError("小云雀任务号无效")
    ids = params.get("provider_task_ids") or []
    attempts = params.get("video_submission_attempts") or []
    if ids:
        if len(ids) != 2 or params.get("provider_task_protocol") != "pippit_cli":
            raise ValueError("请恢复原小云雀任务后续查")
    else:
        if attempts:
            raise SubmissionUnconfirmed("原小云雀提交没有返回任务号，请先到网页核对")
        if should_cancel and should_cancel():
            raise ValueError("生成已停止")
        attempt = dict(attempt=1, method="POST", url="https://xyq.jianying.com",
                       started_at=datetime.now(timezone.utc).isoformat(), outcome="submitting")
        def record():
            params["video_submission_attempts"] = [dict(attempt)]
            if on_submission:
                on_submission(attempt)
            elif on_params_changed:
                on_params_changed()
        record()
        try:
            payload = cli.submit(kind, prompt, model, params, key.access_key, n, should_cancel)
            ids = [payload.get("thread_id"), payload.get("run_id")]
            if not all(isinstance(i, (int, str)) and re.fullmatch(r"[A-Za-z0-9_-]{1,512}", str(i)) for i in ids):
                raise SubmissionUnconfirmed("小云雀提交缺少任务号，请先到网页核对")
        except SubmissionUnconfirmed:
            attempt["outcome"] = "unconfirmed"
            record()
            raise
        ids = list(map(str, ids))
        params.update(provider_task_ids=ids, provider_task_protocol="pippit_cli")
        url = payload.get("web_thread_link")
        if isinstance(url, str) and len(url) <= 2048 and urlsplit(url).scheme == "https":
            params["web_thread_link"] = url
        attempt["outcome"] = "response"
        record()
        if on_task_id:
            on_task_id(ids[-1])
        attempts = [attempt]
    directory = data_root.runtime_dir() / "pippit" / job_id
    directory.mkdir(parents=True, exist_ok=True)
    if directory.is_symlink() or directory.parent.is_symlink():
        raise ValueError("小云雀下载目录无效")
    if on_phase:
        on_phase("sent")
    ref = "/".join(ids)
    end = (datetime.fromisoformat(attempts[0]["started_at"]).timestamp() if attempts else time.time()) + 48 * 3600
    unknown = 0
    try:
        while time.time() < end:
            if should_cancel and should_cancel():
                raise ValueError("生成已停止")
            try:
                result = cli.query(*ids, directory, key.access_key, should_cancel)
            except ValueError:
                result = {}
            state = result.get("status")
            message = result.get("error_message")
            if state == "succeeded":
                if on_phase:
                    on_phase("downloading")
                return _outputs(result, kind, directory.resolve(), output_dir, params)
            if state == "input_required":
                raise ValueError("需要在小云雀网页补充输入 " + (params.get("web_thread_link") or ref))
            if state in ("failed", "canceled", "interrupted") or (state == "running" and message):
                raise ValueError(with_task_ref(cli._error(message or state, key.access_key), ref))
            unknown = 0 if state == "running" else unknown + 1
            if unknown >= max_unknown:
                raise ValueError(with_task_ref("小云雀连续查询未确认，请到网页核对", ref))
            time.sleep(min(poll_interval, max(0, end - time.time())))
        raise ValueError(with_task_ref("小云雀任务等待超过 48 小时，请到网页核对", ref))
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def render(**kwargs):
    return _render("image", **kwargs)


def render_video(**kwargs):
    return _render("video", **kwargs)
