"""Request and response models for agents, knowledge, rehearsals and evaluations (Phase 3)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from codify_core.agents.draft import LocaleCode, Purpose, ToolKey
from codify_core.agents.schema import DraftModel
from codify_core.runtime.calendar import Scenario


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


# ---------------------------------------------------------------- requests


class AgentCreateIn(Strict):
    name: str = Field(min_length=2, max_length=60)
    purpose: Purpose
    business_name: str = Field(min_length=1, max_length=80)
    locales: list[LocaleCode] = Field(min_length=1, max_length=5)


class DraftSaveIn(Strict):
    draft: DraftModel
    revision: int = Field(ge=1)
    name: str | None = Field(default=None, min_length=2, max_length=60)


class PublishIn(Strict):
    confirm: bool = False
    preview_token: str | None = Field(default=None, max_length=2000)
    note: str | None = Field(default=None, max_length=200)


class RollbackIn(Strict):
    confirm: bool = False
    preview_token: str | None = Field(default=None, max_length=2000)
    reason: str | None = Field(default=None, max_length=200)


class PauseIn(Strict):
    paused: bool
    reason: str | None = Field(default=None, max_length=200)


class ArchiveIn(Strict):
    confirm_name: str = Field(max_length=60)


class DocumentIn(Strict):
    filename: str = Field(min_length=1, max_length=200)
    # Up to the request body limit, so oversized files get the friendly 200 KB message from the domain.
    content_base64: str = Field(min_length=1, max_length=900_000)


class TeachIn(Strict):
    text: str = Field(min_length=6, max_length=8000)


class TeachApplyIn(Strict):
    facts: list[str] = Field(default_factory=list, max_length=100)
    rules: list[str] = Field(default_factory=list, max_length=100)


class RehearsalIn(Strict):
    source: Literal["draft", "version"] = "draft"
    version_id: uuid.UUID | None = None
    channel: Literal["text", "voice_sim"] = "text"
    scenario: Scenario = "normal"


class TurnIn(Strict):
    text: str = Field(default="", max_length=1000)
    interrupted: bool = False


class ConnectionIn(Strict):
    enabled: bool


# ---------------------------------------------------------------- responses


class IssueOut(BaseModel):
    severity: Literal["blocker", "warning"]
    code: str
    field: str
    message: str
    fix: str


class VersionSummaryOut(BaseModel):
    id: uuid.UUID
    version_number: int
    published_by: str
    note: str | None
    created_at: datetime


class AgentOut(BaseModel):
    id: uuid.UUID
    name: str
    purpose: Purpose
    lifecycle: Literal["draft", "active", "paused", "archived"]
    draft: DraftModel
    draft_revision: int
    draft_updated_at: datetime
    created_at: datetime
    archived_at: datetime | None
    active_version: VersionSummaryOut | None
    has_unpublished_changes: bool


class AgentListItemOut(BaseModel):
    id: uuid.UUID
    name: str
    purpose: Purpose
    lifecycle: Literal["draft", "active", "paused", "archived"]
    draft_revision: int
    draft_updated_at: datetime
    created_at: datetime
    live_version: int | None
    has_unpublished_changes: bool
    blockers: int
    warnings: int
    languages: list[str]


class DraftSavedOut(BaseModel):
    revision: int
    draft_updated_at: datetime


class ConnectorsOut(BaseModel):
    calendar: str
    messaging: str


class ValidationOut(BaseModel):
    draft_revision: int
    issues: list[IssueOut]
    blockers: int
    warnings: int
    connectors: ConnectorsOut


class ChecklistItemOut(BaseModel):
    id: str
    label: str
    done: bool
    href: str


class ReadinessOut(BaseModel):
    state: Literal["ready", "needs_attention", "not_published", "paused", "archived"]
    label: str
    blockers: list[IssueOut]
    warnings: list[IssueOut]
    checklist: list[ChecklistItemOut]
    note: str


class DiffEntryOut(BaseModel):
    path: str
    before: Any = None
    after: Any = None


class PublishPreviewOut(BaseModel):
    issues: list[IssueOut]
    can_publish: bool
    changes: list[DiffEntryOut]
    next_version: int
    deployed_facts: int
    deployed_rules: int
    knowledge_documents: int
    preview_token: str | None
    expected_revision: int
    effect: str


class VersionOut(BaseModel):
    id: uuid.UUID
    version_number: int
    published_by: str
    note: str | None
    created_at: datetime
    source_draft_revision: int
    snapshot_hash: str
    is_active: bool
    knowledge_documents: int
    snapshot: dict[str, Any] | None = None


class DeploymentOut(BaseModel):
    id: uuid.UUID
    kind: Literal["publish", "rollback"]
    seq: int
    version_id: uuid.UUID
    version_number: int
    created_by: str
    reason: str | None
    created_at: datetime


class RollbackPreviewOut(BaseModel):
    preview_token: str | None
    can_rollback: bool
    issues: list[IssueOut]
    changes: list[DiffEntryOut]
    current_version: int
    target_version: int
    effect: str


class DocumentOut(BaseModel):
    id: uuid.UUID
    agent_id: uuid.UUID
    filename: str
    mime_type: str
    size_bytes: int
    status: Literal["uploaded", "indexing", "ready", "failed", "removed"]
    status_reason: str | None
    revision: int
    created_at: datetime
    updated_at: datetime


class ProposedFactOut(BaseModel):
    id: str
    topic: str
    question: str
    answer: str


class ProposedRuleOut(BaseModel):
    id: str
    text: str


class ProposalOut(BaseModel):
    facts: list[ProposedFactOut]
    rules: list[ProposedRuleOut]
    ignored: list[str]


class TeachOut(BaseModel):
    id: uuid.UUID
    status: str
    proposal: ProposalOut


class TeachAppliedOut(BaseModel):
    added: int
    revision: int


class LanguageOut(BaseModel):
    detected: Literal["te", "en", "unknown"]
    code_switch: bool
    script_telugu: bool
    roman_telugu_hits: int
    english_hits: int


class ActionOut(BaseModel):
    tool: ToolKey
    status: str
    reason: str | None
    simulated: bool
    execution_id: str
    reused: bool


class KnowledgeHitOut(BaseModel):
    source: Literal["fact", "document", "none"]
    id: str | None


class TraceOut(BaseModel):
    """Agent turns carry the full trace; caller turns carry only language and interruption."""

    mode: str | None = None
    language: LanguageOut | None = None
    reply_locale: str | None = None
    intent: str | None = None
    knowledge: KnowledgeHitOut | None = None
    actions: list[ActionOut] = Field(default_factory=list)
    interrupted: bool = False
    latency_ms: int | None = None
    outcome: dict[str, Any] = Field(default_factory=dict)
    ended: bool = False
    end_reason: str | None = None
    note: str | None = None


class RehearsalTurnOut(BaseModel):
    ordinal: int
    speaker: Literal["agent", "caller"]
    locale: str | None
    text: str
    trace: TraceOut
    created_at: datetime


class RehearsalOut(BaseModel):
    id: uuid.UUID
    agent_id: uuid.UUID
    source: Literal["draft", "version"]
    version_number: int | None
    channel: Literal["text", "voice_sim"]
    scenario: Scenario
    status: Literal["active", "ended"]
    usage_paise: int
    outcome: dict[str, Any]
    reply_locale: str | None
    created_at: datetime
    turns: list[RehearsalTurnOut]


class TurnResultOut(BaseModel):
    reply: str
    trace: TraceOut
    usage_paise: int
    status: Literal["active", "ended"]
    ended: bool
    outcome: dict[str, Any]
    turns: list[RehearsalTurnOut]


class RehearsalListItemOut(BaseModel):
    id: uuid.UUID
    source: Literal["draft", "version"]
    version_number: int | None
    channel: Literal["text", "voice_sim"]
    scenario: Scenario
    status: Literal["active", "ended"]
    usage_paise: int
    caller_turns: int
    created_at: datetime


class TranscriptLineOut(BaseModel):
    caller: str
    agent: str
    locale: str


class EvalResultOut(BaseModel):
    id: str
    title: str
    passed: bool
    skipped: str | None
    failures: list[str]
    needs_native_review: bool
    rubric: list[str]
    transcript: list[TranscriptLineOut]


class EvaluationOut(BaseModel):
    id: uuid.UUID
    suite: str
    source_draft_revision: int
    results: list[EvalResultOut]
    passed: int
    failed: int
    needs_review: int
    created_at: datetime


class ConnectionOut(BaseModel):
    kind: Literal["calendar", "messaging"]
    provider: str
    is_simulated: bool
    status: str
    status_reason: str | None
    verified_at: datetime | None
    updated_at: datetime | None


class LocaleOptionOut(BaseModel):
    code: LocaleCode
    label: str
    supported: bool


class ToolOptionOut(BaseModel):
    key: ToolKey
    label: str
    side_effect: bool
    description: str
    connector: str | None


class SampleInputOut(BaseModel):
    label: str
    text: str
    note: str


class AgentCatalogOut(BaseModel):
    locales: list[LocaleOptionOut]
    purposes: list[Purpose]
    available_purposes: list[Purpose]
    tools: list[ToolOptionOut]
    scenarios: list[Scenario]
    sample_inputs: list[SampleInputOut]
    test_turn_paise: int
