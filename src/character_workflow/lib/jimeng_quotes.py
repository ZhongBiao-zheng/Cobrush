"""One saved Dreamina node per quote, one Cobrush job per approval."""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import tempfile
import threading
import time
from contextvars import copy_context
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

from . import data_root, jimeng_cli as cli, jimeng_cli_contract as contract
from . import jimeng_edition as editions, keys
from .atomic_io import atomic_write_json
from .file_lock import file_lock
from .jimeng_cli_errors import LOCAL_ONLY, VIP_MODEL

TTL = 600
MESSAGES = {
    "missing": "请先确认即梦报价", "used": "即梦报价已被使用",
    "mismatch": "生成参数已更改，请重新报价", "stale": "即梦报价已过期，请刷新报价",
}


class QuoteError(ValueError):
    def __init__(self, reason):
        self.code = f"jimeng_quote_{reason}"
        self.status = {"missing": 422, "used": 422, "mismatch": 422, "stale": 409}[reason]
        super().__init__(MESSAGES[reason])


def _call(args, timeout=30):
    return cli.run(args, timeout=timeout).checked()


def _project(replace=None):
    path = data_root.config_dir() / editions.current.get().canvas_file
    with file_lock(path.with_suffix(".lock")):
        current = json.loads(path.read_text("utf-8"))["project_id"] if path.exists() else None
        if current and current != replace:
            return current
        project = contract.project_id(_call(["canvas", "create", "Cobrush"]))
        atomic_write_json(path, {"project_id": project}, durable=True)
        return project


def _path(identifier):
    if not isinstance(identifier, str) or not re.fullmatch("[0-9a-f]{32}", identifier):
        raise QuoteError("missing")
    return data_root.runtime_dir() / "jimeng-cli" / "quotes" / f"{identifier}.json"


def _lock(path):
    # One short filesystem transaction; generation and initial quotation run outside this lock.
    return file_lock(path.parent.parent / "quotes.lock")


def _read(path):
    try:
        return json.loads(path.read_text("utf-8"))
    except FileNotFoundError:
        raise QuoteError("missing") from None


def clean():
    directory = _path("0" * 32).parent
    if directory.exists():
        with _lock(directory / "_"):
            for path in directory.glob("*.json"):
                try:
                    row = _read(path)
                    if row["job_id"] or time.time() - (row.get("confirmed_at") or row["quoted_at"]) <= 86400:
                        continue
                    if row.get("confirmed_at"):
                        from .canvas_group_runs import _load
                        try:
                            run = _load(row["canvas_project_id"], row["group_run_id"])
                        except FileNotFoundError:
                            pass
                        else:
                            if run["status"] not in {"done", "cancelled"}:
                                continue
                except (KeyError, TypeError, ValueError):
                    continue

                path.unlink()


