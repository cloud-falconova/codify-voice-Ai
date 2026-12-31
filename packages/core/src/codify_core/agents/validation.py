"""Publish validation. Blockers prevent publishing; warnings never imply readiness.

Pure functions: connector state is passed in, so the same rules run in the API, the readiness
inspector and tests. Every issue names the exact draft field it is about, so the builder can jump
to it.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass
from typing import Literal, TypedDict
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from codify_core.agents.draft import SUPPORTED_LOCALES, AgentDraft, ToolKey

ConnectorState = Literal["verified", "unconfigured", "invalid", "revoked", "validating"]
ConnectorKind = Literal["calendar", "messaging"]


class ConnectorStatus(TypedDict):
    calendar: ConnectorState
    messaging: ConnectorState


TOOL_CONNECTOR: dict[ToolKey, ConnectorKind | None] = {
    "calendar.check_availability": "calendar",
    "calendar.book_appointment": "calendar",
    "messaging.send_whatsapp_confirmation": "messaging",
    "handoff.take_message": None,
}

Severity = Literal["blocker", "warning"]


@dataclass(frozen=True)
class Issue:
    severity: Severity
    code: str
    field: str  # exact source path, e.g. "locales[0].greeting"
    message: str
    fix: str

    def as_dict(self) -> dict[str, str]:
        return asdict(self)


VAR_REF = re.compile(r"\{\{\s*([^}]*?)\s*\}\}")
# Unfilled template placeholders such as [address], <time>, TBD, XXX, ____
RAW_PLACEHOLDER = re.compile(
    r"(\[(?:[^\]]{0,30}(?:address|time|date|name|phone|price|hours|location|city|insert|todo|tbd)[^\]]{0,30})\]"
    r"|<(?:[^>]{0,30}(?:address|time|date|name|phone|price|hours|location)[^>]{0,30})>"
    r"|\bTBD\b|\bTODO\b|\bXXX+\b|_{4,})",
    re.IGNORECASE,
)
_TZ_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_+\-]*(?:/[A-Za-z0-9_+\-]+){0,2}$")
_ALWAYS = re.compile(r"\balways\s+([a-z]+(?:\s+[a-z]+)?)")


def is_valid_timezone(name: str) -> bool:
    if not _TZ_NAME.match(name) or name.lower() in {"localtime", "posixrules"}:
        return False
    try:
        ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return False
    return True


def _text_fields(d: AgentDraft) -> list[tuple[str, str]]:
    out = [
        ("instructions", d["instructions"]),
        ("identity.persona", d["identity"]["persona"]),
        ("settings.disclosure", d["settings"]["disclosure"]),
    ]
    out += [(f"locales[{i}].greeting", loc["greeting"]) for i, loc in enumerate(d["locales"])]
    out += [
        (f"facts[{i}].answer", f["answer"]) for i, f in enumerate(d["facts"]) if f["status"] == "approved"
    ]
    out += [(f"rules[{i}].text", r["text"]) for i, r in enumerate(d["rules"]) if r["status"] == "approved"]
    return out


class _Collector:
    def __init__(self) -> None:
        self.issues: list[Issue] = []

    def block(self, code: str, field: str, message: str, fix: str) -> None:
        self.issues.append(Issue("blocker", code, field, message, fix))

    def warn(self, code: str, field: str, message: str, fix: str) -> None:
        self.issues.append(Issue("warning", code, field, message, fix))


def _basics(d: AgentDraft, c: _Collector) -> None:
    if not d["identity"]["business_name"].strip():
        c.block(
            "missing_business_name",
            "identity.business_name",
            "Business name is empty.",
            "Enter the business name callers will hear.",
        )
    if not d["modes"]["inbound"] and not d["modes"]["instant"]:
        c.block(
            "no_job_mode",
            "modes",
            "No job mode is enabled.",
            "Enable inbound reception or instant lead calls.",
        )
    if not d["locales"]:
        c.block("no_locales", "locales", "No languages selected.", "Add at least one supported language.")
    if not any(loc["code"] == d["default_locale"] for loc in d["locales"]):
        c.block(
            "missing_locale_fallback",
            "default_locale",
            f"Fallback language {d['default_locale']} is not in the language list.",
            "Pick a fallback language that is enabled.",
        )
    seen: set[str] = set()
    for i, loc in enumerate(d["locales"]):
        if not loc["greeting"].strip():
            c.block(
                "missing_greeting",
                f"locales[{i}].greeting",
                f"Greeting for {loc['code']} is empty.",
                "Write an original greeting for this language.",
            )
        if loc["code"] not in SUPPORTED_LOCALES:
            c.warn(
                "locale_not_evaluated",
                f"locales[{i}].code",
                f"{loc['code']} has not been evaluated; replies fall back to {d['default_locale']}.",
                "Remove it or run and review evaluations before relying on it.",
            )
        if loc["code"] in seen:
            c.block(
                "duplicate_locale",
                f"locales[{i}].code",
                f"{loc['code']} is listed twice.",
                "Remove the duplicate language.",
            )
        seen.add(loc["code"])
    if not d["instructions"].strip():
        c.block(
            "missing_instructions",
            "instructions",
            "Conversation instructions are empty.",
            "Describe what the agent should do.",
        )
    if not d["settings"]["disclosure"].strip():
        c.block(
            "missing_disclosure",
            "settings.disclosure",
            "Automation disclosure is empty.",
            "Tell callers they are speaking with an automated assistant.",
        )
    if not is_valid_timezone(d["settings"]["timezone"]):
        c.block(
            "invalid_timezone",
            "settings.timezone",
            f'"{d["settings"]["timezone"]}" is not a valid IANA time zone.',
            "Use a name such as Asia/Kolkata.",
        )


def _variables(d: AgentDraft, c: _Collector) -> None:
    defined = {v["name"] for v in d["variables"]}
    seen: set[str] = set()
    for i, v in enumerate(d["variables"]):
        if v["name"] in seen:
            c.block(
                "duplicate_variable",
                f"variables[{i}].name",
                f'Variable "{v["name"]}" is defined twice.',
                "Rename or remove one.",
            )
        seen.add(v["name"])
        if v["required"] and v["source"] == "business" and not v["default_value"].strip():
            c.block(
                "unresolved_required_variable",
                f"variables[{i}].default_value",
                f'Required business variable "{v["name"]}" has no value.',
                "Enter its value or make it optional.",
            )
    for field, value in _text_fields(d):
        for m in VAR_REF.finditer(value):
            name = m.group(1)
            if name not in defined:
                c.block(
                    "undefined_variable",
                    field,
                    f'"{{{{{name}}}}}" is used but not defined.',
                    f'Add a variable named "{name}" or remove the reference.',
                )
        raw = RAW_PLACEHOLDER.search(value)
        if raw:
            c.block(
                "unresolved_placeholder",
                field,
                f'Unfilled placeholder "{raw.group(0)}".',
                "Replace it with the real value or a defined {{variable}}.",
            )


def _tools(d: AgentDraft, connectors: ConnectorStatus, c: _Collector) -> None:
    bound: set[str] = set()
    for i, t in enumerate(d["tools"]):
        if t["key"] in bound:
            c.block(
                "duplicate_tool", f"tools[{i}].key", f"{t['key']} is bound twice.", "Remove the duplicate."
            )
        bound.add(t["key"])
        kind = TOOL_CONNECTOR[t["key"]]
        status = connectors[kind] if kind else "verified"
        if status != "verified":
            if t["required"]:
                c.block(
                    "required_tool_disconnected",
                    f"tools[{i}]",
                    f"Required action {t['key']} needs a verified {kind} connection (currently {status}).",
                    f"Connect and verify {kind} in Settings, or mark the action optional.",
                )
            else:
                c.warn(
                    "optional_tool_disconnected",
                    f"tools[{i}]",
                    f"{t['key']} is unavailable ({kind}: {status}); the agent will say it cannot do this.",
                    f"Connect {kind} or remove the action.",
                )
        if t["key"] == "calendar.book_appointment" and t["confirmation"] != "caller_confirm":
            c.block(
                "unsafe_action_config",
                f"tools[{i}].confirmation",
                "Booking without caller confirmation is not allowed.",
                'Set confirmation to "caller confirms".',
            )
    if "calendar.book_appointment" in bound and "calendar.check_availability" not in bound:
        c.block(
            "booking_without_availability",
            "tools",
            "Booking is enabled but availability checking is not.",
            "Add calendar.check_availability so only open slots are offered.",
        )


def _outcomes(d: AgentDraft, c: _Collector) -> None:
    seen: set[str] = set()
    for i, o in enumerate(d["outcomes"]):
        if o["key"] in seen:
            c.block(
                "duplicate_outcome",
                f"outcomes[{i}].key",
                f'Outcome "{o["key"]}" is defined twice.',
                "Rename or remove one.",
            )
        seen.add(o["key"])
        if o["type"] == "enum" and not o["options"]:
            c.block(
                "enum_without_options",
                f"outcomes[{i}].options",
                f'Outcome "{o["key"]}" is a choice field with no options.',
                "Add options.",
            )
        if not o["description"].strip():
            c.warn(
                "outcome_without_description",
                f"outcomes[{i}].description",
                f'Outcome "{o["key"]}" has no description.',
                "Describe when it should be filled so reviewers can check it.",
            )
    if not d["outcomes"]:
        c.warn(
            "no_outcomes",
            "outcomes",
            "No outcome fields defined; results will only show transcripts.",
            "Add at least one outcome field.",
        )


def _escalation_and_knowledge(d: AgentDraft, c: _Collector) -> None:
    esc = d["escalation"]
    if esc["mode"] == "human_transfer":
        if not esc["target"].strip():
            c.block(
                "missing_escalation_target",
                "escalation.target",
                "Human transfer has no target.",
                'Enter who receives transfers, or use "take a message".',
            )
        c.warn(
            "transfer_simulated",
            "escalation.mode",
            "Live human transfer needs telephony; rehearsals take a message instead.",
            'Use "take a message" until telephony is connected.',
        )
    approved = 0
    drafts = 0
    for i, f in enumerate(d["facts"]):
        if f["status"] != "approved":
            drafts += 1
            continue
        approved += 1
        if not f["question"].strip() or not f["answer"].strip():
            c.block(
                "incomplete_fact",
                f"facts[{i}]",
                "An approved fact is missing its question or answer.",
                "Complete it or move it back to draft.",
            )
    if approved == 0:
        c.warn(
            "no_approved_facts",
            "facts",
            "No approved business facts; the agent will say it does not know most answers.",
            "Add and approve facts such as hours, location and services.",
        )
    if drafts:
        c.warn(
            "unapproved_facts",
            "facts",
            f"{drafts} fact(s) are still drafts and will not be deployed.",
            "Review and approve them, or delete them.",
        )
    combined = "\n".join(
        [d["instructions"], *(r["text"] for r in d["rules"] if r["status"] == "approved")]
    ).lower()
    reported: set[str] = set()
    for m in _ALWAYS.finditer(combined):
        phrase = m.group(1)
        if f"never {phrase}" in combined and phrase not in reported:
            reported.add(phrase)
            c.warn(
                "conflicting_instructions",
                "instructions",
                f'Instructions say both "always {phrase}" and "never {phrase}".',
                "Remove one of the conflicting statements.",
            )
    if d["settings"]["recording"] == "with_notice" and "record" not in d["settings"]["disclosure"].lower():
        c.block(
            "recording_without_notice",
            "settings.disclosure",
            "Recording is enabled but the disclosure does not mention recording.",
            "Mention recording in the disclosure or turn recording off.",
        )


def validate_draft(d: AgentDraft, connectors: ConnectorStatus) -> list[Issue]:
    c = _Collector()
    _basics(d, c)
    _variables(d, c)
    _tools(d, connectors, c)
    _outcomes(d, c)
    _escalation_and_knowledge(d, c)
    return c.issues


def blockers(issues: list[Issue]) -> list[Issue]:
    return [i for i in issues if i.severity == "blocker"]


def warnings(issues: list[Issue]) -> list[Issue]:
    return [i for i in issues if i.severity == "warning"]
