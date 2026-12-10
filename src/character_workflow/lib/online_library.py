"""Read-only upstream catalogs and the local, on-demand media cache."""
from __future__ import annotations

import hashlib
import json
import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import lru_cache
from urllib.parse import quote, urljoin, urlsplit

from character_workflow.lib import data_root
from character_workflow.lib.atomic_io import atomic_write_bytes, atomic_write_json, read_text_with_retry
from character_workflow.lib.canvas_projects import _sniff_media_mime
from character_workflow.lib.file_lock import file_lock

POSE = "ai-pose-gallery-zh"
SWARA = "open-swara"
POSE_REPO = f"anhao/{POSE}"
SWARA_REPO = f"jaymunshi/{SWARA}"
HF_PATH = f"datasets/{SWARA_REPO}/resolve/main"
HOSTS = {
    "cdn.jsdelivr.net", "raw.githubusercontent.com", "charadb-2fi.pages.dev",
    "ai-costume-anime-gallery.pages.dev", "huggingface.co", "hf-mirror.com",
}
HOST_SUFFIXES = (".hf.co", ".huggingface.co", ".hf-mirror.com")
SOURCES = (
    dict(id=POSE, name="AI Pose Gallery 中文版", url=f"https://github.com/{POSE_REPO}",
         license="代码 MIT；上游图片版权归原作者，仅限非商用参考", categories=["character", "costume", "pose"]),
    dict(id=SWARA, name="Open Swara 开源人声库", url=f"https://github.com/{SWARA_REPO}",
         license="CC-BY-SA 4.0（可商用，需署名）", categories=["voice"]),
)
COSTUMES = {
    "costume-zh.json": ("gia", "写实穿搭"),
    "costume-shisei-zh.json": ("shisei", "中国历代"),
    "costume-gia-anime-zh.json": ("gia-anime", "二次元穿搭"),
    "costume-anime-zh.json": ("charadb", "CharaDB 二次元"),
}
ANGLES = ("正面", "斜侧", "侧面", "俯视", "仰视")
ANGLE_ORDER = {angle: index for index, angle in enumerate(ANGLES)}
LANGUAGES = {
    "zh": "中文", "en": "英语", "ja": "日语", "ko": "韩语", "de": "德语", "fr": "法语",
    "es": "西班牙语", "ru": "俄语", "pt": "葡萄牙语", "it": "意大利语", "nl": "荷兰语",
    "vi": "越南语", "pl": "波兰语", "ar": "阿拉伯语", "hi": "印地语", "th": "泰语",
}
PRIORITY_LANGUAGES = ("zh", "en", "ja", "ko")
IMAGE_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif"}
MIB = 1024 * 1024


class UpstreamError(Exception):
    pass


def _root():
    return data_root.runtime_dir() / "online-library"


def _lock(name):
    return file_lock(data_root.runtime_dir() / "locks" / "online-library" / (name + ".lock"))


def _allowed(url):
    try:
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.username is not None or parsed.password is not None:
            return False
        authority = parsed.netloc.lower().removesuffix(":443")
        return authority in HOSTS or any(authority.endswith(suffix) for suffix in HOST_SUFFIXES)
    except ValueError:
        return False


def _fetch(url, limit):
    import httpx

    # Follow each hop explicitly. No request is sent before checking its destination.
    try:
        with httpx.Client(timeout=25, follow_redirects=False) as client:
            for _ in range(6):
                if not _allowed(url):
                    raise UpstreamError("上游地址不在允许范围内")
                with client.stream("GET", url, headers={"Accept-Encoding": "identity"}) as response:
                    if response.has_redirect_location:
                        url = urljoin(url, response.headers["location"])
                        continue
                    response.raise_for_status()
                    body = bytearray()
                    for chunk in response.iter_bytes(64 * 1024):
                        if len(body) + len(chunk) > limit:
                            raise UpstreamError("上游文件过大")
                        body.extend(chunk)
                    return bytes(body)
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as exc:
        raise UpstreamError("上游请求失败") from exc
    raise UpstreamError("上游重定向过多")