def sha(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


REF_FIELDS = (("image", "reference_images"), ("video", "reference_videos"), ("audio", "reference_audios"))
REF_LABELS = {"image": "参考图", "video": "参考视频", "audio": "参考音频"}
# 视频、音频上传比图片慢得多；超时只放宽这两类。
UPLOAD_TIMEOUT = {"image": 120, "video": 600, "audio": 600}


def refs_of(params):
    """Job 参数里的参考素材，按图片、视频、音频的顺序列成 (类型, 路径)。"""
    return [(media, path) for media, field in REF_FIELDS for path in getattr(params, field) or []]


def _check_m2v(caps, refs):
    limits = caps.get("m2v_refs")
    if not limits:
        return  # 能力表里没有的模型交给即梦校验（建节点阶段被拒，不扣费）。
    media = [m for m, _ in refs]
    for kind in REF_LABELS:
        allowed = limits.get(kind, 0)
        if media.count(kind) > allowed:
            raise ValueError(f"当前即梦模型最多支持 {allowed} 个{REF_LABELS[kind]}" if allowed
                             else f"当前即梦模型不支持{REF_LABELS[kind]}")
    if len(refs) > limits["total"]:
        raise ValueError(f"当前即梦模型最多支持 {limits['total']} 个参考素材")
    required = caps.get("m2v_requires") or []
    if required and not set(media) & set(required):
        raise ValueError(f"还需要至少一个{'或'.join(REF_LABELS[m] for m in required)}")


def _plan(alias, model, kind, prompt, params, refs):
    from .jimeng_model_caps import caps_for
    caps = caps_for(alias, model, kind)
    if params.image_edit or params.layer_decomposition:
        raise ValueError("即梦 CLI 不支持图片编辑和拆层")
    media = {m for m, _ in refs}
    if kind == "image" and media - {"image"}:
        raise ValueError("即梦 CLI 图片生成仅支持图片参考")
    count = params.n if params.n is not None else 1
    if not caps["min_count"] <= count <= caps["max_count"]:
        raise ValueError("当前即梦模型不支持这个生成数量")
    ratio = params.ratio or caps["ratios"][0]
    default = "2K" if kind == "image" else "720p"
    account = cli.cached_account()
    allowed = caps["resolutions"]
    if account and account.get("is_vip") is False:
        allowed = [r for r in allowed if r not in caps.get("vip_resolutions", ())] or allowed
    resolution = params.resolution or (default if default in allowed else allowed[0])
    if ratio not in caps["ratios"] or resolution not in caps["resolutions"]:
        raise ValueError("当前即梦模型不支持这个比例或分辨率")
    if account and account.get("is_vip") is False and resolution in caps.get("vip_resolutions", ()):
        # 非会员选了会员分辨率：在建即梦节点之前就挡下（真机会在 node create 被拒，白等 5 秒）。
        free = [r for r in caps["resolutions"] if r not in caps["vip_resolutions"]]
        raise ValueError(f"需要即梦会员，可改用 {' / '.join(free)}" if free else VIP_MODEL)
    if kind == "image":
        mode = "i2i" if refs else "t2i"
    elif not refs:
        if caps.get("t2v") is False:  # model ls 没有 t2v 模式（如 Vidu Q4）
            raise ValueError("当前即梦模型需要参考图")
        mode = "t2v"
    elif params.frame_mode in ("first", "last", "firstlast"):
        if media != {"image"}:
            raise ValueError("首尾帧只能用图片")
        if len(refs) > caps["max_frames"] or params.frame_mode == "last":
            raise ValueError("当前即梦模型需要首帧或首尾帧")
        mode = "first_last_frame"
    elif caps["multimodal"]:
        _check_m2v(caps, refs)
        mode = "m2v"
    else:
        raise ValueError("当前即梦模型不支持多模态参考")
    duration = (params.duration or 5) if kind == "video" else None
    if duration is not None and not caps["min_duration"] <= duration <= caps["max_duration"]:
        raise ValueError("当前即梦模型不支持这个时长")
    plan = dict(alias=alias, model=model, kind=kind, prompt=prompt, mode=mode, ratio=ratio,
                resolution=resolution, count=count, duration=duration,
                refs=[sha(p) for m, p in refs if m == "image"])
    # 只带图片时摘要形状与旧版一致；视频、音频按类型分别冻结内容摘要。
    for kind_ in ("video", "audio"):
        if digests := [sha(p) for m, p in refs if m == kind_]:
            plan[f"{kind_}_refs"] = digests
    return plan


def _digest(plan):
    return hashlib.sha256(json.dumps(plan, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def _balance_later():
    """余额：状态缓存新鲜就直接用；否则和建节点、报价并行去查（每条 CLI 命令要 4–5 秒）。"""
    cached = cli.cached_account()
    if cached is not None:
        return lambda: cached.get("credits")
    box = {}

    def fetch():
        # 走状态刷新：顺带把会员状态写进缓存，下一次报价就能在本地挡下会员分辨率。
        account = cli.status(refresh=True).get("account") or {}
        box["credits"] = account.get("credits")
    worker = threading.Thread(target=copy_context().run, args=(fetch,), daemon=True)
    worker.start()

    def result():
        worker.join(timeout=30)
        return box.get("credits")
    return result


def _price(row, balance):
    payload = _call(["node", "quote", "--project-id", row["project_id"], "--node-id", row["node_id"]])
    row.update(credits=contract.credits(payload), quoted_at=time.time())
    row["balance"] = balance()
    return {k: row[k] for k in ("quote_id", "credits", "quoted_at", "balance")}


def create(alias, model, kind, prompt, params):
    with editions.using(editions.edition_of(keys.find_by_alias(alias))):
        return _create(alias, model, kind, prompt, params)


def _create(alias, model, kind, prompt, params):
    clean()
    with tempfile.TemporaryDirectory() as temporary:
        # Freeze the exact bytes hashed and uploaded, even if an input file changes mid-request.
        refs = []
        for i, (media, source) in enumerate(refs_of(params)):
            path = Path(temporary) / str(i) / Path(source).name
            path.parent.mkdir()
            try:
                shutil.copyfile(source, path)
            except OSError:
                raise ValueError(f"无法读取即梦{REF_LABELS[media]}，请重新选择") from None
            refs.append((media, path))
        plan = _plan(alias, model, kind, prompt, params, refs)
        balance = _balance_later()
        project = _project()
        for attempt in range(2):
            try:
                project_args = ["--project-id", project]
                resources = [contract.resource_id(_call(
                    ["resource", "upload", *project_args, "--file", str(p), "--name", p.name,
                     "--type", media], UPLOAD_TIMEOUT[media]))
                    for media, p in refs]
                args = ["node", "create", kind, *project_args, "--title", "Cobrush", "--mode", plan["mode"],
                        "--model", model, "--prompt", prompt, "--ratio", plan["ratio"],
                        "--resolution", plan["resolution"], "--count", str(plan["count"])]
                if plan["duration"] is not None:
                    args.extend(["--duration", str(plan["duration"])])
                for resource in resources:
                    args.extend(["--ref", f"res:{resource}"])
                node = contract.node_id(_call(args))
                row = dict(quote_id=uuid4().hex, project_id=project, node_id=node,
                           resource_ids=resources, params_digest=_digest(plan), job_id=None)
                if editions.current.get() == editions.INTL:
                    row.update(cli_edition="intl", alias=alias)
                public = _price(row, balance)
                atomic_write_json(_path(row["quote_id"]), row, durable=True)
                return public
            except contract.CliError as error:
                if attempt or error.code != 20009:
                    raise
                project = _project(replace=project)


def refresh(identifier, *, since=None):
    path = _path(identifier)
    row = _read(path)
    if row["job_id"] or row.get("confirmed_at"):
        raise QuoteError("used")
    observed = row["quoted_at"]
    if since is not None and observed > since and time.time() - observed <= TTL:
        return {k: row.get(k) for k in ("quote_id", "credits", "quoted_at", "balance")}
    with editions.using(editions.from_id(row.get("cli_edition"))):
        public = _price(row, _balance_later())
    with _lock(path):
        current = _read(path)
        if current["job_id"] or current.get("confirmed_at"):
            raise QuoteError("used")
        # Concurrent confirmation requests must see the same refreshed price.
        if current["quoted_at"] != observed:
            return {k: current.get(k) for k in ("quote_id", "credits", "quoted_at", "balance")}
        atomic_write_json(path, row, durable=True)
    return public


def delete(identifier):
    path = _path(identifier)
    with _lock(path):
        if not path.exists():
            return
        row = _read(path)
        if not row["job_id"] and not row.get("confirmed_at"):
            path.unlink()


def check_available(identifier):
    row = _read(_path(identifier))
    if row["job_id"] or row.get("confirmed_at"):
        raise QuoteError("used")
    if time.time() - row["quoted_at"] > TTL:
        raise QuoteError("stale")
    return row


@contextmanager
def confirm_group(project_id, run_id, identifiers):
    # Reserve every node under the same lock, before any group worker can start.
    if len(set(identifiers.values())) != len(identifiers):
        raise QuoteError("used")
    with _lock(_path(next(iter(identifiers.values())))):
        rows = [(node, check_available(identifier)) for node, identifier in identifiers.items()]
        written = []
        confirmed_at = time.time()
        try:
            for node, row in rows:
                path = _path(row["quote_id"])
                atomic_write_json(path, {**row, "confirmed_at": confirmed_at, "canvas_project_id": project_id,
                                         "group_run_id": run_id, "group_node_id": node}, durable=True)
                written.append((path, row))
            yield
        except Exception:
            for path, original in written:
                atomic_write_json(path, original, durable=True)
            raise


def claim(job, *, group_run_id=None, node_id=None):
    if job.provider != "jimeng_cli":
        if job.params.jimeng_quote_id:
            raise QuoteError("mismatch")
        return
    path = _path(job.params.jimeng_quote_id)
    edition = editions.edition_of(keys.find_by_alias(job.alias))
    with editions.using(edition):
        plan = _plan(job.alias, job.model, job.kind.value, job.prompt, job.params, refs_of(job.params))
    with _lock(path):
        if group_run_id:
            row = _read(path)
            if row["job_id"]:
                raise QuoteError("used")
            if (row.get("group_run_id"), row.get("group_node_id")) != (group_run_id, node_id):
                raise QuoteError("mismatch")
        else:
            row = check_available(job.params.jimeng_quote_id)
        if _digest(plan) != row["params_digest"] or editions.from_id(row.get("cli_edition")) != edition:
            raise QuoteError("mismatch")
        job.params.jimeng_credits = row["credits"]
        row["job_id"] = job.job_id
        atomic_write_json(path, row, durable=True)


def mark_resubmission(row):
    path = _path(row["quote_id"])
    with _lock(path):
        current = _read(path)
        if current["job_id"] != row["job_id"] or current.get("resubmitted"):
            return False
        current["resubmitted"] = True
        atomic_write_json(path, current, durable=True)
        return True


def claimed(identifier, job_id):
    if not job_id:
        raise contract.CliError(LOCAL_ONLY)
    row = _read(_path(identifier))
    if row["job_id"] != job_id:
        raise QuoteError("mismatch")
    return row
