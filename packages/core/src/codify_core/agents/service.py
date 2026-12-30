"""Agent lifecycle: drafts with optimistic concurrency, publish with signed previews, immutable
versions, deployments, rollback, restore, pause, archive and clone.

Rules:
- Draft edits never touch what is live. Live traffic follows the newest deployment row, which
  points at an immutable version.
- Publish and rollback are two steps: a preview (side-effect free) returns a signed, single-use
  token; the action needs ``confirm: true`` plus that token, re-validates current state and
  records the token's nonce in the same transaction.
- Missing and foreign-workspace ids both raise ``NotFoundError`` (RLS plus explicit org filters).
- Lifecycle changes are audited. Autosaved draft edits are not (``draft_updated_by`` records who).
"""

from __future__ import annotations

import copy
import hashlib
import json
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from functools import lru_cache
from typing import Any, Literal, cast

from sqlalchemy import Row, text
from sqlalchemy.orm import Session

from codify_core.agents.diff import canonical_json, diff
from codify_core.agents.draft import (
    AgentDraft,
    LocaleCode,
    Purpose,
    default_draft,
    snapshot_from_draft,
)
from codify_core.agents.previews import PreviewInvalidError, PreviewTokens
from codify_core.agents.schema import parse_draft
from codify_core.agents.validation import ConnectorStatus, Issue, blockers, validate_draft, warnings
from codify_core.db.engine import tenant_transaction
from codify_core.errors import ConflictError, NotFoundError
from codify_core.identity import audit, idempotency
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import Principal, require
from codify_core.identity.service import Identity
from codify_core.knowledge.documents import ready_docs
from codify_core.security.tokens import TokenSigner

DEFAULT_TIMEZONE = "Asia/Kolkata"
ListStatus = Literal["current", "draft", "live", "paused", "archived"]


class DraftConflictError(ConflictError):
    code = "draft_conflict"

    def __init__(self, current: int) -> None:
        super().__init__(
            "This draft was changed elsewhere. Reload to see the latest version before saving.",
            fields={"revision": str(current)},
        )


class AgentArchivedError(ConflictError):
    code = "agent_archived"

    def __init__(self) -> None:
        super().__init__("Archived agents cannot be changed. Clone it to start again.")


class PreviewStaleError(ConflictError):
    code = "preview_stale"


class PublishBlockedError(ConflictError):
    code = "publish_blocked"

    def __init__(self, issues: list[Issue]) -> None:
        super().__init__(
            f"Publishing is blocked by {len(issues)} issue(s).",
            fields={i.field: i.message for i in issues},
        )


@lru_cache(maxsize=8)
def _tokens(signer: TokenSigner) -> PreviewTokens:
    return PreviewTokens(signer.subkeys("codify-agent-preview-v1"))


def preview_tokens(idn: Identity) -> PreviewTokens:
    return _tokens(idn.signer)


@contextmanager
def tx(idn: Identity, p: Principal) -> Iterator[Session]:
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        yield s


def content_hash(d: AgentDraft) -> str:
    """Hash of what a publish of this draft would deploy (knowledge documents excluded)."""
    return hashlib.sha256(canonical_json(snapshot_from_draft(d)).encode()).hexdigest()


# ---------------------------------------------------------------- connections


CONNECTION_DEFAULTS: dict[str, dict[str, Any]] = {
    "calendar": {
        "provider": "simulated_calendar",
        "is_simulated": True,
        "status": "verified",
        "status_reason": "Simulated calendar: no real calendar is contacted.",
    },
    "messaging": {
        "provider": "whatsapp",
        "is_simulated": False,
        "status": "unconfigured",
        "status_reason": "Live messaging needs your provider credentials and approval (Phase 7).",
    },
}


def connector_status(s: Session, org_id: uuid.UUID) -> ConnectorStatus:
    rows = {
        str(r.kind): str(r.status)
        for r in s.execute(text("SELECT kind, status FROM connections WHERE org_id = :o"), {"o": org_id})
    }
    return cast(
        ConnectorStatus,
        {k: rows.get(k, CONNECTION_DEFAULTS[k]["status"]) for k in ("calendar", "messaging")},
    )


