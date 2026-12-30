"""Role-based access control: permission → minimum role (owner > admin > operator > viewer).

Checked in the domain layer, not only in routers. API keys act with the most privileged role their
scopes map to, capped by the creating user's *current* role.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import Literal, get_args

from codify_core.errors import DomainError

Role = Literal["owner", "admin", "operator", "viewer"]
ROLES: tuple[Role, ...] = get_args(Role)
RANK: dict[Role, int] = {"viewer": 0, "operator": 1, "admin": 2, "owner": 3}

Scope = Literal["read", "calls:write", "agents:write"]
SCOPES: tuple[Scope, ...] = get_args(Scope)
SCOPE_ROLE: dict[Scope, Role] = {"read": "viewer", "calls:write": "operator", "agents:write": "admin"}

PERMISSIONS: dict[str, Role] = {
    "org.read": "viewer",
    "org.manage": "owner",
    "agent.read": "viewer",
    "agent.edit": "admin",
    "agent.publish": "admin",
    "agent.archive": "admin",
    "rehearsal.run": "operator",
    "calls.read": "viewer",
    "calls.simulate": "operator",
    "calls.manage_jobs": "operator",
    "leads.read": "viewer",
    "leads.review": "operator",
    "contacts.view_full": "operator",
    "contacts.manage": "operator",
    "routes.manage": "admin",
    "sources.manage": "admin",
    "billing.read": "viewer",
    "billing.manage": "owner",
    "settings.manage": "admin",
    "members.read": "viewer",
    "members.manage": "owner",
    "connectors.manage": "admin",
    "credentials.manage": "admin",
    "exports.create": "admin",
    "privacy.request": "owner",
    "audit.read": "admin",
    "developers.read": "admin",
    "developers.manage": "admin",
    "campaigns.read": "viewer",
    "campaigns.manage": "admin",
    "campaigns.launch": "admin",
}


class ForbiddenError(DomainError):
    status = 403
    code = "forbidden"

    def __init__(self, message: str = "You don't have permission to do that.") -> None:
        super().__init__(message)


@dataclass(frozen=True)
class Principal:
    """Who is acting, in which workspace, with which effective role. Built only by auth code."""

    user_id: uuid.UUID
    org_id: uuid.UUID
    role: Role
    session_id: uuid.UUID | None = None
    api_key_id: uuid.UUID | None = None
    scopes: frozenset[Scope] = field(default_factory=frozenset)

    @property
    def source(self) -> str:
        return "api_key" if self.api_key_id else "user"

    @property
    def ref(self) -> str:
        return f"key:{self.api_key_id}" if self.api_key_id else f"user:{self.user_id}"


def can(role: Role, permission: str) -> bool:
    minimum = PERMISSIONS.get(permission)
    if minimum is None:
        raise KeyError(f"unknown permission {permission!r}")
    return RANK[role] >= RANK[minimum]


def require(principal: Principal, permission: str) -> None:
    if not can(principal.role, permission):
        raise ForbiddenError()


def require_user(principal: Principal) -> None:
    """Account and access management is never available to API keys."""
    if principal.api_key_id is not None:
        raise ForbiddenError("API keys cannot do this.")


def key_role(scopes: frozenset[Scope], creator_role: Role) -> Role:
    best: Role = max((SCOPE_ROLE[s] for s in scopes), key=RANK.__getitem__, default="viewer")
    return best if RANK[best] <= RANK[creator_role] else creator_role
