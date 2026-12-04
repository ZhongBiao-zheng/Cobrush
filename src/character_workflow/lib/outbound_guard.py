"""检查供应商结果与站点图标的下载地址。

结果地址来自第三方响应，不可信：只允许 http(s)、公网地址；按已校验的 IP 建连防 DNS 重绑定；
重定向逐跳重查；不带任何鉴权头。例外两种：
- 与供应商 base_url 同源（本机推理服务 / 自建网关会把结果放在自己身上）；
- 走用户配置的代理，或 Clash 等 TUN 模式的 Fake-IP（198.18.0.0/15 与 mihomo 默认的
  fdfe:dcba:9876::/64，仅 https）——这两种情况
  本机拿不到真实 IP，只能交给代理 / TUN，否则开着代理的用户所有境外结果都下不来。
"""
from __future__ import annotations

import http.client
import ipaddress
import socket
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from urllib.parse import SplitResult, urljoin, urlsplit, urlunsplit

import requests
import urllib3

# Clash / mihomo 的 Fake-IP 段：开 IPv6 时同一域名会同时解析出 v4、v6 两个假地址。
FAKE_IP_NETWORKS = (ipaddress.ip_network("198.18.0.0/15"), ipaddress.ip_network("fdfe:dcba:9876::/64"))


def is_fake_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return any(ip.version == network.version and ip in network for network in FAKE_IP_NETWORKS)

_LOCAL_NAMES = ("localhost",)
_LOCAL_SUFFIXES = (".localhost", ".local", ".internal")
_MAX_REDIRECTS = 3
_HEADERS = {"User-Agent": "Mozilla/5.0", "Accept": "*/*"}

Origin = tuple[str, str, int]


class OutboundError(RuntimeError):
    pass


class OutboundBlocked(OutboundError):
    """目标是本机、私网、链路本地等不允许访问的地址。"""


class OutboundTooLarge(OutboundError):
    """响应超过调用方给的体积上限。"""


class OutboundTimeout(OutboundError):
    """超过调用方给的总时限。"""


def _mb(limit: int) -> str:
    return f"{limit / (1024 * 1024):g}"


