"""Stable codes for the browser bridge. Never attach a command payload to an error."""
TIMEOUT = "web_timeout"
DISCONNECTED = "web_disconnected"
CDP_ERROR = "web_cdp_error"
CANCELED = "web_canceled"
NO_BROWSER = "web_no_browser"
PROFILE_IN_USE = "web_profile_in_use"
LOCATOR = "web_locator"
INPUT_MISMATCH = "web_input_mismatch"


class WebBridgeError(RuntimeError):
    def __init__(self, code: str, step: str | None = None, message: str | None = None):
        self.code = code
        self.step = step
        super().__init__(message or code)
