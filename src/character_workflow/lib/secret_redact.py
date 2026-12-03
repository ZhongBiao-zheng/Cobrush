"""分镜插件在展示模型输出前使用的密钥遮罩。"""
import re

REDACTED = "<redacted>"

_PLACEHOLDER = re.compile(r"^(?:[<{$\[]|your|xxx|\*)|\.\.\.$", re.IGNORECASE)
_ALL_CAPS = re.compile(r"^[A-Z][A-Z0-9_]*$")  # YOUR_API_KEY 这类示例名
_PREFIXED = re.compile(
    r"\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|"
    r"gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|"
    r"AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|atg_[A-Za-z0-9_-]{20,})")
_BEARER = re.compile(r"(\bBearer\s+)([^\s\"'`,;]+)", re.IGNORECASE)
_AUTH_HEADER = re.compile(r"(\bAuthorization\s*:\s*+)(?!Bearer\b)([^\r\n\"'`]+)", re.IGNORECASE)
_KEY_VALUE = re.compile(
    r"(\b(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|access[_-]?token|token|secret)"
    r"[\"']?\s*[=:]\s*[\"']?)([^\s\"'&,;}]+)", re.IGNORECASE)
_LONG = re.compile(r"[A-Za-z0-9+/=_-]{32,}")


def _keep(value: str) -> bool:
    """示例占位（$API_KEY、<token>、YOUR_KEY、{{key}}）不算密钥，原样保留便于模型理解写法。"""
    return (len(value) < 8 or bool(_PLACEHOLDER.search(value)) or bool(_ALL_CAPS.match(value))
            or value == REDACTED)


def redact_secrets(text: str) -> tuple[str, int, bool]:
    """返回 (遮罩后文本, 替换次数, 是否还有疑似长串)。只替换有明确密钥特征的值。"""
    count = 0

    def sub_value(match: re.Match) -> str:
        nonlocal count
        if _keep(match.group(2).strip()):
            return match.group(0)
        count += 1
        return match.group(1) + REDACTED

    def sub_whole(_match: re.Match) -> str:
        nonlocal count
        count += 1
        return REDACTED

    text = _PREFIXED.sub(sub_whole, text)
    for pattern in (_BEARER, _AUTH_HEADER, _KEY_VALUE):
        text = pattern.sub(sub_value, text)
    return text, count, bool(_LONG.search(text))
