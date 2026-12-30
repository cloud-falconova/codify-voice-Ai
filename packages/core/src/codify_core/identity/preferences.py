"""Per-user, per-workspace UI preferences with optimistic concurrency.

Values are validated here (not trusted from the browser) and stored as small JSON documents. Each
write must name the version it replaces; a stale version raises a conflict instead of silently
overwriting a change made in another tab or device.
"""

from __future__ import annotations

import json
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy import text

from codify_core.db.engine import tenant_transaction
from codify_core.errors import ConflictError
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import Principal, require_user
from codify_core.identity.service import Identity

PreferenceKey = Literal["shell", "dashboard"]
LAYOUT_SCHEMA = 1
MAX_WIDGETS = 40


class ShellPrefs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sidebar: Literal["expanded", "collapsed"] = "expanded"


class LayoutItem(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-z][a-z0-9_]{2,40}$")
    size: Literal["s", "m", "l"] = "s"


class DashboardPrefs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: int = Field(default=LAYOUT_SCHEMA, alias="schema")
    items: list[LayoutItem] = Field(default_factory=list, max_length=MAX_WIDGETS)

    @field_validator("items")
    @classmethod
    def _unique(cls, items: list[LayoutItem]) -> list[LayoutItem]:
        ids = [i.id for i in items]
        if len(ids) != len(set(ids)):
            raise ValueError("each widget can appear once")
        return items


MODELS: dict[str, type[BaseModel]] = {"shell": ShellPrefs, "dashboard": DashboardPrefs}


class PreferenceConflictError(ConflictError):
    code = "preference_conflict"

    def __init__(self, current_version: int) -> None:
        super().__init__("These settings were changed in another window. Reload to see the latest.")
        self.fields = {"version": str(current_version)}


def migrate(key: str, value: dict[str, Any]) -> dict[str, Any]:
    """Upgrade stored documents from older schema versions. Unknown or broken values fall back to
    defaults rather than failing the page."""
    try:
        if key == "dashboard":
            # Version 0 (unreleased drafts) stored a bare list of widget ids.
            if isinstance(value.get("items"), list) and value.get("schema", 0) == 0:
                value = {"schema": LAYOUT_SCHEMA, "items": [{"id": i, "size": "s"} for i in value["items"]]}
            return DashboardPrefs.model_validate(value).model_dump(by_alias=True)
        return MODELS[key].model_validate(value).model_dump(by_alias=True)
    except (ValidationError, TypeError, KeyError):
        return MODELS[key]().model_dump(by_alias=True)


def get(idn: Identity, p: Principal, key: PreferenceKey) -> tuple[dict[str, Any] | None, int]:
    """Returns (value, version). ``None``/0 means "never saved": the caller applies its defaults."""
    require_user(p)
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        row = s.execute(
            text(
                "SELECT value, version FROM user_preferences WHERE org_id = :o AND user_id = :u AND key = :k"
            ),
            {"o": p.org_id, "u": p.user_id, "k": key},
        ).first()
    if row is None:
        return None, 0
    return migrate(key, dict(row.value)), int(row.version)


def put(
    idn: Identity, p: Principal, key: PreferenceKey, value: dict[str, Any], *, expected_version: int
) -> int:
    """Store a validated value. ``expected_version`` 0 means "create"; returns the new version."""
    require_user(p)
    try:
        clean = MODELS[key].model_validate(value).model_dump(by_alias=True)
    except ValidationError as exc:
        first = exc.errors()[0]
        raise FieldError(".".join(str(x) for x in first["loc"]) or "value", str(first["msg"])) from None
    doc = json.dumps(clean, separators=(",", ":"))
    params = {"o": p.org_id, "u": p.user_id, "k": key, "v": doc, "ev": expected_version}
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        if expected_version == 0:
            row = s.execute(
                text(
                    "INSERT INTO user_preferences (org_id, user_id, key, value)"
                    " VALUES (:o, :u, :k, CAST(:v AS jsonb))"
                    " ON CONFLICT (org_id, user_id, key) DO NOTHING RETURNING version"
                ),
                params,
            ).first()
        else:
            row = s.execute(
                text(
                    "UPDATE user_preferences SET value = CAST(:v AS jsonb), version = version + 1,"
                    " updated_at = now()"
                    " WHERE org_id = :o AND user_id = :u AND key = :k AND version = :ev RETURNING version"
                ),
                params,
            ).first()
        if row is None:
            current = s.execute(
                text("SELECT version FROM user_preferences WHERE org_id = :o AND user_id = :u AND key = :k"),
                params,
            ).scalar()
            raise PreferenceConflictError(int(current or 0))
    return int(row.version)
