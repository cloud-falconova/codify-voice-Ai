"""Identity errors. Messages are deliberately generic where detail would enable enumeration."""

from __future__ import annotations

from codify_core.errors import DomainError


class InvalidCredentialsError(DomainError):
    status = 401
    code = "invalid_credentials"

    def __init__(self) -> None:
        super().__init__("Email or password is incorrect.")


class InvalidPasswordError(DomainError):
    """Re-authentication inside a signed-in session (not sign-in, so no enumeration concern)."""

    status = 401
    code = "invalid_password"

    def __init__(self) -> None:
        super().__init__("That password is incorrect.", fields={"password": "That password is incorrect."})


class UnauthenticatedError(DomainError):
    status = 401
    code = "unauthenticated"

    def __init__(self, message: str = "Please sign in again.") -> None:
        super().__init__(message)


class InvalidCodeError(DomainError):
    status = 401
    code = "invalid_code"

    def __init__(self) -> None:
        super().__init__("That code didn't work. Check your authenticator app and try again.")


class RefreshInProgressError(DomainError):
    status = 409
    code = "refresh_in_progress"

    def __init__(self) -> None:
        super().__init__("Your session was refreshed by another request. Retry with the new session.")


class InvalidLinkError(DomainError):
    status = 400
    code = "invalid_token"

    def __init__(self) -> None:
        super().__init__("This link is invalid or has expired.")


class FieldError(DomainError):
    status = 400
    code = "validation_failed"

    def __init__(self, field: str, message: str) -> None:
        super().__init__("Some fields need attention.", fields={field: message})


class NoWorkspaceError(DomainError):
    status = 403
    code = "no_workspace"

    def __init__(self) -> None:
        super().__init__("Choose or create a workspace first.")


class InactiveApiKeyError(UnauthenticatedError):
    """A real key that is revoked, expired, or whose creator lost access. Carries the key's identity
    so the failed request can still be logged against its workspace."""

    def __init__(self, principal: object) -> None:
        super().__init__("This API key is invalid, expired or revoked.")
        self.principal = principal
