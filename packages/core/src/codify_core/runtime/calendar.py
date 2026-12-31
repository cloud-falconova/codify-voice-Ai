"""Calendar port and the simulated calendar used by rehearsals and evaluations.

The simulated calendar never touches a real calendar. Its bookings live in Postgres
(``sim_calendar_bookings``, tenant RLS) under a *scope*, one per rehearsal or evaluation case, so
every rehearsal starts from the same open slots and repeated runs are reproducible. Scenarios let
people rehearse failures: a provider that times out, one that errors, and a day with no slots.
"""

from __future__ import annotations

import uuid
from typing import Literal, Protocol, TypedDict

from sqlalchemy import text
from sqlalchemy.orm import Session

Scenario = Literal["normal", "calendar_timeout", "calendar_error", "no_slots"]
SCENARIOS: tuple[Scenario, ...] = ("normal", "calendar_timeout", "calendar_error", "no_slots")
BASE_SLOTS = ("10:00", "11:30", "15:00", "16:30")


class Slot(TypedDict):
    date: str  # YYYY-MM-DD in the business time zone
    time: str  # HH:MM


class BookingReceipt(TypedDict):
    booking_id: str
    slot: Slot
    name: str
    service: str
    simulated: bool


class CalendarTimeoutError(Exception):
    """The provider did not answer within the deadline (the outcome is unknown)."""


class CalendarUnavailableError(Exception):
    """The provider answered with an error."""


class SlotUnavailableError(Exception):
    """The slot is taken or does not exist."""


class CalendarAdapter(Protocol):
    @property
    def simulated(self) -> bool: ...

    def availability(self, day: str, scenario: Scenario) -> list[Slot]: ...

    def book(self, key: str, slot: Slot, name: str, service: str, scenario: Scenario) -> BookingReceipt: ...

    def lookup(self, key: str) -> BookingReceipt | None:
        """Reconcile after an uncertain outcome (timeout): the booking made under ``key``, if any."""
        ...


class SimulatedCalendarBase:
    """Scenario behaviour shared by the Postgres-backed and in-memory simulated calendars."""

    simulated = True

    def _taken(self, day: str) -> set[str]:
        raise NotImplementedError

    def _find(self, key: str) -> BookingReceipt | None:
        raise NotImplementedError

    def _insert(self, key: str, slot: Slot, name: str, service: str) -> BookingReceipt | None:
        """Store a booking; ``None`` if the slot was taken concurrently."""
        raise NotImplementedError

    def availability(self, day: str, scenario: Scenario) -> list[Slot]:
        if scenario == "calendar_timeout":
            raise CalendarTimeoutError
        if scenario == "calendar_error":
            raise CalendarUnavailableError("simulated_calendar_unavailable")
        if scenario == "no_slots":
            return []
        taken = self._taken(day)
        return [{"date": day, "time": t} for t in BASE_SLOTS if t not in taken]

    def book(self, key: str, slot: Slot, name: str, service: str, scenario: Scenario) -> BookingReceipt:
        existing = self._find(key)
        if existing is not None:
            return existing
        if scenario == "calendar_timeout":
            raise CalendarTimeoutError
        if scenario == "calendar_error":
            raise CalendarUnavailableError("simulated_calendar_unavailable")
        if slot["time"] not in BASE_SLOTS or slot["time"] in self._taken(slot["date"]):
            raise SlotUnavailableError
        receipt = self._insert(key, slot, name, service)
        if receipt is None:
            raise SlotUnavailableError
        return receipt

    def lookup(self, key: str) -> BookingReceipt | None:
        return self._find(key)


class SqlSimulatedCalendar(SimulatedCalendarBase):
    def __init__(self, session: Session, org_id: uuid.UUID, scope: str) -> None:
        self._s = session
        self._org = org_id
        self._scope = scope[:120]

    def _taken(self, day: str) -> set[str]:
        rows = self._s.execute(
            text(
                "SELECT slot_time FROM sim_calendar_bookings"
                " WHERE org_id = :o AND scope = :sc AND slot_date = :d"
            ),
            {"o": self._org, "sc": self._scope, "d": day},
        ).scalars()
        return {str(r) for r in rows}

    def _find(self, key: str) -> BookingReceipt | None:
        r = self._s.execute(
            text(
                "SELECT booking_ref, slot_date, slot_time, caller_name, service FROM sim_calendar_bookings"
                " WHERE org_id = :o AND scope = :sc AND idempotency_key = :k"
            ),
            {"o": self._org, "sc": self._scope, "k": key},
        ).first()
        if r is None:
            return None
        return {
            "booking_id": r.booking_ref,
            "slot": {"date": r.slot_date, "time": r.slot_time},
            "name": r.caller_name,
            "service": r.service,
            "simulated": True,
        }

    def _insert(self, key: str, slot: Slot, name: str, service: str) -> BookingReceipt | None:
        n = self._s.execute(
            text("SELECT count(*) FROM sim_calendar_bookings WHERE org_id = :o AND scope = :sc"),
            {"o": self._org, "sc": self._scope},
        ).scalar_one()
        ref = f"SIM-BK-{int(n) + 1:04d}"
        inserted = self._s.execute(
            text(
                "INSERT INTO sim_calendar_bookings (org_id, scope, idempotency_key, booking_ref, slot_date,"
                " slot_time, caller_name, service) VALUES (:o, :sc, :k, :ref, :d, :t, :n, :sv)"
                " ON CONFLICT DO NOTHING RETURNING booking_ref"
            ),
            {
                "o": self._org,
                "sc": self._scope,
                "k": key,
                "ref": ref,
                "d": slot["date"],
                "t": slot["time"],
                "n": name[:80],
                "sv": service[:80],
            },
        ).first()
        if inserted is None:
            return None
        return {
            "booking_id": ref,
            "slot": slot,
            "name": name[:80],
            "service": service[:80],
            "simulated": True,
        }


class MemorySimulatedCalendar(SimulatedCalendarBase):
    """Same behaviour without a database (unit tests)."""

    def __init__(self) -> None:
        self._bookings: dict[str, BookingReceipt] = {}

    def _taken(self, day: str) -> set[str]:
        return {b["slot"]["time"] for b in self._bookings.values() if b["slot"]["date"] == day}

    def _find(self, key: str) -> BookingReceipt | None:
        return self._bookings.get(key)

    def _insert(self, key: str, slot: Slot, name: str, service: str) -> BookingReceipt | None:
        receipt: BookingReceipt = {
            "booking_id": f"SIM-BK-{len(self._bookings) + 1:04d}",
            "slot": slot,
            "name": name[:80],
            "service": service[:80],
            "simulated": True,
        }
        self._bookings[key] = receipt
        return receipt
