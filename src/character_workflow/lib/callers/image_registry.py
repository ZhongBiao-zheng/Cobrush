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


def _runninghub_render(**kwargs):
    from .runninghub import render
    return render(**kwargs)


IMAGE_ADAPTERS: dict[str, ImageAdapter] = {
    "runninghub-workflow": ImageAdapter("runninghub-workflow", "RunningHub 工作流", _runninghub_render),
    "runninghub-app": ImageAdapter("runninghub-app", "RunningHub AI 应用", _runninghub_render),
    "gemini-interactions": ImageAdapter("gemini-interactions", "Gemini Interactions", _gemini_render),
}
