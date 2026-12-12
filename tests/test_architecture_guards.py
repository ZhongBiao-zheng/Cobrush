"""架构与跨端契约守卫：将原本依赖文字约定维护的跨端一致性和安全约束转为 CI 硬门禁。"""
from __future__ import annotations

import ast
import re
import typing
from pathlib import Path

from character_workflow.lib import (
    asset_versions,
    canvas_runs,
    gateway_tasks,
    image_size,
    net_env,
    schemas,
)
from character_workflow.lib.callers import image_edit, image_output
from viewer_server import routes as viewer_routes

REPO_ROOT = Path(__file__).resolve().parent.parent


def _read(rel: str) -> str:
    return (REPO_ROOT / rel).read_text(encoding="utf-8")


def _ts_union_values(source: str, type_name: str) -> set[str]:
    match = re.search(rf"export type {type_name}\s*=\s*(.*?);", source, re.S)
    assert match is not None, f"web/src/schema/jobs.ts 缺少类型 {type_name}"
    return set(re.findall(r"'([^']+)'", match.group(1)))


def _ts_interface_fields(source: str, iface_name: str) -> set[str]:
    match = re.search(rf"export interface {iface_name}\s*\{{(.*?)\n\}}", source, re.S)
    assert match is not None, f"web/src/schema/jobs.ts 缺少接口 {iface_name}"
    return set(re.findall(r"^\s{2}([a-zA-Z_][a-zA-Z0-9_]*)\??:", match.group(1), re.M))


def test_python_ts_job_enums_in_sync():
    """schemas.py 与 web/src/schema/jobs.ts 的核心枚举必须双向一致。"""
    ts = _read("web/src/schema/jobs.ts")
    assert {e.value for e in schemas.JobStatus} == _ts_union_values(ts, "JobStatus")
    assert {e.value for e in schemas.JobKind} == _ts_union_values(ts, "JobKind")
    assert set(typing.get_args(schemas.Namespace)) == _ts_union_values(ts, "Namespace")
    assert set(typing.get_args(schemas.JobErrorCode)) == _ts_union_values(ts, "JobErrorCode")


def test_python_ts_job_and_params_fields_in_sync():
    """Job / JobParams / WebEditableJobPatch 字段集合必须在 Python 与 TS 间同步。"""
    ts = _read("web/src/schema/jobs.ts")
    py_params = set(schemas.JobParams.model_fields)
    ts_params = _ts_interface_fields(ts, "JobParams")
    assert py_params == ts_params, (
        f"JobParams 前后端漂移：仅 Python={sorted(py_params - ts_params)}，"
        f"仅 TS={sorted(ts_params - py_params)}"
    )

    py_job = set(schemas.Job.model_fields)
    ts_job = _ts_interface_fields(ts, "Job")
    assert py_job == ts_job, (
        f"Job 前后端漂移：仅 Python={sorted(py_job - ts_job)}，仅 TS={sorted(ts_job - py_job)}"
    )

    py_patch = set(schemas.WebEditableJobPatch.model_fields)
    ts_patch = _ts_interface_fields(ts, "WebEditableJobPatch")
    assert py_patch == ts_patch, (
        f"WebEditableJobPatch 前后端漂移：仅 Python={sorted(py_patch - ts_patch)}，"
        f"仅 TS={sorted(ts_patch - py_patch)}"
    )


def test_web_editable_job_patch_excludes_system_fields():
    """WebEditableJobPatch 绝不能开放系统独占状态或归属字段。"""
    forbidden = {
        "status",
        "output_paths",
        "submitted_at",
        "character_id",
        "job_id",
        "error",
        "error_code",
        "model",
        "provider",
        "alias",
        "canvas_run",
        "namespace",
        "kind",
    }
    leaked = set(schemas.WebEditableJobPatch.model_fields) & forbidden
    assert not leaked, f"WebEditableJobPatch 暴露了系统独占字段：{sorted(leaked)}"


def test_edit_model_pattern_in_sync():
    """局部修改/扩图支持的型号白名单正则必须前后端一致。"""
    ts = _read("web/src/components/canvas/imageEditGeometry.ts")
    match = re.search(r"const EDIT_MODEL_PATTERN\s*=\s*/(.*)/;", ts)
    assert match is not None, "imageEditGeometry.ts 缺少 EDIT_MODEL_PATTERN"
    assert match.group(1) == image_edit.EDIT_MODEL_PATTERN.pattern


