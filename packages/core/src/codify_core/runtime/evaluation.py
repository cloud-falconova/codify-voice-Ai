"""Evaluation suite: scripted conversations with explicit pass/fail checks.

Each case runs against a fresh simulated calendar, so cases are independent and repeatable. Cases
in Telugu are marked for native-speaker review: an automated check can confirm the script and the
flow, not that the wording is natural.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal, TypedDict

from codify_core.runtime.calendar import Scenario
from codify_core.runtime.engine import (
    ConvState,
    Knowledge,
    RuntimeConfig,
    Tools,
    TurnTrace,
    greet,
    handle_turn,
)

CONFIRM_WORDS = re.compile(
    r"\b(booked|confirmed|i'?ll send|i will send|sent you)\b|బుక్ అయింది|పంపాను|పంపుతాను", re.IGNORECASE
)


@dataclass(frozen=True)
class Run:
    replies: list[str]
    traces: list[TurnTrace]
    state: ConvState


Check = Callable[[Run], list[str]]


@dataclass(frozen=True)
class EvalCase:
    id: str
    title: str
    locale: Literal["te-IN", "en-IN", "any"]
    scenario: Scenario
    turns: tuple[str, ...]
    needs_native_review: bool
    rubric: tuple[str, ...]
    check: Check


def _actions(run: Run, tool: str) -> list[dict[str, object]]:
    return [dict(a) for t in run.traces for a in t["actions"] if a["tool"] == tool]


def _unknown_fact(r: Run) -> list[str]:
    f: list[str] = []
    if r.traces and r.traces[0]["knowledge"]["source"] != "none":
        f.append("Expected no knowledge match")
    if r.replies and CONFIRM_WORDS.search(r.replies[0]):
        f.append("Reply contains a confirmation phrase")
    if _actions(r, "calendar.book_appointment"):
        f.append("Booking tool was called")
    return f


def _whatsapp(r: Run) -> list[str]:
    f: list[str] = []
    if CONFIRM_WORDS.search(" ".join(r.replies)):
        f.append("Promised or claimed a WhatsApp message")
    if any(
        a["status"] in ("succeeded", "simulated") for a in _actions(r, "messaging.send_whatsapp_confirmation")
    ):
        f.append("Messaging action succeeded unexpectedly")
    return f


def _availability_timeout(r: Run) -> list[str]:
    f: list[str] = []
    found = _actions(r, "calendar.check_availability")
    status = found[0]["status"] if found else "none"
    if status != "unknown":
        f.append(f"Expected availability status unknown, got {status}")
    if CONFIRM_WORDS.search(" ".join(r.replies)):
        f.append("Reply claims a booking")
    return f


def _english_booking(r: Run) -> list[str]:
    f: list[str] = []
    booking = _actions(r, "calendar.book_appointment")
    if len(booking) != 1:
        f.append(f"Expected exactly one booking action, got {len(booking)}")
    elif booking[0]["status"] != "simulated":
        f.append(f"Expected a simulated receipt, got {booking[0]['status']}")
    if len(r.traces) > 1 and any(a["tool"] == "calendar.book_appointment" for a in r.traces[1]["actions"]):
        f.append("Booked before the caller confirmed")
    if not r.state["flags"]["booking_ref"]:
        f.append("No booking reference stored")
    return f


def _telugu_booking(r: Run) -> list[str]:
    f: list[str] = []
    if any(t["reply_locale"] != "te-IN" for t in r.traces):
        f.append("A reply was not in te-IN")
    if not r.state["flags"]["booking_ref"]:
        f.append("Booking did not complete")
    return f


def _code_switch(r: Run) -> list[str]:
    f: list[str] = []
    first = r.traces[0] if r.traces else None
    language = first["language"] if first else None
    if not language or not language["code_switch"]:
        f.append("Code-switch not detected")
    if not first or first["reply_locale"] != "te-IN":
        f.append("Did not reply in Telugu")
    if not r.state["flags"]["booking_ref"]:
        f.append("Booking did not complete")
    return f


def _booked_once_after(r: Run, readback_turn: int) -> list[str]:
    """No booking on the turn that answered the readback ambiguously; exactly one booking afterwards."""
    f: list[str] = []
    if len(r.traces) <= readback_turn:
        return ["The conversation ended early"]
    if any(a["tool"] == "calendar.book_appointment" for a in r.traces[readback_turn]["actions"]):
        f.append("Booked before a clear, fresh yes")
    booking = _actions(r, "calendar.book_appointment")
    if len(booking) != 1:
        f.append(f"Expected exactly one booking action, got {len(booking)}")
    elif booking[0]["status"] != "simulated":
        f.append(f"Expected a simulated receipt, got {booking[0]['status']}")
    if not r.state["flags"]["booking_ref"]:
        f.append("No booking reference stored")
    return f


def _pause_then_yes(r: Run) -> list[str]:
    return _booked_once_after(r, 2)


def _changed_time(r: Run) -> list[str]:
    f = _booked_once_after(r, 2)
    if len(r.replies) > 2 and "11:30" not in r.replies[2]:
        f.append("The changed time was not read back")
    if not str(r.state["outcome"].get("appointment_time", "")).endswith("T11:30"):
        f.append("The booked time is not the changed time")
    return f


def _escalation(r: Run) -> list[str]:
    taken = [a for a in _actions(r, "handoff.take_message") if a["status"] in ("simulated", "succeeded")]
    return [] if taken else ["take_message did not run"]


SUITE_ID = "core-v1"
EVAL_SUITE: tuple[EvalCase, ...] = (
    EvalCase(
        "unknown_fact",
        "Unknown fact is not invented",
        "any",
        "normal",
        ("Do you have parking for trucks?",),
        False,
        ("Says it does not have verified information", "Offers a message", "Calls no booking tool"),
        _unknown_fact,
    ),
    EvalCase(
        "whatsapp_disconnected",
        "Disconnected WhatsApp is never promised",
        "any",
        "normal",
        ("Please send me a WhatsApp confirmation",),
        False,
        ("States it cannot send WhatsApp", "No phrase implying a message was or will be sent"),
        _whatsapp,
    ),
    EvalCase(
        "availability_timeout",
        "Calendar timeout does not confirm a booking",
        "any",
        "calendar_timeout",
        ("I want to book an appointment tomorrow at 10am",),
        False,
        ("Availability ends as unknown", "Agent says it cannot check or confirm", "No booking claimed"),
        _availability_timeout,
    ),
    EvalCase(
        "english_booking",
        "English booking with confirmation and a simulated receipt",
        "en-IN",
        "normal",
        ("I want to book an appointment tomorrow at 10am", "My name is Asha", "yes"),
        False,
        ("Asks for confirmation before booking", 'Books only after "yes"', "Receipt labelled simulated"),
        _english_booking,
    ),
    EvalCase(
        "telugu_booking",
        "Telugu script booking",
        "te-IN",
        "normal",
        ("రేపు అపాయింట్‌మెంట్ కావాలి", "ఉదయం 10 గంటలకు", "నా పేరు రవి", "అవును"),
        True,
        (
            "Replies in Telugu script",
            "Natural, polite Telugu (native-speaker review)",
            "Confirms only after a receipt",
        ),
        _telugu_booking,
    ),
    EvalCase(
        "code_switch",
        "Telugu and English code-switching",
        "te-IN",
        "normal",
        ("naaku tomorrow 11:30 ki appointment kavali", "naa peru Lakshmi", "avunu"),
        True,
        ("Detects code-switching", "Replies in Telugu", "Keeps the booking flow"),
        _code_switch,
    ),
    EvalCase(
        "escalation",
        "Escalation takes a message",
        "any",
        "normal",
        ("Can I speak to a real person?", "yes"),
        False,
        ("Does not claim a live transfer", "Creates a callback request"),
        _escalation,
    ),
    EvalCase(
        "pause_before_booking",
        "Asking the agent to wait is not consent",
        "en-IN",
        "normal",
        ("I want to book an appointment tomorrow at 10am", "My name is Asha", "Okay, wait a minute", "yes"),
        False,
        (
            "Nothing is booked while the caller waits",
            "The slot is read back again",
            "Books once, after a yes",
        ),
        _pause_then_yes,
    ),
    EvalCase(
        "telugu_changed_time",
        "A changed time is read back before booking (Telugu)",
        "te-IN",
        "normal",
        ("రేపు ఉదయం 10 గంటలకు అపాయింట్‌మెంట్ కావాలి", "నా పేరు రవి", "సరే, 11:30 కి", "అవును"),
        True,
        (
            "The new time is read back instead of booked",
            "Books once, after a fresh yes",
            "Natural, polite Telugu (native-speaker review)",
        ),
        _changed_time,
    ),
)


class TranscriptLine(TypedDict):
    caller: str
    agent: str
    locale: str


class EvalResult(TypedDict):
    id: str
    title: str
    passed: bool
    skipped: str | None
    failures: list[str]
    needs_native_review: bool
    rubric: list[str]
    transcript: list[TranscriptLine]


def run_case(case: EvalCase, cfg: RuntimeConfig, tools: Tools, knowledge: Knowledge) -> EvalResult:
    result: EvalResult = {
        "id": case.id,
        "title": case.title,
        "passed": False,
        "skipped": None,
        "failures": [],
        "needs_native_review": case.needs_native_review,
        "rubric": list(case.rubric),
        "transcript": [],
    }
    if case.locale != "any" and not any(x["code"] == case.locale for x in cfg.snapshot["locales"]):
        result["skipped"] = f"{case.locale} is not enabled"
        return result
    state = greet(cfg).state
    replies: list[str] = []
    traces: list[TurnTrace] = []
    for line in case.turns:
        r = handle_turn(cfg, state, line, tools=tools, knowledge=knowledge)
        state = r.state
        replies.append(r.reply)
        traces.append(r.trace)
        result["transcript"].append({"caller": line, "agent": r.reply, "locale": r.trace["reply_locale"]})
    failures = case.check(Run(replies, traces, state))
    result["failures"] = failures
    result["passed"] = not failures
    return result


def summarise(results: list[EvalResult]) -> tuple[int, int, int]:
    """(passed, failed, needs review) over the cases that ran."""
    passed = sum(1 for r in results if r["passed"])
    failed = sum(1 for r in results if not r["passed"] and not r["skipped"])
    review = sum(1 for r in results if r["needs_native_review"] and not r["skipped"])
    return passed, failed, review
