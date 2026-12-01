"""即梦 AI 智能超清（req_key `jimeng_i2i_seed3_tilesr_cvtob`）的常量与判据。

不依赖其他业务模块：keys、计价、画布与 caller 都从这里取，避免循环导入。
接口契约见 docs/api-contract.md「智能超清」。
"""
from __future__ import annotations

SMART_UPSCALE_MODEL_ID = "jimeng_i2i_seed3_tilesr_cvtob"
# API Key 鉴权的入口（火山「使用 API Key 调用说明」）；AK/SK 签名的 visual.volcengineapi.com 不用。
SMART_UPSCALE_BASE_URL = "https://openapi.cv.volces.com"
SMART_UPSCALE_HOST = "openapi.cv.volces.com"

SMART_UPSCALE_TARGETS: tuple[str, ...] = ("4K", "8K")
SMART_UPSCALE_LONG_EDGES: dict[str, int] = {"4K": 4096, "8K": 8192}
SMART_UPSCALE_DEFAULT_DETAIL = 50

# 输入限制：JPEG / PNG，≤ 4.7MB，≤ 4096×4096，宽高比 1:3 – 3:1。
SMART_UPSCALE_MAX_INPUT_BYTES = 4_700_000
SMART_UPSCALE_MAX_INPUT_EDGE = 4096
SMART_UPSCALE_MAX_ASPECT = 3


def is_smart_upscale_model(model_id: str | None) -> bool:
    """能力按模型判：这个模型只做智能超清，不进任何生成模型列表。"""
    return (model_id or "").strip().lower() == SMART_UPSCALE_MODEL_ID


def aspect_supported(width: int, height: int) -> bool:
    return min(width, height) > 0 and max(width, height) <= SMART_UPSCALE_MAX_ASPECT * min(width, height)
