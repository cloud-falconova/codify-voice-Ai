"""Transactional email: enqueue inside the caller's transaction, deliver from the worker.

The application role can insert into ``email_outbox`` but never read it back, because messages
carry one-time links. Delivered (or abandoned) messages have their parameters scrubbed.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from typing import Any, Literal

from sqlalchemy import text
from sqlalchemy.orm import Session

Template = Literal["password_reset", "signup_existing", "signup_verify", "invitation"]


def enqueue(session: Session, *, to: str, template: Template, params: dict[str, Any]) -> None:
    session.execute(
        text(
            "INSERT INTO email_outbox (id, to_address, template, params)"
            " VALUES (:id, :to, :tpl, CAST(:p AS jsonb))"
        ),
        {"id": uuid.uuid4(), "to": to, "tpl": template, "p": json.dumps(params)},
    )


@dataclass(frozen=True)
class Rendered:
    subject: str
    body: str


def render(template: str, params: dict[str, Any]) -> Rendered:
    """Plain-text bodies only: nothing user-supplied is ever interpreted as markup."""
    if template == "password_reset":
        return Rendered(
            "Reset your Codify Voice password",
            "Someone asked to reset the password for this account.\n\n"
            f"Reset it here (the link works once and expires in 30 minutes):\n{params['url']}\n\n"
            "If this wasn't you, ignore this email. Your password has not changed.\n",
        )
    if template == "signup_verify":
        return Rendered(
            "Activate your Codify Voice account",
            "Someone started creating a Codify Voice account with this email address.\n\n"
            f"Activate it here (the link works once and expires in 24 hours):\n{params['url']}\n\n"
            "If this wasn't you, ignore this email. No account is created without this link.\n",
        )
    if template == "signup_existing":
        return Rendered(
            "Someone tried to sign up with your email",
            "Someone tried to create a Codify Voice account with this email address, which "
            "already has an account.\n\n"
            f"If it was you, sign in here: {params['url']}\n"
            "Forgot your password? Use 'Forgot password' on the sign-in page.\n",
        )
    if template == "invitation":
        org = str(params["org_name"]).replace("\n", " ")[:120]
        return Rendered(
            f"You're invited to {org} on Codify Voice",
            f"You've been invited to join {org} on Codify Voice as {params['role']}.\n\n"
            f"Accept the invitation (expires in 7 days):\n{params['url']}\n",
        )
    raise ValueError(f"unknown template {template!r}")
