"""Teach from text: free text becomes *proposed* facts and rules, which a person selects and adds to
the draft as unapproved items. Nothing reaches callers until it is approved and published."""

from __future__ import annotations

import json
import uuid
from typing import Any, cast

from sqlalchemy import text

from codify_core.agents.draft import AgentDraft
from codify_core.agents.schema import parse_draft
from codify_core.db.engine import tenant_transaction
from codify_core.errors import ConflictError, NotFoundError
from codify_core.identity import audit
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import Principal, require
from codify_core.identity.service import Identity
from codify_core.knowledge.text import TeachProposal, propose_from_text


def teach(idn: Identity, p: Principal, agent_id: uuid.UUID, value: str) -> dict[str, Any]:
    require(p, "agent.edit")
    proposal = propose_from_text(value)
    if not proposal["facts"] and not proposal["rules"]:
        raise FieldError(
            "text", 'Nothing usable found. Write full sentences such as "We are open 9 am to 6 pm."'
        )
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        lifecycle = s.execute(
            text("SELECT lifecycle FROM agents WHERE org_id = :o AND id = :a"), {"o": p.org_id, "a": agent_id}
        ).scalar()
        if lifecycle is None:
            raise NotFoundError()
        new_id = s.execute(
            text(
                "INSERT INTO teach_drafts (org_id, agent_id, input_text, proposal, created_by)"
                " VALUES (:o, :a, :t, CAST(:p AS jsonb), :by) RETURNING id"
            ),
            {"o": p.org_id, "a": agent_id, "t": value, "p": json.dumps(proposal), "by": p.ref},
        ).scalar_one()
    return {"id": new_id, "status": "proposed", "proposal": proposal}


def apply_teach(
    idn: Identity,
    p: Principal,
    agent_id: uuid.UUID,
    teach_id: uuid.UUID,
    *,
    facts: list[str],
    rules: list[str],
) -> dict[str, Any]:
    """Add the selected proposals to the draft as unapproved items (a new draft revision)."""
    require(p, "agent.edit")
    with tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role) as s:
        agent = s.execute(
            text("SELECT lifecycle, draft FROM agents WHERE org_id = :o AND id = :a FOR UPDATE"),
            {"o": p.org_id, "a": agent_id},
        ).first()
        t = s.execute(
            text(
                "SELECT status, proposal FROM teach_drafts"
                " WHERE org_id = :o AND agent_id = :a AND id = :id FOR UPDATE"
            ),
            {"o": p.org_id, "a": agent_id, "id": teach_id},
        ).first()
        if agent is None or t is None:
            raise NotFoundError()
        if agent.lifecycle == "archived":
            raise ConflictError("Archived agents cannot be changed. Clone it to start again.")
        if t.status != "proposed":
            raise ConflictError("These suggestions were already added or discarded.")
        proposal = cast(TeachProposal, t.proposal)
        draft = cast(AgentDraft, agent.draft)
        add_facts = [f for f in proposal["facts"] if f["id"] in set(facts)]
        add_rules = [r for r in proposal["rules"] if r["id"] in set(rules)]
        if not add_facts and not add_rules:
            raise FieldError("facts", "Select at least one suggestion to add.")
        taken = {f["id"] for f in draft["facts"]} | {r["id"] for r in draft["rules"]}
        for f in add_facts:
            draft["facts"].append(
                {
                    "id": f["id"] if f["id"] not in taken else uuid.uuid4().hex[:8],
                    "topic": f["topic"][:60],
                    "question": f["question"][:300],
                    "answer": f["answer"][:1000],
                    "status": "draft",
                }
            )
        for r in add_rules:
            rid = r["id"] if r["id"] not in taken else uuid.uuid4().hex[:8]
            draft["rules"].append({"id": rid, "text": r["text"][:500], "status": "draft"})
        clean = parse_draft(draft)
        row = s.execute(
            text(
                "UPDATE agents SET draft = CAST(:d AS jsonb), draft_revision = draft_revision + 1,"
                " draft_updated_at = now(), draft_updated_by = :by WHERE org_id = :o AND id = :a"
                " RETURNING draft_revision"
            ),
            {"d": json.dumps(clean), "by": p.ref, "o": p.org_id, "a": agent_id},
        ).one()
        s.execute(
            text("UPDATE teach_drafts SET status = 'applied' WHERE org_id = :o AND id = :id"),
            {"o": p.org_id, "id": teach_id},
        )
        audit.record(
            s,
            p,
            "knowledge.taught",
            target_type="agent",
            target_id=str(agent_id),
            metadata={"facts": len(add_facts), "rules": len(add_rules)},
        )
    return {"added": len(add_facts) + len(add_rules), "revision": row.draft_revision}
