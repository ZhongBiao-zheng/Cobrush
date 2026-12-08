"""Identity and process scope shared by quoting, generation and device authorization."""
import os
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Edition:
    id: str
    label: str
    profile: str | None
    direct_hosts: tuple[str, ...]
    canvas_file: str

    @property
    def install_dir(self):
        if self.id == "cn":
            return None
        if os.name == "nt":
            return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local") / "Cobrush/dreamina-intl/bin"
        return Path.home() / ".local/share/cobrush/dreamina-intl/bin"


CN = Edition("cn", "即梦 CLI", None, ("jimeng.jianying.com", ".jianying.com", ".vlabstatic.com"), "jimeng-cli.json")
INTL = Edition("intl", "Dreamina 海外 CLI", "cobrush-intl", (), "dreamina-intl-cli.json")
current = ContextVar("jimeng_edition", default=CN)


def from_id(value):
    return INTL if value == "intl" else CN


def edition_of(key):
    return from_id(getattr(key, "cli_edition", None))


def localize(text):
    return text.replace("即梦", "Dreamina") if current.get() == INTL else text


@contextmanager
def using(edition):
    token = current.set(edition)
    try:
        yield
    except (ValueError, TimeoutError) as error:
        if edition == INTL and error.args and isinstance(error.args[0], str):
            error.args = (localize(error.args[0]), *error.args[1:])
        raise
    finally:
        current.reset(token)
