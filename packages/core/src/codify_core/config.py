"""Process configuration. One Settings object per process, loaded from the environment."""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="CODIFY_", env_file=None, extra="ignore")

    env: Literal["development", "test", "production"] = "development"
    service_name: str = "codify"
    # Runtime services connect as the non-owner, NOBYPASSRLS role.
    database_url: SecretStr = Field(default=SecretStr(""))
    # Alembic connects as the schema owner. Never used by runtime services.
    migrations_database_url: SecretStr = Field(default=SecretStr(""))
    redis_url: SecretStr = Field(default=SecretStr(""))
    db_pool_size: int = Field(default=5, ge=1, le=50)
    db_statement_timeout_ms: int = Field(default=15_000, ge=100)
    outbox_publish_stale_seconds: int = Field(default=300, ge=1)
    outbox_max_attempts: int = Field(default=8, ge=1, le=50)
    livekit_url: str = "http://livekit:7880"

    # Identity (ADR 0006). Signing keys are "kid=base64url(>=32 bytes)" pairs separated by ";".
    # The first pair signs; the others only verify (rotation grace window).
    auth_signing_keys: SecretStr = Field(default=SecretStr(""))
    access_token_ttl_seconds: int = Field(default=300, ge=30, le=900)
    refresh_token_ttl_seconds: int = Field(default=7 * 86400, ge=3600)
    session_absolute_ttl_seconds: int = Field(default=30 * 86400, ge=3600)
    refresh_reuse_grace_seconds: int = Field(default=30, ge=0, le=120)
    # Envelope-encryption keyring for secrets at rest: "kid=base64url(32 bytes)" pairs.
    vault_keys: SecretStr = Field(default=SecretStr(""))
    vault_active_kid: str = ""
    vault_retired_kids: str = ""
    # Shared secret proving a request came from the web BFF, which may then forward the client IP.
    bff_shared_secret: SecretStr = Field(default=SecretStr(""))
    public_web_url: str = "http://localhost:3000"
    smtp_host: str = "mailpit"
    smtp_port: int = 1025
    mail_from: str = "Codify Voice <no-reply@codify.local>"
    # Rate limits (per window). Kept configurable so tests and load profiles can tune them.
    rl_login_per_ip: int = 30
    rl_login_per_account: int = 10
    rl_signup_per_ip: int = 20
    rl_reset_per_account: int = 3
    rl_mfa_per_user: int = 5
    # Cumulative cap on WRONG second-factor codes per account per day (sign-in), and on all
    # second-factor management attempts per day.
    rl_mfa_per_user_day: int = 20
    rl_signup_per_account: int = 5
    # Requests from the web BFF that carry no client address (no trusted proxy configured) share
    # one bucket per action, with this multiple of the per-IP limit. It bounds CPU (Argon2id) and
    # email cost; production should configure trusted proxies so real per-IP limits apply.
    rl_unknown_ip_multiplier: int = Field(default=10, ge=1, le=100)
    rl_login_per_account_any_ip: int = 50
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    version: str = "0.2.0"

    @model_validator(mode="after")
    def _require_production_settings(self) -> Settings:
        if self.env == "production":
            missing = [
                name
                for name, value in (
                    ("database_url", self.database_url),
                    ("redis_url", self.redis_url),
                    ("auth_signing_keys", self.auth_signing_keys),
                    ("vault_keys", self.vault_keys),
                    ("bff_shared_secret", self.bff_shared_secret),
                )
                if not value.get_secret_value()
            ]
            if missing:
                raise ValueError(f"missing required production settings: {', '.join(missing)}")
        return self


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