def test_auto_image_size_whitelists_in_sync():
    """OpenAI / OpenAI-HK / Tuzi 的 AUTO 尺寸白名单必须前后端一致。"""
    ts = _read("web/src/lib/imageControlCaps.ts")
    pairs = [
        ("_OPENAI_AUTO_MODELS", "openaiAutoModels"),
        ("_HK_AUTO_MODELS", "hkAutoModels"),
        ("_TUZI_AUTO_MODELS", "tuziAutoModels"),
    ]
    for py_name, ts_name in pairs:
        match = re.search(rf"const {ts_name}\s*=\s*\[(.*?)\];", ts, re.S)
        assert match is not None, f"imageControlCaps.ts 缺少 {ts_name}"
        ts_models = set(re.findall(r"'([^']+)'", match.group(1)))
        py_models = set(getattr(image_size, py_name))
        assert py_models == ts_models, (
            f"{ts_name} 前后端不一致：仅 Python={sorted(py_models - ts_models)}，"
            f"仅 TS={sorted(ts_models - py_models)}"
        )


def test_image_output_extensions_synced_across_pipeline():
    """新增图像产物格式时，各环节扩展名白名单必须同步覆盖。"""
    core = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
    assert asset_versions._IMAGE_EXTENSIONS == core
    assert core.issubset(canvas_runs._OUTPUT_MIME.keys())
    assert viewer_routes._THUMBNAIL_EXTS == core
    assert viewer_routes._GALLERY_EXTS == core

    gw_src = _read("src/character_workflow/lib/gateway_tasks.py")
    watcher_src = _read("src/viewer_server/watcher.py")
    for ext in core:
        assert f'"{ext}"' in gw_src, f"gateway_tasks.py 缺少扩展名 {ext}"
        assert f'"{ext}"' in watcher_src, f"watcher.py 缺少扩展名 {ext}"

    # 文件头识别必须能分出 PNG / JPEG / WebP / GIF
    assert image_output.image_extension(b"\x89PNG\r\n\x1a\n0000") == ".png"
    assert image_output.image_extension(b"\xff\xd8\xff\xe00000") == ".jpg"
    assert image_output.image_extension(b"RIFF1234WEBP0000") == ".webp"
    assert image_output.image_extension(b"GIF89a000000") == ".gif"


def test_canvas_draft_and_gateway_param_whitelists_valid_and_no_path_leak():
    """Canvas Draft 与局域网网关参数白名单只能包含 JobParams 合法字段，且严禁本机路径字段。"""
    valid_fields = set(schemas.JobParams.model_fields)
    forbidden_paths = {
        "reference_images",
        "reference_videos",
        "reference_audios",
        "mask_image",
        "markup_image",
        "source_image",
        "mj_sref",
        "mj_cref",
        "mj_oref",
        "edit_inputs",
    }

    for mode, fields in schemas.CANVAS_DRAFT_PARAM_FIELDS.items():
        unknown = set(fields) - valid_fields
        assert not unknown, f"CANVAS_DRAFT_PARAM_FIELDS[{mode}] 含未在 JobParams 声明的字段：{sorted(unknown)}"
        leaked = set(fields) & forbidden_paths
        assert not leaked, f"CANVAS_DRAFT_PARAM_FIELDS[{mode}] 泄露路径字段：{sorted(leaked)}"

    for kind, fields in gateway_tasks.ALLOWED_PARAMS_BY_KIND.items():
        unknown = set(fields) - valid_fields
        assert not unknown, f"gateway_tasks.ALLOWED_PARAMS_BY_KIND[{kind}] 含未声明字段：{sorted(unknown)}"
        leaked = set(fields) & forbidden_paths
        assert not leaked, f"gateway_tasks.ALLOWED_PARAMS_BY_KIND[{kind}] 泄露路径字段：{sorted(leaked)}"


