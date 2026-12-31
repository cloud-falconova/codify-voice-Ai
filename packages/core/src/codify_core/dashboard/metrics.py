"""Authorized dashboard values.

Rules: a value is only computed when the principal holds the widget's permission (otherwise the
widget is reported as ``forbidden`` with no data). Ratios with a zero denominator have no value
(rendered as "—"), never 0 %. Counts are exact integers. Everything is read in one tenant
transaction, so a dashboard is a consistent snapshot.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal
from zoneinfo import ZoneInfo

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.agents import service as agent_service
from codify_core.dashboard.catalog import CATALOG, DEFAULT_LAYOUT, WidgetDef
from codify_core.db.engine import tenant_transaction
from codify_core.identity.rbac import Principal, can
from codify_core.identity.service import Identity

IST = ZoneInfo("Asia/Kolkata")
Status = Literal["ok", "forbidden", "unavailable"]


def _scalar(s: Session, sql: str, **params: Any) -> int:
    return int(s.execute(text(sql), params).scalar_one() or 0)


def _members_total(s: Session, p: Principal) -> dict[str, Any]:
    return {"value": _scalar(s, "SELECT count(*) FROM memberships WHERE org_id = :o", o=p.org_id)}


def _members_by_role(s: Session, p: Principal) -> dict[str, Any]:
    rows: dict[str, int] = dict(
        s.execute(
            text("SELECT role, count(*) FROM memberships WHERE org_id = :o GROUP BY role"), {"o": p.org_id}
        ).all()
    )
    items = [{"label": r, "value": int(rows.get(r, 0))} for r in ("owner", "admin", "operator", "viewer")]
    return {"items": items, "denominator": sum(i["value"] for i in items)}


def _invitations_pending(s: Session, p: Principal) -> dict[str, Any]:
    sql = (
        "SELECT count(*) FROM invitations WHERE org_id = :o AND accepted_at IS NULL"
        " AND revoked_at IS NULL AND expires_at > now()"
    )
    return {"value": _scalar(s, sql, o=p.org_id)}


def _mfa_coverage(s: Session, p: Principal) -> dict[str, Any]:
    row = s.execute(
        text("SELECT count(*) AS total, count(*) FILTER (WHERE mfa_enabled) AS on FROM member_profiles()")
    ).one()
    total, on = int(row.total), int(row.on)
    return {"numerator": on, "denominator": total, "value": round(100 * on / total, 1) if total else None}


def _my_sessions(s: Session, p: Principal) -> dict[str, Any]:
    sql = (
        "SELECT count(*) FROM auth_sessions WHERE user_id = :u AND revoked_at IS NULL AND expires_at > now()"
    )
    return {"value": _scalar(s, sql, u=p.user_id)}


# A key only works while it is unrevoked, unexpired and its creator is still a member.
USABLE_KEY = (
    "k.org_id = :o AND k.revoked_at IS NULL AND k.expires_at > now() AND EXISTS ("
    "SELECT 1 FROM memberships m WHERE m.org_id = k.org_id AND m.user_id = k.created_by)"
)


def _api_keys_active(s: Session, p: Principal) -> dict[str, Any]:
    sql = f"SELECT count(*) FROM api_keys k WHERE {USABLE_KEY}"  # noqa: S608 - constant fragment
    return {"value": _scalar(s, sql, o=p.org_id)}


def _api_window(now: datetime) -> tuple[list[date], datetime]:
    today = now.astimezone(IST).date()
    days = [today - timedelta(days=d) for d in range(6, -1, -1)]
    start = datetime.combine(days[0], datetime.min.time(), tzinfo=IST)
    return days, start


def _api_requests_7d(s: Session, p: Principal, now: datetime) -> dict[str, Any]:
    days, start = _api_window(now)
    rows = s.execute(
        text(
            "SELECT (created_at AT TIME ZONE 'Asia/Kolkata')::date AS d, count(*) AS total,"
            " count(*) FILTER (WHERE status >= 400) AS errors FROM api_request_log"
            " WHERE org_id = :o AND created_at >= :start GROUP BY 1"
        ),
        {"o": p.org_id, "start": start},
    ).all()
    by_day = {r.d: (int(r.total), int(r.errors)) for r in rows}
    series = [
        {"date": d.isoformat(), "total": by_day.get(d, (0, 0))[0], "errors": by_day.get(d, (0, 0))[1]}
        for d in days
    ]
    return {"series": series, "value": sum(x["total"] for x in series)}


def _api_error_rate_7d(s: Session, p: Principal, now: datetime) -> dict[str, Any]:
    _, start = _api_window(now)
    row = s.execute(
        text(
            "SELECT count(*) AS total, count(*) FILTER (WHERE status >= 400) AS errors FROM api_request_log"
            " WHERE org_id = :o AND created_at >= :start"
        ),
        {"o": p.org_id, "start": start},
    ).one()
    total, errors = int(row.total), int(row.errors)
    return {
        "numerator": errors,
        "denominator": total,
        "value": round(100 * errors / total, 1) if total else None,
    }


ACTION_LABELS = {
    "org.created": "Workspace created",
    "invitation.created": "Invitation sent",
    "invitation.revoked": "Invitation revoked",
    "invitation.accepted": "Invitation accepted",
    "member.role_changed": "Role changed",
    "member.removed": "Member removed",
    "api_key.created": "API key created",
    "api_key.rotated": "API key rotated",
    "api_key.revoked": "API key revoked",
}


def _recent_activity(s: Session, p: Principal) -> dict[str, Any]:
    rows = s.execute(
        text(
            "SELECT id, action, target_type, actor_source, created_at FROM audit_events"
            " WHERE org_id = :o ORDER BY created_at DESC, id DESC LIMIT 6"
        ),
        {"o": p.org_id},
    ).all()
    return {
        "items": [
            {
                "id": str(r.id),
                "label": ACTION_LABELS.get(r.action, r.action),
                "action": r.action,
                "source": "API key" if r.actor_source.startswith("key:") else "Member",
                "at": r.created_at.isoformat(),
            }
            for r in rows
        ]
    }


def _alerts(s: Session, p: Principal) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    if can(p.role, "members.manage"):
        n = _scalar(s, "SELECT count(*) FROM member_profiles() WHERE NOT mfa_enabled")
        if n:
            items.append(
                {
                    "severity": "warning",
                    "label": f"{n} member{'s' if n != 1 else ''} without two-step verification",
                    "href": "/app/members",
                    "count": n,
                }
            )
        n = _scalar(
            s,
            "SELECT count(*) FROM invitations WHERE org_id = :o AND accepted_at IS NULL"
            " AND revoked_at IS NULL AND expires_at > now() AND expires_at < now() + interval '48 hours'",
            o=p.org_id,
        )
        if n:
            items.append(
                {
                    "severity": "info",
                    "label": f"{n} invitation{'s' if n != 1 else ''} expiring within 48 hours",
                    "href": "/app/members",
                    "count": n,
                }
            )
    if can(p.role, "developers.read"):
        n = _scalar(
            s,
            f"SELECT count(*) FROM api_keys k WHERE {USABLE_KEY}"  # noqa: S608 - constant fragment
            " AND k.expires_at < now() + interval '14 days'",
            o=p.org_id,
        )
        if n:
            items.append(
                {
                    "severity": "warning",
                    "label": f"{n} API key{'s' if n != 1 else ''} expiring within 14 days",
                    "href": "/app/developers",
                    "count": n,
                }
            )
    mine = s.execute(
        text("SELECT mfa_enabled_at IS NOT NULL FROM users WHERE id = :u"), {"u": p.user_id}
    ).scalar()
    if not mine:
        items.insert(
            0,
            {
                "severity": "warning",
                "label": "Your account has no two-step verification",
                "href": "/app/security",
                "count": 1,
            },
        )
    return {"items": items}


def _readiness(s: Session, p: Principal) -> dict[str, Any]:
    mfa = bool(
        s.execute(
            text("SELECT mfa_enabled_at IS NOT NULL FROM users WHERE id = :u"), {"u": p.user_id}
        ).scalar()
    )
    teammates = _scalar(s, "SELECT count(*) FROM memberships WHERE org_id = :o", o=p.org_id) > 1
    invited = (
        _scalar(
            s,
            "SELECT count(*) FROM invitations WHERE org_id = :o AND revoked_at IS NULL"
            " AND (accepted_at IS NOT NULL OR expires_at > now())",
            o=p.org_id,
        )
        > 0
    )
    items = [
        {"id": "mfa", "label": "Turn on two-step verification", "done": mfa, "href": "/app/security"},
        {"id": "team", "label": "Invite your team", "done": teammates or invited, "href": "/app/members"},
    ]
    if can(p.role, "developers.read"):
        keys = _scalar(s, "SELECT count(*) FROM api_keys WHERE org_id = :o", o=p.org_id) > 0
        items.append(
            {
                "id": "api",
                "label": "Connect your systems with an API key",
                "done": keys,
                "href": "/app/developers",
            }
        )
    done = sum(1 for i in items if i["done"])
    return {"items": items, "numerator": done, "denominator": len(items)}


Compute = Callable[[Session, Principal], dict[str, Any]]


def _agent_widgets() -> dict[str, Compute]:
    """The three agent widgets share one pass over the workspace's agents per snapshot."""
    cache: dict[uuid.UUID, dict[str, Any]] = {}

    def figures(s: Session, p: Principal) -> dict[str, Any]:
        if p.org_id not in cache:
            cache[p.org_id] = agent_service.dashboard_figures(s, p.org_id)
        return cache[p.org_id]

    return {
        "agents_published": lambda s, p: {"value": figures(s, p)["live"]},
        "agents_draft": lambda s, p: {"value": figures(s, p)["unpublished"]},
        "agent_health": lambda s, p: {
            "items": figures(s, p)["health"],
            "denominator": figures(s, p)["total"],
        },
    }


