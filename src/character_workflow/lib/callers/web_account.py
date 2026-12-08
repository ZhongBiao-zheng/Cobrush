"""Generate through a single owned page lease per submission."""
from pathlib import Path
from threading import Event
from time import monotonic

from .. import keys
from ..project_reference_assets import sniff_media_mime
from ..web_bridge import accounts, sites
from ..web_bridge.errors import CANCELED, WebBridgeError


class Cancellation:
    def __init__(self, check):
        self.is_set = check or (lambda: False)
        self.timer = Event()

    def wait(self, seconds):
        end = monotonic() + seconds
        while not self.is_set():
            remaining = end - monotonic()
            if remaining <= 0:
                return False
            self.timer.wait(min(remaining, .1))
        return True


class DriverPage:
    """Check the current page before and after every driver action."""
    def __init__(self, page, sent):
        self.page = page
        self.sent = sent

    def click_send(self, rule):
        self.page.guard()
        self.page.click(rule)
        self.sent()
        self.page.guard()

    def wait_until(self, predicate, *, timeout, cancel=None):
        return self.page.wait_until(predicate, timeout=timeout, cancel=cancel, guard=self.page.guard)

    def __getattr__(self, name):
        operation = getattr(self.page, name)
        def guarded(*args, **kw):
            self.page.guard()
            result = operation(*args, **kw)
            self.page.guard()
            return result
        return guarded


def _generate(kind, *, alias, model, prompt, params=None, n=1, should_cancel=None,
              output_dir=None, on_params_changed=None, **_):
    key = keys.find_by_alias(alias)
    if not key or not key.enabled or key.provider != "web_account":
        raise ValueError("网页账号不可用")
    site = sites.get_site(key.web_site)
    spec = next((m for m in site.models if m.id == model and m.modality == kind), None)
    if not spec:
        raise ValueError("网页账号没有这个模型")
    if not 1 <= n <= spec.max_n:
        raise ValueError(f"当前网页模型一次最多生成 {spec.max_n} 个候选")
    options = params if params is not None else {}
    refs = options.get("reference_images") or []
    if (not spec.min_refs <= len(refs) <= spec.max_refs or options.get("reference_audios")
            or options.get("reference_videos") or (refs and "image" not in spec.input_modalities)):
        raise ValueError("参考素材与网页模型的输入要求不符")
    options["web_site"] = site.site
    def changed():
        if on_params_changed:
            on_params_changed()
    changed()
    def sent():
        options["web_sent"] = True
        changed()
    cancel = Cancellation(should_cancel)
    results = []
    driver = sites.driver_for(site)
    driver.model = spec
    for _index in range(n):
        with accounts.visit(site, cancel) as raw:
            raw.guard()
            page = DriverPage(raw, sent)
            action = getattr(driver, "chat" if kind == "text" else kind)
            body = action(page, prompt, refs, cancel)
            if cancel.is_set():
                raise WebBridgeError(CANCELED)
            raw.guard()
            if kind == "text":
                results.append(body)
                continue
            for item in body if kind == "image" else [body]:
                mime = sniff_media_mime(item)
                if not mime or not mime.startswith(kind + "/"):
                    raise ValueError("网页返回的文件格式无效")
                ext = {"jpeg": "jpg", "quicktime": "mov"}.get(mime.split("/")[1], mime.split("/")[1])
                path = Path(output_dir) / f"web-{len(results) + 1}.{ext}"
                path.write_bytes(item)
                results.append(str(path))
    return results


def generate(**kw):
    return _generate("text", **kw)


def render(**kw):
    return _generate("image", **kw)


def render_video(**kw):
    return _generate("video", **kw)