def _ip_literal(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        try:
            # libc 还接受 2130706433、0x7f.1 这类缩写 / 十进制 / 十六进制 IPv4 写法。
            ip = ipaddress.ip_address(socket.inet_aton(host))
        except OSError:
            return None
    # ::ffff:169.254.169.254 这类 IPv4 映射地址按它映射的 IPv4 判。
    mapped = getattr(ip, "ipv4_mapped", None)
    return mapped or ip


def origin(parts: SplitResult) -> Origin:
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return (parts.scheme, (parts.hostname or "").lower().rstrip("."), port)


def _split(url: str) -> SplitResult:
    try:
        parts = urlsplit(url)
        parts.port  # noqa: B018 —— 非法端口在这里抛 ValueError
    except ValueError:
        raise OutboundError("地址无效") from None
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise OutboundError("只支持 http / https 地址")
    if parts.username or parts.password or "%" in parts.hostname:
        raise OutboundError("地址里不能带账号密码")
    return parts


def _public_hostname(parts: SplitResult) -> str:
    host = parts.hostname.lower().rstrip(".")
    ip = _ip_literal(host)
    if host in _LOCAL_NAMES or host.endswith(_LOCAL_SUFFIXES):
        raise OutboundBlocked("结果地址不能指向本机或私有网络")
    if ip is not None and (not ip.is_global or ip.is_multicast):
        raise OutboundBlocked("结果地址不能指向本机或私有网络")
    try:
        return host.encode("idna").decode("ascii")
    except UnicodeError:
        # 空标签（a..b）、超长标签：这个地址不可用，不能让 UnicodeError 冒成 500。
        raise OutboundError("地址无效") from None


class _PinnedTLSAdapter(requests.adapters.HTTPAdapter):
    """连到校验过的 IP，同时按原域名做证书校验与 SNI。"""

    def __init__(self, hostname: str):
        self.hostname = hostname
        super().__init__(max_retries=0)

    def init_poolmanager(self, connections, maxsize, block=False, **pool_kwargs):
        super().init_poolmanager(connections, maxsize, block, server_hostname=self.hostname,
                                 assert_hostname=self.hostname, **pool_kwargs)


@contextmanager
def _open_public(url: str, parts: SplitResult, timeout,
                 https_when_proxied: bool = False,
                 headers: dict[str, str] | None = None) -> Iterator[requests.Response]:
    hostname = _public_hostname(parts)
    sent = {**_HEADERS, **(headers or {})}
    proxies = requests.utils.get_environ_proxies(url)
    with requests.Session() as session:
        # 一律不读环境凭据：trust_env 会把 ~/.netrc 里的账号密码附到结果地址上。
        session.trust_env = False
        if proxies.get(parts.scheme) or proxies.get("all"):
            if https_when_proxied and parts.scheme != "https":
                # 走代理时本机看不到真实 IP：由第三方内容决定的地址只放行 https（证书按域名校验）。
                raise OutboundError("经代理时只允许 https 地址")
            # 走用户配置的代理：域名由代理解析，本机拿不到真实 IP，不做 IP 固定。
            # 代理显式传入，仍不读 netrc；字面量私网 IP 与本机域名在上面已拦下。
            with session.get(url, headers=sent, timeout=timeout, stream=True,
                             allow_redirects=False, proxies=proxies) as response:
                yield response
            return
        port = origin(parts)[2]
        try:
            answers = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
        except OSError:
            raise requests.ConnectionError(f"结果地址域名无法解析：{hostname}") from None
        addresses = list(dict.fromkeys(ipaddress.ip_address(a[4][0]) for a in answers))
        public = all(ip.is_global and not ip.is_multicast for ip in addresses)
        fake = parts.scheme == "https" and all(
            (ip.is_global and not ip.is_multicast) or is_fake_ip(ip) for ip in addresses)
        if not addresses or not (public or fake):
            raise OutboundBlocked("结果地址不能指向本机或私有网络")
        if not public:
            # Fake-IP 由 TUN 接管，本机看不到真实目标；只放行 https（证书仍按域名校验）。
            with session.get(url, headers=sent, timeout=timeout, stream=True,
                             allow_redirects=False) as response:
                yield response
            return
        address = str(addresses[0])
        netloc = f"[{address}]:{port}" if ":" in address else f"{address}:{port}"
        pinned = urlunsplit((parts.scheme, netloc, parts.path or "/", parts.query, ""))
        if parts.scheme == "https":
            session.mount("https://", _PinnedTLSAdapter(hostname))
        with session.get(pinned, headers={**sent, "Host": parts.netloc}, timeout=timeout,
                         stream=True, allow_redirects=False) as response:
            yield response


@contextmanager
def _open(url: str, trusted: Origin | None, timeout) -> Iterator[requests.Response]:
    parts = _split(url)
    if trusted is not None and origin(parts) == trusted:
        with requests.get(url, headers=_HEADERS, timeout=timeout, stream=True,
                          allow_redirects=False) as response:
            yield response
        return
    with _open_public(url, parts, timeout) as response:
        yield response


def _read_limited(response: requests.Response, max_bytes: int) -> bytes:
    declared = response.headers.get("Content-Length", "")
    if declared.isdigit() and int(declared) > max_bytes:
        raise OutboundTooLarge(f"响应超过 {_mb(max_bytes)} MB 上限")
    total = 0
    chunks: list[bytes] = []
    for chunk in response.iter_content(chunk_size=64 * 1024):
        if not chunk:
            continue
        total += len(chunk)
        if total > max_bytes:
            raise OutboundTooLarge(f"响应超过 {_mb(max_bytes)} MB 上限")
        chunks.append(chunk)
    return b"".join(chunks)


def fetch(url: str, *, max_bytes: int, trusted: Origin | None = None,
          response_headers: dict[str, str] | None = None,
          timeout: tuple[float, float] = (30.0, 180.0)) -> bytes:
    current = url
    for _ in range(_MAX_REDIRECTS + 1):
        with _open(current, trusted, timeout) as response:
            if 300 <= response.status_code < 400 and response.headers.get("Location"):
                current = urljoin(current, response.headers["Location"])
                continue
            if response.status_code >= 400:
                raise OutboundError(f"下载失败：HTTP {response.status_code}")
            if response_headers is not None:
                response_headers["content-type"] = response.headers.get("Content-Type", "")
            return _read_limited(response, max_bytes)
    raise OutboundError("重定向次数过多")


@dataclass(frozen=True)
class Fetched:
    content: bytes
    content_type: str
    url: str  # 跟完重定向后的最终地址：页面里的相对路径按它解析
    truncated: bool


def _remaining(deadline: float) -> float:
    left = deadline - time.monotonic()
    if left <= 0:
        raise OutboundTimeout("连接超时")
    return left


def _read_until(response: requests.Response, max_bytes: int, deadline: float,
                truncate: bool) -> tuple[bytes, bool]:
    """逐块读响应体，每块都核对总时限：上游慢速滴流时请求也会在时限到达时结束。

    read1 有数据就返回，不像 iter_content 要攒满一块，才能在滴流时回到这里检查时限。
    请求带了 Accept-Encoding: identity；仍回压缩内容时不解压（解压没有输出时 read1 会一直读，回不到时限检查）。"""
    encoding = response.headers.get("Content-Encoding", "").strip().lower()
    if encoding not in ("", "identity"):
        raise OutboundError("响应经过压缩")
    declared = response.headers.get("Content-Length", "")
    if not truncate and declared.isdigit() and int(declared) > max_bytes:
        raise OutboundTooLarge(f"响应超过 {_mb(max_bytes)} MB 上限")
    chunks: list[bytes] = []
    total = 0
    while True:
        _remaining(deadline)
        chunk = response.raw.read1(64 * 1024, decode_content=False)
        if not chunk:
            return b"".join(chunks), False
        chunks.append(chunk)
        total += len(chunk)
        if total > max_bytes:
            if not truncate:
                raise OutboundTooLarge(f"响应超过 {_mb(max_bytes)} MB 上限")
            return b"".join(chunks)[:max_bytes], True


def fetch_bounded(url: str, *, max_bytes: int, deadline: float, truncate: bool = False,
                  third_party: bool = False) -> Fetched:
    """抓一个不可信地址：只放行公网，每次重定向重新检查，整个过程（含读响应体）受 deadline 约束。

    - truncate：超过 max_bytes 时读到上限为止（页面只要 head），否则抛 OutboundTooLarge。
    - third_party：地址来自第三方内容（页面里解析出的链接）。走代理时，这类地址与所有重定向目标
      只放行 https；用户亲手填的首个地址允许 http 或 https。
    """
    try:
        return _fetch_bounded(url, max_bytes, deadline, truncate, third_party)
    except OutboundError:
        raise
    except ValueError:  # 畸形的 Location（如非法 IPv6 字面量）
        raise OutboundError("地址无效") from None
    except (urllib3.exceptions.HTTPError, requests.RequestException, http.client.HTTPException, OSError):
        # read1 直接读 urllib3，读超时、半途断开、坏的分块都不经 requests 包装：一律按连接失败。
        raise OutboundError("连接失败") from None


def _fetch_bounded(url: str, max_bytes: int, deadline: float, truncate: bool,
                   third_party: bool) -> Fetched:
    current = url
    for hop in range(_MAX_REDIRECTS + 1):
        left = min(5.0, _remaining(deadline))
        parts = _split(current)
        with _open_public(current, parts, (left, left), https_when_proxied=third_party or hop > 0,
                          headers={"Accept-Encoding": "identity"}) as response:
            if 300 <= response.status_code < 400 and response.headers.get("Location"):
                current = urljoin(current, response.headers["Location"])
                continue
            if response.status_code >= 400:
                raise OutboundError(f"下载失败：HTTP {response.status_code}")
            body, truncated = _read_until(response, max_bytes, deadline, truncate)
            return Fetched(body, response.headers.get("Content-Type", ""), current, truncated)
    raise OutboundError("重定向次数过多")
