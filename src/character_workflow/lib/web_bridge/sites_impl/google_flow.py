from ..errors import LOCATOR, TIMEOUT, WebBridgeError
from .media import MediaConversation


class Driver(MediaConversation):
    video_timeout = 1200
    project_history = True

    def in_project(self, page):
        values = page.read_matches(self.site.rule("current_project"), "function(){return this.innerText.trim()}")
        return values == ["Cobrush"]

    def open_project(self, page):
        # Always enter through the catalog; another open project belongs to the user.
        page.goto(self.site.home_url)
        rule = self.site.rule
        page.locate(rule("project_list"))
        page.wait_until(lambda: page.attr_of(rule("project_list"), "aria-busy") != "true", timeout=15)
        rows = page.read_matches(rule("project"), "function(){return true}")
        if len(rows) > 1:
            raise WebBridgeError(LOCATOR, "project")
        if rows:
            page.click(rule("project"))
        else:
            page.click(rule("new_project"))
            page.fill(rule("project_name"), "Cobrush")
            page.click(rule("create_project"))
        page.wait_until(lambda: self.in_project(page), timeout=15)

    def count(self, page):
        values = page.read_matches(self.site.rule("count"), """function() {
            if (this instanceof HTMLSelectElement) return this.value;
            return this.getAttribute('aria-valuenow') || this.dataset.value || this.innerText.trim();
        }""")
        if len(values) == 1 and isinstance(values[0], str) and values[0].isascii() and values[0].isdecimal():
            return values[0]
        return None

    def single_output(self, page):
        try:
            count = self.count(page)
            if count is None:
                raise WebBridgeError("web_output_count_unknown")
            if count != "1":
                rule = self.site.rule("count")
                if page.read_matches(rule, "function(){return this.tagName}") == ["SELECT"]:
                    page.select_value(rule, "1")
                else:
                    page.click(rule)
                    page.click(self.site.rule("one"), timeout=3)
                page.wait_until(lambda: self.count(page) == "1", timeout=3)
            if self.count(page) != "1":
                raise WebBridgeError("web_output_count_unknown")
        except WebBridgeError as error:
            if error.code in (TIMEOUT, LOCATOR):
                raise WebBridgeError("web_output_count_unknown") from None
            raise

    def start(self, page, kind, refs):
        self.open_project(page)
        page.click(self.site.rule(kind + "_entry"))
        if page.exists(self.site.rule("upload_ready")):
            raise WebBridgeError(LOCATOR, "已有参考图")
        self.attach_refs(page, refs)

    def before_send(self, page):
        if not self.in_project(page):
            raise WebBridgeError(LOCATOR, "project")
        self.single_output(page)

    def video(self, page, prompt, refs, cancel):
        return self.generate(page, prompt, refs, cancel, "video")