def list_connections(idn: Identity, p: Principal) -> list[dict[str, Any]]:
    require(p, "agent.read")
    with tx(idn, p) as s:
        rows = {
            r.kind: dict(r._mapping)
            for r in s.execute(
                text(
                    "SELECT kind, provider, is_simulated, status, status_reason, verified_at, updated_at"
                    " FROM connections WHERE org_id = :o"
                ),
                {"o": p.org_id},
            )
        }
    return [
        rows.get(kind, {"kind": kind, **defaults, "verified_at": None, "updated_at": None})
        for kind, defaults in CONNECTION_DEFAULTS.items()
    ]


def set_simulated_calendar(idn: Identity, p: Principal, *, enabled: bool) -> dict[str, Any]:
    """Connect or disconnect the simulated calendar (for example, to rehearse a blocked publish)."""
    require(p, "connectors.manage")
    status = "verified" if enabled else "revoked"
    reason = CONNECTION_DEFAULTS["calendar"]["status_reason"] if enabled else "Disconnected by a member."
    with tx(idn, p) as s:
        s.execute(
            text(
                "INSERT INTO connections (org_id, kind, provider, is_simulated, status, status_reason,"
                " verified_at, updated_by) VALUES (:o, 'calendar', 'simulated_calendar', true, :st, :r,"
                " CASE WHEN :on THEN now() END, :by)"
                " ON CONFLICT (org_id, kind) DO UPDATE SET status = EXCLUDED.status,"
                " status_reason = EXCLUDED.status_reason, verified_at = EXCLUDED.verified_at,"
                " updated_by = EXCLUDED.updated_by, updated_at = now()"
            ),
            {"o": p.org_id, "st": status, "r": reason, "on": enabled, "by": p.ref},
        )
        audit.record(
            s,
            p,
            "connection.enabled" if enabled else "connection.disconnected",
            target_type="connection",
            target_id="calendar",
        )
    return next(c for c in list_connections(idn, p) if c["kind"] == "calendar")


# ---------------------------------------------------------------- reads

AGENT_COLS = (
    "id, name, purpose, lifecycle, draft, draft_revision, draft_updated_at, draft_updated_by, created_at,"
    " archived_at"
)
VERSION_COLS = (
    "id, agent_id, version_number, snapshot, snapshot_hash, content_hash, source_draft_revision,"
    " published_by, note, created_at"
)


def _agent(s: Session, p: Principal, agent_id: uuid.UUID, *, lock: bool = False) -> Row[Any]:
    sql = f"SELECT {AGENT_COLS} FROM agents WHERE org_id = :o AND id = :id"  # noqa: S608 - constant columns
    r = s.execute(text(sql + (" FOR UPDATE" if lock else "")), {"o": p.org_id, "id": agent_id}).first()
    if r is None:
        raise NotFoundError()
    return r


def _active(s: Session, org_id: uuid.UUID, agent_id: uuid.UUID) -> Row[Any] | None:
    cols = ", ".join(f"v.{c.strip()}" for c in VERSION_COLS.split(","))
    return s.execute(
        text(
            f"SELECT {cols} FROM agent_deployments d JOIN agent_versions v ON v.id = d.version_id"  # noqa: S608
            " WHERE d.org_id = :o AND d.agent_id = :a AND d.channel = 'default' ORDER BY d.seq DESC LIMIT 1"
        ),
        {"o": org_id, "a": agent_id},
    ).first()


def _version(s: Session, p: Principal, agent_id: uuid.UUID, version_id: uuid.UUID) -> Row[Any]:
    r = s.execute(
        text(
            f"SELECT {VERSION_COLS} FROM agent_versions"  # noqa: S608 - constant columns
            " WHERE org_id = :o AND agent_id = :a AND id = :id"
        ),
        {"o": p.org_id, "a": agent_id, "id": version_id},
    ).first()
    if r is None:
        raise NotFoundError()
    return r


def _version_summary(v: Row[Any]) -> dict[str, Any]:
    return {
        "id": v.id,
        "version_number": v.version_number,
        "published_by": v.published_by,
        "note": v.note,
        "created_at": v.created_at,
    }


