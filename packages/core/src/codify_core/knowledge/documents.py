"""Knowledge documents: upload → scan → store → index (worker) → tenant-scoped full-text search.

- Type and size allowlist and the scanner run *before* anything is stored.
- The upload, its blob and the ``knowledge.index`` outbox event commit in one transaction, so the
  worker always finds the file, and indexing is retried until it completes (outbox semantics).
- Indexing is idempotent and revision-aware: a stale or removed document is skipped.
- Retrieved passages are untrusted data, never instructions. Searches are filtered by workspace
  *and* by the exact document revisions a version pinned at publish time.
"""

from __future__ import annotations

import hashlib
import uuid
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.agents.draft import DocRef
from codify_core.db.engine import tenant_transaction
from codify_core.errors import ConflictError, NotFoundError
from codify_core.identity import audit
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import Principal, require
from codify_core.identity.service import Identity
from codify_core.knowledge.storage import DevOnlyScanner, ObjectStore, PostgresObjectStore, UploadScanner
from codify_core.knowledge.text import (
    MAX_UPLOAD_BYTES,
    UPLOAD_ALLOWLIST,
    chunk_text,
    extension,
    safe_filename,
    tokenize,
)
from codify_core.outbox import processing, store
from codify_core.runtime.engine import DocHit

STORE: ObjectStore = PostgresObjectStore()
SCANNER: UploadScanner = DevOnlyScanner()
INDEX_KIND = "knowledge.index"
DOC_COLS = (
    "id, agent_id, filename, mime_type, size_bytes, status, status_reason, revision, created_at, updated_at"
)


def _tx(idn: Identity, p: Principal) -> Any:
    return tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role)


def _agent_editable(s: Session, p: Principal, agent_id: uuid.UUID) -> None:
    lifecycle = s.execute(
        text("SELECT lifecycle FROM agents WHERE org_id = :o AND id = :a"), {"o": p.org_id, "a": agent_id}
    ).scalar()
    if lifecycle is None:
        raise NotFoundError()
    if lifecycle == "archived":
        raise ConflictError("Archived agents cannot be changed. Clone it to start again.")


def _doc(s: Session, p: Principal, agent_id: uuid.UUID, doc_id: uuid.UUID, *, lock: bool = False) -> Any:
    sql = (
        f"SELECT {DOC_COLS}, storage_key FROM knowledge_documents"  # noqa: S608 - constant columns
        " WHERE org_id = :o AND agent_id = :a AND id = :id AND status <> 'removed'"
    )
    r = s.execute(
        text(sql + (" FOR UPDATE" if lock else "")), {"o": p.org_id, "a": agent_id, "id": doc_id}
    ).first()
    if r is None:
        raise NotFoundError()
    return r


def _out(r: Any) -> dict[str, Any]:
    return {k: getattr(r, k) for k in (c.strip() for c in DOC_COLS.split(","))}


