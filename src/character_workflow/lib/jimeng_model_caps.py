"""Display names from the official CLI guide §3.1–3.2. IDs always come from model ls."""
import json
from pathlib import Path

from .keys import find_by_alias

TABLE = json.loads((Path(__file__).resolve().parents[1] / "data/jimeng_model_caps.json").read_text("utf-8"))
IMAGE_RATIOS = ["1:1", "3:4", "16:9", "4:3", "9:16", "2:3", "3:2", "21:9"]
VIDEO_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]


def caps_for(alias, model, kind):
    key = find_by_alias(alias)
    spec = next((m for m in key.models if m.id == model and m.modality == kind), None) if key else None
    if not key or not key.enabled or key.provider != "jimeng_cli" or not spec or kind not in TABLE:
        raise ValueError("即梦 CLI 模型不可用，请刷新模型列表")
    row = TABLE[kind].get(spec.name)
    return {"known": row is not None, "resolutions": ["2K" if kind == "image" else "720p"],
            "ratios": (IMAGE_RATIOS if row else ["1:1"]) if kind == "image" else VIDEO_RATIOS,
            "min_count": 1, "max_count": 4 if kind == "image" else 1,
            "min_duration": 5, "max_duration": 5, "max_frames": 2, "multimodal": True, **(row or {})}
