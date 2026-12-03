"""New API 站点的公开接口（不带密钥、不跟随重定向），只在模型列表识别为 New API 时读。

- `/api/status`：站点名与版本，用于「自动」接口的显示和新建供应商的默认名称。
- `/api/pricing`：管理员给每个模型打的标签，用来给名称规则认不出的模型补分类。
  标签是各站自填的，只认第一个标签、只认下面词表里的词；拿不到或认不出就当没有。
- `/api/midjourney/actions`：有 MJ 入口模型时查询站点是否提供 v1 Imagine。
任何失败都不影响模型列表本身。
"""
from __future__ import annotations

from urllib.parse import urlsplit

STATUS_TIMEOUT = 10
# 定价表较大（实测 0.9–1.2 MB，gzip 后约 160 KB），读超时比 status 宽一些。
PRICING_TIMEOUT = (5, 15)

# 第一个标签 → 分类。实测词汇：贞贞工坊用 video / image / audio / llm / 3d，Tuzi 用 文本 / 生图 / 视频 / 音频。
_TAG_CATEGORIES = {
    "llm": "text", "text": "text", "chat": "text", "文本": "text", "对话": "text",
    "image": "image", "生图": "image", "图像": "image", "图片": "image", "图像生成": "image",
    "video": "video", "视频": "video", "视频生成": "video",
    "audio": "audio", "music": "audio", "音频": "audio", "音乐": "audio",
    "3d": "excluded", "embedding": "excluded", "embeddings": "excluded", "向量": "excluded",
    "rerank": "excluded",
}


def _get_data(base_url: str, path: str, timeout) -> object:
    import requests

    parts = urlsplit(base_url)
    try:
        resp = requests.get(f"{parts.scheme}://{parts.netloc}{path}", timeout=timeout,
                            allow_redirects=False)
        return resp.json().get("data") if resp.status_code == 200 else None
    except (requests.RequestException, ValueError, AttributeError):
        return None


def site_status(base_url: str) -> tuple[str | None, str | None]:
    """(显示用的「站点名 版本」, 站点名)；拿不到都是 None（OpenAI-HK 回 404，2026-11-20 免费探针）。"""
    data = _get_data(base_url, "/api/status", STATUS_TIMEOUT)
    if not isinstance(data, dict):
        return None, None
    name = str(data.get("system_name") or "").strip()[:80]
    version = str(data.get("version") or "").strip()
    label = " ".join(part for part in (name, version) if part)[:80]
    return label or None, name or None


def supports_mj_v1(base_url: str) -> bool:
    rows = _get_data(base_url, "/api/midjourney/actions", STATUS_TIMEOUT)
    return isinstance(rows, list) and any(
        isinstance(row, dict) and row.get("billing_sku") == "midjourney-imagine" for row in rows
    )


def pricing_categories(base_url: str) -> dict[str, str]:
    """模型 id → 分类（text / image / video / audio / excluded），只含标签认得出的模型。"""
    rows = _get_data(base_url, "/api/pricing", PRICING_TIMEOUT)
    if not isinstance(rows, list):
        return {}
    out: dict[str, str] = {}
    for row in rows:
        if not isinstance(row, dict) or not row.get("model_name"):
            continue
        first = str(row.get("tags") or "").split(",", 1)[0].strip().lower()
        if category := _TAG_CATEGORIES.get(first):
            out[str(row["model_name"])] = category
    return out