def upload_document(
    idn: Identity,
    p: Principal,
    agent_id: uuid.UUID,
    *,
    filename: str,
    data: bytes,
    scanner: UploadScanner | None = None,
    blobs: ObjectStore | None = None,
) -> dict[str, Any]:
    require(p, "agent.edit")
    scanner = scanner or SCANNER
    blobs = blobs or STORE
    name = safe_filename(filename)
    mime = UPLOAD_ALLOWLIST.get(extension(name))
    with _tx(idn, p) as s:
        _agent_editable(s, p, agent_id)  # 404 for foreign agents before looking at the file
        if mime is None:
            raise FieldError("file", "Only .txt, .md and .csv files are accepted.")
        if not data:
            raise FieldError("file", "The file is empty.")
        if len(data) > MAX_UPLOAD_BYTES:
            raise FieldError("file", "Files must be 200 KB or smaller.")
        if idn.settings.env == "production" and not scanner.production_grade:
            raise ConflictError("Uploads are disabled: no production malware scanner is configured.")
        if b"\x00" in data:
            raise FieldError("file", "The file does not look like text.")
        if scanner.scan(data) != "clean":
            raise FieldError("file", "The file was rejected by the scanner.")
        doc_id = uuid.uuid4()
        key = f"knowledge/{agent_id}/{doc_id}"
        blobs.put(s, p.org_id, key, data)
        row = s.execute(
            text(
                "INSERT INTO knowledge_documents (id, org_id, agent_id, filename, mime_type,"  # noqa: S608
                " size_bytes, sha256, storage_key, status, uploaded_by)"
                " VALUES (:id, :o, :a, :f, :m, :n, :h, :k, 'uploaded', :by)"
                f" RETURNING {DOC_COLS}"
            ),
            {
                "id": doc_id,
                "o": p.org_id,
                "a": agent_id,
                "f": name,
                "m": mime,
                "n": len(data),
                "h": hashlib.sha256(data).hexdigest(),
                "k": key,
                "by": p.ref,
            },
        ).one()
        store.enqueue(
            s, org_id=p.org_id, kind=INDEX_KIND, payload={"document_id": str(doc_id), "revision": 1}
        )
        audit.record(
            s,
            p,
            "knowledge.uploaded",
            target_type="knowledge_document",
            target_id=str(doc_id),
            metadata={"agent_id": str(agent_id), "bytes": len(data)},
        )
        return _out(row)


def list_documents(idn: Identity, p: Principal, agent_id: uuid.UUID) -> list[dict[str, Any]]:
    require(p, "agent.read")
    with _tx(idn, p) as s:
        exists = s.execute(
            text("SELECT 1 FROM agents WHERE org_id = :o AND id = :a"), {"o": p.org_id, "a": agent_id}
        ).first()
        if exists is None:
            raise NotFoundError()
        rows = s.execute(
            text(
                f"SELECT {DOC_COLS} FROM knowledge_documents"  # noqa: S608 - constant columns
                " WHERE org_id = :o AND agent_id = :a AND status <> 'removed'"
                " ORDER BY created_at DESC LIMIT 100"
            ),
            {"o": p.org_id, "a": agent_id},
        ).all()
    return [_out(r) for r in rows]


