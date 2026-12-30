"""/v1/auth: signup, login, MFA challenge, refresh, logout, password reset, workspace switch."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.concurrency import run_in_threadpool

from codify_api.deps import ActorDep, ClientIp, IdentityDep, UserAgent
from codify_api.schemas import (
    Accepted,
    AccessTokenOut,
    ActivateIn,
    Done,
    LoginIn,
    LoginOut,
    MfaVerifyIn,
    RefreshIn,
    ResetConfirmIn,
    ResetRequestIn,
    SignupIn,
    SwitchIn,
    TokenOut,
)
from codify_core.identity.errors import FieldError
from codify_core.identity.service import Tokens

router = APIRouter(prefix="/v1/auth", tags=["auth"])

SIGNUP_MESSAGE = "Check your email for a link to activate your account. It expires in 24 hours."
RESET_MESSAGE = "If an account uses this email, we've sent a reset link. It expires in 30 minutes."


def _out(t: Tokens) -> TokenOut:
    return TokenOut(
        access_token=t.access_token,
        refresh_token=t.refresh_token,
        expires_in=t.expires_in,
        session_id=t.session_id,
    )


@router.post("/signup", status_code=202, response_model=Accepted)
async def signup(body: SignupIn, idn: IdentityDep, ip: ClientIp) -> Accepted:
    await run_in_threadpool(
        idn.signup,
        name=body.name,
        email_addr=body.email,
        password=body.password,
        org_name=body.workspace_name,
        client_ip=ip,
    )
    return Accepted(message=SIGNUP_MESSAGE)


@router.post("/signup/activate", response_model=Done)
async def activate(body: ActivateIn, idn: IdentityDep) -> Done:
    await run_in_threadpool(idn.activate_signup, body.token, body.password)
    return Done()


@router.post("/login", response_model=LoginOut)
async def login(body: LoginIn, idn: IdentityDep, ip: ClientIp, ua: UserAgent = "") -> LoginOut:
    r = await run_in_threadpool(
        idn.login, email_addr=body.email, password=body.password, client_ip=ip, user_agent=ua
    )
    return LoginOut(status=r.status, tokens=_out(r.tokens) if r.tokens else None, mfa_token=r.mfa_token)


@router.post("/mfa/verify", response_model=TokenOut)
async def mfa_verify(body: MfaVerifyIn, idn: IdentityDep, ua: UserAgent = "") -> TokenOut:
    if bool(body.code) == bool(body.recovery_code):
        raise FieldError("code", "Enter the 6-digit code or one recovery code.")
    t = await run_in_threadpool(
        idn.verify_mfa,
        mfa_token=body.mfa_token,
        code=body.code,
        recovery_code=body.recovery_code,
        user_agent=ua,
    )
    return _out(t)


@router.post("/refresh", response_model=TokenOut)
async def refresh(body: RefreshIn, idn: IdentityDep) -> TokenOut:
    return _out(await run_in_threadpool(idn.refresh, body.refresh_token))


@router.post("/logout", response_model=Done)
async def logout(a: ActorDep, idn: IdentityDep) -> Done:
    await run_in_threadpool(idn.logout, a)
    return Done()


@router.post("/logout-all", response_model=Done)
async def logout_all(a: ActorDep, idn: IdentityDep) -> Done:
    await run_in_threadpool(idn.logout_all, a)
    return Done()


@router.post("/password-reset/request", status_code=202, response_model=Accepted)
async def reset_request(body: ResetRequestIn, idn: IdentityDep, ip: ClientIp) -> Accepted:
    await run_in_threadpool(idn.request_password_reset, email_addr=body.email, client_ip=ip)
    return Accepted(message=RESET_MESSAGE)


@router.post("/password-reset/confirm", response_model=Done)
async def reset_confirm(body: ResetConfirmIn, idn: IdentityDep) -> Done:
    await run_in_threadpool(idn.confirm_password_reset, token=body.token, new_password=body.password)
    return Done()


@router.post("/switch", response_model=AccessTokenOut)
async def switch(body: SwitchIn, a: ActorDep, idn: IdentityDep) -> AccessTokenOut:
    token = await run_in_threadpool(idn.switch_org, a, body.org_id)
    return AccessTokenOut(
        access_token=token, expires_in=idn.settings.access_token_ttl_seconds, org_id=body.org_id
    )
