from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic

from ..errors import LOCATOR, TIMEOUT, WebBridgeError
from .conversation import Conversation


class MediaConversation(Conversation):
    image_limit = 1
    video_timeout = 900
    project_history = False

    def start(self, page, kind, refs):
        self.new_chat(page)
        # A slow navigation must never turn a previous answer into the new result.
        def empty_conversation():
            replies = page.read_matches(self.site.rule("assistant_message"), """function() {
                return Boolean(this.innerText.trim() || this.querySelector('img,video'));
            }""")
            return not any(replies)
        page.wait_until(empty_conversation, timeout=15)
        if kind != "text":
            entry = kind + "_entry"
            if not self.optional_click(page, entry):
                if "tools" in self.site.locators:
                    page.click(self.site.rule("tools"))
                page.click(self.site.rule(entry))
        self.attach_refs(page, refs)

    def attach_refs(self, page, refs):
        if not refs:
            return
        self.optional_click(page, "attach")
        page.upload([Path(ref) for ref in refs], input_rule=self.site.rule("upload"))
        try:
            page.wait_until(lambda: len(page.read_matches(self.site.rule("upload_ready"),
                            "function(){return true}")) >= len(refs), timeout=30)
        except WebBridgeError as error:
            if error.code == TIMEOUT:
                raise WebBridgeError(LOCATOR, "upload_ready") from None
            raise

    def media_urls(self, page, kind, *, all_groups=False):
        selector = ", ".join(r.css for r in self.site.locators["result_" + kind] if r.css)
        groups = page.read_matches(self.site.rule("assistant_message"), """function(selector, kind) {
            const items = Array.from(this.querySelectorAll(selector)).filter(el =>
                el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
            const ready = items.every(el => {
                const src = el.currentSrc || el.src;
                if (!src || el.closest('[aria-busy=true], [data-placeholder=true]') ||
                    /placeholder|blurred-preview/i.test(src) || getComputedStyle(el).filter.includes('blur(')) return false;
                return kind === 'image' ? el.complete && el.naturalWidth > 0 : el.readyState >= 2;
            });
            return ready ? items.map(el => el.currentSrc || el.src) : [];
        }""", selector, kind)
        if all_groups:
            return [url for group in groups for url in group]
        return groups[-1] if groups else []

    def before_send(self, page):
        pass

    def generate(self, page, prompt, refs, cancel, kind):
        self.start(page, kind, refs)
        self.fill_prompt(page, prompt)
        deadline = monotonic() + (self.video_timeout if kind == "video" else 180)
        part = self.site.network.get("text_stream") if kind == "text" else None
        existing = set(self.media_urls(page, kind, all_groups=True)) if kind != "text" else set()
        with page.capture(part) if part else nullcontext() as capture:
            self.before_send(page)
            page.click_send(self.site.rule("send"))
            previous, changed = None, monotonic()

            def completed():
                nonlocal previous, changed
                if self.optional_click(page, "choose_first"):
                    previous = None
                    return False
                if page.exists(self.site.rule("stop")):
                    return False
                if capture and capture.error:
                    raise capture.error
                if capture and capture.response and not capture.finished:
                    return False
                value = self.answer(page) if kind == "text" else [
                    url for url in self.media_urls(page, kind, all_groups=self.project_history) if url not in existing]
                if value != previous:
                    previous, changed = value, monotonic()
                if value and monotonic() - changed >= .6:
                    return value
                return False

            result = page.wait_until(completed, timeout=deadline - monotonic(), cancel=cancel)
        if kind == "text":
            return result
        urls = result[:self.image_limit] if kind == "image" else result[:1]
        with TemporaryDirectory() as folder:
            files = [page.download(url, Path(folder), timeout=deadline - monotonic(), cancel=cancel).read_bytes()
                     for url in urls]
        return files if kind == "image" else files[0]

    def chat(self, page, prompt, images, cancel):
        return self.generate(page, prompt, images, cancel, "text")

    def image(self, page, prompt, refs, cancel):
        return self.generate(page, prompt, refs, cancel, "image")
