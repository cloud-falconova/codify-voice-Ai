"""FastAPI application factory.

Cross-cutting middleware (request ids, security headers, consistent error envelope, body size
limit, API-key request log), liveness/readiness, the identity routers (Phase 2) and the agent,
knowledge and rehearsal routers (Phase 3).
"""

from __future__ import annotations

import logging
import uuid
from collections.abc import Awaitable, Callable

import redis
from fastapi import FastAPI, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy import Engine, text
from sqlalchemy.orm import sessionmaker
from starlette.exceptions import HTTPException as StarletteHTTPException

from codify_api.routes import account, agents, auth, workspace
from codify_core.config import Settings, get_settings
from codify_core.db.engine import runtime_engine
from codify_core.errors import DomainError
from codify_core.identity import apikeys
from codify_core.identity.rbac import Principal
from codify_core.identity.service import Identity
from codify_core.observability.logging import configure
from codify_core.security.ratelimit import RateLimitedError, RateLimiter, limiter_secret

log = logging.getLogger("codify.api")

SECURITY_HEADERS = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
    "cross-origin-resource-policy": "same-origin",
}
MAX_BODY_BYTES = 1_048_576


def _error(
    status: int, code: str, message: str, request_id: str, fields: dict[str, str] | None = None
) -> JSONResponse:
    error: dict[str, object] = {"code": code, "message": message, "request_id": request_id}
    if fields:
        error["fields"] = fields
    return JSONResponse({"error": error}, status_code=status)


def create_app(  # noqa: PLR0915 - the factory wires every cross-cutting concern in one place
    settings: Settings | None = None, engine: Engine | None = None, identity: Identity | None = None
) -> FastAPI:
    settings = settings or get_settings()
    configure("api", settings.log_level)
    app = FastAPI(
        title="Codify Voice API",
        version=settings.version,
        docs_url=None,
        redoc_url=None,
        openapi_url="/v1/openapi.json",
    )
    db = engine if engine is not None else runtime_engine(settings)
    app.state.engine = db
    if identity is None:
        rclient = redis.Redis.from_url(
            settings.redis_url.get_secret_value() or "redis://localhost:6379/0", socket_timeout=2
        )
        limiter = RateLimiter(rclient, secret=limiter_secret(settings.auth_signing_keys.get_secret_value()))
        identity = Identity(settings, sessionmaker(db, expire_on_commit=False), limiter, rclient)
    idn: Identity = identity
    app.state.identity = idn
    for r in (
        auth.router,
        account.router,
        workspace.router,
        workspace.invitations_router,
        agents.connections_router,
        agents.router,
        agents.rehearsal_router,
    ):
        app.include_router(r)

    @app.middleware("http")
    async def envelope(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        request_id = str(uuid.uuid4())
        request.state.request_id = request_id
        declared = request.headers.get("content-length")
        if declared is not None and (not declared.isdigit() or int(declared) > MAX_BODY_BYTES):
            response: Response = _error(413, "payload_too_large", "Request body is too large.", request_id)
        else:
            try:
                response = await call_next(request)
            except Exception:
                log.exception(
                    "unhandled error", extra={"fields": {"request_id": request_id, "path": request.url.path}}
                )
                response = _error(500, "internal_error", "Something went wrong on our side.", request_id)
        for k, v in SECURITY_HEADERS.items():
            response.headers.setdefault(k, v)
        response.headers["x-request-id"] = request_id
        principal: Principal | None = getattr(request.state, "principal", None)
        if principal is not None and principal.api_key_id is not None:
            try:
                await run_in_threadpool(
                    apikeys.log_request,
                    idn,
                    principal,
                    method=request.method,
                    path=request.url.path,
                    status=response.status_code,
                    request_id=request_id,
                )
            except Exception:
                log.exception("api request log failed", extra={"fields": {"request_id": request_id}})
        return response

    @app.exception_handler(DomainError)
    async def domain_error(request: Request, exc: DomainError) -> JSONResponse:
        response = _error(exc.status, exc.code, exc.message, request.state.request_id, exc.fields)
        if isinstance(exc, RateLimitedError):
            response.headers["retry-after"] = str(exc.retry_after)
        if exc.status == 401:
            response.headers["www-authenticate"] = "Bearer"
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        fields = {".".join(str(p) for p in e["loc"][1:]) or "_": str(e["msg"]) for e in exc.errors()}
        return _error(
            400, "validation_failed", "Some fields need attention.", request.state.request_id, fields
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        code = {404: "not_found", 405: "method_not_allowed"}.get(exc.status_code, "http_error")
        message = "Not found." if exc.status_code == 404 else str(exc.detail)
        return _error(exc.status_code, code, message, request.state.request_id)

    @app.get("/healthz", include_in_schema=False)
    def healthz() -> dict[str, str]:
        return {"status": "ok", "service": "api", "version": settings.version}

    @app.get("/readyz", include_in_schema=False)
    def readyz() -> JSONResponse:
        checks: dict[str, str] = {}
        try:
            with db.connect() as conn:
                row = conn.execute(
                    text(
                        "SELECT current_user AS u, r.rolbypassrls AS bypass, "
                        "(SELECT version_num FROM codify.alembic_version) AS rev "
                        "FROM pg_roles r WHERE r.rolname = current_user"
                    )
                ).one()
            checks["database"] = "ok"
            checks["migrations"] = "ok" if row.rev else "missing"
            # Fail closed: refuse to serve if running as a role that could bypass RLS.
            checks["rls_role"] = "ok" if (row.u == "codify_app" and not row.bypass) else f"unsafe:{row.u}"
        except Exception as exc:  # noqa: BLE001
            checks["database"] = f"error:{type(exc).__name__}"
        try:
            client = redis.Redis.from_url(settings.redis_url.get_secret_value(), socket_timeout=2)
            checks["redis"] = "ok" if client.ping() else "error"
        except Exception as exc:  # noqa: BLE001
            checks["redis"] = f"error:{type(exc).__name__}"
        ok = all(v == "ok" for v in checks.values())
        return JSONResponse(
            {"status": "ready" if ok else "not_ready", "checks": checks}, status_code=200 if ok else 503
        )

    return app


def app_factory() -> FastAPI:
    return create_app()
