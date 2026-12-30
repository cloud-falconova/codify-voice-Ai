"""/v1/agents and /v1/rehearsals: drafts, publishing, history, knowledge, rehearsals, evaluations.

Every handler goes through the domain layer, which checks permissions, tenancy (404 for foreign
ids) and state. Members and API keys may call these routes; API-key reach is capped by scope.
"""

from __future__ import annotations

import base64
import binascii
import uuid
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Response
from fastapi.concurrency import run_in_threadpool

from codify_api.agent_schemas import (
    AgentCatalogOut,
    AgentCreateIn,
    AgentListItemOut,
    AgentOut,
    ArchiveIn,
    ConnectionIn,
    ConnectionOut,
    DeploymentOut,
    DocumentIn,
    DocumentOut,
    DraftSavedOut,
    DraftSaveIn,
    EvaluationOut,
    PauseIn,
    PublishIn,
    PublishPreviewOut,
    ReadinessOut,
    RehearsalIn,
    RehearsalListItemOut,
    RehearsalOut,
    RollbackIn,
    RollbackPreviewOut,
    TeachAppliedOut,
    TeachApplyIn,
    TeachIn,
    TeachOut,
    TurnIn,
    TurnResultOut,
    ValidationOut,
    VersionOut,
)
from codify_api.deps import IdempotencyKey, IdentityDep, PrincipalDep
from codify_api.schemas import Done
from codify_core.agents import service as agents
from codify_core.agents.draft import ALL_LOCALES, LOCALE_LABELS, PURPOSES, SUPPORTED_LOCALES, TOOL_KEYS
from codify_core.agents.schema import to_draft
from codify_core.agents.validation import TOOL_CONNECTOR
from codify_core.identity.errors import FieldError
from codify_core.identity.rbac import require
from codify_core.knowledge import documents, teach
from codify_core.rehearsals import service as rehearsals
from codify_core.runtime.calendar import SCENARIOS
from codify_core.runtime.tools import TOOL_REGISTRY

router = APIRouter(prefix="/v1/agents", tags=["agents"])
rehearsal_router = APIRouter(prefix="/v1/rehearsals", tags=["agents"])
connections_router = APIRouter(prefix="/v1/workspace/connections", tags=["agents"])

AgentId = uuid.UUID


@router.get("/catalog", response_model=AgentCatalogOut)
async def catalog(p: PrincipalDep) -> AgentCatalogOut:
    require(p, "agent.read")
    return AgentCatalogOut.model_validate(
        {
            "locales": [
                {"code": c, "label": LOCALE_LABELS[c], "supported": c in SUPPORTED_LOCALES}
                for c in ALL_LOCALES
            ],
            "purposes": list(PURPOSES),
            "available_purposes": [x for x in PURPOSES if x != "campaign"],
            "tools": [{**TOOL_REGISTRY[k], "key": k, "connector": TOOL_CONNECTOR[k]} for k in TOOL_KEYS],
            "scenarios": list(SCENARIOS),
            "sample_inputs": list(rehearsals.SAMPLE_INPUTS),
            "test_turn_paise": rehearsals.TEST_TURN_PAISE,
        }
    )


@router.get("", response_model=list[AgentListItemOut])
async def list_agents(
    p: PrincipalDep,
    idn: IdentityDep,
    status: Literal["current", "draft", "live", "paused", "archived"] = "current",
    q: Annotated[str, Query(max_length=60)] = "",
) -> list[AgentListItemOut]:
    rows = await run_in_threadpool(lambda: agents.list_agents(idn, p, status=status, q=q))
    return [AgentListItemOut.model_validate(r) for r in rows]


@router.post("", status_code=201, response_model=AgentOut)
async def create_agent(
    body: AgentCreateIn,
    p: PrincipalDep,
    idn: IdentityDep,
    response: Response,
    idempotency_key: IdempotencyKey = None,
) -> AgentOut:
    out, replayed = await run_in_threadpool(
        lambda: agents.create_agent(
            idn,
            p,
            name=body.name,
            purpose=body.purpose,
            business_name=body.business_name,
            locales=list(body.locales),
            idempotency_key=idempotency_key,
        )
    )
    if replayed:
        response.headers["idempotent-replayed"] = "true"
    return AgentOut.model_validate(out)


