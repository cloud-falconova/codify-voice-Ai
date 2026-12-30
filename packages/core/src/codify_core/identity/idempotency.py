"""Idempotency keys for consequential writes.

The key row is inserted in the same transaction as the write. A concurrent duplicate blocks on
the primary key until the first commits, then replays the stored response. Reusing a key with a
different request body is rejected. Responses that contain a one-time secret are stored with the
secret removed, so a replay never re-discloses it.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.errors import DomainError
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import Principal

SECRET_FIELDS = frozenset({"token"})


class IdempotencyKeyReusedError(DomainError):
    status = 422
    code = "idempotency_key_reused"

    def __init__(self) -> None:
        super().__init__("This Idempotency-Key was already used for a different request.")


def run(
    s: Session,
    principal: Principal,
    key: str | None,
    operation: str,
    request: dict[str, Any],
    action: Callable[[], dict[str, Any]],
) -> tuple[dict[str, Any], bool]:
    """Returns (response, replayed)."""
    if key is None:
        return action(), False
    if not 8 <= len(key) <= 200 or not key.isascii():
        raise FieldError("Idempotency-Key", "Use 8-200 ASCII characters.")
    request_hash = hashlib.sha256(
        json.dumps({"op": operation, "body": request}, sort_keys=True, default=str).encode()
    ).hexdigest()
    params = {"o": principal.org_id, "p": principal.ref, "k": key}
    inserted = s.execute(
        text(
            "INSERT INTO idempotency_keys (org_id, principal, key, operation, request_hash)"
            " VALUES (:o, :p, :k, :op, :h) ON CONFLICT DO NOTHING"
        ),
        {**params, "op": operation, "h": request_hash},
    )
    if getattr(inserted, "rowcount", 0) == 0:
        row = s.execute(
            text(
                "SELECT request_hash, response FROM idempotency_keys"
                " WHERE org_id = :o AND principal = :p AND key = :k"
            ),
            params,
        ).one()
        if row.request_hash != request_hash or row.response is None:
            raise IdempotencyKeyReusedError()
        return dict(row.response), True
    response = action()
    stored = {k: (None if k in SECRET_FIELDS else v) for k, v in response.items()}
    s.execute(
        text(
            "UPDATE idempotency_keys SET status_code = 200, response = CAST(:r AS jsonb)"
            " WHERE org_id = :o AND principal = :p AND key = :k"
        ),
        {**params, "r": json.dumps(stored, default=str)},
    )
    return response, False
