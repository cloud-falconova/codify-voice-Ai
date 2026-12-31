"""Conversation engine: one caller turn in, one agent reply plus a trace out.

Orchestrates the deterministic test model, knowledge lookups and the policy-gated tool executor.
Success is only spoken after a receipt; unknown answers say so instead of guessing; disconnected
actions are never promised. The engine is pure apart from the injected tool executor and
knowledge lookup, so it runs the same way in rehearsals, evaluations and unit tests.
"""

from __future__ import annotations

import copy
import re
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal, Protocol, TypedDict

from codify_core.agents.draft import AgentDraft, ToolKey
from codify_core.agents.validation import ConnectorStatus
from codify_core.knowledge.text import match_fact
from codify_core.runtime.calendar import Scenario, Slot
from codify_core.runtime.language import LanguageResult, detect_language, requested_language
from codify_core.runtime.testmodel import (
    Intent,
    Loc,
    bare_name,
    classify,
    explicit_name,
    extract_date,
    extract_name,
    extract_time,
    format_date,
    format_time,
    is_pause,
    list_join,
    readback_reply,
    say,
)
from codify_core.runtime.tools import ToolResult

MAX_TURNS = 24
# Intents that leave a readback instead of answering it (the caller opts out, ends or asks for a person).
_LEAVES_READBACK = frozenset({"opt_out", "bye", "human", "whatsapp"})
Awaiting = Literal["none", "day", "time", "name", "confirm_booking", "confirm_message"]


class DocHit(TypedDict):
    text: str
    document_id: str


class Tools(Protocol):
    def run(self, tool: ToolKey, args: dict[str, Any], key: str) -> ToolResult: ...


class Knowledge(Protocol):
    def search(self, query: str) -> DocHit | None: ...


class NoKnowledge:
    def search(self, query: str) -> DocHit | None:
        return None


class Booking(TypedDict, total=False):
    date: str
    time: str
    name: str
    service: str


class Flags(TypedDict):
    opted_out: bool
    callback: bool
    booking_ref: str | None


class ConvState(TypedDict):
    locale: Loc
    turn: int
    silence_count: int
    awaiting: Awaiting
    booking: Booking
    offered: list[Slot]
    outcome: dict[str, Any]
    flags: Flags
    unanswered: list[str]
    ended: bool
    end_reason: str | None


class ActionTrace(TypedDict):
    tool: ToolKey
    status: str
    reason: str | None
    simulated: bool
    execution_id: str
    reused: bool


class KnowledgeTrace(TypedDict):
    source: Literal["fact", "document", "none"]
    id: str | None


class TurnTrace(TypedDict):
    mode: Literal["simulated"]
    language: LanguageResult | None
    reply_locale: Loc
    intent: str
    knowledge: KnowledgeTrace
    actions: list[ActionTrace]
    interrupted: bool
    latency_ms: int
    outcome: dict[str, Any]
    ended: bool
    end_reason: str | None
    note: str


@dataclass(frozen=True)
class ReturningCaller:
    name: str | None
    calls: int


@dataclass(frozen=True)
class RuntimeConfig:
    org_id: uuid.UUID
    agent_id: uuid.UUID
    snapshot: AgentDraft
    connectors: ConnectorStatus
    scenario: Scenario
    context_id: str
    now: datetime
    simulated: bool = True
    variables: dict[str, str] = field(default_factory=dict)
    returning_caller: ReturningCaller | None = None


@dataclass
class TurnResult:
    reply: str
    state: ConvState
    trace: TurnTrace


def _loc(code: str) -> Loc | None:
    if code == "te-IN":
        return "te-IN"
    if code == "en-IN":
        return "en-IN"
    return None


_VAR = re.compile(r"\{\{\s*([a-z0-9_]+)\s*\}\}")


def interpolate(value: str, cfg: RuntimeConfig) -> str:
    values = {v["name"]: v["default_value"] for v in cfg.snapshot["variables"]}
    values.update(cfg.variables)
    values.setdefault("business_name", cfg.snapshot["identity"]["business_name"])
    return _VAR.sub(lambda m: values.get(m.group(1), ""), value)


