"""The agent draft document: its shape, the supported options, and the starter draft.

A draft is a plain JSON document (stored as ``jsonb``). These TypedDicts describe it for the
type checker; input is validated by :mod:`codify_core.agents.schema` before it is stored, so code
that reads a stored draft can rely on this shape. Published versions store a *snapshot*: the draft
with only approved facts and rules, plus the knowledge documents pinned at publish time.
"""

from __future__ import annotations

import copy
from typing import Literal, NotRequired, TypedDict, get_args

LocaleCode = Literal["te-IN", "en-IN", "hi-IN", "ta-IN", "kn-IN"]
SUPPORTED_LOCALES: tuple[LocaleCode, ...] = ("te-IN", "en-IN")
# Accepted in drafts but flagged as not evaluated: replies fall back to the default language.
PLANNED_LOCALES: tuple[LocaleCode, ...] = ("hi-IN", "ta-IN", "kn-IN")
ALL_LOCALES: tuple[LocaleCode, ...] = get_args(LocaleCode)
LOCALE_LABELS: dict[str, str] = {
    "te-IN": "Telugu",
    "en-IN": "English (India)",
    "hi-IN": "Hindi (planned)",
    "ta-IN": "Tamil (planned)",
    "kn-IN": "Kannada (planned)",
}

ToolKey = Literal[
    "calendar.check_availability",
    "calendar.book_appointment",
    "messaging.send_whatsapp_confirmation",
    "handoff.take_message",
]
TOOL_KEYS: tuple[ToolKey, ...] = get_args(ToolKey)

Purpose = Literal["inbound_receptionist", "instant_lead", "campaign"]
PURPOSES: tuple[Purpose, ...] = get_args(Purpose)
Tone = Literal["warm", "formal", "concise"]
ItemStatus = Literal["draft", "approved"]
Sensitivity = Literal["normal", "sensitive"]


class Identity(TypedDict):
    display_name: str
    business_name: str
    persona: str
    tone: Tone


class Modes(TypedDict):
    inbound: bool
    instant: bool


class Locale(TypedDict):
    code: LocaleCode
    greeting: str


class Fact(TypedDict):
    id: str
    topic: str
    question: str
    answer: str
    status: ItemStatus


class Rule(TypedDict):
    id: str
    text: str
    status: ItemStatus


class Variable(TypedDict):
    name: str
    type: Literal["string", "number", "date", "phone"]
    required: bool
    source: Literal["business", "caller", "lead"]
    default_value: str
    sensitivity: Sensitivity


class OutcomeField(TypedDict):
    key: str
    type: Literal["string", "boolean", "enum", "datetime"]
    description: str
    required: bool
    options: list[str]
    sensitivity: Sensitivity


class ToolBinding(TypedDict):
    key: ToolKey
    required: bool
    confirmation: Literal["caller_confirm", "none"]


class Escalation(TypedDict):
    mode: Literal["take_message", "human_transfer", "none"]
    target: str


class Voice(TypedDict):
    profile_id: str
    model: Literal["deterministic-test"]


class Settings(TypedDict):
    timezone: str
    max_duration_sec: int
    silence_timeout_sec: int
    recording: Literal["off", "with_notice"]
    disclosure: str


class DocRef(TypedDict):
    id: str
    revision: int


class AgentDraft(TypedDict):
    identity: Identity
    modes: Modes
    locales: list[Locale]
    default_locale: LocaleCode
    instructions: str
    facts: list[Fact]
    rules: list[Rule]
    variables: list[Variable]
    outcomes: list[OutcomeField]
    tools: list[ToolBinding]
    escalation: Escalation
    voice: Voice
    settings: Settings
    # Present only on published snapshots: the knowledge document revisions pinned at publish time.
    knowledge_docs: NotRequired[list[DocRef]]


def snapshot_from_draft(d: AgentDraft) -> AgentDraft:
    """What a version deploys: only approved facts and rules (drafts never reach callers)."""
    snap = copy.copy(d)
    snap["facts"] = [f for f in d["facts"] if f["status"] == "approved"]
    snap["rules"] = [r for r in d["rules"] if r["status"] == "approved"]
    snap.pop("knowledge_docs", None)
    return snap


GREETINGS: dict[str, str] = {
    "te-IN": "నమస్కారం! {{business_name}} కి స్వాగతం. నేను మీకు ఎలా సహాయం చేయగలను?",
    "en-IN": "Hello, thank you for calling {{business_name}}. How can I help you today?",
}


def default_draft(
    purpose: Purpose, *, business_name: str, timezone: str, locales: list[LocaleCode]
) -> AgentDraft:
    """Original starter for an appointment receptionist (sample wording, no real business data)."""
    codes: list[LocaleCode] = locales or ["te-IN", "en-IN"]
    default_locale: LocaleCode = "en-IN" if "en-IN" in codes else codes[0]
    return {
        "identity": {
            "display_name": "Reception assistant",
            "business_name": business_name,
            "persona": "A calm, helpful front-desk assistant who keeps answers short.",
            "tone": "warm",
        },
        "modes": {"inbound": purpose == "inbound_receptionist", "instant": purpose == "instant_lead"},
        "locales": [{"code": c, "greeting": GREETINGS.get(c, "")} for c in codes],
        "default_locale": default_locale,
        "instructions": (
            "Help callers book, check or understand appointments. Use only approved business facts. "
            "If you do not know an answer, say so and offer to take a message. "
            "Confirm the slot with the caller before booking."
        ),
        "facts": [],
        "rules": [],
        "variables": [
            {
                "name": "business_name",
                "type": "string",
                "required": True,
                "source": "business",
                "default_value": business_name,
                "sensitivity": "normal",
            }
        ],
        "outcomes": [
            {
                "key": "appointment_booked",
                "type": "boolean",
                "description": "True only when a booking receipt was received.",
                "required": True,
                "options": [],
                "sensitivity": "normal",
            },
            {
                "key": "appointment_time",
                "type": "datetime",
                "description": "Booked slot (business time zone).",
                "required": False,
                "options": [],
                "sensitivity": "normal",
            },
            {
                "key": "caller_name",
                "type": "string",
                "description": "Name the caller gave.",
                "required": False,
                "options": [],
                "sensitivity": "sensitive",
            },
            {
                "key": "callback_requested",
                "type": "boolean",
                "description": "Caller asked for a human callback.",
                "required": False,
                "options": [],
                "sensitivity": "normal",
            },
        ],
        "tools": [
            {"key": "calendar.check_availability", "required": True, "confirmation": "none"},
            {"key": "calendar.book_appointment", "required": True, "confirmation": "caller_confirm"},
            {"key": "handoff.take_message", "required": False, "confirmation": "none"},
        ],
        "escalation": {"mode": "take_message", "target": ""},
        "voice": {
            "profile_id": "sim-te-f1" if codes[0] == "te-IN" else "sim-en-f1",
            "model": "deterministic-test",
        },
        "settings": {
            "timezone": timezone,
            "max_duration_sec": 300,
            "silence_timeout_sec": 8,
            "recording": "off",
            "disclosure": "This is an automated assistant. You can ask for a person at any time.",
        },
    }
