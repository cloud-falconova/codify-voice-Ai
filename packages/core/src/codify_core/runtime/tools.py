"""Server-side tool policy gate and execution with receipts.

The conversation model may only *propose* an action. The executor checks that the action is bound
to the agent, its connector is verified, the arguments are valid, the slot was really offered and
the caller confirmed, then executes it with an idempotency key. Only a receipt yields
``succeeded``/``simulated``; a timeout is reconciled with the provider and otherwise ends as
``unknown`` (never retried automatically, never spoken as success). Simulated contexts can never
reach a live adapter.

Every execution is recorded in ``tool_executions`` (status, reason, receipt) inside the caller's
transaction. Rehearsal turns serialise on the rehearsal row, so one turn's tool calls and the turn
itself commit or roll back together.
"""

from __future__ import annotations

import json
import re
import uuid
from dataclasses import dataclass
from typing import Any, Literal, Protocol, TypedDict

from sqlalchemy import text
from sqlalchemy.orm import Session

from codify_core.agents.draft import AgentDraft, ToolKey
from codify_core.agents.validation import TOOL_CONNECTOR, ConnectorStatus
from codify_core.runtime.calendar import (
    CalendarAdapter,
    CalendarTimeoutError,
    CalendarUnavailableError,
    Scenario,
    Slot,
    SlotUnavailableError,
)

ToolStatus = Literal["succeeded", "failed", "unknown", "denied", "simulated"]
FINAL: frozenset[str] = frozenset({"succeeded", "failed", "unknown", "denied", "simulated"})


class ToolInfo(TypedDict):
    label: str
    side_effect: bool
    description: str


TOOL_REGISTRY: dict[ToolKey, ToolInfo] = {
    "calendar.check_availability": {
        "label": "Check availability",
        "side_effect": False,
        "description": "Lists open slots for a date.",
    },
    "calendar.book_appointment": {
        "label": "Book appointment",
        "side_effect": True,
        "description": "Books an offered slot after the caller confirms.",
    },
    "messaging.send_whatsapp_confirmation": {
        "label": "Send WhatsApp confirmation",
        "side_effect": True,
        "description": "Sends a template message (needs a connected, consented WhatsApp number).",
    },
    "handoff.take_message": {
        "label": "Take a message",
        "side_effect": True,
        "description": "Creates a callback request for the team.",
    },
}


@dataclass(frozen=True)
class ToolResult:
    execution_id: str
    tool: ToolKey
    status: ToolStatus
    reason: str | None
    receipt: Any
    simulated: bool
    reused: bool

    @property
    def ok(self) -> bool:
        return self.status in ("succeeded", "simulated")


@dataclass(frozen=True)
class ToolContext:
    org_id: uuid.UUID
    context_type: Literal["call", "rehearsal"]
    context_id: str
    snapshot: AgentDraft
    connectors: ConnectorStatus
    simulated: bool
    scenario: Scenario


_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_HHMM = re.compile(r"^\d{2}:\d{2}$")


def policy_check(tc: ToolContext, tool: ToolKey, args: dict[str, Any]) -> str | None:  # noqa: PLR0911 - one return per rule
    """The reason an action is denied, or ``None`` if policy allows it."""
    binding = next((t for t in tc.snapshot["tools"] if t["key"] == tool), None)
    if binding is None:
        return "Action is not enabled for this agent"
    kind = TOOL_CONNECTOR[tool]
    if kind is not None and tc.connectors[kind] != "verified":
        return f"{kind} is not connected ({tc.connectors[kind]})"
    if tool == "calendar.book_appointment":
        slot = args.get("slot")
        if (
            not isinstance(slot, dict)
            or not _DATE.match(str(slot.get("date")))
            or not _HHMM.match(str(slot.get("time")))
        ):
            return "Invalid slot"
        name = args.get("name")
        if not isinstance(name, str) or len(name.strip()) < 2:
            return "Caller name missing"
        if binding["confirmation"] == "caller_confirm" and args.get("caller_confirmed") is not True:
            return "Caller has not confirmed"
        offered = args.get("offered") or []
        if not any(o.get("date") == slot["date"] and o.get("time") == slot["time"] for o in offered):
            return "Slot was not offered from live availability"
    if tool == "calendar.check_availability" and not _DATE.match(str(args.get("date"))):
        return "Invalid date"
    return None


class ExecutionStore(Protocol):
    def prior(self, key: str) -> dict[str, Any] | None: ...

    def start(self, execution_id: str, tool: ToolKey, key: str, args: dict[str, Any]) -> None: ...

    def finish(self, execution_id: str, status: str, reason: str | None, receipt: Any) -> None: ...