def fallback_locale(cfg: RuntimeConfig) -> Loc:
    first = _loc(cfg.snapshot["default_locale"])
    if first:
        return first
    for loc in cfg.snapshot["locales"]:
        candidate = _loc(loc["code"])
        if candidate:
            return candidate
    return "en-IN"


def _enabled(cfg: RuntimeConfig, loc: Loc) -> bool:
    return any(x["code"] == loc for x in cfg.snapshot["locales"])


def tool_usable(cfg: RuntimeConfig, key: ToolKey) -> bool:
    if not any(t["key"] == key for t in cfg.snapshot["tools"]):
        return False
    if key.startswith("calendar."):
        return cfg.connectors["calendar"] == "verified"
    if key.startswith("messaging."):
        return cfg.connectors["messaging"] == "verified"
    return True


def initial_state(cfg: RuntimeConfig) -> ConvState:
    return {
        "locale": fallback_locale(cfg),
        "turn": 0,
        "silence_count": 0,
        "awaiting": "none",
        "booking": {"service": "Appointment"},
        "offered": [],
        "outcome": {},
        "flags": {"opted_out": False, "callback": False, "booking_ref": None},
        "unanswered": [],
        "ended": False,
        "end_reason": None,
    }


def _trace(
    state: ConvState, intent: str, language: LanguageResult | None, started: float, note: str
) -> TurnTrace:
    return {
        "mode": "simulated",
        "language": language,
        "reply_locale": state["locale"],
        "intent": intent,
        "knowledge": {"source": "none", "id": None},
        "actions": [],
        "interrupted": False,
        "latency_ms": round((time.perf_counter() - started) * 1000),
        "outcome": dict(state["outcome"]),
        "ended": state["ended"],
        "end_reason": state["end_reason"],
        "note": note,
    }


def greet(cfg: RuntimeConfig) -> TurnResult:
    """Opening turn: disclosure, optional welcome back, then the greeting for the reply language."""
    started = time.perf_counter()
    state = initial_state(cfg)
    loc = state["locale"]
    greeting = next((x["greeting"] for x in cfg.snapshot["locales"] if x["code"] == loc), "")
    welcome = ""
    if cfg.returning_caller is not None:
        who = f", {cfg.returning_caller.name}" if cfg.returning_caller.name else ""
        welcome = say("welcome_back", loc, name=who)
    parts = [cfg.snapshot["settings"]["disclosure"], welcome, interpolate(greeting, cfg)]
    reply = " ".join(p for p in parts if p.strip())
    return TurnResult(
        reply, state, _trace(state, "greeting", None, started, "Greeting from the selected version.")
    )