def reindex_document(idn: Identity, p: Principal, agent_id: uuid.UUID, doc_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.edit")
    with _tx(idn, p) as s:
        _agent_editable(s, p, agent_id)
        d = _doc(s, p, agent_id, doc_id, lock=True)
        row = s.execute(
            text(
                "UPDATE knowledge_documents SET status = 'uploaded', revision = revision + 1,"  # noqa: S608
                " status_reason = NULL, updated_at = now()"
                f" WHERE org_id = :o AND id = :id RETURNING {DOC_COLS}"
            ),
            {"o": p.org_id, "id": doc_id},
        ).one()
        store.enqueue(
            s,
            org_id=p.org_id,
            kind=INDEX_KIND,
            payload={"document_id": str(doc_id), "revision": int(d.revision) + 1},
        )
        return _out(row)


def remove_document(idn: Identity, p: Principal, agent_id: uuid.UUID, doc_id: uuid.UUID) -> None:
    """Remove from future versions and delete the stored file and its passages. Versions that pinned
    this document keep their reference but no longer find text for it."""
    require(p, "agent.edit")
    with _tx(idn, p) as s:
        _agent_editable(s, p, agent_id)
        d = _doc(s, p, agent_id, doc_id, lock=True)
        if d.storage_key:
            STORE.delete(s, p.org_id, d.storage_key)
        s.execute(
            text("DELETE FROM knowledge_chunks WHERE org_id = :o AND document_id = :id"),
            {"o": p.org_id, "id": doc_id},
        )
        s.execute(
            text(
                "UPDATE knowledge_documents SET status = 'removed', storage_key = NULL, updated_at = now()"
                " WHERE org_id = :o AND id = :id"
            ),
            {"o": p.org_id, "id": doc_id},
        )
        audit.record(s, p, "knowledge.removed", target_type="knowledge_document", target_id=str(doc_id))


@processing.handler(INDEX_KIND)
def index_document(s: Session, row: store.OutboxRow) -> None:
    """Worker: split the stored text into passages and index them. Runs in the outbox transaction."""
    doc_id = uuid.UUID(str(row.payload["document_id"]))
    revision = int(row.payload["revision"])
    d = s.execute(
        text(
            "SELECT status, revision, storage_key FROM knowledge_documents"
            " WHERE org_id = :o AND id = :id FOR UPDATE"
        ),
        {"o": row.org_id, "id": doc_id},
    ).first()
    if d is None or d.status == "removed" or d.revision != revision:
        return  # superseded by a newer revision, or removed
    data = STORE.get(s, row.org_id, d.storage_key) if d.storage_key else None
    chunks = chunk_text(data.decode("utf-8", errors="replace") if data else "")
    s.execute(
        text("DELETE FROM knowledge_chunks WHERE org_id = :o AND document_id = :id"),
        {"o": row.org_id, "id": doc_id},
    )
    if not chunks:
        status, reason = "failed", "No readable text found"
    else:
        s.execute(
            text(
                "INSERT INTO knowledge_chunks (org_id, document_id, revision, ordinal, text)"
                " VALUES (:o, :d, :r, :i, :t)"
            ),
            [{"o": row.org_id, "d": doc_id, "r": revision, "i": i, "t": c} for i, c in enumerate(chunks)],
        )
        status, reason = "ready", f"{len(chunks)} passage(s) indexed"
    s.execute(
        text(
            "UPDATE knowledge_documents SET status = :st, status_reason = :r, updated_at = now()"
            " WHERE org_id = :o AND id = :id"
        ),
        {"st": status, "r": reason, "o": row.org_id, "id": doc_id},
    )


def ready_docs(s: Session, org_id: uuid.UUID, agent_id: uuid.UUID) -> list[DocRef]:
    rows = s.execute(
        text(
            "SELECT id, revision FROM knowledge_documents"
            " WHERE org_id = :o AND agent_id = :a AND status = 'ready'"
            " ORDER BY created_at"
        ),
        {"o": org_id, "a": agent_id},
    ).all()
    return [{"id": str(r.id), "revision": int(r.revision)} for r in rows]


def search_chunks(s: Session, org_id: uuid.UUID, docs: list[DocRef], query: str) -> DocHit | None:
    """Best passage among the given document revisions, or None if too few query words match."""
    terms = list(dict.fromkeys(tokenize(query)))[:12]
    if not terms or not docs:
        return None
    rows = s.execute(
        text(
            "SELECT c.text, c.document_id FROM knowledge_chunks c,"
            " websearch_to_tsquery('simple', :q) AS query"
            " WHERE c.org_id = :o AND c.tsv @@ query AND (c.document_id, c.revision) IN ("
            " SELECT t.d, t.r FROM unnest(CAST(:ids AS uuid[]), CAST(:revs AS integer[])) AS t(d, r))"
            " ORDER BY ts_rank(c.tsv, query) DESC, c.ordinal LIMIT 5"
        ),
        {
            "q": " or ".join(terms),
            "o": org_id,
            "ids": [uuid.UUID(d["id"]) for d in docs],
            "revs": [int(d["revision"]) for d in docs],
        },
    ).all()
    for r in rows:
        overlap = sum(1 for t in terms if t in str(r.text).lower())
        if overlap >= min(2, len(terms)):
            return {"text": str(r.text), "document_id": str(r.document_id)}
    return None


class SqlKnowledge:
    """Knowledge lookup for the engine, bound to one transaction and one version's documents."""

    def __init__(self, s: Session, org_id: uuid.UUID, docs: list[DocRef]) -> None:
        self._s = s
        self._org = org_id
        self._docs = docs

    def search(self, query: str) -> DocHit | None:
        return search_chunks(self._s, self._org, self._docs, query)
