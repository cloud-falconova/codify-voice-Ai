"""Request and response models. Every request model forbids unknown fields."""

from __future__ import annotations

import uuid
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from codify_core.identity.rbac import Role, Scope


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


Email = Field(min_length=3, max_length=254)
Password = Field(min_length=1, max_length=256)


class SignupIn(Strict):
    name: str = Field(min_length=1, max_length=120)
    email: str = Email
    password: str = Password
    workspace_name: str = Field(min_length=2, max_length=120)


class LoginIn(Strict):
    email: str = Email
    password: str = Password


class MfaVerifyIn(Strict):
    mfa_token: str = Field(min_length=20, max_length=2000)
    code: str | None = Field(default=None, min_length=6, max_length=10)
    recovery_code: str | None = Field(default=None, min_length=10, max_length=20)


class RefreshIn(Strict):
    refresh_token: str = Field(min_length=20, max_length=200)


class ResetRequestIn(Strict):
    email: str = Email


class ResetConfirmIn(Strict):
    token: str = Field(min_length=20, max_length=200)
    password: str = Password


class SwitchIn(Strict):
    org_id: uuid.UUID


class TokenOut(BaseModel):
    access_token: str
    refresh_token: str
    expires_in: int
    session_id: uuid.UUID
    token_type: Literal["Bearer"] = "Bearer"  # noqa: S105 - token scheme name, not a secret


class AccessTokenOut(BaseModel):
    access_token: str
    expires_in: int
    org_id: uuid.UUID
    token_type: Literal["Bearer"] = "Bearer"  # noqa: S105 - token scheme name, not a secret


class LoginOut(BaseModel):
    status: Literal["ok", "mfa_required"]
    tokens: TokenOut | None = None
    mfa_token: str | None = None


class Accepted(BaseModel):
    status: Literal["accepted"] = "accepted"
    message: str


class Done(BaseModel):
    status: Literal["ok"] = "ok"


class CodeIn(Strict):
    code: str = Field(min_length=6, max_length=10)


class MfaDisableIn(Strict):
    password: str = Password
    code: str | None = Field(default=None, min_length=6, max_length=10)
    recovery_code: str | None = Field(default=None, min_length=10, max_length=20)


class SecondFactorIn(Strict):
    code: str | None = Field(default=None, min_length=6, max_length=10)
    recovery_code: str | None = Field(default=None, min_length=10, max_length=20)


class PasswordIn(Strict):
    password: str = Password


class ActivateIn(Strict):
    token: str = Field(min_length=20, max_length=200)
    password: str = Password


class EnrollmentOut(BaseModel):
    secret: str
    otpauth_uri: str


class RecoveryCodesOut(BaseModel):
    recovery_codes: list[str]


class WorkspaceRef(BaseModel):
    id: uuid.UUID
    name: str
    role: Role


class MeOut(BaseModel):
    user: dict[str, Any]
    session: dict[str, Any]
    workspace: WorkspaceRef | None
    workspaces: list[WorkspaceRef]


class SessionOut(BaseModel):
    id: uuid.UUID
    auth_level: str
    user_agent: str | None
    created_at: str
    last_used_at: str
    current: bool


class CreateOrgIn(Strict):
    name: str = Field(min_length=2, max_length=120)


class OrgOut(BaseModel):
    id: uuid.UUID
    name: str
    role: Role


class MemberOut(BaseModel):
    user_id: uuid.UUID
    name: str
    email: str
    role: Role
    joined_at: str
    mfa_enabled: bool | None = Field(default=None, description="Shown to workspace owners only.")


class RoleIn(Strict):
    role: Role


class InviteIn(Strict):
    email: str = Email
    role: Role


class InvitationOut(BaseModel):
    id: uuid.UUID
    email: str
    role: Role
    expires_at: str
    created_at: str | None = None


class AcceptIn(Strict):
    token: str = Field(min_length=20, max_length=200)


class ApiKeyIn(Strict):
    name: str = Field(min_length=2, max_length=60)
    scopes: list[Scope] = Field(default_factory=list, max_length=3)
    expires_in_days: int = Field(default=90, ge=1, le=365)
    calling_consent_attested: bool = False


class ApiKeyOut(BaseModel):
    id: uuid.UUID
    name: str
    prefix: str
    scopes: list[Scope]
    expires_at: str
    created_at: str | None = None
    revoked_at: str | None = None
    last_used_at: str | None = None
    state: Literal["active", "expired", "revoked"] = "active"
    token: str | None = Field(default=None, description="Shown once. Null on list and on idempotent replay.")


class AuditEventOut(BaseModel):
    id: uuid.UUID
    actor_user_id: uuid.UUID | None
    actor_source: str
    action: str
    target_type: str
    target_id: str | None
    metadata: dict[str, Any]
    created_at: str


class PreferenceOut(BaseModel):
    key: Literal["shell", "dashboard"]
    value: dict[str, Any] | None = Field(description="Null when never saved; apply defaults.")
    version: int = Field(description="Pass back unchanged when saving; 0 means not saved yet.")


class PreferenceIn(Strict):
    value: dict[str, Any]
    version: int = Field(ge=0)


class LayoutItemOut(BaseModel):
    id: str
    size: Literal["s", "m", "l"]


class LayoutIn(Strict):
    items: list[LayoutItemOut] = Field(max_length=40)
    version: int = Field(ge=0)


class LayoutOut(BaseModel):
    items: list[LayoutItemOut]
    version: int
    is_default: bool


class WidgetOut(BaseModel):
    id: str
    title: str
    category: str
    description: str
    kind: Literal["kpi", "ratio", "breakdown", "series", "list", "checklist", "alerts"]
    default_size: Literal["s", "m", "l"]
    unit: str | None
    measurement: str
    time_range: str | None
    denominator_label: str | None
    drill_href: str | None
    available_in: str | None
    status: Literal["ok", "forbidden", "unavailable"]
    data: dict[str, Any] | None = None


class DashboardOut(BaseModel):
    generated_at: str
    timezone: str
    simulated: bool
    widgets: list[WidgetOut]
    layout: LayoutOut


class SearchResultOut(BaseModel):
    type: Literal["member", "invitation", "api_key"]
    id: str
    title: str
    subtitle: str
    href: str
