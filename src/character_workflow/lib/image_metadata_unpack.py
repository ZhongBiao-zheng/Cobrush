"""Extract a small, redacted generation recipe from an uploaded image."""
from __future__ import annotations

import io
import json
import math
import re

from character_workflow.lib.schemas import redact_canvas_agent_private_text


# Text imported from a recipe can contain JSON credentials, inline image data, or a token
# adjacent to Chinese text.
_SECRET_KEY = (r"(?:api[_ -]?key|access[_ -]?(?:key|token)|token|password|secret|"
               r"[\w-]+_(?:key|token|secret|password))")
_EMBEDDED_SECRET = re.compile(
    r'(?<![a-z0-9_])(?:sk|rk|pk)-[a-z0-9_-]{12,}'
    r'|data:[a-z0-9.+-]+/[a-z0-9.+-]+;base64,[a-z0-9+/=]+'
    rf'|"(?P<key>{_SECRET_KEY})"'
    r'\s*:\s*"(?:[^"\\]|\\.)*"',
    re.IGNORECASE | re.ASCII,
)


def redact_recipe_text(value: str) -> str:
    value = _EMBEDDED_SECRET.sub(
        lambda m: f'"{m["key"]}":"[已隐藏]"' if m["key"] else " [已隐藏]", value)
    return redact_canvas_agent_private_text(value)


def _object(value):
    if isinstance(value, (str, bytes)) and len(value) <= 4 * 1024 * 1024:
        try:
            value = json.loads(value)
        except (ValueError, RecursionError):
            return {}
    return value if isinstance(value, dict) else {}


def _text(value):
    if isinstance(value, str) and value.strip():
        return redact_recipe_text(value.strip()).encode("utf-8", "replace").decode()


def _recipe(source, prompt=None, negative=None, model=None, params=None):
    title = {"cobrush": "Cobrush 配方", "comfyui": "ComfyUI 配方", "a1111": "生成参数"}[source]
    prompt, negative, model = map(_text, (prompt, negative, model))
    clean = {}
    for key, value in (params or {}).items():
        if not isinstance(key, str) or not isinstance(value, (str, int, float, bool)):
            continue
        if isinstance(value, float) and not math.isfinite(value):
            continue
        # A bare credential in a structured key/value pair lacks its label during redaction.
        if re.fullmatch(_SECRET_KEY, key, flags=re.IGNORECASE):
            value = "[已隐藏]"
        elif isinstance(value, str):
            value = _text(value)
            if value is None:
                continue
        clean[_text(key) or "参数"] = value
    if not (prompt or negative or model or clean):
        return None
    fields = dict(prompt=prompt, negative_prompt=negative, model=model, params=clean)
    raw = json.dumps({k: v for k, v in fields.items() if v}, ensure_ascii=False,
                     separators=(",", ":"))
    summary = " · ".join(" ".join(v.split()) for v in (model, prompt) if v) or title
    return dict(source=source, title=title, summary=summary[:200], raw_text=raw[:8000], **fields)


_SETTINGS = re.compile(r"^Steps:\s*", re.MULTILINE | re.IGNORECASE)
_FIELDS = re.compile(r"(?:^|,\s*)([\w -]+):\s*")


def _a1111(text):
    if not isinstance(text, str) or not (start := _SETTINGS.search(text)):
        return None
    prompts = re.split(r"^Negative prompt:\s*", text[:start.start()], maxsplit=1,
                       flags=re.MULTILINE | re.IGNORECASE)
    tail = text[start.start():].strip()
    matches = list(_FIELDS.finditer(tail))
    params = {}
    for index, match in enumerate(matches):
        key = match[1].lower().replace("cfg scale", "cfg").replace(" ", "_")
        end = matches[index + 1].start() if index + 1 < len(matches) else len(tail)
        value = tail[match.end():end].strip()
        if key in {"steps", "seed", "cfg"}:
            try:
                value = float(value) if key == "cfg" else int(value)
            except ValueError:
                pass
        params[key] = value
    return _recipe("a1111", prompts[0], prompts[1] if len(prompts) > 1 else None,
                   params.pop("model", None), params)


# Convert the visual editor's ordered widgets and link IDs to API-style named inputs.
_WIDGETS = {
    "CLIPTextEncode": ("text",),
    "CheckpointLoaderSimple": ("ckpt_name",),
    "UNETLoader": ("unet_name",),
    "EmptyLatentImage": ("width", "height", "batch_size"),
    "EmptySD3LatentImage": ("width", "height", "batch_size"),
    "KSampler": ("seed", "control_after_generate", "steps", "cfg", "sampler_name",
                 "scheduler", "denoise"),
    "KSamplerAdvanced": ("add_noise", "noise_seed", "control_after_generate", "steps", "cfg",
                         "sampler_name", "scheduler", "start_at_step", "end_at_step"),
}


def _workflow_nodes(graph):
    rows = graph.get("nodes")
    if not isinstance(rows, list):
        return {str(k): n for k, n in graph.items() if isinstance(n, dict)
                and isinstance(n.get("class_type"), str) and isinstance(n.get("inputs"), dict)}
    links = {link[0]: link[1:3] for link in graph.get("links") or []
             if isinstance(link, list) and len(link) >= 3 and isinstance(link[0], (int, str))}
    nodes = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(kind := row.get("type"), str):
            continue
        widgets = row.get("widgets_values") or []
        names = _WIDGETS.get(kind, ("text",) if "prompt" in kind.lower() else ())
        inputs = dict(zip(names, widgets)) if isinstance(widgets, list) else _object(widgets).copy()
        for port in row.get("inputs") or []:
            if (isinstance(port, dict) and isinstance(port.get("name"), str)
                    and isinstance(port.get("link"), (int, str)) and port["link"] in links):
                inputs[port["name"]] = links[port["link"]]
        nodes[str(row.get("id"))] = dict(class_type=kind, inputs=inputs, _meta=row)
    return nodes


