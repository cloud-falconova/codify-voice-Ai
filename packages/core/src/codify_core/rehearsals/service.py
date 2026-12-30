"""Rehearsals: text or simulated-voice conversations with a draft or a published version.

Rehearsals are isolated from live data: they use the simulated calendar under their own scope,
record tool executions as ``simulated``, and never debit a balance. The usage figure is an
illustrative test rate shown to people, not a charge. Each turn locks the rehearsal row, so
concurrent turns for one rehearsal are processed one at a time.
"""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from typing import Any, Literal, cast

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.agents.draft import AgentDraft, DocRef, snapshot_from_draft
from codify_core.agents.service import AgentArchivedError, connector_status
from codify_core.db.engine import tenant_transaction
from codify_core.errors import ConflictError, NotFoundError
from codify_core.identity.rbac import Principal, require
from codify_core.identity.service import Identity
from codify_core.knowledge.documents import SqlKnowledge, ready_docs
from codify_core.runtime.calendar import Scenario, SqlSimulatedCalendar
from codify_core.runtime.engine import ConvState, RuntimeConfig, greet, handle_turn
from codify_core.runtime.evaluation import EVAL_SUITE, SUITE_ID, EvalResult, run_case, summarise
from codify_core.runtime.tools import SqlExecutionStore, ToolContext, ToolExecutor

TEST_TURN_PAISE = 15  # illustrative test rate per answered turn; never charged
Source = Literal["draft", "version"]
Channel = Literal["text", "voice_sim"]

SAMPLE_INPUTS: tuple[dict[str, str], ...] = (
    {"label": "Telugu booking", "text": "రేపు అపాయింట్‌మెంట్ కావాలి", "note": "Telugu script"},
    {"label": "Code-switching", "text": "naaku tomorrow 11:30 ki appointment kavali", "note": "Tenglish"},
    {"label": "English booking", "text": "I want to book an appointment tomorrow at 10am", "note": "English"},
    {
        "label": "Missing fact",
        "text": "Do you have parking for trucks?",
        "note": "Should answer that it does not know",
    },
    {"label": "WhatsApp", "text": "Please send me a WhatsApp confirmation", "note": "Must not promise"},
    {"label": "Escalation", "text": "Can I speak to a real person?", "note": "Offers a callback"},
    {"label": "Opt-out", "text": "Please do not call me again", "note": "Ends and records the opt-out"},
)


def _tx(idn: Identity, p: Principal) -> Any:
    return tenant_transaction(idn.factory, org_id=p.org_id, user_id=p.user_id, role=p.role)


def _executor(s: Session, cfg: RuntimeConfig) -> ToolExecutor:
    tc = ToolContext(
        cfg.org_id, "rehearsal", cfg.context_id, cfg.snapshot, cfg.connectors, True, cfg.scenario
    )
    return ToolExecutor(tc, SqlExecutionStore(s, tc), SqlSimulatedCalendar(s, cfg.org_id, cfg.context_id))


def _docs(snapshot: Any) -> list[DocRef]:
    return [
        {"id": str(d["id"]), "revision": int(d["revision"])}
        for d in (snapshot or {}).get("knowledge_docs", [])
    ]


def _config(s: Session, org_id: uuid.UUID, r: Any) -> RuntimeConfig:
    return RuntimeConfig(
        org_id=org_id,
        agent_id=r.agent_id,
        snapshot=cast(AgentDraft, r.snapshot),
        connectors=connector_status(s, org_id),
        scenario=cast(Scenario, r.scenario),
        context_id=f"reh:{r.id}",
        now=datetime.now(UTC),
    )


SESSION_COLS = (
    "r.id, r.agent_id, r.source, r.agent_version_id, r.snapshot, r.channel, r.scenario, r.state, r.status,"
    " r.usage_paise, r.created_by, r.created_at, r.updated_at"
)


