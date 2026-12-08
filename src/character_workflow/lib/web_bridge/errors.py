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

RESTARTED = "服务重启，结果未知，请到网站查看"
SENT_CANCELED = "已取消，网站可能已经开始生成"


def friendly(error):
    if error.code == "web_login_required" and error.step == "google_login_refused":
        return "需要登录：Google 拒绝了此浏览器登录"
    if error.code in {LOCATOR, INPUT_MISMATCH}:
        return f"页面结构变了（{error.step or '定位'}），请在设置里运行自检"
    return {
        "web_login_required": "需要登录：在设置里打开窗口登录",
        "web_captcha": "网站要求验证：在设置里打开窗口处理",
        "web_region_login_required": "当前地区需登录后使用",
        "web_output_count_unknown": "无法确认生成数量，已停止",
        "web_region_unavailable": "当前地区无法使用该网站",
        "web_risk": "网站提示操作受限，已停止",
        NO_BROWSER: "需要安装 Chrome 或 Edge",
        PROFILE_IN_USE: "这个网站的浏览器窗口被占用，请关闭后重试",
        CANCELED: "已取消",
        TIMEOUT: "等待网页响应超时",
        DISCONNECTED: "浏览器连接已断开",
    }.get(error.code, "浏览器操作失败，请在设置里运行自检")