def test_no_unapproved_0_0_0_0_binding_in_src():
    """主服务必须绑 127.0.0.1；0.0.0.0 仅允许出现在已批准的默认关闭局域网监听模块中。"""
    approved_exact_0000 = {
        "src/viewer_server/gateway_app.py",
        "src/viewer_server/collab_app.py",
    }
    violations: list[str] = []
    for path in sorted((REPO_ROOT / "src").rglob("*.py")):
        rel = path.relative_to(REPO_ROOT).as_posix()
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and node.value == "0.0.0.0":
                if rel not in approved_exact_0000:
                    violations.append(f"{rel}:{node.lineno}")
    assert not violations, f"发现未批准的 0.0.0.0 监听绑定：{violations}"

    server_src = _read("src/viewer_server/server.py")
    assert 'host="127.0.0.1"' in server_src
    assert '"--host", "127.0.0.1"' in server_src


def test_domestic_providers_configure_proxy_bypass_at_entrypoints():
    """主服务与 Job Runner 入口必须启用国内厂商直连 NO_PROXY，覆盖核心国产域名。"""
    assert "configure_proxy_bypass(" in _read("src/viewer_server/server.py")
    assert "configure_proxy_bypass(" in _read("src/character_workflow/lib/job_runner.py")
    required_hosts = {
        "openai-hk.com",
        "volces.com",
        "volcengineapi.com",
        "tokendance.space",
        "aliyuncs.com",
        "tu-zi.com",
        "evolink.ai",
        "modelscope.cn",
        "runninghub.cn",
        "deepseek.com",
        "moonshot.cn",
        "bigmodel.cn",
        "siliconflow.cn",
    }
    missing = required_hosts - set(net_env.DIRECT_HOST_SUFFIXES)
    assert not missing, f"net_env.DIRECT_HOST_SUFFIXES 遗漏国内直连域名：{sorted(missing)}"


def test_tailwind_v4_only_no_v3_configs():
    """前端使用 Tailwind v4，禁止引入 v3 tailwind.config.* 或 postcss.config.*。"""
    for folder in (REPO_ROOT, REPO_ROOT / "web"):
        for pattern in ("tailwind.config.*", "postcss.config.*"):
            matches = list(folder.glob(pattern))
            assert not matches, f"禁止 Tailwind v3 配置文件：{[m.name for m in matches]}"
    assert '@import "tailwindcss";' in _read("web/src/styles/tokens.css")


def test_canvas_image_default_params_matches_job_params_strict_config():
    """CanvasImageDefaultParams 必须保持 strict/forbid，且同名字段不得弱化 JobParams 数值边界。"""
    from annotated_types import Ge, Le

    assert schemas.CanvasImageDefaultParams.model_config.get("extra") == "forbid"
    assert schemas.CanvasImageDefaultParams.model_config.get("strict") is True

    job_fields = schemas.JobParams.model_fields
    for name, field in schemas.CanvasImageDefaultParams.model_fields.items():
        assert name in job_fields, f"CanvasImageDefaultParams.{name} 未在 JobParams 声明"
        job_meta = job_fields[name].metadata
        pref_meta = field.metadata
        job_ge = [m.ge for m in job_meta if isinstance(m, Ge)]
        job_le = [m.le for m in job_meta if isinstance(m, Le)]
        pref_ge = [m.ge for m in pref_meta if isinstance(m, Ge)]
        pref_le = [m.le for m in pref_meta if isinstance(m, Le)]
        if job_ge:
            assert pref_ge and pref_ge[0] >= job_ge[0], (
                f"CanvasImageDefaultParams.{name} 下界 {pref_ge} 弱于 JobParams {job_ge}"
            )
        if job_le:
            assert pref_le and pref_le[0] <= job_le[0], (
                f"CanvasImageDefaultParams.{name} 上界 {pref_le} 弱于 JobParams {job_le}"
            )


def test_chat_completions_image_payload_whitelists_protocol_keys_and_openrouter_rejected(
    monkeypatch, tmp_path: Path,
):
    """Tuzi /chat/completions 图像分支不得混入 Images API 专属字段，且 openai_image 拒收 openrouter。"""
    import pytest
    from character_workflow.lib import keys
    from character_workflow.lib.callers import openai_image

    payload = openai_image._chat_image_payload(
        prompt="hello", model="gpt-image-2.6-sunburst", size="1024x1024",
    )
    assert set(payload.keys()) == {"model", "messages", "stream"}

    or_key = keys.KeySpec(
        alias="or-guard",
        provider="openrouter",
        access_key="sk-test",
        base_url="https://openrouter.ai/api/v1",
        created_at="2026-12-09T00:00:00+00:00",
    )
    monkeypatch.setattr(keys, "find_by_alias", lambda alias: or_key if alias == "or-guard" else None)
    with pytest.raises(ValueError, match="expected openai/seedream/tokendance/custom"):
        openai_image.render(
            prompt="hello",
            model="openai/gpt-image-2.6-sunburst",
            alias="or-guard",
            output_dir=tmp_path,
        )