def _session(s: Session, p: Principal, rehearsal_id: uuid.UUID, *, lock: bool = False) -> Any:
    sql = f"SELECT {SESSION_COLS} FROM rehearsals r WHERE r.org_id = :o AND r.id = :id"  # noqa: S608
    r = s.execute(text(sql + (" FOR UPDATE" if lock else "")), {"o": p.org_id, "id": rehearsal_id}).first()
    if r is None:
        raise NotFoundError()
    return r


def _turns(s: Session, org_id: uuid.UUID, rehearsal_id: uuid.UUID, after: int = -1) -> list[dict[str, Any]]:
    rows = s.execute(
        text(
            "SELECT ordinal, speaker, locale, text, trace, created_at FROM rehearsal_turns"
            " WHERE org_id = :o AND rehearsal_id = :r AND ordinal > :after ORDER BY ordinal"
        ),
        {"o": org_id, "r": rehearsal_id, "after": after},
    ).all()
    return [dict(t._mapping) for t in rows]


def _insert_turn(
    s: Session,
    org_id: uuid.UUID,
    rehearsal_id: uuid.UUID,
    ordinal: int,
    speaker: str,
    locale: str | None,
    said: str,
    trace: Any,
) -> None:
    s.execute(
        text(
            "INSERT INTO rehearsal_turns (org_id, rehearsal_id, ordinal, speaker, locale, text, trace)"
            " VALUES (:o, :r, :n, :sp, :l, :t, CAST(:tr AS jsonb))"
        ),
        {
            "o": org_id,
            "r": rehearsal_id,
            "n": ordinal,
            "sp": speaker,
            "l": locale,
            "t": said[:4000],
            "tr": json.dumps(trace),
        },
    )


def _view(s: Session, p: Principal, r: Any) -> dict[str, Any]:
    version_number = None
    if r.agent_version_id is not None:
        version_number = s.execute(
            text("SELECT version_number FROM agent_versions WHERE org_id = :o AND id = :v"),
            {"o": p.org_id, "v": r.agent_version_id},
        ).scalar()
    state = r.state or {}
    return {
        "id": r.id,
        "agent_id": r.agent_id,
        "source": r.source,
        "version_number": version_number,
        "channel": r.channel,
        "scenario": r.scenario,
        "status": r.status,
        "usage_paise": r.usage_paise,
        "outcome": state.get("outcome", {}),
        "reply_locale": state.get("locale"),
        "created_at": r.created_at,
        "turns": _turns(s, p.org_id, r.id),
    }


def create_rehearsal(
    idn: Identity,
    p: Principal,
    agent_id: uuid.UUID,
    *,
    source: Source,
    version_id: uuid.UUID | None,
    channel: Channel,
    scenario: Scenario,
) -> dict[str, Any]:
    require(p, "rehearsal.run")
    with _tx(idn, p) as s:
        agent = s.execute(
            text("SELECT id, lifecycle, draft FROM agents WHERE org_id = :o AND id = :a"),
            {"o": p.org_id, "a": agent_id},
        ).first()
        if agent is None:
            raise NotFoundError()
        if agent.lifecycle == "archived":
            raise AgentArchivedError()
        chosen: uuid.UUID | None = None
        if source == "version":
            sql = "SELECT id, snapshot FROM agent_versions WHERE org_id = :o AND agent_id = :a"
            params: dict[str, Any] = {"o": p.org_id, "a": agent_id}
            if version_id is not None:
                sql += " AND id = :v"
                params["v"] = version_id
            else:
                sql = (
                    "SELECT v.id, v.snapshot FROM agent_deployments d"
                    " JOIN agent_versions v ON v.id = d.version_id"
                    " WHERE d.org_id = :o AND d.agent_id = :a AND d.channel = 'default'"
                    " ORDER BY d.seq DESC LIMIT 1"
                )
            v = s.execute(text(sql), params).first()
            if v is None:
                if version_id is not None:
                    raise NotFoundError()
                raise ConflictError("No version is published yet. Rehearse the draft instead.")
            snapshot = dict(v.snapshot)
            chosen = v.id
        else:
            snapshot = dict(snapshot_from_draft(cast(AgentDraft, agent.draft)))
            snapshot["knowledge_docs"] = ready_docs(s, p.org_id, agent_id)
        rid = uuid.uuid4()
        cfg = RuntimeConfig(
            org_id=p.org_id,
            agent_id=agent_id,
            snapshot=cast(AgentDraft, snapshot),
            connectors=connector_status(s, p.org_id),
            scenario=scenario,
            context_id=f"reh:{rid}",
            now=datetime.now(UTC),
        )
        g = greet(cfg)
        s.execute(
            text(
                "INSERT INTO rehearsals (id, org_id, agent_id, source, agent_version_id, snapshot, channel,"
                " scenario, state, created_by) VALUES (:id, :o, :a, :src, :v, CAST(:snap AS jsonb), :ch, :sc,"
                " CAST(:st AS jsonb), :by)"
            ),
            {
                "id": rid,
                "o": p.org_id,
                "a": agent_id,
                "src": source,
                "v": chosen,
                "snap": json.dumps(snapshot),
                "ch": channel,
                "sc": scenario,
                "st": json.dumps(g.state),
                "by": p.ref,
            },
        )
        _insert_turn(s, p.org_id, rid, 0, "agent", g.state["locale"], g.reply, g.trace)
        return _view(s, p, _session(s, p, rid))