def _view(s: Session, r: Row[Any], org_id: uuid.UUID) -> dict[str, Any]:
    active = _active(s, org_id, r.id)
    draft = cast(AgentDraft, r.draft)
    return {
        "id": r.id,
        "name": r.name,
        "purpose": r.purpose,
        "lifecycle": r.lifecycle,
        "draft": draft,
        "draft_revision": r.draft_revision,
        "draft_updated_at": r.draft_updated_at,
        "created_at": r.created_at,
        "archived_at": r.archived_at,
        "active_version": _version_summary(active) if active is not None else None,
        "has_unpublished_changes": active is None or active.content_hash != content_hash(draft),
    }


def get_agent(idn: Identity, p: Principal, agent_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.read")
    with tx(idn, p) as s:
        return _view(s, _agent(s, p, agent_id), p.org_id)


def _escape_like(q: str) -> str:
    return q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


STATUS_FILTERS: dict[str, str] = {
    "current": "a.lifecycle <> 'archived'",
    "draft": "a.lifecycle = 'draft'",
    "live": "a.lifecycle = 'active'",
    "paused": "a.lifecycle = 'paused'",
    "archived": "a.lifecycle = 'archived'",
}


def list_agents(
    idn: Identity, p: Principal, *, status: ListStatus = "current", q: str = ""
) -> list[dict[str, Any]]:
    require(p, "agent.read")
    where = STATUS_FILTERS[status]
    params: dict[str, Any] = {"o": p.org_id}
    if q.strip():
        where += " AND a.name ILIKE :q ESCAPE '\\'"
        params["q"] = f"%{_escape_like(q.strip()[:60])}%"
    with tx(idn, p) as s:
        connectors = connector_status(s, p.org_id)
        rows = s.execute(
            text(
                "SELECT a.id, a.name, a.purpose, a.lifecycle, a.draft, a.draft_revision,"  # noqa: S608
                " a.draft_updated_at, a.created_at, v.version_number, v.content_hash FROM agents a"
                " LEFT JOIN LATERAL ("
                " SELECT v.version_number, v.content_hash FROM agent_deployments d"
                " JOIN agent_versions v ON v.id = d.version_id"
                " WHERE d.org_id = a.org_id AND d.agent_id = a.id AND d.channel = 'default'"
                " ORDER BY d.seq DESC LIMIT 1) v ON true"
                f" WHERE a.org_id = :o AND {where} ORDER BY a.draft_updated_at DESC LIMIT 200"
            ),
            params,
        ).all()
    out = []
    for r in rows:
        draft = cast(AgentDraft, r.draft)
        issues = validate_draft(draft, connectors)
        out.append(
            {
                "id": r.id,
                "name": r.name,
                "purpose": r.purpose,
                "lifecycle": r.lifecycle,
                "draft_revision": r.draft_revision,
                "draft_updated_at": r.draft_updated_at,
                "created_at": r.created_at,
                "live_version": r.version_number,
                "has_unpublished_changes": r.content_hash is None or r.content_hash != content_hash(draft),
                "blockers": len(blockers(issues)),
                "warnings": len(warnings(issues)),
                "languages": [loc["code"] for loc in draft["locales"]],
            }
        )
    return out


# ---------------------------------------------------------------- create, edit, clone


def create_agent(
    idn: Identity,
    p: Principal,
    *,
    name: str,
    purpose: Purpose,
    business_name: str,
    locales: list[LocaleCode],
    idempotency_key: str | None = None,
) -> tuple[dict[str, Any], bool]:
    require(p, "agent.edit")
    if purpose == "campaign":
        raise FieldError("purpose", "Campaign agents arrive with campaigns (Phase 4).")
    unique = list(dict.fromkeys(locales))
    if not unique:
        raise FieldError("locales", "Pick at least one language.")
    draft = default_draft(purpose, business_name=business_name, timezone=DEFAULT_TIMEZONE, locales=unique)
    request = {"name": name, "purpose": purpose, "business_name": business_name, "locales": unique}
    with tx(idn, p) as s:

        def create() -> dict[str, Any]:
            new_id = s.execute(
                text(
                    "INSERT INTO agents (org_id, name, purpose, draft, draft_updated_by, created_by)"
                    " VALUES (:o, :n, :pu, CAST(:d AS jsonb), :by, :by) RETURNING id"
                ),
                {"o": p.org_id, "n": name, "pu": purpose, "d": json.dumps(draft), "by": p.ref},
            ).scalar_one()
            audit.record(
                s,
                p,
                "agent.created",
                target_type="agent",
                target_id=str(new_id),
                metadata={"purpose": purpose},
            )
            return {"id": str(new_id)}

        out, replayed = idempotency.run(s, p, idempotency_key, "agent.create", request, create)
        return _view(s, _agent(s, p, uuid.UUID(str(out["id"]))), p.org_id), replayed


def save_draft(
    idn: Identity,
    p: Principal,
    agent_id: uuid.UUID,
    draft: AgentDraft,
    *,
    expected_revision: int,
    name: str | None = None,
) -> dict[str, Any]:
    """Save with optimistic concurrency. Live versions are never touched."""
    require(p, "agent.edit")
    with tx(idn, p) as s:
        current = _agent(s, p, agent_id)
        if current.lifecycle == "archived":
            raise AgentArchivedError()
        row = s.execute(
            text(
                "UPDATE agents SET draft = CAST(:d AS jsonb), name = COALESCE(:n, name),"
                " draft_revision = draft_revision + 1, draft_updated_at = now(), draft_updated_by = :by"
                " WHERE org_id = :o AND id = :id AND draft_revision = :ev AND lifecycle <> 'archived'"
                " RETURNING draft_revision, draft_updated_at"
            ),
            {
                "d": json.dumps(draft),
                "n": name,
                "by": p.ref,
                "o": p.org_id,
                "id": agent_id,
                "ev": expected_revision,
            },
        ).first()
        if row is None:
            raise DraftConflictError(int(_agent(s, p, agent_id).draft_revision))
        return {"revision": row.draft_revision, "draft_updated_at": row.draft_updated_at}


def clone_agent(idn: Identity, p: Principal, agent_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.edit")
    with tx(idn, p) as s:
        src = _agent(s, p, agent_id)
        new_id = s.execute(
            text(
                "INSERT INTO agents (org_id, name, purpose, draft, draft_updated_by, created_by)"
                " VALUES (:o, :n, :pu, CAST(:d AS jsonb), :by, :by) RETURNING id"
            ),
            {
                "o": p.org_id,
                "n": f"{src.name} (copy)"[:60],
                "pu": src.purpose,
                "d": json.dumps(src.draft),
                "by": p.ref,
            },
        ).scalar_one()
        audit.record(
            s, p, "agent.cloned", target_type="agent", target_id=str(new_id), metadata={"from": str(src.id)}
        )
        return _view(s, _agent(s, p, new_id), p.org_id)


# ---------------------------------------------------------------- validation and readiness


def validation(idn: Identity, p: Principal, agent_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.read")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id)
        connectors = connector_status(s, p.org_id)
    issues = validate_draft(cast(AgentDraft, r.draft), connectors)
    return {
        "draft_revision": r.draft_revision,
        "issues": [i.as_dict() for i in issues],
        "blockers": len(blockers(issues)),
        "warnings": len(warnings(issues)),
        "connectors": connectors,
    }


READINESS_NOTE = (
    "Phone numbers and lead sources arrive with Calling (Phase 4). Until then, published versions run in "
    "rehearsals only."
)


def readiness(idn: Identity, p: Principal, agent_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.read")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id)
        connectors = connector_status(s, p.org_id)
        active = _active(s, p.org_id, agent_id)
        rehearsed = int(
            s.execute(
                text("SELECT count(*) FROM rehearsals WHERE org_id = :o AND agent_id = :a"),
                {"o": p.org_id, "a": agent_id},
            ).scalar_one()
        )
    issues = validate_draft(cast(AgentDraft, r.draft), connectors)
    bl = blockers(issues)
    base = f"/app/agents/{agent_id}"
    checklist = [
        {"id": "no_blockers", "label": "Draft has no blockers", "done": not bl, "href": base},
        {
            "id": "rehearsed",
            "label": "Rehearsed at least once",
            "done": rehearsed > 0,
            "href": f"{base}/rehearse",
        },
        {
            "id": "published",
            "label": "A version is published",
            "done": active is not None,
            "href": f"{base}/history",
        },
    ]
    if r.lifecycle == "archived":
        state, label = "archived", "Archived"
    elif r.lifecycle == "paused":
        state, label = "paused", "Paused, not answering"
    elif active is None:
        state = "not_published"
        label = f"Draft · {len(bl)} blocker(s)" if bl else "Draft · ready to publish"
    elif all(c["done"] for c in checklist):
        state, label = "ready", f"v{active.version_number} published"
    else:
        state, label = "needs_attention", f"v{active.version_number} published · setup incomplete"
    return {
        "state": state,
        "label": label,
        "blockers": [i.as_dict() for i in bl],
        "warnings": [i.as_dict() for i in warnings(issues)],
        "checklist": checklist,
        "note": READINESS_NOTE,
    }


# ---------------------------------------------------------------- publish


def _consume_nonce(s: Session, p: Principal, nonce: str, action: str) -> None:
    s.execute(
        text("DELETE FROM preview_nonces WHERE org_id = :o AND used_at < now() - interval '1 day'"),
        {"o": p.org_id},
    )
    used = s.execute(
        text(
            "INSERT INTO preview_nonces (org_id, nonce, action) VALUES (:o, :n, :a)"
            " ON CONFLICT DO NOTHING RETURNING nonce"
        ),
        {"o": p.org_id, "n": nonce, "a": action},
    ).first()
    if used is None:
        raise PreviewInvalidError("already used")


def _require_confirm(confirm: object, what: str) -> None:
    if confirm is not True:
        raise FieldError(
            "confirm", f"{what} needs confirm: true with a preview token. Request a preview first."
        )


def _ready_docs(s: Session, org_id: uuid.UUID, agent_id: uuid.UUID) -> list[dict[str, Any]]:
    return [dict(d) for d in ready_docs(s, org_id, agent_id)]


def _strip_docs(snapshot: Any) -> dict[str, Any]:
    out = dict(snapshot or {})
    out.pop("knowledge_docs", None)
    return out


NEXT_VERSION = (
    "SELECT COALESCE(max(version_number), 0) + 1 FROM agent_versions WHERE org_id = :o AND agent_id = :a"
)


def _next(s: Session, sql: str, org_id: uuid.UUID, agent_id: uuid.UUID) -> int:
    return int(s.execute(text(sql), {"o": org_id, "a": agent_id}).scalar_one())


def publish_preview(idn: Identity, p: Principal, agent_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.publish")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id)
        if r.lifecycle == "archived":
            raise AgentArchivedError()
        draft = cast(AgentDraft, r.draft)
        issues = validate_draft(draft, connector_status(s, p.org_id))
        active = _active(s, p.org_id, agent_id)
        docs = _ready_docs(s, p.org_id, agent_id)
        next_version = _next(
            s,
            NEXT_VERSION,
            p.org_id,
            agent_id,
        )
    snap = snapshot_from_draft(draft)
    can_publish = not blockers(issues)
    token = (
        preview_tokens(idn).issue(
            org=str(p.org_id),
            actor=p.ref,
            action="agent.publish",
            params={"agent_id": str(agent_id)},
            expected=str(r.draft_revision),
        )
        if can_publish
        else None
    )
    return {
        "issues": [i.as_dict() for i in issues],
        "can_publish": can_publish,
        "changes": diff(_strip_docs(active.snapshot) if active is not None else {}, snap),
        "next_version": next_version,
        "deployed_facts": len(snap["facts"]),
        "deployed_rules": len(snap["rules"]),
        "knowledge_documents": len(docs),
        "preview_token": token,
        "expected_revision": r.draft_revision,
        "effect": (
            f"Creates immutable version {next_version} and points new conversations to it. "
            "Conversations already in progress stay on their current version."
        ),
    }


def publish(
    idn: Identity,
    p: Principal,
    agent_id: uuid.UUID,
    *,
    confirm: object,
    preview_token: object,
    note: str | None = None,
) -> dict[str, Any]:
    require(p, "agent.publish")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id, lock=True)  # 404 for missing or foreign ids before any token handling
        _require_confirm(confirm, "Publishing")
        claims = preview_tokens(idn).verify(
            preview_token,
            org=str(p.org_id),
            actor=p.ref,
            action="agent.publish",
            params={"agent_id": str(agent_id)},
        )
        if r.lifecycle == "archived":
            raise AgentArchivedError()
        if claims.expected != str(r.draft_revision):
            raise PreviewStaleError("The draft changed after the preview. Preview again before publishing.")
        draft = cast(AgentDraft, r.draft)
        bl = blockers(validate_draft(draft, connector_status(s, p.org_id)))
        if bl:
            raise PublishBlockedError(bl)
        _consume_nonce(s, p, claims.nonce, "agent.publish")
        snap = snapshot_from_draft(draft)
        snap["knowledge_docs"] = cast(Any, _ready_docs(s, p.org_id, agent_id))
        snap_json = canonical_json(snap)
        number = _next(
            s,
            NEXT_VERSION,
            p.org_id,
            agent_id,
        )
        v = s.execute(
            text(
                "INSERT INTO agent_versions (org_id, agent_id, version_number, snapshot,"  # noqa: S608
                " snapshot_hash, content_hash, source_draft_revision, published_by, note)"
                " VALUES (:o, :a, :n, CAST(:snap AS jsonb), :sh, :ch, :rev, :by, :note)"
                f" RETURNING {VERSION_COLS}"
            ),
            {
                "o": p.org_id,
                "a": agent_id,
                "n": number,
                "snap": snap_json,
                "sh": hashlib.sha256(snap_json.encode()).hexdigest(),
                "ch": content_hash(draft),
                "rev": r.draft_revision,
                "by": p.ref,
                "note": (note or "").strip()[:200] or None,
            },
        ).one()
        _deploy(s, p, agent_id, v.id, "publish", v.note)
        s.execute(
            text(
                "UPDATE agents SET lifecycle = CASE WHEN lifecycle = 'paused' THEN 'paused' ELSE 'active' END"
                " WHERE org_id = :o AND id = :id"
            ),
            {"o": p.org_id, "id": agent_id},
        )
        audit.record(
            s,
            p,
            "agent.published",
            target_type="agent",
            target_id=str(agent_id),
            metadata={"version": number, "version_id": str(v.id)},
        )
        return _version_out(v, active_id=v.id)


def _deploy(
    s: Session, p: Principal, agent_id: uuid.UUID, version_id: uuid.UUID, kind: str, reason: str | None
) -> None:
    seq = _next(
        s,
        "SELECT COALESCE(max(seq), 0) + 1 FROM agent_deployments"
        " WHERE org_id = :o AND agent_id = :a AND channel = 'default'",
        p.org_id,
        agent_id,
    )
    s.execute(
        text(
            "INSERT INTO agent_deployments (org_id, agent_id, version_id, kind, seq, created_by, reason)"
            " VALUES (:o, :a, :v, :k, :seq, :by, :r)"
        ),
        {"o": p.org_id, "a": agent_id, "v": version_id, "k": kind, "seq": seq, "by": p.ref, "r": reason},
    )


def _version_out(v: Row[Any], *, active_id: uuid.UUID | None, snapshot: bool = False) -> dict[str, Any]:
    out = {
        **_version_summary(v),
        "source_draft_revision": v.source_draft_revision,
        "snapshot_hash": v.snapshot_hash,
        "is_active": v.id == active_id,
        "knowledge_documents": len((v.snapshot or {}).get("knowledge_docs", [])),
    }
    if snapshot:
        out["snapshot"] = v.snapshot
    return out


def list_versions(idn: Identity, p: Principal, agent_id: uuid.UUID) -> list[dict[str, Any]]:
    require(p, "agent.read")
    with tx(idn, p) as s:
        _agent(s, p, agent_id)
        active = _active(s, p.org_id, agent_id)
        rows = s.execute(
            text(
                f"SELECT {VERSION_COLS} FROM agent_versions WHERE org_id = :o AND agent_id = :a"  # noqa: S608
                " ORDER BY version_number DESC"
            ),
            {"o": p.org_id, "a": agent_id},
        ).all()
    active_id = active.id if active is not None else None
    return [_version_out(v, active_id=active_id) for v in rows]


def get_version(idn: Identity, p: Principal, agent_id: uuid.UUID, version_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.read")
    with tx(idn, p) as s:
        v = _version(s, p, agent_id, version_id)
        active = _active(s, p.org_id, agent_id)
    return _version_out(v, active_id=active.id if active is not None else None, snapshot=True)


def list_deployments(idn: Identity, p: Principal, agent_id: uuid.UUID) -> list[dict[str, Any]]:
    require(p, "agent.read")
    with tx(idn, p) as s:
        _agent(s, p, agent_id)
        rows = s.execute(
            text(
                "SELECT d.id, d.kind, d.seq, v.id AS version_id, v.version_number, d.created_by, d.reason,"
                " d.created_at FROM agent_deployments d JOIN agent_versions v ON v.id = d.version_id"
                " WHERE d.org_id = :o AND d.agent_id = :a ORDER BY d.seq DESC LIMIT 200"
            ),
            {"o": p.org_id, "a": agent_id},
        ).all()
    return [dict(r._mapping) for r in rows]


# ---------------------------------------------------------------- rollback and restore


def rollback_preview(
    idn: Identity, p: Principal, agent_id: uuid.UUID, version_id: uuid.UUID
) -> dict[str, Any]:
    require(p, "agent.publish")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id)
        if r.lifecycle == "archived":
            raise AgentArchivedError()
        target = _version(s, p, agent_id, version_id)
        current = _active(s, p.org_id, agent_id)
        connectors = connector_status(s, p.org_id)
    if current is None:
        raise ConflictError("Nothing is published yet.")
    if current.id == target.id:
        raise ConflictError(f"Version {target.version_number} is already live.")
    issues = validate_draft(cast(AgentDraft, _strip_docs(target.snapshot)), connectors)
    can = not blockers(issues)
    return {
        "preview_token": preview_tokens(idn).issue(
            org=str(p.org_id),
            actor=p.ref,
            action="agent.rollback",
            params={"agent_id": str(agent_id), "version_id": str(version_id)},
            expected=str(current.id),
        )
        if can
        else None,
        "can_rollback": can,
        "issues": [i.as_dict() for i in blockers(issues)],
        "changes": diff(_strip_docs(current.snapshot), _strip_docs(target.snapshot)),
        "current_version": current.version_number,
        "target_version": target.version_number,
        "effect": (
            f"New conversations will use version {target.version_number} instead of "
            f"{current.version_number}. "
            "History and past conversations are unchanged; the draft is not modified."
        ),
    }


def rollback(
    idn: Identity,
    p: Principal,
    agent_id: uuid.UUID,
    version_id: uuid.UUID,
    *,
    confirm: object,
    preview_token: object,
    reason: str | None = None,
) -> dict[str, Any]:
    require(p, "agent.publish")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id, lock=True)
        target = _version(s, p, agent_id, version_id)
        _require_confirm(confirm, "Rollback")
        claims = preview_tokens(idn).verify(
            preview_token,
            org=str(p.org_id),
            actor=p.ref,
            action="agent.rollback",
            params={"agent_id": str(agent_id), "version_id": str(version_id)},
        )
        if r.lifecycle == "archived":
            raise AgentArchivedError()
        current = _active(s, p.org_id, agent_id)
        if current is None or str(current.id) != claims.expected:
            raise PreviewStaleError("The live version changed after the preview. Preview again.")
        bl = blockers(
            validate_draft(cast(AgentDraft, _strip_docs(target.snapshot)), connector_status(s, p.org_id))
        )
        if bl:
            raise PublishBlockedError(bl)
        _consume_nonce(s, p, claims.nonce, "agent.rollback")
        why = (reason or "").strip()[:200] or "Rollback"
        _deploy(s, p, agent_id, target.id, "rollback", why)
        audit.record(
            s,
            p,
            "agent.rolled_back",
            target_type="agent",
            target_id=str(agent_id),
            reason=why,
            metadata={"from": current.version_number, "to": target.version_number},
        )
        return _version_out(target, active_id=target.id)


def restore_to_draft(
    idn: Identity, p: Principal, agent_id: uuid.UUID, version_id: uuid.UUID
) -> dict[str, Any]:
    """Copy a version into the draft as a new revision. Deploys nothing; keeps unapproved items."""
    require(p, "agent.edit")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id, lock=True)
        if r.lifecycle == "archived":
            raise AgentArchivedError()
        v = _version(s, p, agent_id, version_id)
        current = cast(AgentDraft, r.draft)
        restored = cast(AgentDraft, copy.deepcopy(_strip_docs(v.snapshot)))
        fact_ids = {f["id"] for f in restored["facts"]}
        rule_ids = {x["id"] for x in restored["rules"]}
        restored["facts"] += [
            f for f in current["facts"] if f["status"] == "draft" and f["id"] not in fact_ids
        ]
        restored["rules"] += [
            x for x in current["rules"] if x["status"] == "draft" and x["id"] not in rule_ids
        ]
        clean = parse_draft(restored)
        row = s.execute(
            text(
                "UPDATE agents SET draft = CAST(:d AS jsonb), draft_revision = draft_revision + 1,"
                " draft_updated_at = now(), draft_updated_by = :by WHERE org_id = :o AND id = :id"
                " RETURNING draft_revision, draft_updated_at"
            ),
            {"d": json.dumps(clean), "by": p.ref, "o": p.org_id, "id": agent_id},
        ).one()
        audit.record(
            s,
            p,
            "agent.restored_to_draft",
            target_type="agent",
            target_id=str(agent_id),
            metadata={"version": v.version_number},
        )
        return {"revision": row.draft_revision, "draft_updated_at": row.draft_updated_at}


# ---------------------------------------------------------------- pause and archive


def set_paused(
    idn: Identity, p: Principal, agent_id: uuid.UUID, *, paused: bool, reason: str | None = None
) -> dict[str, Any]:
    require(p, "agent.publish")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id, lock=True)
        if r.lifecycle == "archived":
            raise AgentArchivedError()
        if _active(s, p.org_id, agent_id) is None:
            raise ConflictError("Publish a version before pausing or resuming.")
        s.execute(
            text("UPDATE agents SET lifecycle = :l WHERE org_id = :o AND id = :id"),
            {"l": "paused" if paused else "active", "o": p.org_id, "id": agent_id},
        )
        audit.record(
            s,
            p,
            "agent.paused" if paused else "agent.resumed",
            target_type="agent",
            target_id=str(agent_id),
            reason=(reason or "").strip()[:200] or None,
        )
        return _view(s, _agent(s, p, agent_id), p.org_id)


def archive(idn: Identity, p: Principal, agent_id: uuid.UUID, *, confirm_name: str) -> dict[str, Any]:
    require(p, "agent.archive")
    with tx(idn, p) as s:
        r = _agent(s, p, agent_id, lock=True)
        if r.lifecycle != "archived":
            if confirm_name.strip() != r.name:
                raise FieldError("confirm_name", "Type the agent name exactly to confirm.")
            s.execute(
                text(
                    "UPDATE agents SET lifecycle = 'archived', archived_at = now()"
                    " WHERE org_id = :o AND id = :id"
                ),
                {"o": p.org_id, "id": agent_id},
            )
            audit.record(
                s,
                p,
                "agent.archived",
                target_type="agent",
                target_id=str(agent_id),
                reason="Member confirmed archive; versions and rehearsal history are kept",
            )
        return _view(s, _agent(s, p, agent_id), p.org_id)


# ---------------------------------------------------------------- dashboard figures


def dashboard_figures(s: Session, org_id: uuid.UUID) -> dict[str, Any]:
    """Exact counts for the agent widgets, computed inside the caller's tenant transaction."""
    connectors = connector_status(s, org_id)
    rows = s.execute(
        text(
            "SELECT a.id, a.name, a.lifecycle, a.draft, v.content_hash FROM agents a LEFT JOIN LATERAL ("
            " SELECT v.content_hash FROM agent_deployments d JOIN agent_versions v ON v.id = d.version_id"
            " WHERE d.org_id = a.org_id AND d.agent_id = a.id AND d.channel = 'default'"
            " ORDER BY d.seq DESC LIMIT 1) v ON true"
            " WHERE a.org_id = :o AND a.lifecycle <> 'archived' ORDER BY a.name LIMIT 500"
        ),
        {"o": org_id},
    ).all()
    health = []
    unpublished = 0
    for r in rows:
        draft = cast(AgentDraft, r.draft)
        if r.content_hash is None or r.content_hash != content_hash(draft):
            unpublished += 1
        issues = validate_draft(draft, connectors)
        health.append(
            {
                "id": str(r.id),
                "label": r.name,
                "lifecycle": r.lifecycle,
                "blockers": len(blockers(issues)),
                "warnings": len(warnings(issues)),
                "href": f"/app/agents/{r.id}",
            }
        )
    health.sort(key=lambda h: (-int(h["blockers"]), -int(h["warnings"]), str(h["label"]).lower()))
    return {
        "live": sum(1 for r in rows if r.lifecycle == "active"),
        "unpublished": unpublished,
        "health": health[:8],
        "total": len(rows),
    }
