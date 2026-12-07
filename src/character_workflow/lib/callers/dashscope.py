"""Native DashScope synchronous generation, shared by image and speech."""
from __future__ import annotations

from urllib.parse import urlsplit

from .. import keys
from .task_submission import SubmissionUnconfirmed, submit_task


SPEECH_MODELS = {"qwen-audio-3.1-tts-flash", "qwen-audio-3.1-tts-plus",
                 "cosyvoice-v3.5-flash", "cosyvoice-v3.5-plus"}
REGIONAL_HOSTS = {"dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com"}


def api_root(base_url: str) -> str:
    parts = urlsplit(base_url)
    if (parts.scheme not in {"https", "http"} or not parts.hostname or parts.username
            or parts.password or parts.query or parts.fragment
            or parts.path.rstrip("/") not in {"", "/api/v1", "/compatible-mode/v1"}):
        raise ValueError("百炼地址应为站点根地址、/api/v1 或 /compatible-mode/v1")
    return f"{parts.scheme}://{parts.netloc}"


def generate(alias, endpoint, body, noun, timeout, on_submission=None):
    key = keys.find_by_alias(alias)
    if key is None or not key.base_url or not key.access_key:
        raise ValueError("请先配置百炼地址和密钥")
    return submit_task(
        url=f"{api_root(key.base_url)}/api/v1/services/{endpoint}",
        headers={"Authorization": f"Bearer {key.access_key}"}, body=body,
        attempt=1, on_submission=on_submission, rejected=ValueError,
        unconfirmed=SubmissionUnconfirmed, noun=noun, timeout=timeout, allow_redirects=False,
        reject_message=lambda data, status: f"百炼拒绝{noun}请求（HTTP {status}）",
    )
