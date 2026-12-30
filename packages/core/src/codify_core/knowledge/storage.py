"""Ports for uploaded files: object storage and malware scanning.

``PostgresObjectStore`` keeps blobs in ``object_blobs`` under tenant RLS, inside the caller's
transaction (development, CI and small deployments; uploads are capped at 200 KB). An S3-compatible
adapter can implement the same port once storage credentials exist.

``DevOnlyScanner`` only recognises the EICAR test signature. It is NOT a malware scanner: in
production, uploads are refused unless a production-grade scanner is configured.
"""

from __future__ import annotations

import uuid
from typing import Literal, Protocol

from sqlalchemy import text
from sqlalchemy.orm import Session

ScanResult = Literal["clean", "infected"]
EICAR_MARKER = b"EICAR-STANDARD-ANTIVIRUS-TEST-FILE"


class ObjectStore(Protocol):
    def put(self, s: Session, org_id: uuid.UUID, key: str, data: bytes) -> None: ...

    def get(self, s: Session, org_id: uuid.UUID, key: str) -> bytes | None: ...

    def delete(self, s: Session, org_id: uuid.UUID, key: str) -> None: ...


class PostgresObjectStore:
    def put(self, s: Session, org_id: uuid.UUID, key: str, data: bytes) -> None:
        s.execute(
            text(
                "INSERT INTO object_blobs (org_id, key, content) VALUES (:o, :k, :c)"
                " ON CONFLICT (org_id, key) DO UPDATE SET content = EXCLUDED.content, created_at = now()"
            ),
            {"o": org_id, "k": key, "c": data},
        )

    def get(self, s: Session, org_id: uuid.UUID, key: str) -> bytes | None:
        value = s.execute(
            text("SELECT content FROM object_blobs WHERE org_id = :o AND key = :k"), {"o": org_id, "k": key}
        ).scalar()
        return None if value is None else bytes(value)

    def delete(self, s: Session, org_id: uuid.UUID, key: str) -> None:
        s.execute(text("DELETE FROM object_blobs WHERE org_id = :o AND key = :k"), {"o": org_id, "k": key})


class UploadScanner(Protocol):
    @property
    def production_grade(self) -> bool: ...

    def scan(self, data: bytes) -> ScanResult: ...


class DevOnlyScanner:
    production_grade = False

    def scan(self, data: bytes) -> ScanResult:
        return "infected" if EICAR_MARKER in data else "clean"
