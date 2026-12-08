from ..errors import LOCATOR, TIMEOUT, WebBridgeError
from .media import MediaConversation


class Driver(MediaConversation):
    video_timeout = 1200

    def in_project(self, page):
        values = page.read_matches(self.site.rule("current_project"), "function(){return this.innerText.trim()}")
        return values == ["Cobrush"]

    def open_project(self, page):
        # Always enter through the catalog; another open project belongs to the user.
        page.goto(self.site.home_url)
        rule = self.site.rule
        page.locate(rule("project_list"))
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
        return values[0] if len(values) == 1 else None

    def single_output(self, page):
        try:
            if self.count(page) != "1":
                if not self.count(page):
                    raise WebBridgeError("web_output_count_unknown")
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
