from time import monotonic

from ..errors import WebBridgeError, LOCATOR
from ..sites import SiteDriver


class Conversation(SiteDriver):
    def optional_click(self, page, key):
        if key in self.site.locators and page.exists(self.site.rule(key)):
            page.click(self.site.rule(key))
            return True
        return False

    def new_chat(self, page):
        self.optional_click(page, "cookie")
        if not self.optional_click(page, "new_chat"):
            page.goto(self.site.home_url)
            self.optional_click(page, "cookie")

    def answer(self, page, omit=""):
        # Read the rendered answer while excluding a separate reasoning subtree.
        values = page.read_matches(self.site.rule("assistant_message"), """function(omit) {
            if (!omit || !this.querySelector(omit)) return this.innerText.trim();
            const walk = el => [...el.childNodes].map(child => {
                if (child.nodeType === 3) return child.textContent;
                if (child.nodeType !== 1 || child.matches(omit) || !child.getClientRects().length) return '';
                return child.tagName === 'BR' ? '\\n' : walk(child) + (getComputedStyle(child).display === 'block' ? '\\n' : '');
            }).join('');
            return walk(this).trim();
        }""", omit)
        return values[-1] if values else ""

    def fill_prompt(self, page, prompt):
        page.fill(self.site.rule("prompt"), prompt, multiline=self.site.multiline)

    def stream_answer(self, page, prompt, cancel, *, timeout, omit=""):
        self.fill_prompt(page, prompt)
        deadline = monotonic() + timeout
        with page.capture(self.site.network["text_stream"]) as capture:
            page.click_send(self.site.rule("send"))
            capture.wait_finished(timeout=deadline - monotonic(), cancel=cancel)
        return page.wait_until(lambda: not page.exists(self.site.rule("stop")) and self.answer(page, omit),
                               timeout=deadline - monotonic(), cancel=cancel)

    def toggle(self, page, key, enabled):
        rule = self.site.rule(key)
        def state():
            for attribute in ("aria-pressed", "aria-checked"):
                value = page.attr_of(rule, attribute)
                if value in ("true", "false"):
                    return value == "true"
            raise WebBridgeError(LOCATOR, key)
        if state() != enabled:
            page.click(rule)
            page.wait_until(lambda: state() == enabled, timeout=5)