def _first_valid(urls, limit, decode):
    last = "没有可用的上游地址"
    for url in urls:
        try:
            return decode(_fetch(url, limit))
        except (UpstreamError, ValueError, KeyError, TypeError, AttributeError) as exc:
            last = str(exc)
    raise UpstreamError(last)


def _repo_urls(repo, path):
    return [f"https://cdn.jsdelivr.net/gh/{repo}@main/{path}",
            f"https://raw.githubusercontent.com/{repo}/main/{path}"]


def _image_urls(path):
    if not path:
        return []
    if urlsplit(path).scheme or path.startswith("//"):
        return [path] if _allowed(path) else []
    return _repo_urls(POSE_REPO, path.lstrip("/"))


def _image(raw, filename):
    sub = raw.get("分类", "")
    thumb = _image_urls(raw.get("缩略图"))
    original = _image_urls(raw.get("原图"))
    source = SOURCES[0]
    extra = {}
    if filename == "portrait-zh.json":
        category = "character"
        title, sub, hair = raw["标题"], raw["分区"], raw["发长"]
        subtitle = f"{sub} · {hair}"
        tags = [sub, hair, raw.get("发型名称")]
        extra = dict(hair_length=hair, width=raw.get("宽"), height=raw.get("高"), bytes=raw.get("字节数"))
    elif filename == "pose-zh.json":
        category = "pose"
        system, code, angle = raw["体系"], raw["姿势编号"], raw["角度"]
        title, subtitle = f"{raw['姿势名称']} · {angle}", f"{system} · {sub}"
        tags = [system, sub, angle]
        extra = dict(pose_system=system, pose_code=code, pose_angle=angle,
                     pose_group_id=f"{system}::{code}", pose_group_title=raw["姿势名称"])
    else:
        category = "costume"
        costume_source, label = COSTUMES[filename]
        title, subtitle = raw["服装名称"], f"{label} · {sub}"
        tags = raw.get("标签") or []
        preview = _image_urls(raw.get("预览图"))
        external_original = (raw.get("原图") or "").startswith("https://")
        original = original + preview if external_original else preview + original
        extra = dict(costume_source=costume_source)
    return dict(id=f"{category}:{raw['id']}", provider=POSE, category=category, media_kind="image",
                title=title, subtitle=subtitle, subcategory=sub, tags=list(dict.fromkeys(filter(None, tags))),
                source_label=raw.get("来源") or source["name"], source_url=raw.get("来源地址") or source["url"],
                thumb_urls=thumb, content_urls=list(dict.fromkeys(original)), search_text=raw.get("检索", ""),
                **extra)


def _voice(raw):
    voice_id, code, name = raw["voice_id"], raw["language_code"], raw["language"]
    label = LANGUAGES.get(code.lower(), name.title())
    gender, voice_type = raw.get("gender", "unknown"), raw.get("type", "native")
    gender_label = {"male": "男声", "female": "女声", "unknown": "未知"}.get(gender, gender)
    type_label = {"native": "原生", "english_accent": "英语口音"}.get(voice_type, voice_type)
    number = voice_id.replace("-", "_").rsplit("_", 1)[-1]
    tags = [label, name, code, gender, voice_type]
    path = raw["file"].lstrip("/")
    return dict(id=f"voice:{voice_id}", provider=SWARA, category="voice", media_kind="audio",
                title=f"{label} · {gender_label} {number}", subtitle=f"{label} · {gender_label} · {type_label}",
                subcategory=label, language=name, language_code=code, language_label=label,
                gender=gender, voice_type=voice_type, duration_seconds=raw.get("duration_seconds"),
                sample_rate=raw.get("sample_rate"), tags=tags, source_label=SOURCES[1]["name"],
                source_url=SOURCES[1]["url"], search_text=" ".join([voice_id, *tags, gender_label, type_label]),
                thumb_urls=[], content_urls=[f"https://{host}/{HF_PATH}/{path}"
                                             for host in ("huggingface.co", "hf-mirror.com")])


