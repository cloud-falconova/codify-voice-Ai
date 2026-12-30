/** Provider-neutral calendar interface. Only FakeCalendar exists today. */
export interface Slot {
  date: string; // YYYY-MM-DD in business timezone
  time: string; // HH:MM
}

export interface BookingReceipt {
  bookingId: string;
  slot: Slot;
  name: string;
  service: string;
  simulated: boolean;
}

export type CalendarScenario = 'normal' | 'calendar_timeout' | 'calendar_error' | 'no_slots';

export interface CalendarAdapter {
  readonly simulated: boolean;
  availability(orgId: string, date: string, scenario: CalendarScenario): Promise<Slot[]>;
  book(
    orgId: string,
    idempotencyKey: string,
    req: { slot: Slot; name: string; service: string },
    scenario: CalendarScenario,
  ): Promise<BookingReceipt>;
  /** Reconcile after an uncertain outcome (timeout). Returns the booking if it exists. */
  lookup(orgId: string, idempotencyKey: string): Promise<BookingReceipt | null>;
}

const BASE_SLOTS = ['10:00', '11:30', '15:00', '16:30'];
const never = () => new Promise<never>(() => {});

/** Deterministic in-memory calendar. Never touches a real calendar. */
export class FakeCalendar implements CalendarAdapter {
  readonly simulated = true;
  private bookings = new Map<string, BookingReceipt>(); // key: org|idempotencyKey
  private taken = new Set<string>(); // org|date|time
  private seq = 0;

  async availability(orgId: string, date: string, scenario: CalendarScenario): Promise<Slot[]> {
    if (scenario === 'calendar_timeout') return never();
    if (scenario === 'calendar_error') throw new Error('fake_calendar_unavailable');
    if (scenario === 'no_slots') return [];
    return BASE_SLOTS.filter((t) => !this.taken.has(`${orgId}|${date}|${t}`)).map((time) => ({
      date,
      time,
    }));
  }

  async book(
    orgId: string,
    idempotencyKey: string,
    req: { slot: Slot; name: string; service: string },
    scenario: CalendarScenario,
  ): Promise<BookingReceipt> {
    const existing = this.bookings.get(`${orgId}|${idempotencyKey}`);
    if (existing) return existing;
    if (scenario === 'calendar_timeout') return never();
    if (scenario === 'calendar_error') throw new Error('fake_calendar_unavailable');
    const slotKey = `${orgId}|${req.slot.date}|${req.slot.time}`;
    if (this.taken.has(slotKey) || !BASE_SLOTS.includes(req.slot.time)) {
      throw new Error('slot_unavailable');
    }
    this.taken.add(slotKey);
    const receipt: BookingReceipt = {
      bookingId: `SIM-BK-${String(++this.seq).padStart(4, '0')}`,
      slot: req.slot,
      name: req.name,
      service: req.service,
      simulated: true,
    };
    this.bookings.set(`${orgId}|${idempotencyKey}`, receipt);
    return receipt;
  }

  async lookup(orgId: string, idempotencyKey: string): Promise<BookingReceipt | null> {
    return this.bookings.get(`${orgId}|${idempotencyKey}`) ?? null;
  }
}