def rehearsal_turn(
    idn: Identity, p: Principal, rehearsal_id: uuid.UUID, *, said: str, interrupted: bool = False
) -> dict[str, Any]:
    require(p, "rehearsal.run")
    with _tx(idn, p) as s:
        r = _session(s, p, rehearsal_id, lock=True)
        if r.status == "ended":
            raise ConflictError("This rehearsal has ended. Start a new one to try again.")
        cfg = _config(s, p.org_id, r)
        result = handle_turn(
            cfg,
            cast(ConvState, r.state),
            said,
            tools=_executor(s, cfg),
            knowledge=SqlKnowledge(s, p.org_id, _docs(r.snapshot)),
            interrupted=interrupted,
        )
        last = int(
            s.execute(
                text(
                    "SELECT COALESCE(max(ordinal), 0) FROM rehearsal_turns"
                    " WHERE org_id = :o AND rehearsal_id = :r"
                ),
                {"o": p.org_id, "r": rehearsal_id},
            ).scalar_one()
        )
        _insert_turn(
            s,
            p.org_id,
            rehearsal_id,
            last + 1,
            "caller",
            None,
            said[:1000],
            {"interrupted": interrupted, "language": result.trace["language"]},
        )
        _insert_turn(
            s, p.org_id, rehearsal_id, last + 2, "agent", result.state["locale"], result.reply, result.trace
        )
        row = s.execute(
            text(
                "UPDATE rehearsals SET state = CAST(:st AS jsonb), status = :status,"
                " usage_paise = usage_paise + :u, updated_at = now()"
                " WHERE org_id = :o AND id = :id RETURNING usage_paise, status"
            ),
            {
                "st": json.dumps(result.state),
                "status": "ended" if result.state["ended"] else "active",
                "u": TEST_TURN_PAISE,
                "o": p.org_id,
                "id": rehearsal_id,
            },
        ).one()
        return {
            "reply": result.reply,
            "trace": result.trace,
            "usage_paise": row.usage_paise,
            "status": row.status,
            "ended": result.state["ended"],
            "outcome": result.state["outcome"],
            "turns": _turns(s, p.org_id, rehearsal_id, after=last),
        }


def get_rehearsal(idn: Identity, p: Principal, rehearsal_id: uuid.UUID) -> dict[str, Any]:
    require(p, "agent.read")
    with _tx(idn, p) as s:
        return _view(s, p, _session(s, p, rehearsal_id))


