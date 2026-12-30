"""Request authentication dependencies.

- ``actor``: a signed-in user session (web BFF only; API keys are refused).
- ``principal``: a user session *with an active workspace*, or an API key.
- ``user_principal``: a user session with an active workspace (account/access management).
"""

from __future__ import annotations

import hmac
from typing import Annotated

from fastapi import Depends, Header, Request

from codify_core.identity.errors import NoWorkspaceError, UnauthenticatedError
from codify_core.identity.rbac import ForbiddenError, Principal
from codify_core.identity.service import Actor, Identity


def identity(request: Request) -> Identity:
    idn: Identity = request.app.state.identity
    return idn


IdentityDep = Annotated[Identity, Depends(identity)]


def client_ip(request: Request) -> str:
    """The BFF may forward the browser's IP, but only when it proves itself with the shared secret."""
    idn: Identity = request.app.state.identity
    secret = idn.settings.bff_shared_secret.get_secret_value()
    presented = request.headers.get("x-codify-bff", "")
    forwarded = request.headers.get("x-codify-client-ip", "")
    if secret and presented and forwarded and hmac.compare_digest(presented, secret):
        return forwarded[:64]
    return request.client.host if request.client else "unknown"


ClientIp = Annotated[str, Depends(client_ip)]
UserAgent = Annotated[str, Header(alias="user-agent")]


def _bearer(request: Request) -> str:
    value = request.headers.get("authorization", "")
    scheme, _, token = value.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise UnauthenticatedError()
    return token.strip()


def actor(request: Request, idn: IdentityDep) -> Actor:
    token = _bearer(request)
    if token.startswith("cvk_"):
        raise ForbiddenError("API keys cannot do this.")
    a = idn.authenticate_access(token)
    request.state.actor = a
    return a


def principal(request: Request, idn: IdentityDep) -> Principal:
    token = _bearer(request)
    if token.startswith("cvk_"):
        p = idn.authenticate_api_key(token)
    else:
        a = idn.authenticate_access(token)
        maybe = a.principal()
        if maybe is None:
            raise NoWorkspaceError()
        p = maybe
    request.state.principal = p
    return p


def user_principal(p: Annotated[Principal, Depends(principal)]) -> Principal:
    if p.api_key_id is not None:
        raise ForbiddenError("API keys cannot do this.")
    return p


ActorDep = Annotated[Actor, Depends(actor)]
PrincipalDep = Annotated[Principal, Depends(principal)]
UserPrincipalDep = Annotated[Principal, Depends(user_principal)]
IdempotencyKey = Annotated[str | None, Header(alias="idempotency-key")]