def _upstream(nodes, links):
    """Walk linked nodes once, even with reroutes, shared inputs or a cyclic editor graph."""
    pending, seen = list(links), set()
    while pending:
        entry = pending.pop()
        if not isinstance(entry, list) or not entry or not isinstance(entry[0], (str, int)):
            continue
        key = str(entry[0])
        if key in seen or key not in nodes:
            continue
        seen.add(key)
        yield nodes[key]
        inputs = nodes[key]["inputs"]
        pending.extend(reversed([v for v in inputs.values() if isinstance(v, list)]))


_TEXT_INPUTS = {"text", "text_g", "text_l", "prompt", "string", "value"}


def _comfy(nodes):
    prompts, fallback, params = {}, {}, {}
    model = None
    # Prefer inputs wired to the sampler over disconnected editor experiments.
    sampler = next((n for n in nodes.values() if "sampler" in n["class_type"].lower()
                    and "latent_image" in n["inputs"]), None)
    ordered = [sampler, *_upstream(nodes, sampler["inputs"].values())] if sampler else []
    for node in [*ordered, *nodes.values()]:
        kind, inputs = node["class_type"].lower(), node["inputs"]
        if "sampler" in kind or "guider" in kind:
            for side in ("positive", "negative"):
                if side not in prompts and side in inputs:
                    texts = [v for parent in _upstream(nodes, [inputs[side]])
                             for k, v in parent["inputs"].items()
                             if k in _TEXT_INPUTS and isinstance(v, str)]
                    if texts:
                        prompts[side] = "\n".join(dict.fromkeys(texts))
            for key in ("steps", "cfg", "seed", "noise_seed", "sampler_name",
                        "scheduler", "denoise"):
                if isinstance(value := inputs.get(key), (str, int, float)):
                    name = {"noise_seed": "seed", "sampler_name": "sampler"}.get(key, key)
                    params.setdefault(name, value)
        if "latent" in kind and "width" in inputs and "height" in inputs:
            width, height = inputs["width"], inputs["height"]
            if isinstance(width, int) and isinstance(height, int):
                params.setdefault("size", f"{width}x{height}")
        for key in ("ckpt_name", "unet_name"):
            if isinstance(inputs.get(key), str):
                model = model or inputs[key]
        if "textencode" in kind or "prompt" in kind:
            label = str(_object(node.get("_meta")).get("title", "")).lower() + kind
            side = "negative" if "negative" in label or "负面" in label else "positive"
            for key, value in inputs.items():
                if key in _TEXT_INPUTS and isinstance(value, str):
                    fallback.setdefault(side, value)
    return _recipe("comfyui", prompts.get("positive") or fallback.get("positive"),
                   prompts.get("negative") or fallback.get("negative"), model, params)


def _comment(value):
    if isinstance(value, bytes):
        if value.startswith(b"UNICODE\0"):
            body = value[8:]
            encoding = "utf-16" if body.startswith((b"\xfe\xff", b"\xff\xfe")) else "utf-16-be"
            return body.decode(encoding, "replace").strip("\0")
        return value.removeprefix(b"ASCII\0\0\0").decode("utf-8", "replace").strip("\0")
    return value


_COBRUSH_KEYS = ("cobrush", "cobrush_recipe", "atelier_recipe")
_RECIPE_KEYS = (*_COBRUSH_KEYS, "prompt", "workflow", "parameters")


def extract_image_metadata(data: bytes) -> dict | None:
    from PIL import Image

    try:
        with Image.open(io.BytesIO(data), formats=("PNG", "WEBP", "JPEG")) as image:
            if image.width * image.height > 40_000_000:
                return None
            info = image.info.copy()
            fmt = image.format
            if fmt in {"JPEG", "WEBP"}:
                exif = image.getexif()
                comment = (exif.get_ifd(0x8769).get(0x9286) or exif.get(0x9286)
                           or exif.get(0x010E) or info.get("comment"))
                comment = _comment(comment)
                info.update(_object(comment))
                info.setdefault("parameters", comment)
                if comment:
                    image.load()  # JPEG and WebP verify() alone does not check the pixel stream.
            image.verify()
        # Pillow exposes text after IDAT only on load. Avoid decoding ordinary, untagged PNGs.
        if (fmt == "PNG" and not any(key in info for key in _RECIPE_KEYS)
                and any(marker in data for marker in (b"tEXt", b"zTXt", b"iTXt"))):
            with Image.open(io.BytesIO(data), formats=("PNG",)) as image:
                info.update(image.text)
        for key in _COBRUSH_KEYS:
            row = _object(info.get(key))
            params = {k: row[k] for k in ("seed", "steps", "cfg", "sampler", "size") if k in row}
            params.update(_object(row.get("params")))
            if result := _recipe("cobrush", row.get("prompt"), row.get("negative_prompt"),
                                 row.get("model"), params):
                return result
        # Prefer the execution graph. Editor widgets also work for workflow-only exports.
        for key in ("prompt", "workflow"):
            if result := _comfy(_workflow_nodes(_object(info.get(key)))):
                return result
        return _a1111(info.get("parameters"))
    except Exception:
        # Pillow plugins and third-party metadata can fail independently of the image upload.
        return None
