"""/v1/me: the signed-in user's profile, workspaces, sessions and two-step verification."""

from __future__ import annotations

import uuid

from fastapi import APIRouter
from fastapi.concurrency import run_in_threadpool

from codify_api.deps import ActorDep, IdentityDep
from codify_api.schemas import (
    AccessTokenOut,
    CodeIn,
    CreateOrgIn,
    Done,
    EnrollmentOut,
    MeOut,
    MfaDisableIn,
    PasswordIn,
    RecoveryCodesOut,
    SecondFactorIn,
    SessionOut,
)
from codify_core.identity import account
from codify_core.identity.errors import FieldError


def _one_factor(code: str | None, recovery_code: str | None) -> None:
    if bool(code) == bool(recovery_code):
        raise FieldError("code", "Enter the 6-digit code or one recovery code.")


router = APIRouter(prefix="/v1/me", tags=["account"])


@router.get("", response_model=MeOut)
async def me(a: ActorDep, idn: IdentityDep) -> MeOut:
    return MeOut.model_validate(await run_in_threadpool(account.profile, idn, a))


@router.get("/sessions", response_model=list[SessionOut])
async def sessions(a: ActorDep, idn: IdentityDep) -> list[SessionOut]:
    return [SessionOut.model_validate(r) for r in await run_in_threadpool(account.list_sessions, idn, a)]


@router.delete("/sessions/{session_id}", response_model=Done)
async def revoke_session(session_id: uuid.UUID, a: ActorDep, idn: IdentityDep) -> Done:
    await run_in_threadpool(account.revoke_session, idn, a, session_id)
    return Done()


@router.post("/workspaces", status_code=201, response_model=AccessTokenOut)
async def create_workspace(body: CreateOrgIn, a: ActorDep, idn: IdentityDep) -> AccessTokenOut:
    org_id, token = await run_in_threadpool(idn.create_org, a, body.name)
    return AccessTokenOut(access_token=token, expires_in=idn.settings.access_token_ttl_seconds, org_id=org_id)


@router.post("/mfa/enroll", response_model=EnrollmentOut)
async def mfa_enroll(body: PasswordIn, a: ActorDep, idn: IdentityDep) -> EnrollmentOut:
    e = await run_in_threadpool(lambda: account.begin_mfa(idn, a, password=body.password))
    return EnrollmentOut(secret=e.secret, otpauth_uri=e.otpauth_uri)


@router.post("/mfa/activate", response_model=RecoveryCodesOut)
async def mfa_activate(body: CodeIn, a: ActorDep, idn: IdentityDep) -> RecoveryCodesOut:
    return RecoveryCodesOut(recovery_codes=await run_in_threadpool(account.activate_mfa, idn, a, body.code))


@router.post("/mfa/disable", response_model=Done)
async def mfa_disable(body: MfaDisableIn, a: ActorDep, idn: IdentityDep) -> Done:
    _one_factor(body.code, body.recovery_code)
    await run_in_threadpool(
        lambda: account.disable_mfa(
            idn, a, password=body.password, code=body.code, recovery_code=body.recovery_code
        )
    )
    return Done()


@router.post("/mfa/recovery-codes", response_model=RecoveryCodesOut)
async def mfa_recovery_codes(body: SecondFactorIn, a: ActorDep, idn: IdentityDep) -> RecoveryCodesOut:
    _one_factor(body.code, body.recovery_code)
    codes = await run_in_threadpool(
        lambda: account.regenerate_recovery_codes(idn, a, code=body.code, recovery_code=body.recovery_code)
    )
    return RecoveryCodesOut(recovery_codes=codes)
