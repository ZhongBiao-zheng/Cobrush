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


def _agnes_render(**kwargs):
    from .agnes_media import render
    return render(**kwargs)


IMAGE_ADAPTERS: dict[str, ImageAdapter] = {
    "agnes-image": ImageAdapter("agnes-image", "Agnes 图片", _agnes_render),
    "gemini-interactions": ImageAdapter("gemini-interactions", "Gemini Interactions", _gemini_render),
}