def _load_images(filename):
    def decode(body):
        rows = json.loads(body)
        if isinstance(rows, dict):
            rows = rows["items"]
        if not isinstance(rows, list):
            raise ValueError("图片目录格式不正确")
        return [_image(row, filename) for row in rows]
    return _first_valid(_repo_urls(POSE_REPO, "data/" + filename), 64 * MIB, decode)


def _load_voices():
    def decode(body):
        rows = json.loads(body)["voices"]
        if not isinstance(rows, list):
            raise ValueError("音色目录格式不正确")
        return [_voice(row) for row in rows]
    urls = _repo_urls(SWARA_REPO, "catalog.json") + [f"https://huggingface.co/{HF_PATH}/catalog.json"]
    return _first_valid(urls, 64 * MIB, decode)


def sync():
    items = []
    warnings = []
    try:
        with ThreadPoolExecutor(max_workers=3) as pool:
            for rows in pool.map(_load_images, ["portrait-zh.json", "pose-zh.json", *COSTUMES]):
                items.extend(rows)
    except UpstreamError as exc:
        items.clear()
        warnings.append(f"{POSE}: {exc}")
    try:
        items.extend(_load_voices())
    except UpstreamError as exc:
        warnings.append(f"{SWARA}: {exc}")
    if len(warnings) == len(SOURCES):
        raise UpstreamError("；".join(warnings))
    catalog = dict(synced_at=datetime.now(timezone.utc).isoformat(), items={i["id"]: i for i in items})
    with _lock("catalog"):
        atomic_write_json(_root() / "catalog.json", catalog)
    return {**status(catalog), "warnings": warnings}


@lru_cache(maxsize=1)
def _read_snapshot(path, version):
    return json.loads(read_text_with_retry(path))


def catalog():
    path = _root() / "catalog.json"
    with _lock("catalog"):
        try:
            stat = path.stat()
        except FileNotFoundError:
            return {"synced_at": None, "items": {}}
        return _read_snapshot(path, (stat.st_ino, stat.st_size, stat.st_mtime_ns))


def _safe_name(item_id):
    return hashlib.sha256(item_id.encode()).hexdigest()


def _cached_sizes():
    sizes = {}
    for source in SOURCES:
        directory = _root() / "files" / source["id"]
        if not directory.is_dir():
            continue
        with os.scandir(directory) as entries:
            for entry in entries:
                stem, suffix = os.path.splitext(entry.name)
                if suffix in (*IMAGE_EXT.values(), ".wav") and entry.is_file(follow_symlinks=False):
                    sizes[stem] = entry.stat(follow_symlinks=False).st_size
    return sizes


def status(snapshot=None):
    snapshot = catalog() if snapshot is None else snapshot
    rows = list(snapshot["items"].values())
    category_counts = Counter(r["category"] for r in rows)
    counts = {c: category_counts[c] for s in SOURCES for c in s["categories"]}
    counts["all"] = len(rows)
    facets = {}
    for category, fields in [
        ("character", {"subcategories": "subcategory", "hair_lengths": "hair_length"}),
        ("costume", {"subcategories": "subcategory"}),
        ("pose", {"subcategories": "subcategory", "systems": "pose_system"}),
        ("voice", {"genders": "gender", "types": "voice_type"}),
    ]:
        subset = [r for r in rows if r["category"] == category]
        for plural, field in fields.items():
            facets[f"{category}_{plural}"] = sorted({r[field] for r in subset if r[field]})
    present_costume_sources = {r["costume_source"] for r in rows if r["category"] == "costume" and r.get("costume_source")}
    facets["costume_sources"] = [
        {"id": source_id, "label": label}
        for source_id, label in COSTUMES.values()
        if source_id in present_costume_sources
    ]
    angles = {r["pose_angle"] for r in rows if r["category"] == "pose"}
    facets["pose_angles"] = [a for a in ANGLES if a in angles]
    languages = {}
    for r in rows:
        if r["category"] == "voice":
            code = r["language_code"]
            lang = languages.setdefault(code, dict(code=code, name=r["language"], label=r["language_label"], count=0))
            lang["count"] += 1

    def language_order(lang):
        code = lang["code"]
        rank = PRIORITY_LANGUAGES.index(code) if code in PRIORITY_LANGUAGES else len(PRIORITY_LANGUAGES)
        return rank, -lang["count"], code

    facets["voice_languages"] = sorted(languages.values(), key=language_order)
    sizes = _cached_sizes()
    sources = [{**s, "count": sum(counts[c] for c in s["categories"])} for s in SOURCES]
    return dict(synced=snapshot["synced_at"] is not None, synced_at=snapshot["synced_at"],
                counts=counts, sources=sources, facets=facets,
                downloaded_count=len(sizes), downloaded_bytes=sum(sizes.values()))


