"""Validation of agent drafts submitted by people or API clients.

The models mirror :mod:`codify_core.agents.draft` and reject unknown fields, so a stored draft
always has exactly the expected shape. Lengths and list sizes are capped here; publish validation
(:mod:`codify_core.agents.validation`) then checks meaning, such as undefined variables.
"""

from __future__ import annotations

from typing import Annotated, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from codify_core.agents.draft import AgentDraft, LocaleCode, ToolKey
from codify_core.identity.errors import FieldError

NAME = r"^[a-z][a-z0-9_]{0,39}$"
ITEM_ID = r"^[A-Za-z0-9_-]{1,40}$"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class IdentityModel(_Strict):
    display_name: str = Field(default="", max_length=60)
    business_name: str = Field(default="", max_length=80)
    persona: str = Field(default="", max_length=400)
    tone: Literal["warm", "formal", "concise"] = "warm"


class ModesModel(_Strict):
    inbound: bool
    instant: bool


class LocaleModel(_Strict):
    code: LocaleCode
    greeting: str = Field(default="", max_length=400)


class FactModel(_Strict):
    id: str = Field(pattern=ITEM_ID)
    topic: str = Field(default="", max_length=60)
    question: str = Field(default="", max_length=300)
    answer: str = Field(default="", max_length=1000)
    status: Literal["draft", "approved"]


class RuleModel(_Strict):
    id: str = Field(pattern=ITEM_ID)
    text: str = Field(default="", max_length=500)
    status: Literal["draft", "approved"]


class VariableModel(_Strict):
    name: str = Field(pattern=NAME)
    type: Literal["string", "number", "date", "phone"]
    required: bool
    source: Literal["business", "caller", "lead"]
    default_value: str = Field(default="", max_length=200)
    sensitivity: Literal["normal", "sensitive"]


class OutcomeModel(_Strict):
    key: str = Field(pattern=NAME)
    type: Literal["string", "boolean", "enum", "datetime"]
    description: str = Field(default="", max_length=300)
    required: bool
    options: list[Annotated[str, Field(max_length=40)]] = Field(default_factory=list, max_length=20)
    sensitivity: Literal["normal", "sensitive"]


class ToolModel(_Strict):
    key: ToolKey
    required: bool
    confirmation: Literal["caller_confirm", "none"]


class EscalationModel(_Strict):
    mode: Literal["take_message", "human_transfer", "none"]
    target: str = Field(default="", max_length=80)


class VoiceModel(_Strict):
    profile_id: str = Field(max_length=40, pattern=r"^[a-z0-9-]{1,40}$")
    model: Literal["deterministic-test"] = "deterministic-test"


class SettingsModel(_Strict):
    timezone: str = Field(max_length=64)
    max_duration_sec: int = Field(ge=30, le=1800)
    silence_timeout_sec: int = Field(ge=3, le=60)
    recording: Literal["off", "with_notice"]
    disclosure: str = Field(default="", max_length=300)


class DraftModel(_Strict):
    identity: IdentityModel
    modes: ModesModel
    locales: list[LocaleModel] = Field(max_length=5)
    default_locale: LocaleCode
    instructions: str = Field(default="", max_length=6000)
    facts: list[FactModel] = Field(default_factory=list, max_length=200)
    rules: list[RuleModel] = Field(default_factory=list, max_length=100)
    variables: list[VariableModel] = Field(default_factory=list, max_length=50)
    outcomes: list[OutcomeModel] = Field(default_factory=list, max_length=40)
    tools: list[ToolModel] = Field(default_factory=list, max_length=10)
    escalation: EscalationModel
    voice: VoiceModel
    settings: SettingsModel


def to_draft(model: DraftModel) -> AgentDraft:
    """Drop blank options and return the plain document that is stored."""
    for o in model.outcomes:
        o.options = [x.strip() for x in o.options if x.strip()]
    return cast(AgentDraft, model.model_dump(mode="json"))


def parse_draft(raw: object) -> AgentDraft:
    """Validate a document that did not come through the API layer (restore, teach, clone)."""
    try:
        return to_draft(DraftModel.model_validate(raw))
    except ValidationError as exc:
        first = exc.errors()[0]
        raise FieldError(".".join(str(x) for x in first["loc"]) or "draft", str(first["msg"])) from None