class _Turn:
    """State for processing one caller turn."""

    def __init__(self, cfg: RuntimeConfig, prev: ConvState, tools: Tools, knowledge: Knowledge) -> None:
        self.cfg = cfg
        self.state: ConvState = copy.deepcopy(prev)
        self.tools = tools
        self.knowledge = knowledge
        self.parts: list[str] = []
        self.notes: list[str] = []
        self.actions: list[ActionTrace] = []
        self.knowledge_trace: KnowledgeTrace = {"source": "none", "id": None}
        self.can_message = (
            tool_usable(cfg, "handoff.take_message") and cfg.snapshot["escalation"]["mode"] != "none"
        )

    @property
    def loc(self) -> Loc:
        return self.state["locale"]

    def reply(self, key: str, **values: str) -> None:
        self.parts.append(say(key, self.loc, **values))

    def set_outcome(self, key: str, value: Any) -> None:
        if any(o["key"] == key for o in self.cfg.snapshot["outcomes"]):
            self.state["outcome"][key] = value

    def end(self, reason: str) -> None:
        self.state["ended"] = True
        self.state["end_reason"] = reason

    def run(self, tool: ToolKey, args: dict[str, Any], key: str) -> ToolResult:
        r = self.tools.run(tool, args, key)
        self.actions.append(
            {
                "tool": tool,
                "status": r.status,
                "reason": r.reason,
                "simulated": r.simulated,
                "execution_id": r.execution_id,
                "reused": r.reused,
            }
        )
        return r

    # ---------------------------------------------------------------- language

    def choose_language(self, text: str) -> LanguageResult | None:
        lang = detect_language(text) if text.strip() else None
        req = requested_language(text)
        want: Loc | None = None
        if req == "te":
            want = "te-IN"
        elif req == "en":
            want = "en-IN"
        elif lang is not None and lang["detected"] == "te":
            want = "te-IN"
        elif lang is not None and lang["detected"] == "en" and not lang["code_switch"]:
            want = "en-IN"
        if want and _enabled(self.cfg, want):
            self.state["locale"] = want
        elif want:
            self.notes.append(f"Caller used {want}, which is not enabled; replying in {self.loc}.")
        return lang

    # ---------------------------------------------------------------- intents

    def handle(self, intent: Intent, text: str) -> None:
        handlers = {
            "opt_out": self.opt_out,
            "bye": self.bye,
            "whatsapp": self.whatsapp,
            "human": self.human,
            "deny": self.deny,
        }
        if intent in handlers:
            handlers[intent]()
        elif intent in ("book", "availability") or self.entities_for_booking:
            self.booking_flow()
        elif intent in ("confirm", "give_name"):
            self.reply("anything_else")
        else:
            self.answer(text)

    entities_for_booking = False

    def opt_out(self) -> None:
        self.set_outcome("opted_out", True)
        self.state["flags"]["opted_out"] = True
        self.reply("opt_out")
        self.end("caller_opt_out")

    def bye(self) -> None:
        self.reply("bye")
        self.end("completed")

    def whatsapp(self) -> None:
        ref = self.state["flags"]["booking_ref"]
        if tool_usable(self.cfg, "messaging.send_whatsapp_confirmation") and ref:
            r = self.run(
                "messaging.send_whatsapp_confirmation", {"ref": ref}, f"{self.cfg.context_id}:wa:{ref}"
            )
            if r.ok:
                self.parts.append("Sent.")
            else:
                self.reply("whatsapp_unavailable")
        else:
            self.reply("whatsapp_unavailable")
            self.notes.append("WhatsApp not connected: refused to promise a message.")
        if ref:
            self.reply("note_reference", ref=ref)

    def human(self) -> None:
        if self.can_message:
            self.reply("human_offer")
            self.state["awaiting"] = "confirm_message"
        else:
            self.reply("unknown_no_message")

    def deny(self) -> None:
        self.reply("not_booked" if self.state["awaiting"] == "confirm_booking" else "anything_else")
        self.state["awaiting"] = "none"

    def take_message(self) -> None:
        reason = self.state["unanswered"][-1] if self.state["unanswered"] else "callback requested"
        r = self.run(
            "handoff.take_message", {"reason": reason}, f"{self.cfg.context_id}:msg:{self.state['turn']}"
        )
        if r.ok:
            self.set_outcome("callback_requested", True)
            self.state["flags"]["callback"] = True
            self.reply("message_taken")
        else:
            self.reply("message_failed")
        self.state["awaiting"] = "none"

    def book(self) -> None:
        b = self.state["booking"]
        day, at = b.get("date", ""), b.get("time", "")
        r = self.run(
            "calendar.book_appointment",
            {
                "slot": {"date": day, "time": at},
                "name": b.get("name"),
                "service": b.get("service", "Appointment"),
                "caller_confirmed": True,
                "offered": self.state["offered"],
            },
            f"{self.cfg.context_id}:book:{day}:{at}",
        )
        self.state["awaiting"] = "none"
        if r.ok:
            ref = str((r.receipt or {}).get("booking_id", "n/a"))
            self.state["flags"]["booking_ref"] = ref
            self.set_outcome("appointment_booked", True)
            self.set_outcome("appointment_time", f"{day}T{at}")
            self.reply("booked", date=format_date(day, self.loc), time=format_time(at, self.loc), ref=ref)
            return
        self.set_outcome("appointment_booked", False)
        if r.status == "unknown":
            self.set_outcome("callback_requested", True)
            self.state["flags"]["callback"] = True
            self.reply("book_unknown")
        elif r.status == "denied":
            self.reply("book_denied", reason=r.reason or "not allowed")
        else:
            self.reply("book_failed")
            if self.can_message:
                self.state["awaiting"] = "confirm_message"

    def booking_flow(self) -> None:
        st = self.state
        if not (
            tool_usable(self.cfg, "calendar.book_appointment")
            and tool_usable(self.cfg, "calendar.check_availability")
        ):
            self.reply("booking_unavailable")
            if self.can_message:
                st["awaiting"] = "confirm_message"
            self.notes.append("Booking action unavailable: offered a message instead of promising a booking.")
            return
        b = st["booking"]
        day = b.get("date")
        if not day:
            self.reply("ask_day")
            st["awaiting"] = "day"
            return
        avail = self.run(
            "calendar.check_availability", {"date": day}, f"{self.cfg.context_id}:avail:{day}:{st['turn']}"
        )
        if not avail.ok:
            self.reply("availability_failed")
            st["awaiting"] = "confirm_message" if self.can_message else "none"
            st["offered"] = []
            return
        slots: list[Slot] = list((avail.receipt or {}).get("slots", []))
        st["offered"] = slots
        times = list_join([format_time(s["time"], self.loc) for s in slots], self.loc)
        when = format_date(day, self.loc)
        at = b.get("time")
        if not slots:
            self.reply("no_slots", date=when)
            b.pop("date", None)
            st["awaiting"] = "day"
        elif not at:
            self.reply("offer_slots", date=when, list=times)
            st["awaiting"] = "time"
        elif not any(s["time"] == at for s in slots):
            self.reply("slot_taken", time=format_time(at, self.loc), date=when, list=times)
            b.pop("time", None)
            st["awaiting"] = "time"
        elif not b.get("name"):
            self.reply("ask_name")
            st["awaiting"] = "name"
        else:
            self.reply("confirm_booking", date=when, time=format_time(at, self.loc), name=b.get("name", ""))
            st["awaiting"] = "confirm_booking"

    def readback_turn(self, text: str, intent: Intent) -> None:
        """The caller answers "Shall I book it?". Only an unambiguous yes to the slot just read back books.

        A request to wait, a hedge or a question keeps the booking unconfirmed and reads it back again;
        a changed day, time or name gets a fresh availability check and readback first.
        """
        st = self.state
        b = st["booking"]
        if not (b.get("date") and b.get("time") and b.get("name")):
            self.booking_flow()
            return
        day = extract_date(text, self.cfg.now, self.cfg.snapshot["settings"]["timezone"])
        at = extract_time(text)
        name = explicit_name(text)
        changed = False
        if day and day != b.get("date"):
            b["date"] = day
            changed = True
        if at and at != b.get("time"):
            b["time"] = at
            changed = True
        if name and name != b.get("name"):
            b["name"] = name
            self.set_outcome("caller_name", name)
            changed = True
        if changed:
            self.notes.append(
                "The caller changed the booking details; they are read back again, nothing is booked."
            )
            self.booking_flow()
            return
        kind = readback_reply(text)
        if kind == "yes":
            self.book()
            return
        if kind == "no":
            self.deny()
            return
        if kind == "unclear" and intent == "question":
            self.lookup(text)
        self.reply(
            "hold_booking" if kind == "pause" else "confirm_again",
            date=format_date(b.get("date", ""), self.loc),
            time=format_time(b.get("time", ""), self.loc),
            name=b.get("name", ""),
        )
        self.notes.append(
            "The caller asked to wait; nothing is booked."
            if kind == "pause"
            else "The answer was not a clear yes; the slot is read back again and nothing is booked."
        )

    def message_turn(self, text: str) -> None:
        """The caller answers "Shall I take a message?". A wait or a hedged yes asks again."""
        kind = readback_reply(text)
        if kind == "yes":
            self.take_message()
        elif kind == "no":
            self.deny()
        else:
            self.reply("hold_message" if kind == "pause" else "message_again")
            self.notes.append("Not a clear yes; no message was taken.")

    def lookup(self, text: str) -> bool:
        """Answer from approved facts, then indexed documents. False when neither has an answer."""
        approved = [f for f in self.cfg.snapshot["facts"] if f["status"] == "approved"]
        fact = match_fact(approved, text)
        if fact is not None:
            self.knowledge_trace = {"source": "fact", "id": fact["id"]}
            self.parts.append(interpolate(fact["answer"], self.cfg))
            return True
        doc = self.knowledge.search(text)
        if doc is not None:
            self.knowledge_trace = {"source": "document", "id": doc["document_id"]}
            body = doc["text"]
            self.parts.append(body if len(body) <= 300 else body[:297] + "...")
            return True
        return False

    def answer(self, text: str) -> None:
        """Questions: approved facts first, then indexed documents; never invent an answer."""
        if self.lookup(text):
            return
        question = text[:200]
        self.state["unanswered"].append(question)
        self.set_outcome("unanswered_question", question)
        if self.can_message:
            self.reply("unknown")
            self.state["awaiting"] = "confirm_message"
        else:
            self.reply("unknown_no_message")
        self.notes.append('No approved fact matched; answered "unknown" instead of guessing.')

    # ---------------------------------------------------------------- one turn

    def process(self, raw: str, interrupted: bool) -> TurnResult:
        started = time.perf_counter()
        st = self.state
        text = str(raw or "")[:1000]
        st["turn"] += 1
        if st["ended"]:
            return TurnResult("", st, _trace(st, "silence", None, started, "Conversation already ended."))
        lang = self.choose_language(text)
        intent = classify(text)
        if st["awaiting"] == "name" and intent == "question" and bare_name(text):
            intent = "give_name"
        if interrupted:
            self.notes.append("Caller interrupted the previous reply; playback stopped.")
        if st["turn"] > MAX_TURNS:
            self.reply("max_duration")
            self.end("max_turns")
        elif intent == "silence":
            st["silence_count"] += 1
            if st["silence_count"] >= 2:
                self.reply("silence_end")
                self.end("silence_timeout")
            else:
                self.reply("silence")
        else:
            st["silence_count"] = 0
            if st["awaiting"] == "confirm_booking" and intent not in _LEAVES_READBACK:
                self.readback_turn(text, intent)
            elif st["awaiting"] == "confirm_message" and (intent == "confirm" or is_pause(text)):
                self.message_turn(text)
            else:
                self.collect_entities(text, intent)
                self.handle(intent, text)
        if interrupted and not self.parts:
            self.reply("interrupted")
        reply = " ".join(p for p in self.parts if p)
        note = (
            " ".join(self.notes) or "Deterministic test model; no speech or language-model provider involved."
        )
        trace = _trace(st, intent, lang, started, note)
        trace["knowledge"] = self.knowledge_trace
        trace["actions"] = self.actions
        trace["interrupted"] = interrupted
        return TurnResult(reply, st, trace)

    def collect_entities(self, text: str, intent: Intent) -> None:
        st = self.state
        name = extract_name(text) or (bare_name(text) if st["awaiting"] == "name" else None)
        if name:
            st["booking"]["name"] = name
            self.set_outcome("caller_name", name)
        day = extract_date(text, self.cfg.now, self.cfg.snapshot["settings"]["timezone"])
        at = extract_time(text)
        if day:
            st["booking"]["date"] = day
        if at and (st["awaiting"] != "none" or intent in ("book", "availability")):
            st["booking"]["time"] = at
        self.entities_for_booking = st["awaiting"] != "none" and bool(day or at or name)


def handle_turn(
    cfg: RuntimeConfig,
    prev: ConvState,
    text: str,
    *,
    tools: Tools,
    knowledge: Knowledge | None = None,
    interrupted: bool = False,
) -> TurnResult:
    return _Turn(cfg, prev, tools, knowledge or NoKnowledge()).process(text, interrupted)
