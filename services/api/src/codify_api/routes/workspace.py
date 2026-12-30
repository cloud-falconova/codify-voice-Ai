"""/v1/workspace: the active workspace's members, invitations, API keys and audit trail."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Query, Response
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import text

from codify_api.deps import ActorDep, IdempotencyKey, IdentityDep, PrincipalDep, UserPrincipalDep
from codify_api.schemas import (
    AcceptIn,
    AccessTokenOut,
    ApiKeyIn,
    ApiKeyOut,
    AuditEventOut,
    DashboardOut,
    Done,
    InvitationOut,
    InviteIn,
    LayoutIn,
    LayoutOut,
    MemberOut,
    OrgOut,
    PreferenceIn,
    PreferenceOut,
    RoleIn,
    SearchResultOut,
)
from codify_core.dashboard import metrics
from codify_core.db.engine import tenant_transaction
from codify_core.identity import apikeys, auditlog, members, preferences
from codify_core.identity import search as workspace_search
from codify_core.identity.rbac import Principal, require
from codify_core.identity.service import Identity

router = APIRouter(prefix="/v1/workspace", tags=["workspace"])
invitations_router = APIRouter(prefix="/v1/invitations", tags=["workspace"])


def _org(idn: Identity, p: Principal) -> OrgOut:
    require(p, "org.read")
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        name = s.execute(text("SELECT name FROM organizations WHERE id = :o"), {"o": p.org_id}).scalar_one()
    return OrgOut(id=p.org_id, name=name, role=p.role)


@router.get("", response_model=OrgOut)
async def workspace(p: PrincipalDep, idn: IdentityDep) -> OrgOut:
    return await run_in_threadpool(_org, idn, p)


@router.get("/members", response_model=list[MemberOut])
async def list_members(p: UserPrincipalDep, idn: IdentityDep) -> list[MemberOut]:
    return [MemberOut.model_validate(m) for m in await run_in_threadpool(members.list_members, idn, p)]


@router.patch("/members/{user_id}", response_model=Done)
async def change_role(user_id: uuid.UUID, body: RoleIn, p: UserPrincipalDep, idn: IdentityDep) -> Done:
    await run_in_threadpool(members.change_role, idn, p, user_id, body.role)
    return Done()


@router.delete("/members/{user_id}", response_model=Done)
async def remove_member(user_id: uuid.UUID, p: UserPrincipalDep, idn: IdentityDep) -> Done:
    await run_in_threadpool(members.remove_member, idn, p, user_id)
    return Done()


@router.get("/invitations", response_model=list[InvitationOut])
async def list_invitations(p: UserPrincipalDep, idn: IdentityDep) -> list[InvitationOut]:
    return [
        InvitationOut.model_validate(i) for i in await run_in_threadpool(members.list_invitations, idn, p)
    ]


@router.post("/invitations", status_code=201, response_model=InvitationOut)
async def invite(
    body: InviteIn,
    p: UserPrincipalDep,
    idn: IdentityDep,
    response: Response,
    idempotency_key: IdempotencyKey = None,
) -> InvitationOut:
    out, replayed = await run_in_threadpool(
        lambda: members.invite(idn, p, email_addr=body.email, role=body.role, idempotency_key=idempotency_key)
    )
    if replayed:
        response.headers["idempotent-replayed"] = "true"
    return InvitationOut.model_validate(out)


@router.delete("/invitations/{invitation_id}", response_model=Done)
async def revoke_invitation(invitation_id: uuid.UUID, p: UserPrincipalDep, idn: IdentityDep) -> Done:
    await run_in_threadpool(members.revoke_invitation, idn, p, invitation_id)
    return Done()


@router.get("/api-keys", response_model=list[ApiKeyOut])
async def list_api_keys(p: UserPrincipalDep, idn: IdentityDep) -> list[ApiKeyOut]:
    return [ApiKeyOut.model_validate(k) for k in await run_in_threadpool(apikeys.list_keys, idn, p)]


@router.post("/api-keys", status_code=201, response_model=ApiKeyOut)
async def create_api_key(
    body: ApiKeyIn,
    p: UserPrincipalDep,
    idn: IdentityDep,
    response: Response,
    idempotency_key: IdempotencyKey = None,
) -> ApiKeyOut:
    out, replayed = await run_in_threadpool(
        lambda: apikeys.create(
            idn,
            p,
            name=body.name,
            scopes=body.scopes,
            expires_in_days=body.expires_in_days,
            calling_consent_attested=body.calling_consent_attested,
            idempotency_key=idempotency_key,
        )
    )
    if replayed:
        response.headers["idempotent-replayed"] = "true"
    return ApiKeyOut.model_validate(out)


@router.post("/api-keys/{key_id}/rotate", response_model=ApiKeyOut)
async def rotate_api_key(key_id: uuid.UUID, p: UserPrincipalDep, idn: IdentityDep) -> ApiKeyOut:
    return ApiKeyOut.model_validate(await run_in_threadpool(apikeys.rotate, idn, p, key_id))


@router.delete("/api-keys/{key_id}", response_model=Done)
async def revoke_api_key(key_id: uuid.UUID, p: UserPrincipalDep, idn: IdentityDep) -> Done:
    await run_in_threadpool(apikeys.revoke, idn, p, key_id)
    return Done()


@router.get("/audit", response_model=list[AuditEventOut])
async def audit_events(
    p: UserPrincipalDep,
    idn: IdentityDep,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    before: datetime | None = None,
) -> list[AuditEventOut]:
    rows = await run_in_threadpool(lambda: auditlog.list_events(idn, p, limit=limit, before=before))
    return [AuditEventOut.model_validate(r) for r in rows]


@invitations_router.post("/accept", response_model=AccessTokenOut)
async def accept_invitation(body: AcceptIn, a: ActorDep, idn: IdentityDep) -> AccessTokenOut:
    org_id, token = await run_in_threadpool(members.accept_invitation, idn, a, body.token)
    return AccessTokenOut(access_token=token, expires_in=idn.settings.access_token_ttl_seconds, org_id=org_id)


def _layout(idn: Identity, p: Principal) -> LayoutOut:
    value, version = preferences.get(idn, p, "dashboard")
    if value is None:
        return LayoutOut.model_validate(
            {"items": metrics.default_layout(p), "version": 0, "is_default": True}
        )
    items = metrics.sanitize_layout(p, value["items"])
    return LayoutOut.model_validate({"items": items, "version": version, "is_default": False})


@router.get("/dashboard", response_model=DashboardOut)
async def dashboard(p: UserPrincipalDep, idn: IdentityDep) -> DashboardOut:
    snap, layout = await run_in_threadpool(lambda: (metrics.snapshot(idn, p), _layout(idn, p)))
    return DashboardOut.model_validate({**snap, "layout": layout.model_dump()})


@router.put("/dashboard/layout", response_model=LayoutOut)
async def save_layout(body: LayoutIn, p: UserPrincipalDep, idn: IdentityDep) -> LayoutOut:
    items = metrics.sanitize_layout(p, [i.model_dump() for i in body.items])
    version = await run_in_threadpool(
        lambda: preferences.put(
            idn, p, "dashboard", {"schema": 1, "items": items}, expected_version=body.version
        )
    )
    return LayoutOut.model_validate({"items": items, "version": version, "is_default": False})


@router.delete("/dashboard/layout", response_model=LayoutOut)
async def reset_layout(p: UserPrincipalDep, idn: IdentityDep) -> LayoutOut:
    """Back to the role default. Implemented as saving the default, so other tabs see a new version."""
    current = await run_in_threadpool(_layout, idn, p)
    items = metrics.default_layout(p)
    if current.is_default:
        return current
    version = await run_in_threadpool(
        lambda: preferences.put(
            idn, p, "dashboard", {"schema": 1, "items": items}, expected_version=current.version
        )
    )
    return LayoutOut.model_validate({"items": items, "version": version, "is_default": False})


@router.get("/preferences/{key}", response_model=PreferenceOut)
async def get_preference(
    key: preferences.PreferenceKey, p: UserPrincipalDep, idn: IdentityDep
) -> PreferenceOut:
    value, version = await run_in_threadpool(preferences.get, idn, p, key)
    return PreferenceOut(key=key, value=value, version=version)


@router.put("/preferences/{key}", response_model=PreferenceOut)
async def put_preference(
    key: preferences.PreferenceKey, body: PreferenceIn, p: UserPrincipalDep, idn: IdentityDep
) -> PreferenceOut:
    version = await run_in_threadpool(
        lambda: preferences.put(idn, p, key, body.value, expected_version=body.version)
    )
    value, _ = await run_in_threadpool(preferences.get, idn, p, key)
    return PreferenceOut(key=key, value=value, version=version)


@router.get("/search", response_model=list[SearchResultOut])
async def search(
    p: UserPrincipalDep, idn: IdentityDep, q: Annotated[str, Query(min_length=2, max_length=80)]
) -> list[SearchResultOut]:
    rows = await run_in_threadpool(workspace_search.search, idn, p, q)
    return [SearchResultOut.model_validate(r) for r in rows]