def _computers(now: datetime) -> dict[str, Compute]:
    return {
        **_agent_widgets(),
        "workspace_readiness": _readiness,
        "members_total": _members_total,
        "members_by_role": _members_by_role,
        "invitations_pending": _invitations_pending,
        "mfa_coverage": _mfa_coverage,
        "my_sessions": _my_sessions,
        "api_keys_active": _api_keys_active,
        "api_requests_7d": lambda s, p: _api_requests_7d(s, p, now),
        "api_error_rate_7d": lambda s, p: _api_error_rate_7d(s, p, now),
        "recent_activity": _recent_activity,
        "operational_alerts": _alerts,
    }


def _describe(w: WidgetDef, status: Status) -> dict[str, Any]:
    return {
        "id": w.id,
        "title": w.title,
        "category": w.category,
        "description": w.description,
        "kind": w.kind,
        "default_size": w.default_size,
        "unit": w.unit,
        "measurement": w.measurement,
        "time_range": w.time_range,
        "denominator_label": w.denominator,
        "drill_href": w.drill_href,
        "available_in": w.available_in,
        "status": status,
    }


def snapshot(idn: Identity, p: Principal, *, now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(UTC)
    computers = _computers(now)
    widgets: list[dict[str, Any]] = []
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        for w in CATALOG:
            if not w.available:
                widgets.append(_describe(w, "unavailable"))
            elif not can(p.role, w.permission):
                widgets.append(_describe(w, "forbidden"))
            else:
                widgets.append({**_describe(w, "ok"), "data": computers[w.id](s, p)})
    return {
        "generated_at": now.isoformat(),
        "timezone": "Asia/Kolkata",
        "simulated": False,
        "widgets": widgets,
    }


def default_layout(p: Principal) -> list[dict[str, str]]:
    profile = "manager" if can(p.role, "members.manage") or can(p.role, "developers.read") else "member"
    return [
        {"id": wid, "size": size}
        for wid, size in DEFAULT_LAYOUT[profile]
        if can(p.role, next(w.permission for w in CATALOG if w.id == wid))
    ]


def sanitize_layout(p: Principal, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Drop widgets the principal can no longer see or that no longer exist (layout migration)."""
    known = {w.id: w for w in CATALOG if w.available}
    return [i for i in items if i["id"] in known and can(p.role, known[i["id"]].permission)]