def test_no_broken_relative_markdown_links():
    """受追踪 Markdown 不得存在失效相对链接或指向 git-ignored 本地目录（.scratch/、docs/superpowers/）。"""
    import subprocess

    tracked = set(
        subprocess.check_output(["git", "ls-files"], cwd=REPO_ROOT, text=True).splitlines()
    )
    broken: list[str] = []
    link_pat = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
    for rel in sorted(f for f in tracked if f.endswith(".md")):
        if rel == ".github/public-repo/README.md":
            continue  # 公开仓库根目录模板，发布时与根目录 LICENSE 并列
        p = REPO_ROOT / rel
        if p.is_symlink() or not p.is_file():
            continue
        text = p.read_text(encoding="utf-8")
        for forbidden in (".scratch/", "docs/superpowers/"):
            if forbidden in text:
                broken.append(f"{rel}: 引用了未入库本地路径 {forbidden}")
        for match in link_pat.finditer(text):
            raw = match.group(1).strip().split()[0].split("#")[0]
            if not raw or raw.startswith(("http://", "https://", "mailto:", "file://", "#")):
                continue
            target = (p.parent / raw).resolve()
            try:
                target_rel = target.relative_to(REPO_ROOT.resolve()).as_posix()
            except ValueError:
                broken.append(f"{rel}: 链接越界仓库外 {raw}")
                continue
            if target_rel not in tracked and not target.exists():
                broken.append(f"{rel}: 死链 {raw} (解析为 {target_rel})")
    assert not broken, "发现失效文档链接或未入库本地路径引用：\n" + "\n".join(broken)


def test_executable_provider_presets_audited_for_balance_and_pricing():
    """每个可执行预置供应商必须显式完成余额查询与计价核查并登记在 PROVIDER_BILLING_AUDIT。

    新增供应商接入时，禁止跳过余额与计价检查；规则见 docs/agents/model-onboarding.md。
    """
    from character_workflow.lib.provider_balance import PROVIDER_BILLING_AUDIT

    ts = _read("web/src/pages/settings/providerPresets.ts")
    block = re.search(r"export const PROVIDER_PRESETS: ProviderPreset\[\] = \[(.*?)\n\];", ts, re.S)
    assert block is not None, "providerPresets.ts 缺少 PROVIDER_PRESETS"
    executable_ids: set[str] = set()
    for line in block.group(1).splitlines():
        m = re.match(r"  \{\s*id:\s*'([^']+)',\s*value:", line)
        if not m:
            continue
        if "executable: false" in line:
            continue
        executable_ids.add(m.group(1))
    assert executable_ids, "未能解析出可执行预置列表"

    audited = set(PROVIDER_BILLING_AUDIT)
    missing = sorted(executable_ids - audited)
    extra = sorted(audited - executable_ids)
    assert not missing, (
        "以下可执行供应商尚未完成余额与计价核查登记（请按 docs/agents/model-onboarding.md "
        f"接入余额探针/价目同步后登记到 provider_balance.PROVIDER_BILLING_AUDIT）：{missing}"
    )
    assert not extra, f"PROVIDER_BILLING_AUDIT 存在已移除或不可执行的预置条目：{extra}"

    valid_balance = {"supported", "upstream_unsupported", "not_applicable"}
    valid_pricing = {
        "synced", "static_table", "local_free", "subscription_free",
        "credit_quoted", "upstream_unsupported", "delegated",
    }
    for preset_id, meta in PROVIDER_BILLING_AUDIT.items():
        assert meta.get("balance") in valid_balance, f"{preset_id}: 非法 balance 状态 {meta.get('balance')!r}"
        assert meta.get("pricing") in valid_pricing, f"{preset_id}: 非法 pricing 状态 {meta.get('pricing')!r}"
        assert isinstance(meta.get("note"), str) and meta["note"].strip(), f"{preset_id}: 缺少核查说明 note"
