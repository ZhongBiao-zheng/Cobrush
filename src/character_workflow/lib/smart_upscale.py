"""即梦 AI 智能超清（req_key `jimeng_i2i_seed3_tilesr_cvtob`）的常量与判据。

不依赖其他业务模块：keys、计价、画布与 caller 都从这里取，避免循环导入。
接口契约见 docs/api-contract.md「智能超清」。
"""
from __future__ import annotations

SMART_UPSCALE_MODEL_ID = "jimeng_i2i_seed3_tilesr_cvtob"
# 火山视觉 OpenAPI，AK/SK 签名（Region cn-north-1、Service cv）。密钥存在 keys.json 的 `jimeng`，不是供应商。
SMART_UPSCALE_HOST = "visual.volcengineapi.com"
SMART_UPSCALE_BASE_URL = f"https://{SMART_UPSCALE_HOST}"
# 智能超清任务记在这个固定名字下（用量页、任务列表按它显示）；它不对应任何供应商 KEY。
SMART_UPSCALE_ALIAS = "即梦智能超清"

SMART_UPSCALE_TARGETS: tuple[str, ...] = ("4K", "8K")
SMART_UPSCALE_LONG_EDGES: dict[str, int] = {"4K": 4096, "8K": 8192}
SMART_UPSCALE_DEFAULT_DETAIL = 50

# 输入限制：JPEG / PNG，≤ 4.7MB，≤ 4096×4096，宽高比 1:3 – 3:1。
SMART_UPSCALE_MAX_INPUT_BYTES = 4_700_000
SMART_UPSCALE_MAX_INPUT_EDGE = 4096
SMART_UPSCALE_MAX_ASPECT = 3


def is_smart_upscale_model(model_id: str | None) -> bool:
    """智能超清任务按模型 id 路由到即梦 caller（不经过供应商 KEY）。"""
    return (model_id or "").strip().lower() == SMART_UPSCALE_MODEL_ID


def aspect_supported(width: int, height: int) -> bool:
    return min(width, height) > 0 and max(width, height) <= SMART_UPSCALE_MAX_ASPECT * min(width, height)
