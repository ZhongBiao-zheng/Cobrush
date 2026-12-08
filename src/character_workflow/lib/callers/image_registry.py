"""Image protocol adapters. Register lazy render functions to defer provider imports."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass


class PartialImageBatch(Exception):
    """Earlier requests in a serial batch already produced files."""

    def __init__(self, paths: list[str], reason: str):
        super().__init__(reason)
        self.paths = paths


@dataclass(frozen=True)
class ImageAdapter:
    protocol: str
    label: str
    render: Callable[..., list[str]]


def _gemini_render(**kwargs):
    from .gemini_interactions import render
    return render(**kwargs)


def _xai_render(**kwargs):
    from .xai_media import render
    return render(**kwargs)


def _minimax_render(**kwargs):
    from .minimax_h3 import render
    return render(**kwargs)


def _dashscope_render(**kwargs):
    from .dashscope_image import render
    return render(**kwargs)


def _agnes_render(**kwargs):
    from .agnes_media import render
    return render(**kwargs)


def _modelscope_render(**kwargs):
    from .modelscope import render
    return render(**kwargs)


def _web_render(**kwargs):
    from .web_account import render
    return render(**kwargs)


def _pippit_render(**kwargs):
    from .pippit_media import render
    return render(**kwargs)


def _runninghub_render(**kwargs):
    from .runninghub import render
    return render(**kwargs)


IMAGE_ADAPTERS: dict[str, ImageAdapter] = {
    "xai-image": ImageAdapter("xai-image", "xAI 图片", _xai_render),
    "minimax-image": ImageAdapter("minimax-image", "MiniMax H3 图片", _minimax_render),
    "dashscope-image": ImageAdapter("dashscope-image", "阿里云百炼", _dashscope_render),
    "agnes-image": ImageAdapter("agnes-image", "Agnes 图片", _agnes_render),
    "modelscope-image": ImageAdapter("modelscope-image", "ModelScope 图片", _modelscope_render),
    "web_account": ImageAdapter("web_account", "网页账号", _web_render),
    "pippit_cli": ImageAdapter("pippit_cli", "小云雀 CLI", _pippit_render),
    "runninghub-workflow": ImageAdapter("runninghub-workflow", "RunningHub 工作流", _runninghub_render),
    "runninghub-app": ImageAdapter("runninghub-app", "RunningHub AI 应用", _runninghub_render),
    "gemini-interactions": ImageAdapter("gemini-interactions", "Gemini Interactions", _gemini_render),
}
