"""Domain errors with stable machine codes. Transport layers map them to responses."""

from __future__ import annotations


class DomainError(Exception):
    status = 400
    code = "domain_error"

    def __init__(self, message: str, *, fields: dict[str, str] | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.fields = fields or {}


class NotFoundError(DomainError):
    """Used for missing AND foreign-tenant ids so existence is never leaked."""

    status = 404
    code = "not_found"

    def __init__(self) -> None:
        super().__init__("Not found.")


class ConflictError(DomainError):
    status = 409
    code = "conflict"


class TenantContextMissingError(DomainError):
    status = 500
    code = "tenant_context_missing"
