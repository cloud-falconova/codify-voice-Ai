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
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    version: str = "0.2.0"

    @model_validator(mode="after")
    def _require_production_settings(self) -> Settings:
        if self.env == "production":
            missing = [
                name
                for name, value in (("database_url", self.database_url), ("redis_url", self.redis_url))
                if not value.get_secret_value()
            ]
            if missing:
                raise ValueError(f"missing required production settings: {', '.join(missing)}")
        return self


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