class SqlExecutionStore:
    def __init__(self, session: Session, tc: ToolContext) -> None:
        self._s = session
        self._tc = tc

    def prior(self, key: str) -> dict[str, Any] | None:
        r = self._s.execute(
            text(
                "SELECT id, status, status_reason, receipt, is_simulated FROM tool_executions"
                " WHERE org_id = :o AND idempotency_key = :k"
            ),
            {"o": self._tc.org_id, "k": key},
        ).first()
        return None if r is None else dict(r._mapping)

    def start(self, execution_id: str, tool: ToolKey, key: str, args: dict[str, Any]) -> None:
        self._s.execute(
            text(
                "INSERT INTO tool_executions (id, org_id, context_type, context_id, tool_key,"
                " idempotency_key, args, status, is_simulated)"
                " VALUES (:id, :o, :ct, :ci, :tool, :k, CAST(:args AS jsonb), 'requested', :sim)"
            ),
            {
                "id": execution_id,
                "o": self._tc.org_id,
                "ct": self._tc.context_type,
                "ci": self._tc.context_id[:120],
                "tool": tool,
                "k": key[:200],
                "args": json.dumps(args, default=str),
                "sim": self._tc.simulated,
            },
        )

    def finish(self, execution_id: str, status: str, reason: str | None, receipt: Any) -> None:
        self._s.execute(
            text(
                "UPDATE tool_executions SET status = :st, status_reason = :r,"
                " receipt = CAST(:rc AS jsonb), updated_at = now() WHERE org_id = :o AND id = :id"
            ),
            {
                "st": status,
                "r": reason,
                "rc": None if receipt is None else json.dumps(receipt, default=str),
                "o": self._tc.org_id,
                "id": execution_id,
            },
        )


class MemoryExecutionStore:
    """Same contract without a database (unit tests)."""

    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}

    def prior(self, key: str) -> dict[str, Any] | None:
        return self.rows.get(key)

    def start(self, execution_id: str, tool: ToolKey, key: str, args: dict[str, Any]) -> None:
        self.rows[key] = {"id": execution_id, "status": "requested", "tool": tool, "args": args}

    def finish(self, execution_id: str, status: str, reason: str | None, receipt: Any) -> None:
        for row in self.rows.values():
            if row["id"] == execution_id:
                row.update(status=status, status_reason=reason, receipt=receipt, is_simulated=True)


class ToolExecutor:
    def __init__(self, tc: ToolContext, store: ExecutionStore, calendar: CalendarAdapter) -> None:
        self.tc = tc
        self._store = store
        self._calendar = calendar

    def run(self, tool: ToolKey, args: dict[str, Any], key: str) -> ToolResult:
        prior = self._store.prior(key)
        if prior is not None and prior["status"] in FINAL:
            return ToolResult(
                execution_id=str(prior["id"]),
                tool=tool,
                status=prior["status"],
                reason=prior.get("status_reason"),
                receipt=prior.get("receipt"),
                simulated=bool(prior.get("is_simulated", self.tc.simulated)),
                reused=True,
            )
        execution_id = str(prior["id"]) if prior is not None else str(uuid.uuid4())
        if prior is None:
            self._store.start(execution_id, tool, key, args)
        denied = policy_check(self.tc, tool, args)
        if (
            denied is None
            and self.tc.simulated
            and not self._calendar.simulated
            and tool.startswith("calendar.")
        ):
            denied = "Live tools are blocked in simulations"
        if denied is not None:
            return self._finish(execution_id, tool, "denied", denied)
        try:
            return self._execute(execution_id, tool, args, key)
        except SlotUnavailableError:
            return self._finish(execution_id, tool, "failed", "Slot is no longer available")
        except CalendarUnavailableError as exc:
            return self._finish(execution_id, tool, "failed", f"Provider error: {exc}")

    def _done(self) -> ToolStatus:
        return "simulated" if self.tc.simulated else "succeeded"

    def _finish(
        self, execution_id: str, tool: ToolKey, status: ToolStatus, reason: str | None, receipt: Any = None
    ) -> ToolResult:
        self._store.finish(execution_id, status, reason, receipt)
        return ToolResult(execution_id, tool, status, reason, receipt, self.tc.simulated, False)

    def _execute(  # noqa: PLR0911 - one return per tool outcome
        self, execution_id: str, tool: ToolKey, args: dict[str, Any], key: str
    ) -> ToolResult:
        if tool == "calendar.check_availability":
            try:
                slots = self._calendar.availability(str(args["date"]), self.tc.scenario)
            except CalendarTimeoutError:
                return self._finish(execution_id, tool, "unknown", "No response before the deadline")
            return self._finish(execution_id, tool, self._done(), None, {"slots": slots})
        if tool == "calendar.book_appointment":
            raw = args["slot"]
            slot: Slot = {"date": str(raw["date"]), "time": str(raw["time"])}
            service = str(args.get("service") or "Appointment")
            try:
                receipt = self._calendar.book(key, slot, str(args["name"]), service, self.tc.scenario)
            except CalendarTimeoutError:
                # Uncertain outcome: reconcile with the provider before anyone retries.
                found = self._calendar.lookup(key)
                if found is not None:
                    return self._finish(
                        execution_id, tool, self._done(), "Confirmed by reconciliation after a timeout", found
                    )
                return self._finish(
                    execution_id,
                    tool,
                    "unknown",
                    "No response before the deadline; reconciliation found no booking."
                    " Not retried automatically.",
                )
            return self._finish(execution_id, tool, self._done(), None, receipt)
        if tool == "messaging.send_whatsapp_confirmation":
            return self._finish(execution_id, tool, "denied", "WhatsApp sending is not available yet")
        # handoff.take_message
        return self._finish(
            execution_id,
            tool,
            self._done(),
            None,
            {"noted": True, "reason": str(args.get("reason") or "callback requested")[:200]},
        )