def list_rehearsals(idn: Identity, p: Principal, agent_id: uuid.UUID) -> list[dict[str, Any]]:
    require(p, "agent.read")
    with _tx(idn, p) as s:
        if (
            s.execute(
                text("SELECT 1 FROM agents WHERE org_id = :o AND id = :a"), {"o": p.org_id, "a": agent_id}
            ).first()
            is None
        ):
            raise NotFoundError()
        rows = s.execute(
            text(
                "SELECT r.id, r.source, v.version_number, r.channel, r.scenario, r.status, r.usage_paise,"
                " r.created_at,"
                " (SELECT count(*) FROM rehearsal_turns t WHERE t.org_id = r.org_id AND t.rehearsal_id = r.id"
                " AND t.speaker = 'caller') AS caller_turns"
                " FROM rehearsals r LEFT JOIN agent_versions v"
                " ON v.org_id = r.org_id AND v.id = r.agent_version_id"
                " WHERE r.org_id = :o AND r.agent_id = :a ORDER BY r.created_at DESC LIMIT 20"
            ),
            {"o": p.org_id, "a": agent_id},
        ).all()
    return [dict(r._mapping) for r in rows]


# ---------------------------------------------------------------- evaluations


def run_evaluation(idn: Identity, p: Principal, agent_id: uuid.UUID) -> dict[str, Any]:
    """Run the core suite against the current draft. Each case gets its own simulated calendar."""
    require(p, "rehearsal.run")
    with _tx(idn, p) as s:
        agent = s.execute(
            text("SELECT lifecycle, draft, draft_revision FROM agents WHERE org_id = :o AND id = :a"),
            {"o": p.org_id, "a": agent_id},
        ).first()
        if agent is None:
            raise NotFoundError()
        if agent.lifecycle == "archived":
            raise AgentArchivedError()
        snapshot = snapshot_from_draft(cast(AgentDraft, agent.draft))
        docs = ready_docs(s, p.org_id, agent_id)
        connectors = connector_status(s, p.org_id)
        run_id = uuid.uuid4()
        now = datetime.now(UTC)
        results: list[EvalResult] = []
        for case in EVAL_SUITE:
            cfg = RuntimeConfig(
                org_id=p.org_id,
                agent_id=agent_id,
                snapshot=snapshot,
                connectors=connectors,
                scenario=case.scenario,
                context_id=f"eval:{run_id}:{case.id}",
                now=now,
            )
            results.append(run_case(case, cfg, _executor(s, cfg), SqlKnowledge(s, p.org_id, docs)))
        passed, failed, review = summarise(results)
        row = s.execute(
            text(
                "INSERT INTO evaluation_runs (id, org_id, agent_id, suite, source_draft_revision, results,"
                " passed, failed, needs_review, created_by)"
                " VALUES (:id, :o, :a, :suite, :rev, CAST(:res AS jsonb), :pa, :fa, :nr, :by)"
                " RETURNING created_at"
            ),
            {
                "id": run_id,
                "o": p.org_id,
                "a": agent_id,
                "suite": SUITE_ID,
                "rev": agent.draft_revision,
                "res": json.dumps(results),
                "pa": passed,
                "fa": failed,
                "nr": review,
                "by": p.ref,
            },
        ).one()
    return {
        "id": run_id,
        "suite": SUITE_ID,
        "source_draft_revision": agent.draft_revision,
        "results": results,
        "passed": passed,
        "failed": failed,
        "needs_review": review,
        "created_at": row.created_at,
    }


def latest_evaluation(idn: Identity, p: Principal, agent_id: uuid.UUID) -> dict[str, Any] | None:
    require(p, "agent.read")
    with _tx(idn, p) as s:
        if (
            s.execute(
                text("SELECT 1 FROM agents WHERE org_id = :o AND id = :a"), {"o": p.org_id, "a": agent_id}
            ).first()
            is None
        ):
            raise NotFoundError()
        r = s.execute(
            text(
                "SELECT id, suite, source_draft_revision, results, passed, failed, needs_review, created_at"
                " FROM evaluation_runs WHERE org_id = :o AND agent_id = :a"
                " ORDER BY created_at DESC, id LIMIT 1"
            ),
            {"o": p.org_id, "a": agent_id},
        ).first()
    return None if r is None else dict(r._mapping)
