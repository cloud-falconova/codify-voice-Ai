"""SSRF-safe outbound HTTP client.

Every connection is checked at connect time, after DNS resolution, so DNS rebinding cannot swap
a public name for an internal address between validation and use: the socket is opened to the
exact address that passed the check, while TLS still verifies the certificate for the hostname.

Rules: https only (http only when explicitly allowed for local development), no credentials in
URLs, no redirects, only globally routable unicast addresses (no loopback, private, link-local,
CGNAT, multicast, reserved, IPv4-mapped/compatible tricks, or cloud metadata endpoints), bounded
timeouts and response sizes.
"""

from __future__ import annotations

import ipaddress
import socket
import ssl
from collections.abc import Iterable
from typing import Any
from urllib.parse import urlsplit

import httpcore
import httpx

from codify_core.errors import DomainError

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
MAX_RESPONSE_BYTES = 1_048_576


class EgressBlockedError(DomainError):
    status = 400
    code = "egress_blocked"

    def __init__(self, reason: str) -> None:
        super().__init__("That address is not allowed.", fields={"url": reason})


def is_public(ip: IPAddress) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        mapped = ip.ipv4_mapped or ip.sixtofour or (ip.teredo[1] if ip.teredo else None)
        if mapped is not None:
            return is_public(mapped)
    return bool(ip.is_global) and not ip.is_multicast and not ip.is_reserved and not ip.is_link_local


def check_url(url: str, *, allow_http: bool = False, allow_private: bool = False) -> tuple[str, int]:
    """Validate the URL's shape. Returns (host, port). Address checks happen at connect time."""
    parts = urlsplit(url)
    allowed = {"https", "http"} if allow_http else {"https"}
    if parts.scheme not in allowed:
        raise EgressBlockedError("scheme")
    if parts.username or parts.password:
        raise EgressBlockedError("credentials")
    host = parts.hostname
    if not host:
        raise EgressBlockedError("host")
    try:
        port = parts.port or (443 if parts.scheme == "https" else 80)
    except ValueError as exc:
        raise EgressBlockedError("port") from exc
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None and not allow_private and not is_public(literal):
        raise EgressBlockedError("address")
    return host, port


def resolve_public(host: str, port: int, *, allow_private: bool = False) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise EgressBlockedError("dns") from exc
    addrs: list[str] = []
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not allow_private and not is_public(ip):
            # One bad answer poisons the whole name: never pick "the good one" from a mixed set.
            raise EgressBlockedError("address")
        addrs.append(str(ip))
    if not addrs:
        raise EgressBlockedError("dns")
    return addrs


class GuardedBackend(httpcore.SyncBackend):
    def __init__(self, *, allow_private: bool = False) -> None:
        self._allow_private = allow_private

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Iterable[Any] | None = None,
    ) -> httpcore.NetworkStream:
        last: Exception | None = None
        for address in resolve_public(host, port, allow_private=self._allow_private):
            try:
                return super().connect_tcp(address, port, timeout, local_address, socket_options)
            except httpcore.ConnectError as exc:
                last = exc
        raise last or httpcore.ConnectError("no address")


class GuardedTransport(httpx.HTTPTransport):
    def __init__(self, *, allow_private: bool = False) -> None:
        super().__init__(retries=0)
        # Replace the pool so every connection goes through the guarded backend.
        self._pool = httpcore.ConnectionPool(
            ssl_context=ssl.create_default_context(),
            max_connections=20,
            max_keepalive_connections=5,
            keepalive_expiry=5.0,
            retries=0,
            network_backend=GuardedBackend(allow_private=allow_private),
        )


def client(*, allow_http: bool = False, allow_private: bool = False, timeout: float = 10.0) -> httpx.Client:
    """A client for untrusted destinations. ``allow_*`` exist for local development and tests only."""

    def _check(request: httpx.Request) -> None:
        check_url(str(request.url), allow_http=allow_http, allow_private=allow_private)

    return httpx.Client(
        transport=GuardedTransport(allow_private=allow_private),
        follow_redirects=False,
        timeout=httpx.Timeout(timeout, connect=min(timeout, 5.0)),
        event_hooks={"request": [_check]},
        trust_env=False,
    )


def read_limited(response: httpx.Response, limit: int = MAX_RESPONSE_BYTES) -> bytes:
    body = bytearray()
    for chunk in response.iter_bytes():
        body.extend(chunk)
        if len(body) > limit:
            raise EgressBlockedError("response too large")
    return bytes(body)
