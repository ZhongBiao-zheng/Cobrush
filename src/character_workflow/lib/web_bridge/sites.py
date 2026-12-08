"""Trusted, bundled site descriptions. Account records never supply selectors or endpoints."""
from __future__ import annotations

from functools import lru_cache
from importlib import import_module
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .errors import WebBridgeError

Kind = Literal["text", "image", "video"]


class Rule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: str | None = None
    name: str | None = None
    names: list[str] | None = None
    name_contains: str | None = None
    css: str | None = None
    placeholder: str | None = None
    label: str | None = None
    index: int = Field(default=0, ge=0)

    @model_validator(mode="after")
    def one_locator(self):
        if sum(bool(value) for value in (self.role, self.css, self.placeholder, self.label)) != 1:
            raise ValueError("定位规则需要一个定位条件")
        return self


class Marker(BaseModel):
    model_config = ConfigDict(extra="forbid")
    locator: str | None = None
    unless_locator: str | None = None
    detail: str | None = None
    url_part: str | None = None
    css: str | None = None
    text: str | None = None

    @model_validator(mode="after")
    def one_marker(self):
        if sum(bool(value) for value in (self.url_part, self.css, self.text, self.locator)) != 1:
            raise ValueError("网页状态规则需要一个匹配条件")
        return self


class SiteModel(BaseModel):
    id: str = Field(min_length=1)
    name: str
    modality: Kind
    input_modalities: list[Literal["text", "image", "video", "audio"]]
    max_n: int = Field(default=1, ge=1)
    min_refs: int = Field(default=0, ge=0)
    max_refs: int = Field(default=0, ge=0)
    price_label: str = "网页额度"


class Site(BaseModel):
    site: str = Field(pattern=r"^[a-z][a-z0-9_]{0,40}$")
    name: str
    home_url: str
    hosts: list[str]
    verified: bool = False
    capabilities: list[Kind]
    models: list[SiteModel]
    locators: dict[str, list[Rule]]
    optional_checks: list[str] = Field(default_factory=list)
    multiline: Literal["insert", "shift_enter"] = "insert"
    network: dict[str, str] = Field(default_factory=dict)
    region_error: Literal["web_region_login_required", "web_region_unavailable"] | None = None
    region_markers: list[Marker] = Field(default_factory=list)
    login_markers: list[Marker] = Field(default_factory=list)
    captcha_markers: list[Marker] = Field(default_factory=list)
    risk_markers: list[Marker] = Field(default_factory=list)

    def matches(self, url):
        parsed = urlsplit(url)
        return parsed.scheme in {"http", "https"} and parsed.hostname in self.hosts

    @model_validator(mode="after")
    def valid(self):
        if bool(self.region_markers) != bool(self.region_error):
            raise ValueError("地区限制条件需要对应的错误码")
        if not self.matches(self.home_url) or any(m.modality not in self.capabilities or m.min_refs > m.max_refs for m in self.models):
            raise ValueError("站点地址或支持能力与模型配置不匹配")
        if len({m.id for m in self.models}) != len(self.models):
            raise ValueError("站点内的模型 ID 重复")
        return self

    def rule(self, key):
        return [r.model_dump(exclude_none=True) for r in self.locators[key]]


@lru_cache
def catalog():
    root = Path(__file__).resolve().parents[2] / "data/web_sites"
    result = {}
    for path in sorted(root.glob("*.json")):
        site = Site.model_validate_json(path.read_text(encoding="utf-8"))
        if path.stem != site.site:
            raise ValueError("站点标识与文件名不符")
        result[site.site] = site
    return result


def list_sites(include_unverified=False):
    return [s for s in catalog().values() if include_unverified or s.verified]


def get_site(name):
    if name not in catalog():
        raise ValueError("未登记的网页站点")
    return catalog()[name]


def driver_for(site):
    return import_module(f"{__package__}.sites_impl.{site.site}").Driver(site)


def guard_for(site):
    import json
    def guard(page):
        urls = page.frame_urls()
        for code, markers in ((site.region_error, site.region_markers), ("web_captcha", site.captcha_markers), ("web_risk", site.risk_markers),
                              ("web_login_required", site.login_markers)):
            for marker in markers:
                if marker.unless_locator and page.exists(site.rule(marker.unless_locator)):
                    continue
                if ((marker.locator and page.exists(site.rule(marker.locator)))
                        or (marker.url_part and any(marker.url_part in u for u in urls))
                        or (marker.css and page.exists([{"css": marker.css}]))
                        or (marker.text and page.eval("document.body?.innerText.includes(" + json.dumps(marker.text) + ")"))):
                    raise WebBridgeError(code, marker.detail or "check")
        if not urls or not site.matches(urls[0]):
            raise WebBridgeError("web_login_required", "站点地址")
    return guard


def dismiss_optional_cookies(site, page):
    if "cookie" not in site.locators:
        return

    def safe_page():
        urls = page.frame_urls()
        if not urls or not site.matches(urls[0]):
            return False
        try:
            guard_for(site)(page)
        except WebBridgeError as error:
            # A consent banner can cover the site's own sign-in page.
            return error.code == "web_login_required"
        return True

    rule = site.rule("cookie")
    if safe_page() and page.exists(rule) and safe_page():
        page.click(rule)


class SiteDriver:
    """Site implementations provide chat/image/video only for their declared capabilities."""
    def __init__(self, site):
        self.site = site

    def self_check(self, page):
        page.goto(self.site.home_url)
        guard = guard_for(self.site)
        guard(page)
        rows = []
        for key in self.site.locators:
            guard(page)
            ok = page.exists(self.site.rule(key), visible=key != "upload")
            optional = key in self.site.optional_checks
            detail = "已找到" if ok else ("当前页面未显示" if optional else "未找到")
            rows.append({"step": key, "ok": ok or optional, "detail": detail})
        guard(page)
        return rows
