from .media import MediaConversation


class Driver(MediaConversation):
    image_limit = None
    video_timeout = 600

    def video(self, page, prompt, refs, cancel):
        return self.generate(page, prompt, refs, cancel, "video")
