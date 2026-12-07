"""Image protocol adapters. Register lazy render functions to defer provider imports."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True)
class ImageAdapter:
    protocol: str
    label: str
    render: Callable[..., list[str]]


IMAGE_ADAPTERS: dict[str, ImageAdapter] = {}
