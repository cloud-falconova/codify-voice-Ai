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
    Done,
    InvitationOut,
    InviteIn,
    MemberOut,
    OrgOut,
    RoleIn,
)
from codify_core.db.engine import tenant_transaction
from codify_core.identity import apikeys, auditlog, members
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
