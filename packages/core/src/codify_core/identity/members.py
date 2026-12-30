"""Workspace members and invitations."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from codify_core.db.engine import global_transaction, tenant_transaction
from codify_core.errors import ConflictError, NotFoundError
from codify_core.identity import audit, email, idempotency
from codify_core.identity.errors import InvalidLinkError
from codify_core.identity.rbac import ForbiddenError, Principal, Role, can, require, require_user
from codify_core.identity.service import Actor, Identity, normalise_email
from codify_core.security.tokens import digest, new_secret

INVITE_TTL = timedelta(days=7)


def _tx(idn: Identity, p: Principal) -> Any:
    return tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role)


def list_members(idn: Identity, p: Principal) -> list[dict[str, Any]]:
    require(p, "members.read")
    with _tx(idn, p) as s:
        rows = s.execute(
            text(
                "SELECT user_id, name, email, role, joined_at, mfa_enabled FROM member_profiles()"
                " ORDER BY joined_at, user_id"
            )
        ).all()
    # Two-step status of teammates is security information: only owners see it.
    show_mfa = can(p.role, "members.manage")
    return [
        {
            "user_id": str(r.user_id),
            "name": r.name,
            "email": r.email,
            "role": r.role,
            "joined_at": r.joined_at.isoformat(),
            "mfa_enabled": bool(r.mfa_enabled) if show_mfa else None,
        }
        for r in rows
    ]


def _owner_count(s: Session, org_id: uuid.UUID) -> int:
    return int(
        s.execute(
            text("SELECT count(*) FROM memberships WHERE org_id = :o AND role = 'owner'"), {"o": org_id}
        ).scalar_one()
    )


def _membership_for_update(s: Session, org_id: uuid.UUID, user_id: uuid.UUID) -> Role:
    # Lock every owner row too, so two concurrent demotions cannot both pass the last-owner check.
    s.execute(
        text("SELECT 1 FROM memberships WHERE org_id = :o AND role = 'owner' FOR UPDATE"), {"o": org_id}
    )
    role: Role | None = s.execute(
        text("SELECT role FROM memberships WHERE org_id = :o AND user_id = :u FOR UPDATE"),
        {"o": org_id, "u": user_id},
    ).scalar()
    if role is None:
        raise NotFoundError()
    return role


def change_role(idn: Identity, p: Principal, user_id: uuid.UUID, role: Role) -> None:
    require_user(p)
    require(p, "members.manage")
    with _tx(idn, p) as s:
        current = _membership_for_update(s, p.org_id, user_id)
        if current == "owner" and role != "owner" and _owner_count(s, p.org_id) <= 1:
            raise ConflictError("A workspace needs at least one owner.")
        s.execute(
            text("UPDATE memberships SET role = :r WHERE org_id = :o AND user_id = :u"),
            {"r": role, "o": p.org_id, "u": user_id},
        )
        audit.record(
            s,
            p,
            "member.role_changed",
            target_type="user",
            target_id=str(user_id),
            metadata={"from": current, "to": role},
        )


def remove_member(idn: Identity, p: Principal, user_id: uuid.UUID) -> None:
    require_user(p)
    if user_id != p.user_id:
        require(p, "members.manage")
    with _tx(idn, p) as s:
        current = _membership_for_update(s, p.org_id, user_id)
        if current == "owner" and _owner_count(s, p.org_id) <= 1:
            raise ConflictError("A workspace needs at least one owner.")
        s.execute(
            text("DELETE FROM memberships WHERE org_id = :o AND user_id = :u"), {"o": p.org_id, "u": user_id}
        )
        # Keys belong to the person who made them; they must not come back if that person is re-invited.
        keys = s.execute(
            text(
                "UPDATE api_keys SET revoked_at = now() WHERE org_id = :o AND created_by = :u"
                " AND revoked_at IS NULL"
            ),
            {"o": p.org_id, "u": user_id},
        )
        audit.record(
            s,
            p,
            "member.removed",
            target_type="user",
            target_id=str(user_id),
            metadata={"role": current, "api_keys_revoked": int(getattr(keys, "rowcount", 0))},
        )


def invite(
    idn: Identity, p: Principal, *, email_addr: str, role: Role, idempotency_key: str | None = None
) -> tuple[dict[str, Any], bool]:
    try:
        return _invite(idn, p, email_addr=email_addr, role=role, idempotency_key=idempotency_key)
    except IntegrityError:
        # Two invitations to the same address raced on the open-invitation index; the other one won.
        raise ConflictError("An invitation to that address was just sent.") from None


def _invite(
    idn: Identity, p: Principal, *, email_addr: str, role: Role, idempotency_key: str | None
) -> tuple[dict[str, Any], bool]:
    require_user(p)
    require(p, "members.manage")
    if role == "owner":
        raise ForbiddenError("Invite as admin, then change the role once they've joined.")
    email_norm = normalise_email(email_addr)

    with _tx(idn, p) as s:

        def create() -> dict[str, Any]:
            member = s.execute(
                text("SELECT 1 FROM member_profiles() WHERE email_norm = :e"), {"e": email_norm}
            ).first()
            if member:
                raise ConflictError("That person is already a member.")
            s.execute(
                text(
                    "UPDATE invitations SET revoked_at = now() WHERE org_id = :o AND email_norm = :e"
                    " AND accepted_at IS NULL AND revoked_at IS NULL"
                ),
                {"o": p.org_id, "e": email_norm},
            )
            token = new_secret("cvi")
            inv_id = uuid.uuid4()
            expires = datetime.now(UTC) + INVITE_TTL
            s.execute(
                text(
                    "INSERT INTO invitations (id, org_id, email_norm, role, token_hash, invited_by,"
                    " expires_at)"
                    " VALUES (:id, :o, :e, :r, :h, :by, :exp)"
                ),
                {
                    "id": inv_id,
                    "o": p.org_id,
                    "e": email_norm,
                    "r": role,
                    "h": digest(token),
                    "by": p.user_id,
                    "exp": expires,
                },
            )
            org_name = s.execute(
                text("SELECT name FROM organizations WHERE id = :o"), {"o": p.org_id}
            ).scalar_one()
            email.enqueue(
                s,
                to=email_norm,
                template="invitation",
                params={
                    "org_name": org_name,
                    "role": role,
                    "url": f"{idn.settings.public_web_url}/invite?token={token}",
                },
            )
            audit.record(
                s,
                p,
                "invitation.created",
                target_type="invitation",
                target_id=str(inv_id),
                metadata={"role": role},
            )
            return {"id": str(inv_id), "email": email_norm, "role": role, "expires_at": expires.isoformat()}

        return idempotency.run(
            s, p, idempotency_key, "invitation.create", {"email": email_norm, "role": role}, create
        )


def list_invitations(idn: Identity, p: Principal) -> list[dict[str, Any]]:
    require(p, "members.manage")
    with _tx(idn, p) as s:
        rows = s.execute(
            text(
                "SELECT id, email_norm, role, created_at, expires_at FROM invitations WHERE org_id = :o"
                " AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()"
                " ORDER BY created_at DESC"
            ),
            {"o": p.org_id},
        ).all()
    return [
        {
            "id": str(r.id),
            "email": r.email_norm,
            "role": r.role,
            "created_at": r.created_at.isoformat(),
            "expires_at": r.expires_at.isoformat(),
        }
        for r in rows
    ]


def revoke_invitation(idn: Identity, p: Principal, invitation_id: uuid.UUID) -> None:
    require_user(p)
    require(p, "members.manage")
    with _tx(idn, p) as s:
        done = s.execute(
            text(
                "UPDATE invitations SET revoked_at = now() WHERE id = :id"
                " AND accepted_at IS NULL AND revoked_at IS NULL"
            ),
            {"id": invitation_id},
        )
        if getattr(done, "rowcount", 0) != 1:
            raise NotFoundError()
        audit.record(s, p, "invitation.revoked", target_type="invitation", target_id=str(invitation_id))


def accept_invitation(idn: Identity, actor: Actor, token: str) -> tuple[uuid.UUID, str]:
    with global_transaction(idn.factory) as s:
        row = s.execute(
            text("SELECT invitation_id, org_id FROM auth_resolve_invitation(:h)"), {"h": digest(token)}
        ).first()
    if row is None:
        raise InvalidLinkError()
    # Context org comes from the database row the secret resolved to, never from the request.
    with tenant_transaction(idn.factory, org_id=row.org_id, user_id=actor.user_id, role="viewer") as s:
        inv = s.execute(
            text(
                "SELECT email_norm, role FROM invitations WHERE id = :id"
                " AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE"
            ),
            {"id": row.invitation_id},
        ).first()
        if inv is None:
            raise InvalidLinkError()
        mine = s.execute(
            text("SELECT email_norm FROM users WHERE id = :u"), {"u": actor.user_id}
        ).scalar_one()
        if mine != inv.email_norm:
            raise ForbiddenError("This invitation was sent to a different email address.")
        s.execute(
            text(
                "INSERT INTO memberships (org_id, user_id, role) VALUES (:o, :u, :r)"
                " ON CONFLICT (org_id, user_id) DO NOTHING"
            ),
            {"o": row.org_id, "u": actor.user_id, "r": inv.role},
        )
        s.execute(
            text("UPDATE invitations SET accepted_at = now(), accepted_by = :u WHERE id = :id"),
            {"u": actor.user_id, "id": row.invitation_id},
        )
        audit.record(
            s,
            Principal(actor.user_id, row.org_id, inv.role),
            "invitation.accepted",
            target_type="invitation",
            target_id=str(row.invitation_id),
        )
    return row.org_id, idn.switch_org(actor, row.org_id)
