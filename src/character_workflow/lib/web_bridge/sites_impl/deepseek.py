from .conversation import Conversation


class Driver(Conversation):
    def chat(self, page, prompt, images, cancel):
        self.new_chat(page)
        self.toggle(page, "think_toggle", self.model.id == "web-deepseek-think")
        self.toggle(page, "search_toggle", False)
        omit = ", ".join(rule.css for rule in self.site.locators["think_block"] if rule.css)
        return self.stream_answer(page, prompt, cancel, timeout=300, omit=omit)
