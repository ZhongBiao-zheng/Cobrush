from .media import MediaConversation


class Driver(MediaConversation):
    image_limit = None

    def video(self, page, prompt, refs, cancel):
        return self.generate(page, prompt, refs, cancel, "video")