def _public(item, size):
    base = "/api/online-library/items/" + quote(item["id"], safe="")
    return {**{k: v for k, v in item.items() if k not in {"thumb_urls", "content_urls", "search_text"}},
            "downloaded": size is not None, "cached_bytes": size, "content_url": base + "/content",
            "thumb_url": base + "/thumb" if item["media_kind"] == "image" else None}


def items(category, q, subcategory, subfilter, angle, group_poses, language, gender,
          voice_type, downloaded_only, offset, limit):
    sizes = _cached_sizes()
    words = q.casefold().split()
    filters = dict(subcategory=subcategory, pose_angle=angle, language_code=language, gender=gender,
                   voice_type=voice_type)
    if category != "all":
        filters["category"] = category
    filters = {k: v for k, v in filters.items() if v}
    matched = []
    for item in catalog()["items"].values():
        if any(item.get(k) != v for k, v in filters.items()):
            continue
        if subfilter and subfilter not in (
            item.get("hair_length"), item.get("costume_source"), item.get("pose_system"),
        ):
            continue
        size = sizes.get(_safe_name(item["id"])) if sizes else None
        if downloaded_only and size is None:
            continue
        if words:
            fields = ("id", "title", "subtitle", "subcategory", "pose_code", "costume_source",
                      "source_label", "search_text")
            text = " ".join([*(str(item.get(k) or "") for k in fields), *item["tags"]]).casefold()
            if not all(word in text for word in words):
                continue
        matched.append((item, size))
    grouped = category == "pose" and group_poses
    groups, page = [], []
    if grouped:
        by_group = {}
        for item, size in matched:
            by_group.setdefault(item["pose_group_id"], []).append((item, size))
        total = len(by_group)
        for variants in list(by_group.values())[offset:offset + limit]:
            variants.sort(key=lambda v: ANGLE_ORDER.get(v[0]["pose_angle"], len(ANGLES)))
            public = [_public(item, size) for item, size in variants]
            cover = public[0]
            groups.append(dict(group_id=cover["pose_group_id"], title=cover["pose_group_title"],
                               subcategory=cover["subcategory"], pose_system=cover["pose_system"],
                               pose_code=cover["pose_code"], cover_item=cover, variants=public))
    else:
        total = len(matched)
        page = [_public(item, size) for item, size in matched[offset:offset + limit]]
    return dict(total=total, offset=offset, limit=limit, has_more=offset + limit < total,
                grouped=grouped, items=page, groups=groups)


def cache_media(item, thumb=False):
    kind = "thumbs" if thumb else "files"
    digest = _safe_name(item["id"])
    base = _root() / kind / item["provider"] / digest
    audio = item["media_kind"] == "audio"

    def decode(body):
        if audio:
            if len(body) >= 44 and body[:4] == b"RIFF" and body[8:12] == b"WAVE":
                return body, ".wav"
            raise UpstreamError("上游文件不是 WAV 音频")
        ext = IMAGE_EXT.get(_sniff_media_mime(body))
        if not ext:
            raise UpstreamError("上游文件不是支持的图片")
        return body, ext

    with _lock(f"{kind}-{digest}"):
        for suffix in ((".wav",) if audio else IMAGE_EXT.values()):
            path = base.with_suffix(suffix)
            if path.is_file():
                return path, True
        urls = item["thumb_urls" if thumb else "content_urls"]
        body, suffix = _first_valid(urls, (50 if audio else 30) * MIB, decode)
        path = base.with_suffix(suffix)
        atomic_write_bytes(path, body)
        return path, False
