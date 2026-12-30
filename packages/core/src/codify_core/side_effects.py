"""Durable intent → send → confirm ledger for external side effects.

Every call to a provider that changes the world (dial, booking, message, payment, webhook) is
recorded BEFORE the call with a stable idempotency key. Uncertain outcomes are reconciled by
asking the provider about that key; a side effect left ``unknown`` is never retried automatically.
"""

from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import dataclass
from typing import Any, Literal, Protocol

from sqlalchemy import text
from sqlalchemy.orm import Session

State = Literal["intended", "sent", "confirmed", "failed", "unknown"]


class ProviderTimeoutError(Exception):
    """The provider did not answer: the side effect may or may not have happened."""


@dataclass(frozen=True)
class Receipt:
    provider_ref: str
    evidence: dict[str, Any]


class IdempotentProvider(Protocol):
    name: str

    def perform(self, idempotency_key: str, request: dict[str, Any]) -> Receipt: ...

    def lookup(self, idempotency_key: str) -> Receipt | None: ...


@dataclass(frozen=True)
class EffectResult:
    state: State
    receipt: Receipt | None
    performed_call: bool


def _request_hash(request: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(request, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def current_state(session: Session, key: str) -> tuple[State, str | None] | None:
    r = session.execute(
        text("SELECT state, provider_ref FROM side_effects WHERE idempotency_key = :k"),
        {"k": key},
    ).one_or_none()
    return (r.state, r.provider_ref) if r else None


def _set(session: Session, key: str, state: State, receipt: Receipt | None = None) -> None:
    session.execute(
        text(
            "UPDATE side_effects SET state = :s, provider_ref = COALESCE(:ref, provider_ref),"
            " evidence = COALESCE(CAST(:ev AS jsonb), evidence), updated_at = now()"
            " WHERE idempotency_key = :k"
        ),
        {
            "s": state,
            "ref": receipt.provider_ref if receipt else None,
            "ev": json.dumps(receipt.evidence) if receipt else None,
            "k": key,
        },
    )


def execute(
    session: Session, *, org_id: uuid.UUID, provider: IdempotentProvider, key: str, request: dict[str, Any]
) -> EffectResult:
    """Perform a side effect at most once per key (within the caller's tenant transaction)."""
    existing = session.execute(
        text("SELECT state, request_hash FROM side_effects WHERE idempotency_key = :k FOR UPDATE"), {"k": key}
    ).one_or_none()
    if existing is not None:
        if existing.request_hash != _request_hash(request):
            raise ValueError("idempotency key reused with a different request")
        if existing.state == "confirmed":
            return EffectResult("confirmed", None, performed_call=False)
        if existing.state in ("sent", "unknown"):
            return reconcile(session, provider=provider, key=key)
        if existing.state == "failed":
            return EffectResult("failed", None, performed_call=False)
    else:
        session.execute(
            text(
                "INSERT INTO side_effects (org_id, idempotency_key, provider, request_hash, state)"
                " VALUES (:org, :k, :p, :h, 'intended')"
            ),
            {"org": org_id, "k": key, "p": provider.name, "h": _request_hash(request)},
        )
    _set(session, key, "sent")
    try:
        receipt = provider.perform(key, request)
    except ProviderTimeoutError:
        _set(session, key, "unknown")
        return EffectResult("unknown", None, performed_call=True)
    _set(session, key, "confirmed", receipt)
    return EffectResult("confirmed", receipt, performed_call=True)


def reconcile(session: Session, *, provider: IdempotentProvider, key: str) -> EffectResult:
    """Ask the provider whether the effect happened. Never re-performs it."""
    found = provider.lookup(key)
    if found is not None:
        _set(session, key, "confirmed", found)
        session.execute(
            text("UPDATE side_effects SET reconciled_at = now() WHERE idempotency_key = :k"), {"k": key}
        )
        return EffectResult("confirmed", found, performed_call=False)
    _set(session, key, "unknown")
    session.execute(
        text("UPDATE side_effects SET reconciled_at = now() WHERE idempotency_key = :k"), {"k": key}
    )
    return EffectResult("unknown", None, performed_call=False)