@router.get("/{agent_id}", response_model=AgentOut)
async def get_agent(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> AgentOut:
    return AgentOut.model_validate(await run_in_threadpool(agents.get_agent, idn, p, agent_id))


@router.put("/{agent_id}/draft", response_model=DraftSavedOut)
async def save_draft(
    agent_id: AgentId, body: DraftSaveIn, p: PrincipalDep, idn: IdentityDep
) -> DraftSavedOut:
    draft = to_draft(body.draft)
    out = await run_in_threadpool(
        lambda: agents.save_draft(idn, p, agent_id, draft, expected_revision=body.revision, name=body.name)
    )
    return DraftSavedOut.model_validate(out)


@router.get("/{agent_id}/validation", response_model=ValidationOut)
async def validation(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> ValidationOut:
    return ValidationOut.model_validate(await run_in_threadpool(agents.validation, idn, p, agent_id))


@router.get("/{agent_id}/readiness", response_model=ReadinessOut)
async def readiness(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> ReadinessOut:
    return ReadinessOut.model_validate(await run_in_threadpool(agents.readiness, idn, p, agent_id))


@router.post("/{agent_id}/publish/preview", response_model=PublishPreviewOut)
async def publish_preview(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> PublishPreviewOut:
    return PublishPreviewOut.model_validate(await run_in_threadpool(agents.publish_preview, idn, p, agent_id))


@router.post("/{agent_id}/publish", response_model=VersionOut)
async def publish(agent_id: AgentId, body: PublishIn, p: PrincipalDep, idn: IdentityDep) -> VersionOut:
    out = await run_in_threadpool(
        lambda: agents.publish(
            idn, p, agent_id, confirm=body.confirm, preview_token=body.preview_token, note=body.note
        )
    )
    return VersionOut.model_validate(out)


@router.get("/{agent_id}/versions", response_model=list[VersionOut])
async def versions(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> list[VersionOut]:
    return [
        VersionOut.model_validate(v) for v in await run_in_threadpool(agents.list_versions, idn, p, agent_id)
    ]


@router.get("/{agent_id}/versions/{version_id}", response_model=VersionOut)
async def version(agent_id: AgentId, version_id: uuid.UUID, p: PrincipalDep, idn: IdentityDep) -> VersionOut:
    return VersionOut.model_validate(
        await run_in_threadpool(agents.get_version, idn, p, agent_id, version_id)
    )


@router.get("/{agent_id}/deployments", response_model=list[DeploymentOut])
async def deployments(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> list[DeploymentOut]:
    rows = await run_in_threadpool(agents.list_deployments, idn, p, agent_id)
    return [DeploymentOut.model_validate(d) for d in rows]


@router.post("/{agent_id}/versions/{version_id}/rollback/preview", response_model=RollbackPreviewOut)
async def rollback_preview(
    agent_id: AgentId, version_id: uuid.UUID, p: PrincipalDep, idn: IdentityDep
) -> RollbackPreviewOut:
    out = await run_in_threadpool(agents.rollback_preview, idn, p, agent_id, version_id)
    return RollbackPreviewOut.model_validate(out)


@router.post("/{agent_id}/versions/{version_id}/rollback", response_model=VersionOut)
async def rollback(
    agent_id: AgentId, version_id: uuid.UUID, body: RollbackIn, p: PrincipalDep, idn: IdentityDep
) -> VersionOut:
    out = await run_in_threadpool(
        lambda: agents.rollback(
            idn,
            p,
            agent_id,
            version_id,
            confirm=body.confirm,
            preview_token=body.preview_token,
            reason=body.reason,
        )
    )
    return VersionOut.model_validate(out)


@router.post("/{agent_id}/versions/{version_id}/restore", response_model=DraftSavedOut)
async def restore(
    agent_id: AgentId, version_id: uuid.UUID, p: PrincipalDep, idn: IdentityDep
) -> DraftSavedOut:
    out = await run_in_threadpool(agents.restore_to_draft, idn, p, agent_id, version_id)
    return DraftSavedOut.model_validate(out)


@router.post("/{agent_id}/pause", response_model=AgentOut)
async def pause(agent_id: AgentId, body: PauseIn, p: PrincipalDep, idn: IdentityDep) -> AgentOut:
    out = await run_in_threadpool(
        lambda: agents.set_paused(idn, p, agent_id, paused=body.paused, reason=body.reason)
    )
    return AgentOut.model_validate(out)


@router.post("/{agent_id}/archive", response_model=AgentOut)
async def archive(agent_id: AgentId, body: ArchiveIn, p: PrincipalDep, idn: IdentityDep) -> AgentOut:
    out = await run_in_threadpool(lambda: agents.archive(idn, p, agent_id, confirm_name=body.confirm_name))
    return AgentOut.model_validate(out)


@router.post("/{agent_id}/clone", status_code=201, response_model=AgentOut)
async def clone(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> AgentOut:
    return AgentOut.model_validate(await run_in_threadpool(agents.clone_agent, idn, p, agent_id))


# ---------------------------------------------------------------- knowledge


@router.get("/{agent_id}/documents", response_model=list[DocumentOut])
async def list_documents(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> list[DocumentOut]:
    rows = await run_in_threadpool(documents.list_documents, idn, p, agent_id)
    return [DocumentOut.model_validate(d) for d in rows]


def _decode(content: str) -> bytes:
    try:
        return base64.b64decode(content, validate=True)
    except (binascii.Error, ValueError):
        raise FieldError("file", "The file could not be read. Try uploading it again.") from None


@router.post("/{agent_id}/documents", status_code=201, response_model=DocumentOut)
async def upload_document(
    agent_id: AgentId, body: DocumentIn, p: PrincipalDep, idn: IdentityDep
) -> DocumentOut:
    data = _decode(body.content_base64)
    out = await run_in_threadpool(
        lambda: documents.upload_document(idn, p, agent_id, filename=body.filename, data=data)
    )
    return DocumentOut.model_validate(out)


@router.post("/{agent_id}/documents/{document_id}/reindex", response_model=DocumentOut)
async def reindex_document(
    agent_id: AgentId, document_id: uuid.UUID, p: PrincipalDep, idn: IdentityDep
) -> DocumentOut:
    return DocumentOut.model_validate(
        await run_in_threadpool(documents.reindex_document, idn, p, agent_id, document_id)
    )


@router.delete("/{agent_id}/documents/{document_id}", response_model=Done)
async def remove_document(
    agent_id: AgentId, document_id: uuid.UUID, p: PrincipalDep, idn: IdentityDep
) -> Done:
    await run_in_threadpool(documents.remove_document, idn, p, agent_id, document_id)
    return Done()


@router.post("/{agent_id}/teach", status_code=201, response_model=TeachOut)
async def teach_text(agent_id: AgentId, body: TeachIn, p: PrincipalDep, idn: IdentityDep) -> TeachOut:
    return TeachOut.model_validate(await run_in_threadpool(teach.teach, idn, p, agent_id, body.text))


@router.post("/{agent_id}/teach/{teach_id}/apply", response_model=TeachAppliedOut)
async def apply_teach(
    agent_id: AgentId, teach_id: uuid.UUID, body: TeachApplyIn, p: PrincipalDep, idn: IdentityDep
) -> TeachAppliedOut:
    out = await run_in_threadpool(
        lambda: teach.apply_teach(idn, p, agent_id, teach_id, facts=body.facts, rules=body.rules)
    )
    return TeachAppliedOut.model_validate(out)


# ---------------------------------------------------------------- rehearsals and evaluations


@router.post("/{agent_id}/rehearsals", status_code=201, response_model=RehearsalOut)
async def create_rehearsal(
    agent_id: AgentId, body: RehearsalIn, p: PrincipalDep, idn: IdentityDep
) -> RehearsalOut:
    out = await run_in_threadpool(
        lambda: rehearsals.create_rehearsal(
            idn,
            p,
            agent_id,
            source=body.source,
            version_id=body.version_id,
            channel=body.channel,
            scenario=body.scenario,
        )
    )
    return RehearsalOut.model_validate(out)


@router.get("/{agent_id}/rehearsals", response_model=list[RehearsalListItemOut])
async def list_rehearsals(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> list[RehearsalListItemOut]:
    rows = await run_in_threadpool(rehearsals.list_rehearsals, idn, p, agent_id)
    return [RehearsalListItemOut.model_validate(r) for r in rows]


@router.post("/{agent_id}/evaluations", status_code=201, response_model=EvaluationOut)
async def run_evaluation(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> EvaluationOut:
    return EvaluationOut.model_validate(await run_in_threadpool(rehearsals.run_evaluation, idn, p, agent_id))


@router.get("/{agent_id}/evaluations/latest", response_model=EvaluationOut | None)
async def latest_evaluation(agent_id: AgentId, p: PrincipalDep, idn: IdentityDep) -> EvaluationOut | None:
    out: dict[str, Any] | None = await run_in_threadpool(rehearsals.latest_evaluation, idn, p, agent_id)
    return None if out is None else EvaluationOut.model_validate(out)


@rehearsal_router.get("/{rehearsal_id}", response_model=RehearsalOut)
async def get_rehearsal(rehearsal_id: uuid.UUID, p: PrincipalDep, idn: IdentityDep) -> RehearsalOut:
    return RehearsalOut.model_validate(
        await run_in_threadpool(rehearsals.get_rehearsal, idn, p, rehearsal_id)
    )


@rehearsal_router.post("/{rehearsal_id}/turns", response_model=TurnResultOut)
async def rehearsal_turn(
    rehearsal_id: uuid.UUID, body: TurnIn, p: PrincipalDep, idn: IdentityDep
) -> TurnResultOut:
    out = await run_in_threadpool(
        lambda: rehearsals.rehearsal_turn(idn, p, rehearsal_id, said=body.text, interrupted=body.interrupted)
    )
    return TurnResultOut.model_validate(out)


# ---------------------------------------------------------------- connections


@connections_router.get("", response_model=list[ConnectionOut])
async def list_connections(p: PrincipalDep, idn: IdentityDep) -> list[ConnectionOut]:
    return [ConnectionOut.model_validate(c) for c in await run_in_threadpool(agents.list_connections, idn, p)]


@connections_router.put("/calendar", response_model=ConnectionOut)
async def set_calendar(body: ConnectionIn, p: PrincipalDep, idn: IdentityDep) -> ConnectionOut:
    out = await run_in_threadpool(lambda: agents.set_simulated_calendar(idn, p, enabled=body.enabled))
    return ConnectionOut.model_validate(out)
